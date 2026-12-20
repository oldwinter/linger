-- +goose Up
-- Personal Pulse locale tracking and editorial synthesis caching:
-- 1. Track generation locale on personal_ideas so switching UI language
--    (e.g., en -> zh-CN) automatically refreshes fresh auto-distilled sparks
--    instead of locking stale English records behind source_key.
-- 2. Track last_distilled_locale, last_moments_locale, and cached
--    moments_synthesis_json on personal_pulse_state so Moments editorial
--    synthesis self-heals on language switch or explicit refresh.

ALTER TABLE public.personal_ideas
    ADD COLUMN locale text NOT NULL DEFAULT '';

ALTER TABLE public.personal_ideas
    ADD CONSTRAINT personal_ideas_locale_len_check
        CHECK (char_length(locale) <= 32);

ALTER TABLE public.personal_pulse_state
    ADD COLUMN last_distilled_locale text NOT NULL DEFAULT '',
    ADD COLUMN last_moments_locale text NOT NULL DEFAULT '',
    ADD COLUMN moments_synthesis_json jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE public.personal_pulse_state
    ADD CONSTRAINT personal_pulse_state_locale_len_check
        CHECK (
            char_length(last_distilled_locale) <= 32
            AND char_length(last_moments_locale) <= 32
        ),
    ADD CONSTRAINT personal_pulse_state_moments_synthesis_json_check
        CHECK (
            jsonb_typeof(moments_synthesis_json) = 'object'
            AND octet_length(moments_synthesis_json::text) <= 16384
        );

-- +goose Down
ALTER TABLE public.personal_pulse_state
    DROP CONSTRAINT IF EXISTS personal_pulse_state_moments_synthesis_json_check,
    DROP CONSTRAINT IF EXISTS personal_pulse_state_locale_len_check,
    DROP COLUMN IF EXISTS moments_synthesis_json,
    DROP COLUMN IF EXISTS last_moments_locale,
    DROP COLUMN IF EXISTS last_distilled_locale;

ALTER TABLE public.personal_ideas
    DROP CONSTRAINT IF EXISTS personal_ideas_locale_len_check,
    DROP COLUMN IF EXISTS locale;
