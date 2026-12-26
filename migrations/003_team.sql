BEGIN;
SELECT pg_advisory_xact_lock(821593102);

CREATE TABLE IF NOT EXISTS staff_users (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    username text NOT NULL UNIQUE,
    display_name text NOT NULL,
    password_hash text NOT NULL,
    role text NOT NULL CHECK (role IN ('admin', 'staff')),
    active boolean NOT NULL DEFAULT true,
    session_version integer NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS staff_first_admin_idx ON staff_users (role) WHERE role = 'admin';

CREATE TABLE IF NOT EXISTS staff_sessions (
    token_hash text PRIMARY KEY,
    user_id integer NOT NULL REFERENCES staff_users (id),
    expires_at timestamptz NOT NULL,
    session_version integer NOT NULL
);
CREATE INDEX IF NOT EXISTS staff_sessions_user_idx ON staff_sessions (user_id);

ALTER TABLE tickets ADD COLUMN IF NOT EXISTS owner_id integer REFERENCES staff_users (id);
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS outgoing_revision integer NOT NULL DEFAULT 0;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS actor_id integer REFERENCES staff_users (id);
ALTER TABLE messages ADD COLUMN IF NOT EXISTS system_actor boolean NOT NULL DEFAULT false;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS outgoing_revision integer;
CREATE INDEX IF NOT EXISTS messages_outgoing_revision_idx ON messages (ticket_id, outgoing_revision DESC)
    WHERE outgoing_revision IS NOT NULL;

CREATE TABLE IF NOT EXISTS ticket_actions (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    ticket_id integer NOT NULL REFERENCES tickets (id),
    actor_id integer REFERENCES staff_users (id),
    system_actor boolean NOT NULL DEFAULT false,
    kind text NOT NULL CHECK (kind IN ('reply', 'stage', 'owner', 'customer', 'note')),
    detail text,
    owner_id integer REFERENCES staff_users (id),
    created_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX IF NOT EXISTS ticket_actions_ticket_idx ON ticket_actions (ticket_id, id);

CREATE TABLE IF NOT EXISTS staff_notifications (
    action_id integer NOT NULL REFERENCES ticket_actions (id),
    user_id integer NOT NULL REFERENCES staff_users (id),
    read_at timestamptz,
    PRIMARY KEY (user_id, action_id)
);

CREATE TABLE IF NOT EXISTS reply_snippets (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    title text NOT NULL,
    text text NOT NULL
);

CREATE OR REPLACE FUNCTION record_outgoing_actor() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    target integer;
    revision integer;
BEGIN
    IF NEW.direction <> 'outgoing' THEN RETURN NULL; END IF;
    -- The phase 1 AFTER INSERT trigger runs first and may have set the ticket.
    SELECT ticket_id INTO target FROM messages WHERE id = NEW.id;
    IF target IS NULL THEN RETURN NULL; END IF;
    IF TG_OP = 'INSERT' OR OLD.ticket_id IS DISTINCT FROM target THEN
        UPDATE tickets SET outgoing_revision = outgoing_revision + 1 WHERE id = target
            RETURNING outgoing_revision INTO revision;
        UPDATE messages SET outgoing_revision = revision WHERE id = NEW.id;
    END IF;
    IF NEW.actor_id IS NULL AND NOT NEW.system_actor THEN RETURN NULL; END IF;
    INSERT INTO ticket_actions (ticket_id, actor_id, system_actor, kind)
        VALUES (target, NEW.actor_id, NEW.system_actor, 'reply');
    IF NEW.actor_id IS NOT NULL THEN
        UPDATE tickets SET owner_id = NEW.actor_id WHERE id = target AND owner_id IS NULL;
        IF FOUND THEN
            INSERT INTO ticket_actions (ticket_id, actor_id, kind, owner_id)
                VALUES (target, NEW.actor_id, 'owner', NEW.actor_id);
        END IF;
    END IF;
    RETURN NULL;
END;
$$;
CREATE OR REPLACE TRIGGER record_outgoing_actor
    AFTER INSERT OR UPDATE OF actor_id, system_actor ON messages
    FOR EACH ROW EXECUTE FUNCTION record_outgoing_actor();

CREATE OR REPLACE FUNCTION move_ticket_as(target integer, destination text, actor integer) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
    prior text;
    outcome text;
BEGIN
    PERFORM 1 FROM customers JOIN tickets
        ON customers.channel_id = tickets.channel_id AND customers.wa_id = tickets.customer_wa_id
        WHERE tickets.id = target FOR UPDATE OF customers;
    SELECT stage INTO prior FROM tickets WHERE id = target;
    outcome := move_ticket(target, destination);
    IF outcome = 'ok' AND prior <> destination THEN
        INSERT INTO ticket_actions (ticket_id, actor_id, kind, detail)
            VALUES (target, actor, 'stage', destination);
    END IF;
    RETURN outcome;
END;
$$;

COMMIT;
