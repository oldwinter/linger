-- +goose Up
-- On-premises Team Edition (Enterprise) core schema:
-- organizations, RBAC memberships, invitations, SSO/OIDC providers and states,
-- offline Ed25519 licenses and monotonic clock state, security policy locks,
-- tamper-evident append-only audit log, and expanded auth_sessions revocation reasons.

ALTER TABLE public.auth_sessions
    DROP CONSTRAINT auth_sessions_revocation_reason_check;

ALTER TABLE public.auth_sessions
    ADD CONSTRAINT auth_sessions_revocation_reason_check CHECK (
        (revoked_at IS NULL AND revoked_reason IS NULL)
        OR (
            revoked_at IS NOT NULL
            AND revoked_reason = ANY (ARRAY[
                'logout'::text,
                'password_reset'::text,
                'admin_revoked'::text,
                'offboarded'::text,
                'seat_reclaimed'::text,
                'sso_logout'::text
            ])
        )
    );

CREATE TABLE public.enterprise_organizations (
    id text PRIMARY KEY,
    tenant_id text NOT NULL UNIQUE,
    slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9_-]{1,62}$'),
    display_name text NOT NULL CHECK (char_length(btrim(display_name)) BETWEEN 1 AND 120),
    deployment_fingerprint text NOT NULL DEFAULT '' CHECK (char_length(deployment_fingerprint) <= 128),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
    created_at timestamp with time zone NOT NULL DEFAULT now(),
    updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.enterprise_sso_providers (
    id text PRIMARY KEY,
    org_id text NOT NULL REFERENCES public.enterprise_organizations(id) ON DELETE CASCADE,
    tenant_id text NOT NULL,
    slug text NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9_-]{1,62}$'),
    display_name text NOT NULL CHECK (char_length(btrim(display_name)) BETWEEN 1 AND 120),
    protocol text NOT NULL CHECK (protocol IN ('oidc', 'saml', 'ldap')),
    enabled boolean NOT NULL DEFAULT false,
    issuer_url text NOT NULL DEFAULT '' CHECK (char_length(issuer_url) <= 2048),
    authorization_endpoint text NOT NULL DEFAULT '' CHECK (char_length(authorization_endpoint) <= 2048),
    token_endpoint text NOT NULL DEFAULT '' CHECK (char_length(token_endpoint) <= 2048),
    userinfo_endpoint text NOT NULL DEFAULT '' CHECK (char_length(userinfo_endpoint) <= 2048),
    jwks_uri text NOT NULL DEFAULT '' CHECK (char_length(jwks_uri) <= 2048),
    client_id text NOT NULL DEFAULT '' CHECK (char_length(client_id) <= 512),
    client_secret_encrypted text NOT NULL DEFAULT '',
    scopes text[] NOT NULL DEFAULT ARRAY['openid', 'profile', 'email']::text[],
    allowed_email_domains text[] NOT NULL DEFAULT ARRAY[]::text[],
    default_role text NOT NULL DEFAULT 'member' CHECK (default_role IN ('admin', 'security_admin', 'auditor', 'member')),
    role_claim_name text NOT NULL DEFAULT 'groups' CHECK (char_length(role_claim_name) <= 128),
    role_mapping_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(role_mapping_json) = 'object'),
    jit_provisioning_enabled boolean NOT NULL DEFAULT true,
    enforce_sso_only boolean NOT NULL DEFAULT false,
    extra_config_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(extra_config_json) = 'object'),
    created_by_account_id text NULL REFERENCES public.accounts(id) ON DELETE SET NULL,
    created_at timestamp with time zone NOT NULL DEFAULT now(),
    updated_at timestamp with time zone NOT NULL DEFAULT now(),
    UNIQUE (org_id, slug)
);

CREATE INDEX enterprise_sso_providers_org_enabled_idx
    ON public.enterprise_sso_providers (org_id, enabled, slug);

