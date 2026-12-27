-- +goose Up
-- +goose StatementBegin

-- Persists the exact committed room_seq floor for each Room (direct Room and
-- every live non-/btw child Thread) at the moment a membership row is inserted
-- into room_members, serialized under the rooms row locks in canonical id order.
-- Replaces wall-clock occurred_at < joined_at comparisons for Agent event stream
-- boundaries so concurrent transactions cannot leak absent-period messages or
-- drop post-rejoin messages due to transaction_timestamp() ordering.
CREATE TABLE IF NOT EXISTS public.room_membership_event_floors (
    membership_epoch_id text NOT NULL
        REFERENCES public.room_members(membership_epoch_id) ON DELETE CASCADE,
    room_id text NOT NULL
        REFERENCES public.rooms(id) ON DELETE CASCADE,
    floor_room_seq bigint NOT NULL CHECK (floor_room_seq >= 0),
    PRIMARY KEY (membership_epoch_id, room_id)
);

CREATE INDEX IF NOT EXISTS room_membership_event_floors_room_idx
    ON public.room_membership_event_floors (room_id, membership_epoch_id);

CREATE OR REPLACE FUNCTION public.lock_room_member_write_scope() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
    target_room_id text;
BEGIN
    IF TG_OP = 'DELETE' THEN
        target_room_id := OLD.room_id;
        PERFORM id FROM public.rooms WHERE id = target_room_id FOR NO KEY UPDATE;
    ELSE
        target_room_id := NEW.room_id;
        -- Lock the target Room and every live non-/btw child Thread in
        -- canonical id order (matching LockTenantDeliveryRooms and
        -- AllocateRoomSeq) before any membership floor snapshot runs.
        PERFORM id
          FROM public.rooms
         WHERE id = target_room_id
            OR (
              parent_room_id = target_room_id
              AND tenant_id = NEW.tenant_id
              AND deleted_at IS NULL
              AND side_chat_kind <> 'btw'
            )
         ORDER BY id
           FOR NO KEY UPDATE;
    END IF;
    PERFORM lock_document_event_scopes(ARRAY(
        SELECT binding.document_id FROM public.document_context_bindings binding
        WHERE binding.room_id = target_room_id AND binding.binding_kind = 'room'
    ));
    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;
    RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION public.record_room_membership_event_floors() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
BEGIN
    INSERT INTO public.room_membership_event_floors (
        membership_epoch_id,
        room_id,
        floor_room_seq
    )
    SELECT NEW.membership_epoch_id,
           target.id,
           coalesce((
             SELECT max(e.room_seq)
               FROM public.room_events e
              WHERE e.room_id = target.id
                AND e.tenant_id = target.tenant_id
           ), 0)::bigint
      FROM public.rooms target
     WHERE target.id = NEW.room_id
        OR (
          target.parent_room_id = NEW.room_id
          AND target.tenant_id = NEW.tenant_id
          AND target.deleted_at IS NULL
          AND target.side_chat_kind <> 'btw'
        )
    ON CONFLICT (membership_epoch_id, room_id) DO NOTHING;

    RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS room_members_record_event_floors ON public.room_members;
CREATE TRIGGER room_members_record_event_floors
    AFTER INSERT ON public.room_members
    FOR EACH ROW
    EXECUTE FUNCTION public.record_room_membership_event_floors();

-- One-time backfill for memberships that already existed prior to this
-- migration (direct Rooms and their live non-/btw child Threads).
INSERT INTO public.room_membership_event_floors (
    membership_epoch_id,
    room_id,
    floor_room_seq
)
SELECT membership.membership_epoch_id,
       membership.room_id,
       greatest(coalesce(
         (
           SELECT max(me.room_seq) - 1
             FROM public.room_events me
            WHERE me.room_id = membership.room_id
              AND me.tenant_id = membership.tenant_id
              AND me.event_type = 'room.member.added'
              AND me.resource_id = membership.actor_id
         ),
         (
           SELECT max(te.room_seq)
             FROM public.room_events te
            WHERE te.room_id = membership.room_id
              AND te.tenant_id = membership.tenant_id
              AND te.occurred_at < membership.joined_at
         ),
         0
       ), 0)::bigint
  FROM public.room_members membership
  JOIN public.rooms r
    ON r.id = membership.room_id
   AND r.tenant_id = membership.tenant_id
 WHERE r.deleted_at IS NULL
ON CONFLICT (membership_epoch_id, room_id) DO NOTHING;

INSERT INTO public.room_membership_event_floors (
    membership_epoch_id,
    room_id,
    floor_room_seq
)
SELECT membership.membership_epoch_id,
       child.id,
       coalesce((
         SELECT max(te.room_seq)
           FROM public.room_events te
          WHERE te.room_id = child.id
            AND te.tenant_id = child.tenant_id
            AND te.occurred_at < membership.joined_at
       ), 0)::bigint
  FROM public.room_members membership
  JOIN public.rooms child
    ON child.parent_room_id = membership.room_id
   AND child.tenant_id = membership.tenant_id
 WHERE child.deleted_at IS NULL
   AND child.side_chat_kind <> 'btw'
ON CONFLICT (membership_epoch_id, room_id) DO NOTHING;

-- +goose StatementEnd

-- +goose Down
-- +goose StatementBegin

DROP TRIGGER IF EXISTS room_members_record_event_floors ON public.room_members;
DROP FUNCTION IF EXISTS public.record_room_membership_event_floors();
DROP TABLE IF EXISTS public.room_membership_event_floors;

CREATE OR REPLACE FUNCTION public.lock_room_member_write_scope() RETURNS trigger
    LANGUAGE plpgsql
    AS $$
DECLARE
    target_room_id text;
BEGIN
    IF TG_OP = 'DELETE' THEN
        target_room_id := OLD.room_id;
    ELSE
        target_room_id := NEW.room_id;
    END IF;
    PERFORM id FROM public.rooms WHERE id = target_room_id FOR NO KEY UPDATE;
    PERFORM lock_document_event_scopes(ARRAY(
        SELECT binding.document_id FROM public.document_context_bindings binding
        WHERE binding.room_id = target_room_id AND binding.binding_kind = 'room'
    ));
    IF TG_OP = 'DELETE' THEN
        RETURN OLD;
    END IF;
    RETURN NEW;
END $$;

-- +goose StatementEnd
