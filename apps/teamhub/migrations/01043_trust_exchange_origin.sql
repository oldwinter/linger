-- +goose Up
-- Keep the original identifier even after room deletion. A missing room must
-- permanently fail authorization, never turn into an unscoped approval.
ALTER TABLE public.trust_a2a_exchanges ADD COLUMN IF NOT EXISTS origin_room_id text NOT NULL DEFAULT '';

-- +goose Down
-- Retain the binding so a later upgrade cannot revive unscoped disclosures.
SELECT 1;
