-- +goose Up
-- Restore paired phone session revocation reasons ('phone_removed',
-- 'phone_rotated') that migration 00990 omitted when expanding
-- auth_sessions_revocation_reason_check for enterprise session revocations.
ALTER TABLE public.auth_sessions
    DROP CONSTRAINT IF EXISTS auth_sessions_revocation_reason_check;

ALTER TABLE public.auth_sessions
    ADD CONSTRAINT auth_sessions_revocation_reason_check CHECK (
        (revoked_at IS NULL AND revoked_reason IS NULL)
        OR (
            revoked_at IS NOT NULL
            AND revoked_reason = ANY (ARRAY[
                'logout'::text,
                'password_reset'::text,
                'phone_removed'::text,
                'phone_rotated'::text,
                'admin_revoked'::text,
                'offboarded'::text,
                'seat_reclaimed'::text,
                'sso_logout'::text
            ])
        )
    );

-- +goose Down
UPDATE public.auth_sessions
SET revoked_reason = 'logout'
WHERE revoked_reason IN ('phone_removed', 'phone_rotated');

ALTER TABLE public.auth_sessions
    DROP CONSTRAINT IF EXISTS auth_sessions_revocation_reason_check;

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
