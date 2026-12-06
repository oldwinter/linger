-- +goose Up
-- Empirical hot-path indexes verified via PostgreSQL 17 EXPLAIN (ANALYZE, BUFFERS)
-- for background cleanup and polling hot paths (agentcredential, proactive):
-- 1. deleteRevokedRunTokensBatch on agent_run_tokens (WHERE revoked_at IS NOT NULL
--    ORDER BY issued_at LIMIT 100): eliminates Seq Scan + Sort across live run tokens.
-- 2. deleteExpiredAccessCredentialsBatch on agent_access_credentials
--    (WHERE expires_at IS NOT NULL AND expires_at <= $1): eliminates Seq Scan +
--    correlated registration SubPlan loops.
-- 3. RevokeAgent on agent_access_credentials (WHERE agent_management_id = $1 AND ...):
--    eliminates Seq Scan across all credentials including unbound in-process tokens.
-- 4. ListTaskSubscriptionsForOwner on task_subscriptions
--    (WHERE tenant_id = $1 AND owner_actor_id = $2 ORDER BY status ASC, created_at DESC, id DESC):
--    eliminates Seq Scan + Sort when listing active or all subscriptions for an owner.

CREATE INDEX IF NOT EXISTS agent_run_tokens_revoked_issued_idx
    ON public.agent_run_tokens (issued_at, jti)
    WHERE revoked_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS agent_access_credentials_expires_idx
    ON public.agent_access_credentials (expires_at)
    WHERE expires_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS agent_access_credentials_mgmt_all_idx
    ON public.agent_access_credentials (agent_management_id);

CREATE INDEX IF NOT EXISTS task_subscriptions_owner_status_created_idx
    ON public.task_subscriptions (tenant_id, owner_actor_id, status, created_at DESC, id DESC);

-- +goose Down
DROP INDEX IF EXISTS public.task_subscriptions_owner_status_created_idx;
DROP INDEX IF EXISTS public.agent_access_credentials_mgmt_all_idx;
DROP INDEX IF EXISTS public.agent_access_credentials_expires_idx;
DROP INDEX IF EXISTS public.agent_run_tokens_revoked_issued_idx;
