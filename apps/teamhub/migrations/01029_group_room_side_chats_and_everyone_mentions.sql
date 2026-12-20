-- +goose Up
-- Group Room parallel Side Chats (Threads) and structured @everyone mention
-- metadata on conversation Messages.
--
-- 1. Allows standard Side Chats to attach to any top-level non-channel Room
--    (both 1:1 Direct Rooms and multi-member Group Rooms) while continuing to
--    reject nested Side Chats, reply Threads, and external Channel Rooms.
-- 2. Adds messages.mention_everyone so clients render broadcast mentions from
--    authoritative server metadata without brittle client-side heuristics.

ALTER TABLE public.messages
    ADD COLUMN IF NOT EXISTS mention_everyone boolean NOT NULL DEFAULT false;

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.enforce_side_chat_parent_direct_room() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    IF NEW.side_chat_of_room_id IS NOT NULL THEN
        IF NEW.owner_human_actor_id IS NOT NULL AND NOT EXISTS (
            SELECT 1
            FROM public.actors owner_actor
            WHERE owner_actor.id = NEW.owner_human_actor_id
              AND owner_actor.tenant_id = NEW.tenant_id
              AND owner_actor.kind = 'human'
        ) THEN
            RAISE EXCEPTION 'owner_human_actor_id must reference a human actor in the same tenant';
        END IF;

        IF NEW.side_chat_kind = 'btw' THEN
            IF NOT EXISTS (
                SELECT 1
                FROM public.rooms parent
                WHERE parent.id = NEW.side_chat_of_room_id
                  AND parent.tenant_id = NEW.tenant_id
                  AND parent.parent_room_id IS NULL
                  AND parent.side_chat_of_room_id IS NULL
            ) THEN
                RAISE EXCEPTION 'btw side_chat_of_room_id must reference a top-level room in the same tenant';
            END IF;
        ELSE
            IF NOT EXISTS (
                SELECT 1
                FROM public.rooms parent
                WHERE parent.id = NEW.side_chat_of_room_id
                  AND parent.tenant_id = NEW.tenant_id
                  AND parent.parent_room_id IS NULL
                  AND parent.side_chat_of_room_id IS NULL
                  AND parent.channel_kind IS NULL
            ) THEN
                RAISE EXCEPTION 'side_chat_of_room_id must reference a top-level direct or group room in the same tenant';
            END IF;
        END IF;
    END IF;
    RETURN NEW;
END;
$$;
-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.enforce_side_chat_parent_direct_room() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    IF NEW.side_chat_of_room_id IS NOT NULL THEN
        IF NEW.owner_human_actor_id IS NOT NULL AND NOT EXISTS (
            SELECT 1
            FROM public.actors owner_actor
            WHERE owner_actor.id = NEW.owner_human_actor_id
              AND owner_actor.tenant_id = NEW.tenant_id
              AND owner_actor.kind = 'human'
        ) THEN
            RAISE EXCEPTION 'owner_human_actor_id must reference a human actor in the same tenant';
        END IF;

        IF NEW.side_chat_kind = 'btw' THEN
            IF NOT EXISTS (
                SELECT 1
                FROM public.rooms parent
                WHERE parent.id = NEW.side_chat_of_room_id
                  AND parent.tenant_id = NEW.tenant_id
                  AND parent.parent_room_id IS NULL
                  AND parent.side_chat_of_room_id IS NULL
            ) THEN
                RAISE EXCEPTION 'btw side_chat_of_room_id must reference a top-level room in the same tenant';
            END IF;
        ELSE
            IF NOT EXISTS (
                SELECT 1
                FROM public.rooms parent
                WHERE parent.id = NEW.side_chat_of_room_id
                  AND parent.tenant_id = NEW.tenant_id
                  AND parent.direct_human_actor_id IS NOT NULL
                  AND parent.direct_agent_actor_id IS NOT NULL
                  AND parent.parent_room_id IS NULL
                  AND parent.side_chat_of_room_id IS NULL
            ) THEN
                RAISE EXCEPTION 'side_chat_of_room_id must reference a direct room in the same tenant';
            END IF;
        END IF;
    END IF;
    RETURN NEW;
END;
$$;
-- +goose StatementEnd

ALTER TABLE public.messages
    DROP COLUMN IF EXISTS mention_everyone;
