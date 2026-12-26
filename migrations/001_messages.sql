CREATE TABLE IF NOT EXISTS messages (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    channel_id text NOT NULL,
    customer_wa_id text NOT NULL,
    customer_display_name text,
    direction text NOT NULL CHECK (direction IN ('incoming', 'outgoing')),
    type text NOT NULL,
    text text,
    whatsapp_message_id text NOT NULL,
    timestamp timestamptz NOT NULL,
    UNIQUE (channel_id, whatsapp_message_id)
);

CREATE INDEX IF NOT EXISTS messages_latest_idx ON messages (channel_id, timestamp DESC, id DESC);
