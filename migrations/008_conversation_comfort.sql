BEGIN;
SELECT pg_advisory_xact_lock(821593102);

CREATE TABLE IF NOT EXISTS ticket_desk_state (
    ticket_id integer PRIMARY KEY REFERENCES tickets (id),
    snoozed_until timestamptz,
    marked_unread boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS ticket_snooze_due ON ticket_desk_state (snoozed_until) WHERE snoozed_until IS NOT NULL;

ALTER TABLE ticket_actions ADD COLUMN IF NOT EXISTS snoozed_until timestamptz;
ALTER TABLE ticket_actions DROP CONSTRAINT IF EXISTS ticket_actions_kind_check;
ALTER TABLE ticket_actions ADD CONSTRAINT ticket_actions_kind_check
    CHECK (kind IN ('reply', 'stage', 'owner', 'customer', 'note', 'snooze', 'wake'));

CREATE TABLE IF NOT EXISTS snooze_notifications (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    ticket_id integer NOT NULL REFERENCES tickets (id),
    user_id integer NOT NULL REFERENCES staff_users (id),
    created_at timestamptz NOT NULL DEFAULT now(),
    read_at timestamptz,
    push_claimed boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS snooze_notifications_user ON snooze_notifications (user_id, id DESC);
CREATE INDEX IF NOT EXISTS snooze_notifications_pending ON snooze_notifications (id) WHERE NOT push_claimed;

ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS density text NOT NULL DEFAULT 'comfortable'
    CHECK (density IN ('comfortable', 'compact'));
ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS search_state jsonb NOT NULL DEFAULT '{}';
ALTER TABLE staff_users ALTER COLUMN notification_settings SET DEFAULT
    '{"mine":true,"unowned":true,"mention":true,"task":true,"handover":true,"sound":false,"snooze":true}';
UPDATE staff_users SET notification_settings = notification_settings || '{"snooze":true}'::jsonb
WHERE NOT notification_settings ? 'snooze';

CREATE TABLE IF NOT EXISTS inbox_folders (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    creator_id integer NOT NULL REFERENCES staff_users (id),
    name text NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 80),
    shared boolean NOT NULL DEFAULT false,
    filters jsonb NOT NULL DEFAULT '{}',
    UNIQUE (creator_id, name)
);

CREATE TABLE IF NOT EXISTS outgoing_receipts (
    channel_id text NOT NULL,
    whatsapp_message_id text NOT NULL,
    level smallint NOT NULL CHECK (level IN (1, 2)),
    PRIMARY KEY (channel_id, whatsapp_message_id)
);

CREATE OR REPLACE VIEW desk_inbox_tickets AS
    SELECT t.*, s.snoozed_until, COALESCE(s.marked_unread, false) AS marked_unread, p.tags,
           last_message.direction AS last_direction, receipts.level AS receipt, last_message.timestamp AS last_message_at
    FROM inbox_tickets t
    JOIN contacts p ON p.id = t.contact_id
    LEFT JOIN ticket_desk_state s ON s.ticket_id = t.id
    LEFT JOIN LATERAL (
        SELECT direction, whatsapp_message_id, timestamp FROM messages
        WHERE ticket_id = t.id ORDER BY timestamp DESC, id DESC LIMIT 1
    ) last_message ON true
    LEFT JOIN outgoing_receipts receipts ON receipts.channel_id = t.channel_id
        AND receipts.whatsapp_message_id = last_message.whatsapp_message_id AND last_message.direction = 'outgoing';

CREATE OR REPLACE FUNCTION matching_inbox_filters(ticket desk_inbox_tickets, filters jsonb, viewer integer)
RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT (NOT filters ? 'stage' OR ticket.stage = filters->>'stage')
       AND (NOT filters ? 'owner' OR CASE filters->>'owner'
            WHEN 'mine' THEN ticket.owner_id = viewer
            WHEN 'unowned' THEN ticket.owner_id IS NULL
            WHEN 'owned' THEN ticket.owner_id IS NOT NULL
            ELSE ticket.owner_id::text = filters->>'owner' END)
       AND (NOT filters ? 'channel' OR ticket.channel_id = filters->>'channel')
       AND (NOT filters ? 'tag' OR filters->>'tag' = ANY(ticket.tags))
       AND (NOT COALESCE((filters->>'unreplied')::boolean, false) OR ticket.unreplied)
       AND CASE COALESCE(filters->>'snoozed', 'active')
            WHEN 'snoozed' THEN ticket.snoozed_until IS NOT NULL
            WHEN 'any' THEN true
            ELSE ticket.snoozed_until IS NULL END;
$$;

CREATE OR REPLACE FUNCTION wake_desk_ticket(target integer, reason text, actor integer, deadline timestamptz)
RETURNS boolean LANGUAGE plpgsql AS $$
BEGIN
    UPDATE ticket_desk_state SET snoozed_until = NULL WHERE ticket_id = target
      AND snoozed_until IS NOT NULL AND (deadline IS NULL OR snoozed_until <= deadline);
    IF NOT FOUND THEN RETURN false; END IF;

    INSERT INTO ticket_actions (ticket_id, actor_id, kind, detail, system_actor)
        VALUES (target, actor, 'wake', reason, actor IS NULL);
    INSERT INTO snooze_notifications (ticket_id, user_id)
        SELECT t.id, t.owner_id FROM inbox_tickets t
        JOIN staff_users u ON u.id = t.owner_id AND u.active WHERE t.id = target AND t.stage <> 'done';
    RETURN true;
END;
$$;

CREATE OR REPLACE FUNCTION snooze_desk_ticket(target integer, wake_at timestamptz, actor integer)
RETURNS text LANGUAGE plpgsql AS $$
DECLARE
    stage_at_request text;
BEGIN
    SELECT t.stage INTO stage_at_request FROM tickets t JOIN inbox_tickets v ON v.id = t.id
        WHERE t.id = target FOR NO KEY UPDATE OF t;
    IF NOT FOUND THEN RETURN 'missing'; END IF;
    IF stage_at_request = 'done' THEN RETURN 'closed'; END IF;
    IF wake_at <= clock_timestamp() THEN RETURN 'past'; END IF;
    INSERT INTO ticket_desk_state (ticket_id, snoozed_until) VALUES (target, wake_at)
        ON CONFLICT (ticket_id) DO UPDATE SET snoozed_until = EXCLUDED.snoozed_until;
    INSERT INTO ticket_actions (ticket_id, actor_id, kind, snoozed_until) VALUES (target, actor, 'snooze', wake_at);
    RETURN 'ok';
END;
$$;

CREATE OR REPLACE FUNCTION awaken_inserted_message_ticket() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    target integer;
BEGIN
    IF NEW.direction = 'incoming' THEN
        SELECT ticket_id INTO target FROM messages WHERE id = NEW.id;
        IF target IS NOT NULL THEN PERFORM wake_desk_ticket(target, 'customer', NULL, NULL); END IF;
    END IF;
    RETURN NULL;
END;
$$;
-- Alphabetical trigger order runs this after assign_inserted_message_ticket.
CREATE OR REPLACE TRIGGER awaken_inserted_message_ticket AFTER INSERT ON messages
    FOR EACH ROW EXECUTE FUNCTION awaken_inserted_message_ticket();

CREATE OR REPLACE FUNCTION clear_snooze_on_close() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.stage = 'done' AND OLD.stage <> 'done' THEN
        UPDATE ticket_desk_state SET snoozed_until = NULL WHERE ticket_id = NEW.id AND snoozed_until IS NOT NULL;
    END IF;
    RETURN NULL;
END;
$$;
CREATE OR REPLACE TRIGGER clear_snooze_on_close AFTER UPDATE OF stage ON tickets
    FOR EACH ROW EXECUTE FUNCTION clear_snooze_on_close();

COMMIT;