CREATE TABLE public.enterprise_oidc_states (
    state_hash bytea PRIMARY KEY CHECK (octet_length(state_hash) = 32),
    org_id text NOT NULL REFERENCES public.enterprise_organizations(id) ON DELETE CASCADE,
    provider_id text NOT NULL REFERENCES public.enterprise_sso_providers(id) ON DELETE CASCADE,
    nonce text NOT NULL CHECK (char_length(nonce) BETWEEN 16 AND 256),
    pkce_verifier_encrypted text NOT NULL CHECK (char_length(pkce_verifier_encrypted) >= 1),
    redirect_uri text NOT NULL CHECK (char_length(redirect_uri) BETWEEN 1 AND 2048),
    post_login_path text NOT NULL DEFAULT '/' CHECK (char_length(post_login_path) <= 1024),
    client_ip text NOT NULL DEFAULT '' CHECK (char_length(client_ip) <= 128),
    expires_at timestamp with time zone NOT NULL,
    consumed_at timestamp with time zone NULL,
    created_at timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT enterprise_oidc_states_expiry_check CHECK (expires_at > created_at)
);

CREATE INDEX enterprise_oidc_states_expires_idx
    ON public.enterprise_oidc_states (expires_at);

CREATE INDEX enterprise_oidc_states_provider_created_idx
    ON public.enterprise_oidc_states (provider_id, created_at DESC);

CREATE TABLE public.enterprise_memberships (
    id text PRIMARY KEY,
    org_id text NOT NULL REFERENCES public.enterprise_organizations(id) ON DELETE CASCADE,
    tenant_id text NOT NULL,
    account_id text NOT NULL REFERENCES public.accounts(id) ON DELETE CASCADE,
    actor_id text NULL,
    role text NOT NULL CHECK (role IN ('owner', 'admin', 'security_admin', 'auditor', 'member')),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'invited', 'suspended', 'offboarded')),
    seat_occupied boolean NOT NULL DEFAULT true,
    sso_provider_id text NULL REFERENCES public.enterprise_sso_providers(id) ON DELETE SET NULL,
    sso_subject text NULL CHECK (sso_subject IS NULL OR char_length(btrim(sso_subject)) BETWEEN 1 AND 256),
    department text NOT NULL DEFAULT '' CHECK (char_length(department) <= 120),
    invited_by_account_id text NULL REFERENCES public.accounts(id) ON DELETE SET NULL,
    joined_at timestamp with time zone NULL,
    offboarded_at timestamp with time zone NULL,
    offboarded_by_account_id text NULL REFERENCES public.accounts(id) ON DELETE SET NULL,
    offboard_reason text NOT NULL DEFAULT '' CHECK (char_length(offboard_reason) <= 500),
    created_at timestamp with time zone NOT NULL DEFAULT now(),
    updated_at timestamp with time zone NOT NULL DEFAULT now(),
    UNIQUE (org_id, account_id),
    CONSTRAINT enterprise_memberships_actor_fk
        FOREIGN KEY (actor_id, tenant_id) REFERENCES public.actors(id, tenant_id) ON DELETE SET NULL (actor_id),
    CONSTRAINT enterprise_memberships_offboard_shape
        CHECK ((status = 'offboarded') = (offboarded_at IS NOT NULL)),
    CONSTRAINT enterprise_memberships_seat_offboard
        CHECK (status <> 'offboarded' OR seat_occupied = false)
);

CREATE INDEX enterprise_memberships_org_status_role_idx
    ON public.enterprise_memberships (org_id, status, role, created_at DESC);

CREATE INDEX enterprise_memberships_org_occupied_seats_idx
    ON public.enterprise_memberships (org_id, account_id)
    WHERE seat_occupied = true;

CREATE INDEX enterprise_memberships_tenant_account_idx
    ON public.enterprise_memberships (tenant_id, account_id);

