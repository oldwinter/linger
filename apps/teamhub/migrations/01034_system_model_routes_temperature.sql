-- +goose Up
-- Persist an optional per-workload sampling temperature override (0.0..2.0) on
-- system_model_routes. NULL means "follow the selected model family's
-- recommended background temperature".
ALTER TABLE public.system_model_routes
    ADD COLUMN IF NOT EXISTS runtime_temperature double precision;

ALTER TABLE public.system_model_routes
    DROP CONSTRAINT IF EXISTS system_model_routes_temperature_check;

ALTER TABLE public.system_model_routes
    ADD CONSTRAINT system_model_routes_temperature_check CHECK (
        runtime_temperature IS NULL
        OR (runtime_temperature >= 0.0 AND runtime_temperature <= 2.0)
    );

ALTER TABLE public.system_model_routes
    DROP CONSTRAINT IF EXISTS system_model_routes_custom_fields_check;

ALTER TABLE public.system_model_routes
    ADD CONSTRAINT system_model_routes_custom_fields_check CHECK (
        (
            mode = 'follow_another_me'::text
            AND computer_id IS NULL
            AND local_runtime_type IS NULL
            AND runtime_model IS NULL
            AND runtime_reasoning_effort IS NULL
            AND runtime_temperature IS NULL
        )
        OR (
            mode = 'custom'::text
            AND computer_id IS NOT NULL
            AND local_runtime_type IS NOT NULL
        )
    );

-- +goose Down
-- +goose StatementBegin
DO $$ BEGIN RAISE EXCEPTION 'system model routes temperature migration is forward-only'; END $$;
-- +goose StatementEnd
