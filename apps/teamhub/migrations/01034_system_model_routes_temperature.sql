-- +goose Up
-- Persist an optional per-workload sampling temperature override (0.0..2.0) on
-- system_model_routes. NULL means "follow the selected model family's
-- recommended background temperature".
--
-- Intentionally leaves system_model_routes_custom_fields_check untouched so
-- rolling / mixed-version deployments where an older TeamHub switches a row
-- back to mode='follow_another_me' without clearing runtime_temperature never
-- hit a CHECK violation; readers ignore runtime_temperature when mode != 'custom'.
ALTER TABLE public.system_model_routes
    ADD COLUMN IF NOT EXISTS runtime_temperature double precision;

ALTER TABLE public.system_model_routes
    DROP CONSTRAINT IF EXISTS system_model_routes_temperature_check;

ALTER TABLE public.system_model_routes
    ADD CONSTRAINT system_model_routes_temperature_check CHECK (
        runtime_temperature IS NULL
        OR (runtime_temperature >= 0.0 AND runtime_temperature <= 2.0)
    );

-- +goose Down
-- +goose StatementBegin
DO $$ BEGIN RAISE EXCEPTION 'system model routes temperature migration is forward-only'; END $$;
-- +goose StatementEnd