CREATE UNIQUE INDEX enterprise_memberships_org_sso_subject_unique_idx
    ON public.enterprise_memberships (org_id, sso_provider_id, sso_subject)
    WHERE sso_provider_id IS NOT NULL AND sso_subject IS NOT NULL;

CREATE TABLE public.enterprise_member_invitations (
    id text PRIMARY KEY,
    org_id text NOT NULL REFERENCES public.enterprise_organizations(id) ON DELETE CASCADE,
    tenant_id text NOT NULL,
    email text NOT NULL CHECK (char_length(btrim(email)) BETWEEN 3 AND 320),
    role text NOT NULL CHECK (role IN ('owner', 'admin', 'security_admin', 'auditor', 'member')),
    token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
    status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'accepted', 'revoked', 'expired')),
    invited_by_account_id text NOT NULL REFERENCES public.accounts(id),
    accepted_by_account_id text NULL REFERENCES public.accounts(id) ON DELETE SET NULL,
    expires_at timestamp with time zone NOT NULL,
    accepted_at timestamp with time zone NULL,
    revoked_at timestamp with time zone NULL,
    created_at timestamp with time zone NOT NULL DEFAULT now(),
    CONSTRAINT enterprise_member_invitations_expiry_check CHECK (expires_at > created_at),
    CONSTRAINT enterprise_member_invitations_accepted_shape CHECK ((status = 'accepted') = (accepted_at IS NOT NULL)),
    CONSTRAINT enterprise_member_invitations_revoked_shape CHECK ((status = 'revoked') = (revoked_at IS NOT NULL))
);

CREATE UNIQUE INDEX enterprise_member_invitations_pending_email_unique_idx
    ON public.enterprise_member_invitations (org_id, lower(email))
    WHERE status = 'pending';

CREATE INDEX enterprise_member_invitations_org_status_idx
    ON public.enterprise_member_invitations (org_id, status, created_at DESC);

CREATE TABLE public.enterprise_licenses (
    id text PRIMARY KEY,
    org_id text NOT NULL REFERENCES public.enterprise_organizations(id) ON DELETE CASCADE,
    license_id text NOT NULL UNIQUE CHECK (char_length(btrim(license_id)) BETWEEN 1 AND 128),
    envelope_version text NOT NULL CHECK (envelope_version = 'lingerx.license/v1'),
    key_id text NOT NULL CHECK (char_length(btrim(key_id)) BETWEEN 1 AND 128),
    customer_name text NOT NULL CHECK (char_length(btrim(customer_name)) BETWEEN 1 AND 200),
    customer_org_id text NOT NULL CHECK (char_length(btrim(customer_org_id)) BETWEEN 1 AND 128),
    edition text NOT NULL CHECK (edition IN ('community', 'team', 'enterprise', 'airgap_enterprise')),
    seat_cap integer NOT NULL CHECK (seat_cap >= 1),
    max_inference_nodes integer NOT NULL DEFAULT 0 CHECK (max_inference_nodes >= 0),
    issued_at timestamp with time zone NOT NULL,
    not_before timestamp with time zone NOT NULL,
    expires_at timestamp with time zone NOT NULL,
    grace_period_days integer NOT NULL DEFAULT 14 CHECK (grace_period_days BETWEEN 0 AND 365),
    modules_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(modules_json) = 'object'),
    deployment_fingerprint text NOT NULL DEFAULT '' CHECK (char_length(deployment_fingerprint) <= 128),
    envelope_json jsonb NOT NULL CHECK (jsonb_typeof(envelope_json) = 'object'),
    payload_sha256 text NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
    installed_by_account_id text NULL REFERENCES public.accounts(id) ON DELETE SET NULL,
    installed_at timestamp with time zone NOT NULL DEFAULT now(),
    revoked_at timestamp with time zone NULL,
    CONSTRAINT enterprise_licenses_time_window_check CHECK (expires_at > not_before)
);

