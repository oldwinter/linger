-- +goose Up
-- Extend messages_room_notice_shape to allow inline timeline dividers for
-- context compaction (context_compacted) and Runtime/model switches
-- (runtime_switched).
ALTER TABLE messages DROP CONSTRAINT messages_room_notice_shape;
ALTER TABLE messages ADD CONSTRAINT messages_room_notice_shape CHECK (
    ((message_kind = 'room_notice'::text) = (notice IS NOT NULL))
    AND ((notice IS NULL) OR ((notice ->> 'type'::text) = ANY (ARRAY[
        'agent_created'::text,
        'member_added'::text,
        'agent_profile_changed'::text,
        'web_site_access'::text,
        'web_search_tip'::text,
        'web_local_search_updated'::text,
        'context_compacted'::text,
        'runtime_switched'::text
    ])))
);

-- +goose Down
DELETE FROM messages
WHERE message_kind = 'room_notice'
  AND notice ->> 'type' IN ('context_compacted', 'runtime_switched');

ALTER TABLE messages DROP CONSTRAINT messages_room_notice_shape;
ALTER TABLE messages ADD CONSTRAINT messages_room_notice_shape CHECK (
    ((message_kind = 'room_notice'::text) = (notice IS NOT NULL))
    AND ((notice IS NULL) OR ((notice ->> 'type'::text) = ANY (ARRAY[
        'agent_created'::text,
        'member_added'::text,
        'agent_profile_changed'::text,
        'web_site_access'::text,
        'web_search_tip'::text,
        'web_local_search_updated'::text
    ])))
);
