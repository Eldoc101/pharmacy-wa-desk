BEGIN;
SELECT pg_advisory_xact_lock(821593102);

CREATE TABLE IF NOT EXISTS whatsapp_channels (
    id text PRIMARY KEY,
    label text NOT NULL,
    legacy_auth_dir text,
    enabled boolean NOT NULL DEFAULT true,
    state text NOT NULL DEFAULT 'disconnected'
        CHECK (state IN ('connecting', 'awaiting_scan', 'connected', 'disconnected', 'logged_out')),
    phone text,
    last_connected_at timestamptz,
    outage_reported boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS whatsapp_channels_one_legacy
    ON whatsapp_channels ((true)) WHERE legacy_auth_dir IS NOT NULL;

CREATE TABLE IF NOT EXISTS channel_notifications (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id integer NOT NULL REFERENCES staff_users (id) ON DELETE CASCADE,
    state text NOT NULL CHECK (state IN ('disconnected', 'logged_out')),
    created_at timestamptz NOT NULL DEFAULT now(),
    read_at timestamptz
);
CREATE INDEX IF NOT EXISTS channel_notifications_user_idx ON channel_notifications (user_id, read_at);

COMMIT;