CREATE INDEX enterprise_licenses_org_installed_idx
    ON public.enterprise_licenses (org_id, installed_at DESC, id DESC);

CREATE TABLE public.enterprise_license_state (
    org_id text PRIMARY KEY REFERENCES public.enterprise_organizations(id) ON DELETE CASCADE,
    active_license_id text NULL REFERENCES public.enterprise_licenses(id) ON DELETE SET NULL,
    status text NOT NULL DEFAULT 'unlicensed' CHECK (status IN ('unlicensed', 'active', 'grace', 'expired_readonly')),
    effective_edition text NOT NULL DEFAULT 'community' CHECK (effective_edition IN ('community', 'team', 'enterprise', 'airgap_enterprise')),
    effective_seat_cap integer NOT NULL DEFAULT 5 CHECK (effective_seat_cap >= 1),
    effective_max_inference_nodes integer NOT NULL DEFAULT 0 CHECK (effective_max_inference_nodes >= 0),
    effective_modules_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(effective_modules_json) = 'object'),
    high_water_mark_at timestamp with time zone NOT NULL DEFAULT now(),
    clock_rollback_detected_at timestamp with time zone NULL,
    clock_rollback_seconds bigint NOT NULL DEFAULT 0 CHECK (clock_rollback_seconds >= 0),
    last_evaluated_at timestamp with time zone NOT NULL DEFAULT now(),
    updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.enterprise_security_policies (
    org_id text PRIMARY KEY REFERENCES public.enterprise_organizations(id) ON DELETE CASCADE,
    tenant_id text NOT NULL UNIQUE,
    policy_version bigint NOT NULL DEFAULT 1 CHECK (policy_version >= 1),
    airgap_zero_egress boolean NOT NULL DEFAULT false,
    block_public_cloud_models boolean NOT NULL DEFAULT false,
    allowed_model_providers text[] NOT NULL DEFAULT ARRAY[]::text[],
    allowed_egress_cidrs text[] NOT NULL DEFAULT ARRAY[]::text[],
    allow_external_mcp boolean NOT NULL DEFAULT true,
    allowed_mcp_servers text[] NOT NULL DEFAULT ARRAY[]::text[],
    allow_web_search boolean NOT NULL DEFAULT true,
    allow_mobile_relay boolean NOT NULL DEFAULT true,
    allow_skill_external_install boolean NOT NULL DEFAULT true,
    require_sso_login boolean NOT NULL DEFAULT false,
    max_session_ttl_hours integer NOT NULL DEFAULT 720 CHECK (max_session_ttl_hours BETWEEN 1 AND 8760),
    audit_retention_days integer NOT NULL DEFAULT 365 CHECK (audit_retention_days BETWEEN 30 AND 3650),
    dlp_redact_secrets boolean NOT NULL DEFAULT true,
    custom_rules_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(custom_rules_json) = 'object'),
    locked_fields text[] NOT NULL DEFAULT ARRAY[]::text[],
    updated_by_account_id text NULL REFERENCES public.accounts(id) ON DELETE SET NULL,
    created_at timestamp with time zone NOT NULL DEFAULT now(),
    updated_at timestamp with time zone NOT NULL DEFAULT now()
);

