BEGIN;
SELECT pg_advisory_xact_lock(821593102);

ALTER TABLE shortage_items ADD COLUMN IF NOT EXISTS availability_revision integer NOT NULL DEFAULT 0;
ALTER TABLE shortage_items ADD COLUMN IF NOT EXISTS notified_at timestamptz;
ALTER TABLE shortage_items ADD COLUMN IF NOT EXISTS notification_message_id integer REFERENCES messages (id);
ALTER TABLE shortage_items ADD COLUMN IF NOT EXISTS delivered_at timestamptz;

CREATE OR REPLACE FUNCTION shortage_item_availability() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.done_at IS DISTINCT FROM OLD.done_at OR NEW.text IS DISTINCT FROM OLD.text
       OR NEW.quantity IS DISTINCT FROM OLD.quantity THEN
        NEW.availability_revision := OLD.availability_revision + 1;
    END IF;
    IF NEW.done_at IS NULL THEN
        NEW.notified_at := NULL;
        NEW.notification_message_id := NULL;
        NEW.delivered_at := NULL;
    END IF;
    RETURN NEW;
END $$;
CREATE OR REPLACE TRIGGER shortage_item_availability BEFORE UPDATE OF done_at, text, quantity ON shortage_items
    FOR EACH ROW EXECUTE FUNCTION shortage_item_availability();

CREATE OR REPLACE VIEW shortage_card_progress AS
    SELECT card_id, bool_or(done_at IS NULL) AS is_open,
           bool_or(done_at IS NOT NULL AND notified_at IS NULL) AS awaiting_notice,
           bool_or(notified_at IS NOT NULL AND delivered_at IS NULL) AS awaiting_delivery,
           bool_or(delivered_at IS NOT NULL) AS has_delivered,
           CASE WHEN bool_or(done_at IS NULL) THEN 'open'
                WHEN bool_or(notified_at IS NULL) THEN 'available'
                WHEN bool_or(delivered_at IS NULL) THEN 'notified'
                ELSE 'delivered' END AS status
    FROM shortage_items GROUP BY card_id;

CREATE TABLE IF NOT EXISTS shortage_events (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    card_id integer NOT NULL REFERENCES shortage_cards (id) ON DELETE CASCADE,
    actor_id integer NOT NULL REFERENCES staff_users (id),
    kind text NOT NULL CHECK (kind IN ('available', 'notified', 'notified_phone', 'delivered',
                                      'undo_available', 'undo_notified', 'undo_delivered')),
    message_id integer REFERENCES messages (id),
    recipient_id integer REFERENCES staff_users (id),
    created_at timestamptz NOT NULL DEFAULT now(),
    read_at timestamptz
);
CREATE INDEX IF NOT EXISTS shortage_events_card_idx ON shortage_events (card_id, id);
CREATE INDEX IF NOT EXISTS shortage_events_unread_idx ON shortage_events (recipient_id) WHERE read_at IS NULL;

UPDATE shortage_cards s SET contact_id = c.contact_id
FROM tickets t JOIN customers c ON (c.channel_id, c.wa_id) = (t.channel_id, t.customer_wa_id)
WHERE s.ticket_id = t.id AND s.contact_id IS NULL;

COMMIT;
