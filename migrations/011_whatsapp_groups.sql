BEGIN;
SELECT pg_advisory_xact_lock(821593102);

ALTER TABLE whatsapp_channels ADD COLUMN IF NOT EXISTS show_groups boolean NOT NULL DEFAULT true;

CREATE TABLE IF NOT EXISTS whatsapp_groups (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    channel_id text NOT NULL,
    jid text NOT NULL,
    subject text,
    hidden boolean NOT NULL DEFAULT false,
    incoming_count integer NOT NULL DEFAULT 0,
    avatar_checked_at timestamptz,
    avatar_version uuid,
    UNIQUE (channel_id, jid)
);

CREATE TABLE IF NOT EXISTS whatsapp_group_members (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    channel_id text NOT NULL,
    wa_id text NOT NULL,
    display_name text,
    avatar_checked_at timestamptz,
    avatar_version uuid,
    UNIQUE (channel_id, wa_id)
);

CREATE TABLE IF NOT EXISTS whatsapp_group_messages (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    group_id integer NOT NULL REFERENCES whatsapp_groups (id),
    member_id integer REFERENCES whatsapp_group_members (id),
    actor_id integer REFERENCES staff_users (id),
    sender_name text,
    whatsapp_message_id text NOT NULL,
    direction text NOT NULL CHECK (direction IN ('incoming', 'outgoing')),
    type text NOT NULL,
    text text,
    timestamp timestamptz NOT NULL,
    UNIQUE (group_id, whatsapp_message_id)
);
CREATE INDEX IF NOT EXISTS whatsapp_group_history ON whatsapp_group_messages (group_id, timestamp DESC, id DESC);
CREATE INDEX IF NOT EXISTS whatsapp_group_participants ON whatsapp_group_messages (group_id, member_id);

CREATE TABLE IF NOT EXISTS whatsapp_group_reads (
    group_id integer NOT NULL REFERENCES whatsapp_groups (id),
    user_id integer NOT NULL REFERENCES staff_users (id) ON DELETE CASCADE,
    read_count integer NOT NULL,
    PRIMARY KEY (group_id, user_id)
);

COMMIT;
