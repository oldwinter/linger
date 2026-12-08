-- +goose Up
-- Persist deferred runtime/model/thinking-effort targets on busy Agents so
-- bulk model-source switches can apply atomically after active turns finish
-- and survive TeamHub or Agent Service restarts.

ALTER TABLE agent_registrations
    ADD COLUMN IF NOT EXISTS pending_runtime_type text,
    ADD COLUMN IF NOT EXISTS pending_runtime_model text,
    ADD COLUMN IF NOT EXISTS pending_runtime_reasoning_effort text;

ALTER TABLE agent_registrations
    DROP CONSTRAINT IF EXISTS agent_registrations_pending_runtime_switch_check;

ALTER TABLE agent_registrations
    ADD CONSTRAINT agent_registrations_pending_runtime_switch_check CHECK (
        (
            pending_runtime_type IS NULL
            AND pending_runtime_model IS NULL
            AND pending_runtime_reasoning_effort IS NULL
        )
        OR (
            pending_runtime_type = ANY (ARRAY['codex', 'claude', 'pi', 'antigravity', 'gemini', 'cursor', 'opencode', 'hermes'])
            AND pending_runtime_model IS NOT NULL
            AND length(pending_runtime_model) >= 1
            AND length(pending_runtime_model) <= 120
            AND (
                pending_runtime_reasoning_effort IS NULL
                OR (
                    pending_runtime_reasoning_effort = btrim(pending_runtime_reasoning_effort)
                    AND length(pending_runtime_reasoning_effort) >= 1
                    AND length(pending_runtime_reasoning_effort) <= 20
                )
            )
        )
    );

CREATE INDEX IF NOT EXISTS agent_registrations_pending_runtime_switch_idx
    ON agent_registrations (tenant_id, actor_id)
    WHERE status = 'active' AND pending_runtime_type IS NOT NULL;

-- +goose Down
DROP INDEX IF EXISTS agent_registrations_pending_runtime_switch_idx;

ALTER TABLE agent_registrations
    DROP CONSTRAINT IF EXISTS agent_registrations_pending_runtime_switch_check,
    DROP COLUMN IF EXISTS pending_runtime_reasoning_effort,
    DROP COLUMN IF EXISTS pending_runtime_model,
    DROP COLUMN IF EXISTS pending_runtime_type;
