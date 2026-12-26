BEGIN;
SELECT pg_advisory_xact_lock(821593102);

CREATE TABLE IF NOT EXISTS push_subscriptions (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    user_id integer NOT NULL REFERENCES staff_users (id) ON DELETE CASCADE,
    endpoint text NOT NULL UNIQUE,
    p256dh text NOT NULL,
    auth text NOT NULL
);
CREATE INDEX IF NOT EXISTS push_subscriptions_user_idx ON push_subscriptions (user_id);

CREATE OR REPLACE FUNCTION revoke_disabled_user_push() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    DELETE FROM push_subscriptions WHERE user_id = NEW.id;
    RETURN NULL;
END;
$$;
CREATE OR REPLACE TRIGGER revoke_disabled_user_push
    AFTER UPDATE OF active ON staff_users FOR EACH ROW
    WHEN (NOT NEW.active) EXECUTE FUNCTION revoke_disabled_user_push();

COMMIT;
