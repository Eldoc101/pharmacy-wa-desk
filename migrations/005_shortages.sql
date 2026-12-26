BEGIN;
SELECT pg_advisory_xact_lock(821593102);

CREATE TABLE IF NOT EXISTS shortage_cards (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    customer_name text,
    mobile text,
    ticket_id integer REFERENCES tickets (id),
    note text,
    created_by integer NOT NULL REFERENCES staff_users (id),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS shortage_cards_ticket_idx ON shortage_cards (ticket_id);

CREATE TABLE IF NOT EXISTS shortage_items (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    card_id integer NOT NULL REFERENCES shortage_cards (id) ON DELETE CASCADE,
    text text NOT NULL CHECK (length(btrim(text)) BETWEEN 1 AND 4096),
    quantity text,
    message_id integer REFERENCES messages (id),
    source_ticket_id integer REFERENCES tickets (id),
    done_by integer REFERENCES staff_users (id),
    done_at timestamptz,
    CHECK ((done_by IS NULL) = (done_at IS NULL)),
    CHECK ((message_id IS NULL) = (source_ticket_id IS NULL))
);
CREATE INDEX IF NOT EXISTS shortage_items_card_idx ON shortage_items (card_id, id);
CREATE INDEX IF NOT EXISTS shortage_items_message_idx ON shortage_items (message_id);
CREATE INDEX IF NOT EXISTS shortage_items_ticket_idx ON shortage_items (source_ticket_id);

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid = 'work_actions'::regclass
                   AND conname = 'work_actions_entity_kind_check') THEN
        ALTER TABLE work_actions DROP CONSTRAINT work_actions_entity_check;
        ALTER TABLE work_actions ADD CONSTRAINT work_actions_entity_kind_check
            CHECK (entity IN ('task', 'handover', 'shortage_card', 'shortage_item'));
    END IF;
END $$;

CREATE OR REPLACE FUNCTION shortage_phone_key(mobile text) RETURNS text
LANGUAGE sql IMMUTABLE STRICT AS $$
    SELECT CASE WHEN mobile ~ '^01[0125][0-9]{8}$' THEN '2' || mobile
                ELSE ltrim(mobile, '+') END;
$$;

CREATE OR REPLACE FUNCTION shortage_message_source(ticket integer, message integer)
RETURNS TABLE (channel_id text, wa_id text, customer_name text, mobile text, message_text text)
LANGUAGE sql STABLE AS $$
    SELECT t.channel_id, c.wa_id, COALESCE(c.display_name, c.whatsapp_name),
           CASE WHEN c.wa_id ~ '^(01[0125][0-9]{8}|[+]?[1-9][0-9]{6,14})$' THEN c.wa_id END, m.text
    FROM tickets t
    JOIN customers c ON (c.channel_id, c.wa_id) = (t.channel_id, t.customer_wa_id)
    JOIN messages m ON m.id = message AND (m.channel_id, m.customer_wa_id) = (c.channel_id, c.wa_id)
      AND (m.ticket_id = t.id OR m.ticket_id IS NULL)
    WHERE t.id = ticket;
$$;

CREATE OR REPLACE FUNCTION shortage_same_customer(
    origin_ticket integer, card_mobile text, source_channel text, source_wa_id text, source_mobile text
) RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT CASE WHEN origin_ticket IS NULL THEN
        COALESCE(shortage_phone_key(card_mobile) = shortage_phone_key(source_mobile), false)
    ELSE EXISTS (
        SELECT 1 FROM tickets t WHERE t.id = origin_ticket AND (
            (t.channel_id, t.customer_wa_id) = (source_channel, source_wa_id)
            OR shortage_phone_key(t.customer_wa_id) = shortage_phone_key(source_mobile))
    ) END;
$$;

CREATE OR REPLACE FUNCTION change_shortage(
    action text, card integer, item integer, actor integer, is_admin boolean, fields jsonb,
    source_ticket integer, source_message integer
) RETURNS TABLE (outcome text, card_id integer)
LANGUAGE plpgsql AS $$
DECLARE
    prior shortage_cards%ROWTYPE;
    entry shortage_items%ROWTYPE;
    source record;
    audit_kind text := action;
