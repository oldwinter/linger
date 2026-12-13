-- +goose Up
-- On-premises Team Edition (Enterprise) shared inference pool schema:
-- inference nodes, role/account quotas, scoped API tokens, and daily usage metrics.

CREATE TABLE public.enterprise_inference_nodes (
    id text PRIMARY KEY,
    org_id text NOT NULL REFERENCES public.enterprise_organizations(id) ON DELETE CASCADE,
    tenant_id text NOT NULL,
    name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
    endpoint_url text NOT NULL CHECK (char_length(btrim(endpoint_url)) BETWEEN 1 AND 2048),
    provider_kind text NOT NULL CHECK (provider_kind IN ('vllm', 'sglang', 'ollama', 'omlx', 'openai_compatible', 'custom')),
    api_key_encrypted text NOT NULL DEFAULT '',
    models text[] NOT NULL DEFAULT ARRAY[]::text[],
    weight integer NOT NULL DEFAULT 100 CHECK (weight BETWEEN 1 AND 1000),
    max_concurrency integer NOT NULL DEFAULT 16 CHECK (max_concurrency BETWEEN 1 AND 4096),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'draining', 'disabled', 'unhealthy')),
    health_status text NOT NULL DEFAULT 'unknown' CHECK (health_status IN ('unknown', 'healthy', 'degraded', 'unhealthy')),
    last_health_check_at timestamp with time zone NULL,
    last_latency_ms integer NULL CHECK (last_latency_ms IS NULL OR last_latency_ms >= 0),
    last_error text NOT NULL DEFAULT '' CHECK (char_length(last_error) <= 1000),
    hardware_info_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(hardware_info_json) = 'object'),
    created_by_account_id text NULL REFERENCES public.accounts(id) ON DELETE SET NULL,
    created_at timestamp with time zone NOT NULL DEFAULT now(),
    updated_at timestamp with time zone NOT NULL DEFAULT now(),
    UNIQUE (org_id, name)
);

CREATE INDEX enterprise_inference_nodes_org_status_idx
    ON public.enterprise_inference_nodes (org_id, status, health_status, weight DESC, id);

CREATE INDEX enterprise_inference_nodes_tenant_status_idx
    ON public.enterprise_inference_nodes (tenant_id, status);

CREATE TABLE public.enterprise_inference_quotas (
    id text PRIMARY KEY,
    org_id text NOT NULL REFERENCES public.enterprise_organizations(id) ON DELETE CASCADE,
    tenant_id text NOT NULL,
    scope_type text NOT NULL CHECK (scope_type IN ('org', 'role', 'account')),
    scope_id text NOT NULL CHECK (char_length(btrim(scope_id)) BETWEEN 1 AND 128),
    daily_token_limit bigint NOT NULL DEFAULT 0 CHECK (daily_token_limit >= 0),
    monthly_token_limit bigint NOT NULL DEFAULT 0 CHECK (monthly_token_limit >= 0),
    daily_request_limit integer NOT NULL DEFAULT 0 CHECK (daily_request_limit >= 0),
    max_concurrent_requests integer NOT NULL DEFAULT 4 CHECK (max_concurrent_requests BETWEEN 1 AND 1024),
    allowed_models text[] NOT NULL DEFAULT ARRAY[]::text[],
    enabled boolean NOT NULL DEFAULT true,
    updated_by_account_id text NULL REFERENCES public.accounts(id) ON DELETE SET NULL,
    created_at timestamp with time zone NOT NULL DEFAULT now(),
    updated_at timestamp with time zone NOT NULL DEFAULT now(),
    UNIQUE (org_id, scope_type, scope_id)
);

CREATE INDEX enterprise_inference_quotas_org_enabled_idx
    ON public.enterprise_inference_quotas (org_id, enabled, scope_type);

CREATE TABLE public.enterprise_inference_tokens (
    id text PRIMARY KEY,
    org_id text NOT NULL REFERENCES public.enterprise_organizations(id) ON DELETE CASCADE,
    tenant_id text NOT NULL,
    account_id text NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
    label text NOT NULL CHECK (char_length(btrim(label)) BETWEEN 1 AND 120),
    token_prefix text NOT NULL CHECK (char_length(token_prefix) BETWEEN 4 AND 32),
    token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
    allowed_models text[] NOT NULL DEFAULT ARRAY[]::text[],
    expires_at timestamp with time zone NULL,
    last_used_at timestamp with time zone NULL,
    revoked_at timestamp with time zone NULL,
    revoked_by_account_id text NULL REFERENCES public.accounts(id) ON DELETE SET NULL,
    revoked_reason text NULL,
    created_by_account_id text NOT NULL REFERENCES public.accounts(id),
    created_at timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT enterprise_inference_tokens_revocation_check CHECK (
        (revoked_at IS NULL AND revoked_reason IS NULL)
        OR (
            revoked_at IS NOT NULL
            AND revoked_reason IN (
                'user_revoked',
                'admin_revoked',
                'offboarded',
                'seat_reclaimed',
                'expired',
                'compromised'
            )
        )
    )
);

CREATE INDEX enterprise_inference_tokens_org_account_idx
    ON public.enterprise_inference_tokens (org_id, account_id, created_at DESC, id DESC);

CREATE INDEX enterprise_inference_tokens_org_active_idx
    ON public.enterprise_inference_tokens (org_id, account_id)
    WHERE revoked_at IS NULL;

CREATE TABLE public.enterprise_inference_usage_daily (
    org_id text NOT NULL REFERENCES public.enterprise_organizations(id) ON DELETE CASCADE,
    tenant_id text NOT NULL,
    usage_date date NOT NULL,
    account_id text NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
    node_id text NOT NULL DEFAULT '',
    model text NOT NULL CHECK (char_length(btrim(model)) BETWEEN 1 AND 256),
    request_count bigint NOT NULL DEFAULT 0 CHECK (request_count >= 0),
    error_count bigint NOT NULL DEFAULT 0 CHECK (error_count >= 0),
    prompt_tokens bigint NOT NULL DEFAULT 0 CHECK (prompt_tokens >= 0),
    completion_tokens bigint NOT NULL DEFAULT 0 CHECK (completion_tokens >= 0),
    total_tokens bigint NOT NULL DEFAULT 0 CHECK (total_tokens >= 0),
    total_latency_ms bigint NOT NULL DEFAULT 0 CHECK (total_latency_ms >= 0),
    updated_at timestamp with time zone NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, usage_date, account_id, node_id, model)
);

CREATE INDEX enterprise_inference_usage_daily_org_date_idx
    ON public.enterprise_inference_usage_daily (org_id, usage_date DESC);

CREATE INDEX enterprise_inference_usage_daily_org_account_date_idx
    ON public.enterprise_inference_usage_daily (org_id, account_id, usage_date DESC);

-- +goose Down
DROP TABLE IF EXISTS public.enterprise_inference_usage_daily;
DROP TABLE IF EXISTS public.enterprise_inference_tokens;
DROP TABLE IF EXISTS public.enterprise_inference_quotas;
DROP TABLE IF EXISTS public.enterprise_inference_nodes;
