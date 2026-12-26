BEGIN;
SELECT pg_advisory_xact_lock(821593102);

ALTER TABLE customers ADD COLUMN IF NOT EXISTS avatar_checked_at timestamptz;
ALTER TABLE customers ADD COLUMN IF NOT EXISTS avatar_version uuid;

CREATE OR REPLACE VIEW contact_avatars AS
    SELECT DISTINCT ON (contact_id) contact_id, channel_id, wa_id, avatar_version
    FROM customers
    WHERE avatar_version IS NOT NULL
    ORDER BY contact_id, avatar_checked_at DESC, channel_id, wa_id;

COMMIT;