BEGIN
    IF source_message IS NOT NULL THEN
        SELECT * INTO source FROM shortage_message_source(source_ticket, source_message);
        IF NOT FOUND THEN RETURN QUERY SELECT 'missing_source', card; RETURN; END IF;
    END IF;

    IF action = 'create' THEN
        IF source_message IS NULL THEN
            INSERT INTO shortage_cards (customer_name, mobile, note, created_by)
            VALUES (fields->>'customer_name', fields->>'mobile', fields->>'note', actor) RETURNING id INTO card;
        ELSE
            INSERT INTO shortage_cards (customer_name, mobile, ticket_id, note, created_by)
            VALUES (source.customer_name, source.mobile, source_ticket, fields->>'note', actor) RETURNING id INTO card;
        END IF;
        INSERT INTO work_actions (entity, entity_id, actor_id, kind) VALUES ('shortage_card', card, actor, 'create');
    ELSE
        -- Serialize changes to a card, including deleting its last items and appending to an open card.
        SELECT * INTO prior FROM shortage_cards WHERE id = card FOR UPDATE;
        IF NOT FOUND THEN RETURN QUERY SELECT 'missing', card; RETURN; END IF;
        IF action IN ('delete', 'delete_item') AND NOT (is_admin OR prior.created_by = actor) THEN
            RETURN QUERY SELECT 'forbidden', card; RETURN;
        END IF;
        IF source_message IS NOT NULL THEN
            IF NOT shortage_same_customer(prior.ticket_id, prior.mobile, source.channel_id, source.wa_id, source.mobile)
               OR NOT EXISTS (SELECT 1 FROM shortage_items i WHERE i.card_id = card AND i.done_at IS NULL) THEN
                RETURN QUERY SELECT 'unavailable', card; RETURN;
            END IF;
            IF prior.ticket_id IS NULL THEN
                UPDATE shortage_cards SET ticket_id = source_ticket,
                    customer_name = COALESCE(prior.customer_name, source.customer_name),
                    mobile = COALESCE(prior.mobile, source.mobile) WHERE id = card;
            END IF;
        END IF;
    END IF;

    IF action IN ('create', 'add') THEN
        WITH added AS (
            INSERT INTO shortage_items (card_id, text, quantity, message_id, source_ticket_id)
            SELECT card, value->>'text', value->>'quantity', source_message, source_ticket
            FROM jsonb_array_elements(fields->'items') WITH ORDINALITY AS rows(value, position)
            ORDER BY position
            RETURNING id
        )
        INSERT INTO work_actions (entity, entity_id, actor_id, kind)
        SELECT 'shortage_item', id, actor, 'create' FROM added;
    ELSIF action = 'edit' THEN
        UPDATE shortage_cards SET customer_name = fields->>'customer_name', mobile = fields->>'mobile',
            note = fields->>'note' WHERE id = card;
    ELSIF action = 'delete' THEN
        INSERT INTO work_actions (entity, entity_id, actor_id, kind)
        SELECT 'shortage_item', id, actor, 'delete' FROM shortage_items i WHERE i.card_id = card;
        DELETE FROM shortage_cards WHERE id = card;
    ELSE
        SELECT * INTO entry FROM shortage_items i WHERE i.card_id = card AND i.id = item;
        IF NOT FOUND THEN RETURN QUERY SELECT 'missing', card; RETURN; END IF;
        IF action = 'edit_item' THEN
            UPDATE shortage_items SET text = fields->>'text', quantity = fields->>'quantity' WHERE id = item;
            audit_kind := 'edit';
        ELSIF action = 'delete_item' THEN
            IF NOT EXISTS (SELECT 1 FROM shortage_items i WHERE i.card_id = card AND i.id <> item) THEN
                RETURN QUERY SELECT 'last_item', card; RETURN;
            END IF;
            DELETE FROM shortage_items WHERE id = item;
            audit_kind := 'delete';
        ELSIF (entry.done_at IS NOT NULL) = (action = 'complete') THEN
            RETURN QUERY SELECT 'unchanged', card; RETURN;
        ELSE
            UPDATE shortage_items
            SET done_by = CASE WHEN action = 'complete' THEN actor END,
                done_at = CASE WHEN action = 'complete' THEN now() END
            WHERE id = item;
        END IF;
        INSERT INTO work_actions (entity, entity_id, actor_id, kind) VALUES ('shortage_item', item, actor, audit_kind);
    END IF;

    IF action IN ('edit', 'delete') THEN
        INSERT INTO work_actions (entity, entity_id, actor_id, kind) VALUES ('shortage_card', card, actor, action);
    END IF;
    RETURN QUERY SELECT 'ok', card;
END $$;
COMMIT;
