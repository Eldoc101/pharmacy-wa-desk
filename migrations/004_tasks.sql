BEGIN;
SELECT pg_advisory_xact_lock(821593102);

CREATE TABLE IF NOT EXISTS tasks (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    title text NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 180),
    notes text NOT NULL DEFAULT '',
    owner_id integer REFERENCES staff_users (id),
    ticket_id integer REFERENCES tickets (id),
    due_at timestamptz,
    reminder_sent boolean NOT NULL DEFAULT false,
    created_by integer NOT NULL REFERENCES staff_users (id),
    created_at timestamptz NOT NULL DEFAULT now(),
    done_by integer REFERENCES staff_users (id),
    done_at timestamptz,
    CHECK ((done_by IS NULL) = (done_at IS NULL))
);
CREATE INDEX IF NOT EXISTS tasks_ticket_idx ON tasks (ticket_id);
CREATE INDEX IF NOT EXISTS tasks_owner_idx ON tasks (owner_id);
CREATE INDEX IF NOT EXISTS tasks_due_reminders_idx ON tasks (due_at)
    WHERE done_at IS NULL AND owner_id IS NOT NULL AND NOT reminder_sent;

CREATE TABLE IF NOT EXISTS task_reminders (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    task_id integer NOT NULL REFERENCES tasks (id) ON DELETE CASCADE,
    user_id integer NOT NULL REFERENCES staff_users (id),
    created_at timestamptz NOT NULL DEFAULT now(),
    read_at timestamptz
);
CREATE INDEX IF NOT EXISTS task_reminders_user_idx ON task_reminders (user_id, id);

CREATE TABLE IF NOT EXISTS handovers (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    note text NOT NULL CHECK (length(btrim(note)) BETWEEN 1 AND 1000),
    snapshot jsonb NOT NULL,
    created_by integer NOT NULL REFERENCES staff_users (id),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS handover_acks (
    handover_id integer NOT NULL REFERENCES handovers (id),
    user_id integer NOT NULL REFERENCES staff_users (id),
    acknowledged_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (handover_id, user_id)
);

CREATE TABLE IF NOT EXISTS work_actions (
    id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    entity text NOT NULL CHECK (entity IN ('task', 'handover')),
    entity_id integer NOT NULL,
    actor_id integer NOT NULL REFERENCES staff_users (id),
    kind text NOT NULL CHECK (kind IN ('create', 'edit', 'assign', 'complete', 'reopen', 'delete', 'ack')),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS work_actions_entity_idx ON work_actions (entity, entity_id, id);

COMMIT;
