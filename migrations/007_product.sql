BEGIN;
SELECT pg_advisory_xact_lock(821593102);

CREATE OR REPLACE FUNCTION contact_phone(raw text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT AS $$
    SELECT CASE WHEN digits ~ '^01[0125][0-9]{8}$' THEN '2' || digits
                WHEN digits ~ '^00[1-9][0-9]{6,14}$' THEN substr(digits, 3)
                WHEN digits ~ '^[1-9][0-9]{6,14}$' THEN digits END
    FROM (SELECT regexp_replace(translate(raw, '٠١٢٣٤٥٦٧٨٩۰۱۲۳۴۵۶۷۸۹', '01234567890123456789'),
                                '[+() .-]', '', 'g') AS digits) p;
$$;

CREATE TABLE IF NOT EXISTS contacts (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name text,
    mobile text,
    notes text NOT NULL DEFAULT '',
    tags text[] NOT NULL DEFAULT '{}',
    created_at timestamptz NOT NULL DEFAULT now(),
    blocked boolean NOT NULL DEFAULT false,
    manual boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS contacts_mobile_idx ON contacts (mobile);
CREATE TABLE IF NOT EXISTS contact_mobile_aliases (
    contact_id integer NOT NULL REFERENCES contacts (id),
    mobile text NOT NULL,
    PRIMARY KEY (contact_id, mobile)
);
CREATE INDEX IF NOT EXISTS contact_mobile_aliases_lookup ON contact_mobile_aliases (mobile);
CREATE TABLE IF NOT EXISTS contact_tags (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name text NOT NULL UNIQUE,
    colour text NOT NULL DEFAULT '#71717a' CHECK (colour ~ '^#[a-fA-F0-9]{6}$')
);
ALTER TABLE customers ADD COLUMN IF NOT EXISTS contact_id integer REFERENCES contacts (id);
CREATE INDEX IF NOT EXISTS customers_contact_idx ON customers (contact_id);
DO $$
DECLARE
    address customers;
    linked integer;
BEGIN
    FOR address IN SELECT * FROM customers WHERE contact_id IS NULL LOOP
        INSERT INTO contacts (name, mobile, notes, tags, created_at)
        VALUES (COALESCE(address.display_name, address.whatsapp_name), contact_phone(address.wa_id),
                address.notes, address.tags, COALESCE(
                    (SELECT min(timestamp) FROM messages
                     WHERE (channel_id, customer_wa_id) = (address.channel_id, address.wa_id)), now()))
        RETURNING id INTO linked;
        UPDATE customers SET contact_id = linked
        WHERE (channel_id, wa_id) = (address.channel_id, address.wa_id);
    END LOOP;
END;
$$;
ALTER TABLE customers ALTER COLUMN contact_id SET NOT NULL;
INSERT INTO contact_tags (name)
SELECT DISTINCT unnest(tags) FROM contacts ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS contact_actions (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    contact_id integer NOT NULL REFERENCES contacts (id),
    actor_id integer NOT NULL REFERENCES staff_users (id),
    kind text NOT NULL,
    detail text,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS contact_actions_lookup ON contact_actions (contact_id, id DESC);
ALTER TABLE shortage_cards ADD COLUMN IF NOT EXISTS contact_id integer REFERENCES contacts (id);
CREATE INDEX IF NOT EXISTS shortage_cards_contact_idx ON shortage_cards (contact_id);

CREATE TABLE IF NOT EXISTS closing_categories (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    name text NOT NULL UNIQUE,
    active boolean NOT NULL DEFAULT true,
    system boolean NOT NULL DEFAULT false
);
CREATE UNIQUE INDEX IF NOT EXISTS closing_system_category ON closing_categories (system) WHERE system;
CREATE TABLE IF NOT EXISTS desk_settings (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    auto_close_days integer CHECK (auto_close_days BETWEEN 1 AND 365),
    require_admin_totp boolean NOT NULL DEFAULT false
);
WITH initialized AS (INSERT INTO desk_settings DEFAULT VALUES ON CONFLICT DO NOTHING RETURNING 1)
INSERT INTO closing_categories (name, system)
SELECT seed.* FROM initialized CROSS JOIN (VALUES
    ('استفسار', false), ('طلب اتسلم', false), ('صنف مش متوفر', false), ('شكوى', false),
    ('أخرى', false), ('قفل تلقائي', true)
) AS seed(name, system);
ALTER TABLE ticket_actions ADD COLUMN IF NOT EXISTS closing_category_id integer REFERENCES closing_categories (id);
ALTER TABLE ticket_actions ADD COLUMN IF NOT EXISTS closing_category text;
ALTER TABLE ticket_actions ADD COLUMN IF NOT EXISTS closing_note text;

ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS default_view text CHECK (default_view IN ('board', 'inbox'));
ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS last_activity_at timestamptz;
ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS manual_away boolean NOT NULL DEFAULT false;
ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS notification_settings jsonb NOT NULL DEFAULT
    '{"mine":true,"unowned":true,"mention":true,"task":true,"handover":true,"sound":false}';
ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS totp_secret text;
ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS totp_step bigint NOT NULL DEFAULT -1;
ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS totp_pending text;
ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS totp_pending_until timestamptz;
ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS totp_failures integer NOT NULL DEFAULT 0;
ALTER TABLE staff_users ADD COLUMN IF NOT EXISTS totp_window_until timestamptz;
CREATE TABLE IF NOT EXISTS totp_recovery (
    user_id integer NOT NULL REFERENCES staff_users (id),
    code_hash text NOT NULL,
    PRIMARY KEY (user_id, code_hash)
);
CREATE TABLE IF NOT EXISTS login_challenges (
    token_hash text PRIMARY KEY,
    user_id integer NOT NULL REFERENCES staff_users (id),
    session_version integer NOT NULL,
    expires_at timestamptz NOT NULL
);
CREATE INDEX IF NOT EXISTS login_challenges_expiry_idx ON login_challenges (expires_at);

CREATE OR REPLACE FUNCTION assign_message_ticket(message messages) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    target integer := message.ticket_id;
    linked integer;
    mobile_key text := contact_phone(message.customer_wa_id);
BEGIN
    -- Keep a known address attached to its contact, including after a merge.
    SELECT contact_id INTO linked FROM customers
    WHERE (channel_id, wa_id) = (message.channel_id, message.customer_wa_id);
    IF linked IS NULL THEN
        PERFORM pg_advisory_xact_lock(hashtext('contact:' || COALESCE(mobile_key, message.customer_wa_id)));
        SELECT contact_id INTO linked FROM customers
        WHERE (channel_id, wa_id) = (message.channel_id, message.customer_wa_id);
        IF linked IS NULL THEN
            SELECT p.id INTO linked FROM contacts p
            WHERE (p.manual AND p.mobile = mobile_key) OR EXISTS (
                SELECT 1 FROM contact_mobile_aliases a WHERE a.contact_id = p.id AND a.mobile = mobile_key)
            ORDER BY p.blocked DESC, p.id LIMIT 1 FOR UPDATE;
            IF linked IS NULL THEN
                INSERT INTO contacts (mobile, created_at) VALUES (mobile_key, message.timestamp) RETURNING id INTO linked;
            END IF;
            INSERT INTO customers (channel_id, wa_id, contact_id) VALUES (message.channel_id, message.customer_wa_id, linked);
        END IF;
    END IF;
    -- Re-read the mapping after acquiring the lock in case a merge finished while we waited.
    LOOP
        PERFORM 1 FROM contacts WHERE id = linked FOR UPDATE;
        EXIT WHEN FOUND;
        SELECT contact_id INTO linked FROM customers
        WHERE (channel_id, wa_id) = (message.channel_id, message.customer_wa_id);
    END LOOP;
    INSERT INTO customers (channel_id, wa_id, whatsapp_name, contact_id)
    VALUES (message.channel_id, message.customer_wa_id, NULLIF(message.customer_display_name, ''), linked)
    ON CONFLICT (channel_id, wa_id) DO UPDATE
        SET whatsapp_name = COALESCE(EXCLUDED.whatsapp_name, customers.whatsapp_name);

    IF message.direction = 'incoming' AND EXISTS (SELECT 1 FROM contacts WHERE id = linked AND blocked) THEN
        RETURN;
    END IF;
    IF target IS NULL THEN
        SELECT id INTO target FROM tickets
        WHERE channel_id = message.channel_id AND customer_wa_id = message.customer_wa_id
          AND (stage <> 'done' OR message.direction = 'outgoing')
        ORDER BY (stage <> 'done') DESC, id DESC LIMIT 1;
        IF target IS NULL AND message.direction = 'incoming' THEN
            INSERT INTO tickets (channel_id, customer_wa_id, opened_at, activity_at)
            VALUES (message.channel_id, message.customer_wa_id, message.timestamp, message.timestamp)
            RETURNING id INTO target;
        END IF;
        IF target IS NOT NULL THEN
            UPDATE messages SET ticket_id = target WHERE id = message.id;
        END IF;
    END IF;
    IF target IS NOT NULL THEN
        UPDATE tickets SET activity_at = GREATEST(activity_at, message.timestamp),
            last_customer_message_at = CASE WHEN message.direction = 'incoming'
                THEN GREATEST(last_customer_message_at, message.timestamp) ELSE last_customer_message_at END,
            incoming_count = incoming_count + (message.direction = 'incoming')::integer
        WHERE id = target;
    END IF;
END;
$$;

CREATE OR REPLACE FUNCTION product_move_ticket(target integer, destination text, actor integer,
        category integer, note text, cutoff timestamptz DEFAULT NULL) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
    entry tickets;
    label text;
    outcome text;
BEGIN
    PERFORM 1 FROM contacts p JOIN customers c ON c.contact_id = p.id JOIN tickets t
        ON (t.channel_id, t.customer_wa_id) = (c.channel_id, c.wa_id)
        WHERE t.id = target FOR UPDATE OF p;
    SELECT * INTO entry FROM tickets WHERE id = target;
    IF NOT FOUND THEN RETURN 'missing'; END IF;
    IF cutoff IS NOT NULL AND COALESCE(entry.last_customer_message_at, entry.opened_at) > cutoff THEN
        RETURN 'unchanged';
    END IF;
    IF entry.stage = destination THEN RETURN 'unchanged'; END IF;
    IF destination = 'done' THEN
        SELECT name INTO label FROM closing_categories
        WHERE id = category AND active AND system = (actor IS NULL AND cutoff IS NOT NULL) FOR SHARE;
        IF NOT FOUND THEN RETURN 'category_required'; END IF;
    END IF;
    outcome := move_ticket(target, destination);
    IF outcome = 'ok' THEN
        INSERT INTO ticket_actions (ticket_id, actor_id, system_actor, kind, detail,
                                    closing_category_id, closing_category, closing_note)
        VALUES (target, actor, actor IS NULL AND cutoff IS NOT NULL, 'stage', destination,
                CASE WHEN destination = 'done' THEN category END, label,
                CASE WHEN destination = 'done' THEN NULLIF(note, '') END);
    END IF;
    RETURN outcome;
END;
$$;

CREATE OR REPLACE FUNCTION merge_contacts(kept integer, removed integer, actor integer) RETURNS boolean
LANGUAGE plpgsql AS $$
DECLARE
    source contacts;
BEGIN
    IF kept = removed THEN RETURN false; END IF;
    PERFORM 1 FROM contacts WHERE id IN (kept, removed) ORDER BY id FOR UPDATE;
    IF NOT EXISTS (SELECT 1 FROM contacts WHERE id = kept) THEN RETURN false; END IF;
    SELECT * INTO source FROM contacts WHERE id = removed;
    IF NOT FOUND THEN RETURN false; END IF;
    UPDATE contacts SET name = COALESCE(name, source.name), mobile = COALESCE(mobile, source.mobile),
        notes = concat_ws(E'\n\n', NULLIF(notes, ''), NULLIF(source.notes, '')),
        tags = ARRAY(SELECT DISTINCT unnest(tags || source.tags)),
        created_at = LEAST(created_at, source.created_at), blocked = blocked OR source.blocked,
        manual = manual OR source.manual WHERE id = kept;
    UPDATE shortage_cards SET contact_id = kept WHERE contact_id = removed OR
        (contact_id IS NULL AND ticket_id IS NULL AND contact_phone(mobile) = source.mobile);
    INSERT INTO contact_mobile_aliases (contact_id, mobile)
    SELECT kept, mobile FROM contact_mobile_aliases WHERE contact_id = removed
    UNION
    SELECT kept, source.mobile WHERE source.mobile IS NOT NULL
    ON CONFLICT DO NOTHING;
    DELETE FROM contact_mobile_aliases WHERE contact_id = removed;
    UPDATE customers SET contact_id = kept WHERE contact_id = removed;
    UPDATE contact_actions SET contact_id = kept WHERE contact_id = removed;
    INSERT INTO contact_actions (contact_id, actor_id, kind, detail)
    VALUES (kept, actor, 'merge', json_build_object('id', removed, 'name', source.name, 'mobile', source.mobile)::text);
    DELETE FROM contacts WHERE id = removed;
    RETURN true;
END;
$$;

CREATE OR REPLACE VIEW inbox_tickets AS
    SELECT t.*, c.contact_id, COALESCE(p.name, c.whatsapp_name) AS name, p.mobile,
           u.display_name AS owner_name, t.incoming_count > t.read_count AS unread,
           COALESCE(m.direction = 'incoming', false) AS unreplied, m.type, left(m.text, 180) AS text
    FROM tickets t JOIN customers c ON (c.channel_id, c.wa_id) = (t.channel_id, t.customer_wa_id)
    JOIN contacts p ON p.id = c.contact_id
    LEFT JOIN staff_users u ON u.id = t.owner_id
    LEFT JOIN LATERAL (
        SELECT direction, type, text FROM messages WHERE ticket_id = t.id ORDER BY timestamp DESC, id DESC LIMIT 1
    ) m ON true
    WHERE NOT p.blocked;

CREATE OR REPLACE FUNCTION shortage_message_source(ticket integer, message integer)
RETURNS TABLE (channel_id text, wa_id text, customer_name text, mobile text, message_text text)
LANGUAGE sql STABLE AS $$
    SELECT t.channel_id, c.wa_id, COALESCE(p.name, c.whatsapp_name), p.mobile, m.text
    FROM tickets t
    JOIN customers c ON (c.channel_id, c.wa_id) = (t.channel_id, t.customer_wa_id)
    JOIN contacts p ON p.id = c.contact_id
    JOIN messages m ON m.id = message AND (m.channel_id, m.customer_wa_id) = (c.channel_id, c.wa_id)
      AND (m.ticket_id = t.id OR m.ticket_id IS NULL)
    WHERE t.id = ticket;
$$;

CREATE OR REPLACE FUNCTION shortage_same_customer(
    origin_ticket integer, card_mobile text, source_channel text, source_wa_id text, source_mobile text
) RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT CASE WHEN origin_ticket IS NULL THEN
        COALESCE(contact_phone(card_mobile) = contact_phone(source_mobile), false) OR EXISTS (
            SELECT 1 FROM customers c JOIN contact_mobile_aliases a ON a.contact_id = c.contact_id
            WHERE (c.channel_id, c.wa_id) = (source_channel, source_wa_id) AND a.mobile = contact_phone(card_mobile))
    ELSE EXISTS (
        SELECT 1 FROM tickets t
        JOIN customers origin ON (origin.channel_id, origin.wa_id) = (t.channel_id, t.customer_wa_id)
        JOIN customers source ON (source.channel_id, source.wa_id) = (source_channel, source_wa_id)
        WHERE t.id = origin_ticket AND (origin.contact_id = source.contact_id
            OR contact_phone(t.customer_wa_id) = contact_phone(source_mobile))
    ) END;
$$;

COMMIT;
