-- +goose Up
-- Quick Ask ephemeral Side Chat state and per-Side-Chat reasoning effort override.
-- Ephemeral Side Chats keep the full Side Chat Meta Execution Context (workspace,
-- Local MCP Relay, Skills, memory, and permission review) while staying hidden
-- from normal Side Chat lists and mobile push alerts until promoted.

ALTER TABLE public.rooms
    ADD COLUMN quick_ask_ephemeral boolean NOT NULL DEFAULT false,
    ADD COLUMN reasoning_effort_override text;

ALTER TABLE public.rooms
    ADD CONSTRAINT rooms_quick_ask_ephemeral_side_chat_check
        CHECK (NOT quick_ask_ephemeral OR side_chat_of_room_id IS NOT NULL),
    ADD CONSTRAINT rooms_reasoning_effort_override_side_chat_check
        CHECK (reasoning_effort_override IS NULL OR side_chat_of_room_id IS NOT NULL),
    ADD CONSTRAINT rooms_reasoning_effort_override_token_check
        CHECK (
            reasoning_effort_override IS NULL
            OR (
                char_length(reasoning_effort_override) BETWEEN 1 AND 20
                AND reasoning_effort_override ~ '^[A-Za-z0-9][A-Za-z0-9_-]*$'
            )
        );

CREATE INDEX rooms_side_chat_ephemeral_idx
    ON public.rooms USING btree (tenant_id, side_chat_of_room_id, updated_at DESC, id DESC)
    WHERE (side_chat_of_room_id IS NOT NULL AND quick_ask_ephemeral AND deleted_at IS NULL);

-- +goose Down
DROP INDEX IF EXISTS public.rooms_side_chat_ephemeral_idx;

ALTER TABLE public.rooms
    DROP CONSTRAINT IF EXISTS rooms_reasoning_effort_override_token_check,
    DROP CONSTRAINT IF EXISTS rooms_reasoning_effort_override_side_chat_check,
    DROP CONSTRAINT IF EXISTS rooms_quick_ask_ephemeral_side_chat_check,
    DROP COLUMN IF EXISTS reasoning_effort_override,
    DROP COLUMN IF EXISTS quick_ask_ephemeral;