CREATE TABLE public.enterprise_audit_events (
    id text PRIMARY KEY,
    org_id text NOT NULL REFERENCES public.enterprise_organizations(id) ON DELETE RESTRICT,
    tenant_id text NOT NULL,
    chain_seq bigint NOT NULL CHECK (chain_seq >= 1),
    occurred_at timestamp with time zone NOT NULL DEFAULT clock_timestamp(),
    category text NOT NULL CHECK (category IN ('auth', 'rbac', 'license', 'policy', 'inference', 'audit', 'session', 'system')),
    action text NOT NULL CHECK (char_length(btrim(action)) BETWEEN 1 AND 128),
    outcome text NOT NULL CHECK (outcome IN ('success', 'denied', 'failure', 'warning')),
    severity text NOT NULL DEFAULT 'info' CHECK (severity IN ('info', 'warning', 'high', 'critical')),
    actor_account_id text NULL,
    actor_actor_id text NULL,
    actor_email text NOT NULL DEFAULT '' CHECK (char_length(actor_email) <= 320),
    actor_role text NOT NULL DEFAULT '' CHECK (char_length(actor_role) <= 64),
    target_type text NOT NULL DEFAULT '' CHECK (char_length(target_type) <= 64),
    target_id text NOT NULL DEFAULT '' CHECK (char_length(target_id) <= 128),
    request_id text NOT NULL DEFAULT '' CHECK (char_length(request_id) <= 128),
    client_ip text NOT NULL DEFAULT '' CHECK (char_length(client_ip) <= 128),
    user_agent text NOT NULL DEFAULT '' CHECK (char_length(user_agent) <= 512),
    metadata_json jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata_json) = 'object'),
    prev_hash text NOT NULL CHECK (prev_hash ~ '^[0-9a-f]{64}$'),
    event_hash text NOT NULL CHECK (event_hash ~ '^[0-9a-f]{64}$'),
    UNIQUE (org_id, chain_seq)
);

CREATE INDEX enterprise_audit_events_org_occurred_idx
    ON public.enterprise_audit_events (org_id, occurred_at DESC, chain_seq DESC);

CREATE INDEX enterprise_audit_events_org_category_idx
    ON public.enterprise_audit_events (org_id, category, occurred_at DESC, chain_seq DESC);

CREATE INDEX enterprise_audit_events_org_actor_idx
    ON public.enterprise_audit_events (org_id, actor_account_id, occurred_at DESC, chain_seq DESC);

CREATE INDEX enterprise_audit_events_org_action_idx
    ON public.enterprise_audit_events (org_id, action, occurred_at DESC, chain_seq DESC);

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.prevent_enterprise_audit_event_mutation()
    RETURNS trigger
    LANGUAGE plpgsql
AS $$
BEGIN
    RAISE EXCEPTION 'enterprise_audit_events is append-only';
END;
$$;
-- +goose StatementEnd

CREATE TRIGGER enterprise_audit_events_append_only
    BEFORE UPDATE OR DELETE ON public.enterprise_audit_events
    FOR EACH ROW
    EXECUTE FUNCTION public.prevent_enterprise_audit_event_mutation();

-- +goose Down
DROP TRIGGER IF EXISTS enterprise_audit_events_append_only ON public.enterprise_audit_events;
DROP FUNCTION IF EXISTS public.prevent_enterprise_audit_event_mutation();
DROP TABLE IF EXISTS public.enterprise_audit_events;
DROP TABLE IF EXISTS public.enterprise_security_policies;
DROP TABLE IF EXISTS public.enterprise_license_state;
DROP TABLE IF EXISTS public.enterprise_licenses;
DROP TABLE IF EXISTS public.enterprise_member_invitations;
DROP TABLE IF EXISTS public.enterprise_memberships;
DROP TABLE IF EXISTS public.enterprise_oidc_states;
DROP TABLE IF EXISTS public.enterprise_sso_providers;
DROP TABLE IF EXISTS public.enterprise_organizations;

UPDATE public.auth_sessions
SET revoked_reason = 'logout'
WHERE revoked_reason IN ('admin_revoked', 'offboarded', 'seat_reclaimed', 'sso_logout');

ALTER TABLE public.auth_sessions
    DROP CONSTRAINT IF EXISTS auth_sessions_revocation_reason_check;

ALTER TABLE public.auth_sessions
    ADD CONSTRAINT auth_sessions_revocation_reason_check CHECK (
        (revoked_at IS NULL AND revoked_reason IS NULL)
        OR (revoked_at IS NOT NULL AND revoked_reason = ANY (ARRAY['logout'::text, 'password_reset'::text]))
    );
