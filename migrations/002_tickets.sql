BEGIN;
SELECT pg_advisory_xact_lock(821593102);

CREATE TABLE IF NOT EXISTS customers (
    channel_id text NOT NULL,
    wa_id text NOT NULL,
    whatsapp_name text,
    display_name text,
    notes text NOT NULL DEFAULT '',
    tags text[] NOT NULL DEFAULT '{}',
    PRIMARY KEY (channel_id, wa_id)
);

CREATE TABLE IF NOT EXISTS tickets (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    channel_id text NOT NULL,
    customer_wa_id text NOT NULL,
    stage text NOT NULL DEFAULT 'reception' CHECK (stage IN ('reception', 'preparing', 'done')),
    opened_at timestamptz NOT NULL,
    closed_at timestamptz,
    activity_at timestamptz NOT NULL,
    last_customer_message_at timestamptz,
    incoming_count integer NOT NULL DEFAULT 0,
    read_count integer NOT NULL DEFAULT 0,
    FOREIGN KEY (channel_id, customer_wa_id) REFERENCES customers (channel_id, wa_id),
    UNIQUE (channel_id, customer_wa_id, id)
);

CREATE UNIQUE INDEX IF NOT EXISTS tickets_one_open_idx
    ON tickets (channel_id, customer_wa_id) WHERE stage <> 'done';
CREATE INDEX IF NOT EXISTS tickets_customer_idx ON tickets (channel_id, customer_wa_id, id DESC);
CREATE INDEX IF NOT EXISTS tickets_stage_closed_idx ON tickets (stage, closed_at);

ALTER TABLE messages ADD COLUMN IF NOT EXISTS ticket_id integer;
CREATE INDEX IF NOT EXISTS messages_ticket_idx ON messages (ticket_id, timestamp DESC, id DESC);
CREATE INDEX IF NOT EXISTS messages_customer_idx ON messages (channel_id, customer_wa_id, timestamp, id);

-- Run after the insert wins deduplication so a replay cannot change any ticket.
CREATE OR REPLACE FUNCTION assign_message_ticket(message messages) RETURNS void
LANGUAGE plpgsql AS $$
DECLARE
    target integer := message.ticket_id;
BEGIN
    -- Serialize message assignment and stage changes for this customer.
    INSERT INTO customers (channel_id, wa_id, whatsapp_name)
    VALUES (message.channel_id, message.customer_wa_id, NULLIF(message.customer_display_name, ''))
    ON CONFLICT (channel_id, wa_id) DO UPDATE
        SET whatsapp_name = COALESCE(EXCLUDED.whatsapp_name, customers.whatsapp_name);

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

CREATE OR REPLACE FUNCTION assign_inserted_message_ticket() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    PERFORM assign_message_ticket(NEW);
    RETURN NULL;
END;
$$;

DO $$
DECLARE
    message messages;
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = 'messages'::regclass
                   AND tgname = 'assign_inserted_message_ticket') THEN
        ALTER TABLE messages ADD CONSTRAINT messages_ticket_customer_fk
            FOREIGN KEY (channel_id, customer_wa_id, ticket_id)
            REFERENCES tickets (channel_id, customer_wa_id, id);
        FOR message IN SELECT * FROM messages ORDER BY timestamp, id LOOP
            PERFORM assign_message_ticket(message);
        END LOOP;
        CREATE TRIGGER assign_inserted_message_ticket AFTER INSERT ON messages
            FOR EACH ROW EXECUTE FUNCTION assign_inserted_message_ticket();
    END IF;
END;
$$;

CREATE OR REPLACE FUNCTION move_ticket(target integer, destination text) RETURNS text
LANGUAGE plpgsql AS $$
DECLARE
    ticket tickets;
BEGIN
    PERFORM 1 FROM customers JOIN tickets
        ON customers.channel_id = tickets.channel_id AND customers.wa_id = tickets.customer_wa_id
        WHERE tickets.id = target FOR UPDATE OF customers;

    SELECT * INTO ticket FROM tickets WHERE id = target;
    IF NOT FOUND THEN RETURN 'missing'; END IF;
    IF ticket.stage = destination THEN RETURN 'ok'; END IF;
    IF destination <> 'done' AND ticket.stage = 'done' AND EXISTS (
        SELECT 1 FROM tickets WHERE channel_id = ticket.channel_id
            AND customer_wa_id = ticket.customer_wa_id AND stage <> 'done'
    ) THEN RETURN 'already_open'; END IF;

    UPDATE tickets SET stage = destination, activity_at = GREATEST(activity_at, now()),
        closed_at = CASE WHEN destination = 'done' THEN now() ELSE NULL END
    WHERE id = target;
    RETURN 'ok';
END;
$$;

COMMIT;
