-- +goose Up
-- One reviewer owns the checklist. Lock the parent before changing the review
-- so completion, rework creation and edits serialize with ordinary transitions.
CREATE TABLE public.work_item_acceptance (
    work_item_id text PRIMARY KEY,
    tenant_id text NOT NULL,
    reviewer_actor_id text NOT NULL,
    revision bigint NOT NULL CHECK (revision > 0),
    review jsonb NOT NULL CHECK (jsonb_typeof(review) = 'object'),
    FOREIGN KEY (work_item_id, tenant_id) REFERENCES public.work_items(id, tenant_id) ON DELETE CASCADE,
    FOREIGN KEY (reviewer_actor_id, tenant_id) REFERENCES public.actors(id, tenant_id)
);

-- +goose Down
DROP TABLE public.work_item_acceptance;
