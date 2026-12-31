-- +goose Up
-- Security P1 (#3428 Slice 2 / Finding 2B): close memory_source and capture-linked
-- document isolation bypasses across finalized_meetings, subject_recordings,
-- meeting_summary_inputs, human_can_read_document, resolve_human_document_access_v2,
-- and resolve_human_documents_access_v2.
--
-- Keeps non-capture document semantics intact in resolve_human_document*_access_v2
-- so follow-up #3450 (01061) can cleanly layer general non-capture room-document
-- hardening without conflict.

CREATE INDEX IF NOT EXISTS idx_capture_sessions_transcript_document_id
    ON public.capture_sessions (transcript_document_id)
    WHERE transcript_document_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_capture_sessions_document_id
    ON public.capture_sessions (document_id)
    WHERE document_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_capture_sessions_source_audio_document_id
    ON public.capture_sessions (source_audio_document_id)
    WHERE source_audio_document_id IS NOT NULL;

-- 1. Harden memory_source.finalized_meetings: exclude globally hidden captures
-- (3D), deleting/deleted rooms and root ancestors (3C), and depth >= 2 orphan
-- grandchild threads (3C) while preserving exact column names, types, and order.
CREATE OR REPLACE VIEW memory_source.finalized_meetings AS
 SELECT capture.id,
    capture.tenant_id,
    capture.room_id,
    capture.created_at AS started_at,
    capture.updated_at,
    audio.document_id AS recording_document_id,
    audio.id AS recording_version_id,
    audio.filename AS recording_filename,
    transcript.document_id AS transcript_document_id,
    transcript.id AS transcript_version_id,
    transcript.sha256 AS transcript_sha256,
    transcript_document.created_at AS transcript_created_at,
    CASE
        WHEN capture.quick_notes_state = 'ready'::text THEN NULLIF(btrim(capture.quick_notes ->> 'title'::text), ''::text)
        ELSE NULL::text
    END AS title
   FROM public.capture_sessions capture
     JOIN public.rooms room
       ON room.id = capture.room_id
      AND room.tenant_id = capture.tenant_id
      AND room.deleted_at IS NULL
      AND room.deletion_started_at IS NULL
     JOIN public.rooms access_room
       ON access_room.id = COALESCE(room.parent_room_id, room.id)
      AND access_room.tenant_id = room.tenant_id
      AND access_room.parent_room_id IS NULL
      AND access_room.deleted_at IS NULL
      AND access_room.deletion_started_at IS NULL
     JOIN public.document_versions audio
       ON audio.id = capture.document_version_id
      AND audio.document_id = capture.document_id
      AND audio.tenant_id = capture.tenant_id
     JOIN public.documents audio_document
       ON audio_document.id = audio.document_id
      AND audio_document.status = 'active'::text
     JOIN public.document_versions transcript
       ON transcript.id = capture.transcript_document_version_id
      AND transcript.document_id = capture.transcript_document_id
      AND transcript.tenant_id = capture.tenant_id
     JOIN public.documents transcript_document
       ON transcript_document.id = transcript.document_id
      AND transcript_document.status = 'active'::text
  WHERE capture.status = 'finalized'::text
    AND capture.hidden_at IS NULL;

-- 2. Harden memory_source.subject_recordings: enforce PR #3451 canonical
-- capture visibility for the represented Human (3A starting-event rejoin floor,
-- 3B voluntary departure left_at IS NULL, 3C removed shared-room creator and
-- active depth-0 root ancestor, 3D hidden_at IS NULL, /btw & memory_excluded
-- confinement, and active enterprise membership) so neither departed/removed/
-- suspended Humans nor their AnotherMe agents ingest forbidden meetings.
CREATE OR REPLACE VIEW memory_source.subject_recordings AS
 SELECT subject.agent_management_id,
    capture.id AS capture_id,
    capture.tenant_id,
    capture.room_id,
    room.name AS room_name,
    version.document_id,
    version.id AS version_id,
    version.sha256,
    version.size_bytes,
    capture.created_at AS started_at,
    GREATEST(capture.updated_at, version.created_at) AS ready_at,
    document.created_at AS source_date_at,
    (capture.transcript_end_offset_ms - capture.transcript_start_offset_ms) AS duration_ms,
    creator.id AS creator_id,
    creator.display_name AS creator_name,
    (EXISTS ( SELECT 1
           FROM public.room_members agent_member
          WHERE agent_member.tenant_id = capture.tenant_id
            AND agent_member.room_id = access_room.id
            AND agent_member.actor_id = subject.agent_actor_id
            AND NOT EXISTS (
                SELECT 1
                FROM public.room_member_states agent_departed
                WHERE agent_departed.room_id = agent_member.room_id
                  AND agent_departed.actor_id = agent_member.actor_id
                  AND agent_departed.participation_epoch_id = agent_member.membership_epoch_id
                  AND agent_departed.left_at IS NOT NULL
            ))) AS agent_is_member,
    true AS human_is_member,
    capture.requested_transcript_start_offset_ms AS recording_start_offset_ms,
        CASE
            WHEN capture.created_by_actor_id = subject.represented_human_actor_id THEN (
                SELECT json_agg(
                    json_build_object(
                        'kind', question.kind,
                        'task_sent', question.sent_message_id IS NOT NULL,
                        'question', question.question,
                        'answer', question.answer,
                        'answered', question.answered,
                        'cutoff_offset_ms', question.cutoff_offset_ms
                    )
                    ORDER BY question.created_at, question.id
                ) AS json_agg
                FROM public.voice_capture_questions question
                WHERE question.capture_session_id = capture.id
            )
            ELSE NULL::json
        END AS private_questions,
        CASE
            WHEN capture.created_by_actor_id = subject.represented_human_actor_id THEN (
                SELECT max(question.created_at) AS max
                FROM public.voice_capture_questions question
                WHERE question.capture_session_id = capture.id
            )
            ELSE NULL::timestamp with time zone
        END AS private_changed_at,
        CASE
            WHEN capture.quick_notes_state = 'ready'::text THEN NULLIF(btrim(capture.quick_notes ->> 'title'::text), ''::text)
            ELSE NULL::text
        END AS title
   FROM memory_source.another_me_subjects subject
     JOIN public.capture_sessions capture
       ON capture.tenant_id = subject.tenant_id
      AND capture.status = 'finalized'::text
      AND capture.hidden_at IS NULL
      AND capture.transcript_start_offset_ms IS NOT NULL
      AND capture.transcript_end_offset_ms IS NOT NULL
     JOIN public.rooms room
       ON room.id = capture.room_id
      AND room.tenant_id = capture.tenant_id
      AND room.deleted_at IS NULL
      AND room.deletion_started_at IS NULL
      AND (NOT room.memory_excluded)
      AND (room.side_chat_kind <> 'btw'::text OR room.owner_human_actor_id = subject.represented_human_actor_id)
     JOIN public.rooms access_room
       ON access_room.id = COALESCE(room.parent_room_id, room.id)
      AND access_room.tenant_id = room.tenant_id
      AND access_room.parent_room_id IS NULL
      AND access_room.deleted_at IS NULL
      AND access_room.deletion_started_at IS NULL
      AND (NOT access_room.memory_excluded)
      AND (access_room.side_chat_kind <> 'btw'::text OR access_room.owner_human_actor_id = subject.represented_human_actor_id)
     JOIN public.actors creator
       ON creator.id = capture.created_by_actor_id
      AND creator.tenant_id = capture.tenant_id
     JOIN public.document_versions version
       ON version.id = capture.transcript_document_version_id
      AND version.document_id = capture.transcript_document_id
      AND version.tenant_id = capture.tenant_id
      AND version.representation_format = ANY (ARRAY['markdown'::text, 'plain_text'::text])
     JOIN public.documents document
       ON document.id = version.document_id
      AND document.tenant_id = version.tenant_id
      AND document.status = 'active'::text
  WHERE NOT EXISTS (
        SELECT 1
        FROM public.enterprise_memberships em
        WHERE em.tenant_id = subject.tenant_id
          AND em.actor_id = subject.represented_human_actor_id
          AND em.status IN ('suspended'::text, 'offboarded'::text)
    )
    AND NOT EXISTS (
        SELECT 1
        FROM public.enterprise_memberships em
        WHERE em.tenant_id = subject.tenant_id
          AND subject.represented_human_account_id IS NOT NULL
          AND em.account_id = subject.represented_human_account_id
          AND em.status IN ('suspended'::text, 'offboarded'::text)
    )
    AND (
        (
            capture.created_by_actor_id = subject.represented_human_actor_id
            AND (
                access_room.direct_human_actor_id = subject.represented_human_actor_id
                OR access_room.channel_human_actor_id = subject.represented_human_actor_id
                OR (
                    access_room.side_chat_kind = 'btw'::text
                    AND access_room.owner_human_actor_id = subject.represented_human_actor_id
                )
            )
            AND NOT EXISTS (
                SELECT 1
                FROM public.room_member_states departed_personal
                WHERE departed_personal.room_id = access_room.id
                  AND departed_personal.actor_id = subject.represented_human_actor_id
                  AND departed_personal.left_at IS NOT NULL
                  AND NOT EXISTS (
                      SELECT 1
                      FROM public.room_members active_personal
                      WHERE active_personal.tenant_id = capture.tenant_id
                        AND active_personal.room_id = access_room.id
                        AND active_personal.actor_id = subject.represented_human_actor_id
                        AND active_personal.membership_epoch_id <> departed_personal.participation_epoch_id
                  )
            )
        )
        OR EXISTS (
            SELECT 1
            FROM public.room_members membership
            LEFT JOIN public.room_membership_event_floors parent_floor
              ON parent_floor.membership_epoch_id = membership.membership_epoch_id
             AND parent_floor.room_id = access_room.id
            LEFT JOIN public.room_membership_event_floors room_floor
              ON room_floor.membership_epoch_id = membership.membership_epoch_id
             AND room_floor.room_id = room.id
            WHERE membership.tenant_id = capture.tenant_id
              AND membership.room_id = access_room.id
              AND membership.actor_id = subject.represented_human_actor_id
              AND NOT EXISTS (
                  SELECT 1
                  FROM public.room_member_states departed
                  WHERE departed.room_id = membership.room_id
                    AND departed.actor_id = membership.actor_id
                    AND departed.participation_epoch_id = membership.membership_epoch_id
                    AND departed.left_at IS NOT NULL
              )
              AND (
                  (
                      COALESCE(parent_floor.floor_room_seq, 0::bigint) = 0
                      AND COALESCE(room_floor.floor_room_seq, 0::bigint) = 0
                  )
                  OR (
                      NOT EXISTS (
                          SELECT 1
                          FROM public.room_member_states prior_departure
                          WHERE prior_departure.room_id = membership.room_id
                            AND prior_departure.actor_id = membership.actor_id
                            AND prior_departure.left_at IS NOT NULL
                            AND prior_departure.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id
                      )
                      AND NOT EXISTS (
                          SELECT 1
                          FROM public.room_events prior_removed
                          WHERE prior_removed.room_id = membership.room_id
                            AND prior_removed.tenant_id = membership.tenant_id
                            AND prior_removed.event_type = 'room.member.removed'::text
                            AND prior_removed.resource_id = membership.actor_id
                            AND prior_removed.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                      )
                      AND NOT EXISTS (
                          SELECT 1
                          FROM public.room_events prior_left
                          WHERE prior_left.room_id = membership.room_id
                            AND prior_left.tenant_id = membership.tenant_id
                            AND prior_left.event_type = 'room.participation.changed'::text
                            AND prior_left.resource_id = membership.actor_id
                            AND prior_left.payload ->> 'status'::text = 'left'::text
                            AND prior_left.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                      )
                      AND NOT EXISTS (
                          SELECT 1
                          FROM public.room_events prior_added
                          WHERE prior_added.room_id = membership.room_id
                            AND prior_added.tenant_id = membership.tenant_id
                            AND prior_added.event_type = 'room.member.added'::text
                            AND prior_added.resource_id = membership.actor_id
                          OFFSET 1
                          LIMIT 1
                      )
                  )
                  OR (
                      CASE
                          WHEN COALESCE(room_floor.floor_room_seq, 0::bigint) > 0 THEN
                              COALESCE(
                                  (
                                      SELECT cap_ev.room_seq > COALESCE(room_floor.floor_room_seq, 0::bigint)
                                      FROM public.room_events cap_ev
                                      WHERE cap_ev.room_id = capture.room_id
                                        AND cap_ev.tenant_id = capture.tenant_id
                                        AND cap_ev.event_type = 'capture.session.changed'::text
                                        AND cap_ev.payload ->> 'status'::text = 'starting'::text
                                        AND cap_ev.resource_id = capture.id
                                      ORDER BY cap_ev.room_seq ASC
                                      LIMIT 1
                                  ),
                                  capture.created_at >= membership.joined_at
                              )
                          ELSE
                              capture.created_at >= membership.joined_at
                      END
                  )
              )
        )
    );

-- 3. Harden memory_source.meeting_summary_inputs (inherits hardened
-- subject_recordings + explicit capture.hidden_at IS NULL defense in depth),
-- preserving all 38 columns from 01049 in exact order.
CREATE OR REPLACE VIEW memory_source.meeting_summary_inputs AS
SELECT
    recording.*,
    account.generation_language AS output_language,
    COALESCE(memo.memo_markdown, '')::text AS owner_memo_markdown,
    memo.updated_at AS owner_memo_updated_at,
    COALESCE(cfg.template_id, series.template_id, pref.default_template_id, 'auto')::text AS summary_template_id,
    COALESCE(cfg.length_mode, series.length_mode, pref.default_length_mode, 'standard')::text AS summary_length_mode,
    COALESCE(pref.auto_format_instructions, '')::text AS auto_format_instructions,
    COALESCE(pref.auto_format_variables, '[]'::jsonb) AS auto_format_variables,
    COALESCE(pref.auto_summarize_meetings, true) AS auto_summarize_meetings,
    cfg.manual_requested_at AS manual_summary_requested_at,
    rev.updated_at AS transcript_revision_updated_at,
    COALESCE(tpl.name_en, '')::text AS summary_template_name_en,
    COALESCE(tpl.sections, '[]'::jsonb) AS summary_template_sections,
    COALESCE(tpl.prompt_instructions, '')::text AS summary_template_prompt_instructions,
    COALESCE(tpl.allowed_variables, '[]'::jsonb) AS summary_template_allowed_variables,
    COALESCE(
        (
            SELECT jsonb_agg(b.display_name ORDER BY b.is_self DESC, b.speaker_id)
            FROM public.meeting_speaker_bindings b
            WHERE b.tenant_id = recording.tenant_id
              AND b.owner_actor_id = subject.represented_human_actor_id
              AND b.capture_session_id = recording.capture_id
              AND length(btrim(b.display_name)) > 0
        ),
        CASE
            WHEN length(btrim(COALESCE(pref.self_speaker_display_name, ''))) > 0
                THEN jsonb_build_array(btrim(pref.self_speaker_display_name))
            WHEN length(btrim(COALESCE(recording.creator_name, ''))) > 0
                THEN jsonb_build_array(btrim(recording.creator_name))
            ELSE '[]'::jsonb
        END
    ) AS summary_attendees,
    COALESCE(vs.custom_vocabulary, '[]'::jsonb) AS custom_vocabulary,
    vs.summary_output_language AS summary_output_language
FROM memory_source.subject_recordings recording
JOIN public.capture_sessions capture
  ON capture.id = recording.capture_id
 AND capture.tenant_id = recording.tenant_id
 AND capture.hidden_at IS NULL
JOIN memory_source.another_me_subjects subject
  ON subject.agent_management_id = recording.agent_management_id AND subject.tenant_id = recording.tenant_id
LEFT JOIN public.accounts account
  ON account.id = subject.represented_human_account_id
LEFT JOIN public.voice_settings vs
  ON vs.account_id = subject.represented_human_account_id
 AND vs.tenant_id = recording.tenant_id
LEFT JOIN public.meeting_memos memo
  ON memo.tenant_id = recording.tenant_id
 AND memo.owner_actor_id = subject.represented_human_actor_id
 AND memo.capture_session_id = recording.capture_id
LEFT JOIN public.meeting_workspace_preferences pref
  ON pref.tenant_id = recording.tenant_id
 AND pref.owner_actor_id = subject.represented_human_actor_id
LEFT JOIN public.meeting_summary_configs cfg
  ON cfg.tenant_id = recording.tenant_id
 AND cfg.owner_actor_id = subject.represented_human_actor_id
 AND cfg.capture_session_id = recording.capture_id
LEFT JOIN public.meeting_series_template_defaults series
  ON series.tenant_id = recording.tenant_id
 AND series.owner_actor_id = subject.represented_human_actor_id
 AND series.calendar_series_id = cfg.calendar_series_id
LEFT JOIN public.meeting_summary_templates tpl
  ON tpl.tenant_id = recording.tenant_id
 AND tpl.owner_actor_id = subject.represented_human_actor_id
 AND tpl.id = COALESCE(cfg.template_id, series.template_id, pref.default_template_id, 'auto')
LEFT JOIN public.meeting_transcript_revisions rev
  ON rev.tenant_id = recording.tenant_id
 AND rev.owner_actor_id = subject.represented_human_actor_id
 AND rev.capture_session_id = recording.capture_id
WHERE capture.quick_notes_state IS DISTINCT FROM 'pending'
   OR recording.ready_at <= now() - interval '12 minutes';

-- 4. Harden public.resolve_human_document_access_v2 with the canonical
-- capture-linked document isolation gate (transcript_document_id, document_id,
-- source_audio_document_id) while keeping non-capture document behavior exact
-- for #3450 (01061) forward compatibility.
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.resolve_human_document_access_v2(p_account_id text, p_document_id text)
RETURNS TABLE(
    tenant_id text,
    actor_id text,
    actor_kind text,
    actor_display_name text,
    can_read boolean,
    can_write boolean,
    can_manage boolean,
    can_comment boolean,
    content_role text,
    access_sources jsonb
)
    LANGUAGE sql STABLE
    AS $$
SELECT principal.tenant_id,
       principal.id,
       principal.kind,
       principal.display_name,
       true,
       NOT target.read_only AND effective.role IN ('owner', 'manager', 'editor'),
       NOT target.read_only AND effective.role IN ('owner', 'manager'),
       true,
       CASE WHEN target.read_only THEN 'viewer' ELSE effective.role END,
       CASE WHEN document.owner_actor_id = principal.id THEN jsonb_build_array(jsonb_build_object(
         'schema_version', 2, 'source_id', 'owner:' || document.id,
         'source_version', 1, 'source_kind', 'owner', 'status', 'active', 'role', 'owner',
         'grantor_actor_id', document.owner_actor_id,
         'target', jsonb_build_object('kind', 'human', 'id', principal.id),
         'provenance', jsonb_build_object('schema_version', 2, 'kind', 'owner'),
         'created_at', document.created_at, 'updated_at', document.updated_at))
       ELSE '[]'::jsonb END
FROM documents document
JOIN actors principal
  ON principal.account_id = p_account_id
 AND principal.kind = 'human'
 AND principal.tenant_id = document.tenant_id
CROSS JOIN LATERAL (
    SELECT GREATEST(
        CASE WHEN document.owner_actor_id = principal.id THEN 4 ELSE 0 END,
        CASE WHEN document.owner_actor_kind = 'agent' AND EXISTS (
            SELECT 1 FROM agent_registrations reg
            WHERE reg.actor_id = document.owner_actor_id
              AND reg.tenant_id = document.tenant_id
              AND COALESCE(
                  reg.user_artifact_owner_actor_id,
                  reg.represented_human_actor_id,
                  reg.created_by_actor_id
              ) = principal.id
        ) THEN 4 ELSE 0 END,
        COALESCE((
            SELECT MAX(CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
            FROM document_direct_collaborators collab
            WHERE collab.document_id = document.id
              AND collab.tenant_id = document.tenant_id
              AND collab.target_actor_id = principal.id
              AND collab.status = 'active'
        ), 0),
        COALESCE((
            SELECT MAX(CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
            FROM document_context_bindings binding
            JOIN rooms room
              ON room.id = binding.room_id
             AND room.tenant_id = binding.tenant_id
             AND room.deletion_started_at IS NULL
            JOIN active_room_members member
              ON member.room_id = binding.room_id
             AND member.tenant_id = binding.tenant_id
             AND member.actor_id = principal.id
            WHERE binding.document_id = document.id
              AND binding.tenant_id = document.tenant_id
              AND binding.status = 'active'
              AND binding.binding_kind = 'room'
        ), 0),
        COALESCE((
            SELECT MAX(CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
            FROM document_context_bindings binding
            JOIN work_items item
              ON item.id = binding.work_item_id
             AND item.tenant_id = binding.tenant_id
            WHERE binding.document_id = document.id
              AND binding.tenant_id = document.tenant_id
              AND binding.status = 'active'
              AND binding.binding_kind = 'task'
              AND (
                  item.created_by_actor_id = principal.id
                  OR EXISTS (SELECT 1 FROM work_item_assignments assignment
                      WHERE assignment.work_item_id = item.id
                        AND assignment.tenant_id = item.tenant_id
                        AND assignment.actor_id = principal.id)
                  OR EXISTS (SELECT 1 FROM work_item_description_references reference
                      WHERE reference.work_item_id = item.id
                        AND reference.tenant_id = item.tenant_id
                        AND reference.actor_id = principal.id)
                  OR EXISTS (SELECT 1 FROM work_item_comment_references reference
                      WHERE reference.work_item_id = item.id
                        AND reference.tenant_id = item.tenant_id
                        AND reference.actor_id = principal.id)
                  OR EXISTS (SELECT 1 FROM work_item_access_grants grant_row
                      WHERE grant_row.work_item_id = item.id
                        AND grant_row.tenant_id = item.tenant_id
                        AND grant_row.actor_id = principal.id)
              )
        ), 0),
        COALESCE((
            SELECT MAX(CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END)
            FROM document_context_bindings binding
            JOIN personal_wikis wiki
              ON wiki.id = binding.wiki_id
             AND wiki.tenant_id = binding.tenant_id
             AND wiki.deleted_at IS NULL
             AND wiki.owner_actor_id = principal.id
            WHERE binding.document_id = document.id
              AND binding.tenant_id = document.tenant_id
              AND binding.status = 'active'
              AND binding.binding_kind IN ('wiki_source', 'wiki_page')
        ), 0)
    ) AS role_rank
) granted
CROSS JOIN LATERAL (
    SELECT CASE granted.role_rank
        WHEN 4 THEN 'owner'
        WHEN 3 THEN 'manager'
        WHEN 2 THEN 'editor'
        WHEN 1 THEN 'viewer'
    END AS role
) effective
CROSS JOIN LATERAL (
    SELECT EXISTS (
        SELECT 1 FROM document_context_bindings page
        WHERE page.document_id = document.id
          AND page.tenant_id = document.tenant_id
          AND page.binding_kind = 'wiki_page'
    ) AS read_only
) target
WHERE document.id = p_document_id
  AND document.status = 'active'
  AND granted.role_rank > 0
  AND NOT EXISTS (
      SELECT 1
      FROM (
          SELECT cap.id, cap.tenant_id, cap.room_id, cap.created_by_actor_id, cap.created_at, cap.hidden_at
          FROM public.capture_sessions cap
          WHERE cap.transcript_document_id = document.id
            AND cap.tenant_id = document.tenant_id
          UNION
          SELECT cap.id, cap.tenant_id, cap.room_id, cap.created_by_actor_id, cap.created_at, cap.hidden_at
          FROM public.capture_sessions cap
          WHERE cap.document_id = document.id
            AND cap.tenant_id = document.tenant_id
          UNION
          SELECT cap.id, cap.tenant_id, cap.room_id, cap.created_by_actor_id, cap.created_at, cap.hidden_at
          FROM public.capture_sessions cap
          WHERE cap.source_audio_document_id = document.id
            AND cap.tenant_id = document.tenant_id
      ) cap
      WHERE NOT (
          cap.hidden_at IS NULL
          AND NOT EXISTS (
              SELECT 1
              FROM public.enterprise_memberships em
              WHERE em.tenant_id = principal.tenant_id
                AND em.actor_id = principal.id
                AND em.status IN ('suspended', 'offboarded')
          )
          AND NOT EXISTS (
              SELECT 1
              FROM public.enterprise_memberships em
              WHERE em.tenant_id = principal.tenant_id
                AND principal.account_id IS NOT NULL
                AND em.account_id = principal.account_id
                AND em.status IN ('suspended', 'offboarded')
          )
          AND EXISTS (
              SELECT 1
              FROM public.rooms cap_room
              JOIN public.rooms cap_access_room
                ON cap_access_room.id = COALESCE(cap_room.parent_room_id, cap_room.id)
               AND cap_access_room.tenant_id = cap_room.tenant_id
               AND cap_access_room.parent_room_id IS NULL
               AND cap_access_room.deleted_at IS NULL
               AND cap_access_room.deletion_started_at IS NULL
               AND (cap_access_room.side_chat_kind <> 'btw' OR cap_access_room.owner_human_actor_id = principal.id)
              WHERE cap_room.id = cap.room_id
                AND cap_room.tenant_id = cap.tenant_id
                AND cap_room.deleted_at IS NULL
                AND cap_room.deletion_started_at IS NULL
                AND (cap_room.side_chat_kind <> 'btw' OR cap_room.owner_human_actor_id = principal.id)
                AND (
                    (
                        cap.created_by_actor_id = principal.id
                        AND (
                            cap_access_room.direct_human_actor_id = principal.id
                            OR cap_access_room.channel_human_actor_id = principal.id
                            OR (
                                cap_access_room.side_chat_kind = 'btw'
                                AND cap_access_room.owner_human_actor_id = principal.id
                            )
                        )
                        AND NOT EXISTS (
                            SELECT 1
                            FROM public.room_member_states departed_personal
                            WHERE departed_personal.room_id = cap_access_room.id
                              AND departed_personal.actor_id = principal.id
                              AND departed_personal.left_at IS NOT NULL
                              AND NOT EXISTS (
                                  SELECT 1
                                  FROM public.room_members active_personal
                                  WHERE active_personal.tenant_id = cap.tenant_id
                                    AND active_personal.room_id = cap_access_room.id
                                    AND active_personal.actor_id = principal.id
                                    AND active_personal.membership_epoch_id <> departed_personal.participation_epoch_id
                              )
                        )
                    )
                    OR EXISTS (
                        SELECT 1
                        FROM public.room_members membership
                        LEFT JOIN public.room_membership_event_floors parent_floor
                          ON parent_floor.membership_epoch_id = membership.membership_epoch_id
                         AND parent_floor.room_id = cap_access_room.id
                        LEFT JOIN public.room_membership_event_floors room_floor
                          ON room_floor.membership_epoch_id = membership.membership_epoch_id
                         AND room_floor.room_id = cap_room.id
                        WHERE membership.tenant_id = cap.tenant_id
                          AND membership.room_id = cap_access_room.id
                          AND membership.actor_id = principal.id
                          AND NOT EXISTS (
                              SELECT 1
                              FROM public.room_member_states departed
                              WHERE departed.room_id = membership.room_id
                                AND departed.actor_id = membership.actor_id
                                AND departed.participation_epoch_id = membership.membership_epoch_id
                                AND departed.left_at IS NOT NULL
                          )
                          AND (
                              (
                                  COALESCE(parent_floor.floor_room_seq, 0::bigint) = 0
                                  AND COALESCE(room_floor.floor_room_seq, 0::bigint) = 0
                              )
                              OR (
                                  NOT EXISTS (
                                      SELECT 1
                                      FROM public.room_member_states prior_departure
                                      WHERE prior_departure.room_id = membership.room_id
                                        AND prior_departure.actor_id = membership.actor_id
                                        AND prior_departure.left_at IS NOT NULL
                                        AND prior_departure.participation_epoch_id IS DISTINCT FROM membership.membership_epoch_id
                                  )
                                  AND NOT EXISTS (
                                      SELECT 1
                                      FROM public.room_events prior_removed
                                      WHERE prior_removed.room_id = membership.room_id
                                        AND prior_removed.tenant_id = membership.tenant_id
                                        AND prior_removed.event_type = 'room.member.removed'
                                        AND prior_removed.resource_id = membership.actor_id
                                        AND prior_removed.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                                  )
                                  AND NOT EXISTS (
                                      SELECT 1
                                      FROM public.room_events prior_left
                                      WHERE prior_left.room_id = membership.room_id
                                        AND prior_left.tenant_id = membership.tenant_id
                                        AND prior_left.event_type = 'room.participation.changed'
                                        AND prior_left.resource_id = membership.actor_id
                                        AND prior_left.payload ->> 'status' = 'left'
                                        AND prior_left.room_seq <= COALESCE(parent_floor.floor_room_seq, 0::bigint)
                                  )
                                  AND NOT EXISTS (
                                      SELECT 1
                                      FROM public.room_events prior_added
                                      WHERE prior_added.room_id = membership.room_id
                                        AND prior_added.tenant_id = membership.tenant_id
                                        AND prior_added.event_type = 'room.member.added'
                                        AND prior_added.resource_id = membership.actor_id
                                      OFFSET 1
                                      LIMIT 1
                                  )
                              )
                              OR (
                                  CASE
                                      WHEN COALESCE(room_floor.floor_room_seq, 0::bigint) > 0 THEN
                                          COALESCE(
                                              (
                                                  SELECT cap_ev.room_seq > COALESCE(room_floor.floor_room_seq, 0::bigint)
                                                  FROM public.room_events cap_ev
                                                  WHERE cap_ev.room_id = cap.room_id
                                                    AND cap_ev.tenant_id = cap.tenant_id
                                                    AND cap_ev.event_type = 'capture.session.changed'
                                                    AND cap_ev.payload ->> 'status' = 'starting'
                                                    AND cap_ev.resource_id = cap.id
                                                  ORDER BY cap_ev.room_seq ASC
                                                  LIMIT 1
                                              ),
                                              cap.created_at >= membership.joined_at
                                          )
                                      ELSE
                                          cap.created_at >= membership.joined_at
                                  END
                              )
                          )
                    )
                )
          )
      )
  )
$$;
-- +goose StatementEnd

-- 5. Harden public.resolve_human_documents_access_v2 with a zero-SubPlan,
-- set-based capture-linked document gate across all three branches (NULL,
-- <=200, >200), preserving exact 01057 auto_explain and non-capture behavior
-- for #3450 (01061) forward compatibility.
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.resolve_human_documents_access_v2(
    p_account_id text,
    p_document_ids text[] DEFAULT NULL
)
RETURNS TABLE(
    document_id text,
    tenant_id text,
    actor_id text,
    actor_kind text,
    actor_display_name text,
    can_read boolean,
    can_write boolean,
    can_manage boolean,
    can_comment boolean,
    content_role text,
    access_sources jsonb
)
    LANGUAGE plpgsql STABLE ROWS 500
    AS $$
DECLARE
    v_actor_id text;
    v_tenant_id text;
    v_actor_kind text;
    v_actor_display_name text;
    v_candidate_count integer;
BEGIN
    IF p_account_id IS NULL OR p_account_id = '' THEN
        RETURN;
    END IF;

    IF p_document_ids IS NOT NULL THEN
        v_candidate_count := cardinality(p_document_ids);
        IF v_candidate_count = 0 THEN
            RETURN;
        END IF;
    END IF;

    SELECT actor.id, actor.tenant_id, actor.kind, actor.display_name
    INTO v_actor_id, v_tenant_id, v_actor_kind, v_actor_display_name
    FROM public.actors actor
    WHERE actor.account_id = p_account_id
      AND actor.kind = 'human';

    IF NOT FOUND THEN
        RETURN;
    END IF;

    IF p_document_ids IS NULL THEN
        RETURN QUERY
        WITH owned_agents AS (
            SELECT reg.actor_id
            FROM public.agent_registrations reg
            WHERE reg.tenant_id = v_tenant_id
              AND COALESCE(
                  reg.user_artifact_owner_actor_id,
                  reg.represented_human_actor_id,
                  reg.created_by_actor_id
              ) = v_actor_id
        ),
        accessible_tasks AS (
            SELECT assignment.work_item_id
            FROM public.work_item_assignments assignment
            WHERE assignment.actor_id = v_actor_id
              AND assignment.tenant_id = v_tenant_id
            UNION
            SELECT reference.work_item_id
            FROM public.work_item_description_references reference
            WHERE reference.actor_id = v_actor_id
              AND reference.tenant_id = v_tenant_id
            UNION
            SELECT reference.work_item_id
            FROM public.work_item_comment_references reference
            WHERE reference.actor_id = v_actor_id
              AND reference.tenant_id = v_tenant_id
            UNION
            SELECT grant_row.work_item_id
            FROM public.work_item_access_grants grant_row
            WHERE grant_row.actor_id = v_actor_id
              AND grant_row.tenant_id = v_tenant_id
        ),
        raw_grants AS (
            SELECT d.id AS document_id, 4 AS role_rank
            FROM public.documents d
            WHERE d.tenant_id = v_tenant_id
              AND d.owner_actor_id = v_actor_id
              AND d.status = 'active'

            UNION ALL

            SELECT d.id AS document_id, 4 AS role_rank
            FROM owned_agents oa
            JOIN public.documents d
              ON d.tenant_id = v_tenant_id
             AND d.owner_actor_id = oa.actor_id
             AND d.status = 'active'
             AND d.owner_actor_kind = 'agent'

            UNION ALL

            SELECT collab.document_id,
                   CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
            FROM public.document_direct_collaborators collab
            WHERE collab.target_actor_id = v_actor_id
              AND collab.tenant_id = v_tenant_id
              AND collab.status = 'active'

            UNION ALL

            SELECT binding.document_id,
                   CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
            FROM public.active_room_members member
            JOIN public.rooms room
              ON room.id = member.room_id
             AND room.tenant_id = member.tenant_id
             AND room.deletion_started_at IS NULL
            JOIN public.document_context_bindings binding
              ON binding.room_id = member.room_id
             AND binding.tenant_id = member.tenant_id
             AND binding.status = 'active'
             AND binding.binding_kind = 'room'
            WHERE member.actor_id = v_actor_id
              AND member.tenant_id = v_tenant_id

            UNION ALL

            SELECT binding.document_id,
                   CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
            FROM public.document_context_bindings binding
            JOIN public.work_items item
              ON item.id = binding.work_item_id
             AND item.tenant_id = binding.tenant_id
            WHERE binding.tenant_id = v_tenant_id
              AND binding.status = 'active'
              AND binding.binding_kind = 'task'
              AND item.created_by_actor_id = v_actor_id

            UNION ALL

            SELECT binding.document_id,
                   CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
            FROM accessible_tasks ta
            JOIN public.work_items item
              ON item.id = ta.work_item_id
             AND item.tenant_id = v_tenant_id
            JOIN public.document_context_bindings binding
              ON binding.work_item_id = item.id
             AND binding.tenant_id = item.tenant_id
             AND binding.status = 'active'
             AND binding.binding_kind = 'task'

            UNION ALL

            SELECT binding.document_id,
                   CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END AS role_rank
            FROM public.personal_wikis wiki
            JOIN public.document_context_bindings binding
              ON binding.wiki_id = wiki.id
             AND binding.tenant_id = wiki.tenant_id
             AND binding.status = 'active'
             AND binding.binding_kind IN ('wiki_source', 'wiki_page')
            WHERE wiki.tenant_id = v_tenant_id
              AND wiki.owner_actor_id = v_actor_id
              AND wiki.deleted_at IS NULL
        ),
        granted AS (
            SELECT rg.document_id, MAX(rg.role_rank) AS role_rank
            FROM raw_grants rg
            GROUP BY rg.document_id
        ),
        tenant_captures AS MATERIALIZED (
            SELECT cap.id AS capture_id, cap.tenant_id, cap.room_id,
                   cap.created_by_actor_id, cap.created_at, cap.hidden_at,
                   cap.transcript_document_id, cap.document_id, cap.source_audio_document_id
            FROM public.capture_sessions cap
            WHERE cap.tenant_id = v_tenant_id
        ),
        capture_enterprise_blocked AS MATERIALIZED (
            SELECT true AS blocked
            FROM public.enterprise_memberships em
            WHERE em.tenant_id = v_tenant_id
              AND em.status IN ('suspended', 'offboarded')
              AND (em.actor_id = v_actor_id OR em.account_id = p_account_id)
            LIMIT 1
        ),
        capture_rooms AS MATERIALIZED (
            SELECT tc.capture_id, tc.tenant_id, tc.room_id,
                   tc.created_at, access_room.id AS access_room_id,
                   (
                       tc.created_by_actor_id = v_actor_id
                       AND (
                           access_room.direct_human_actor_id = v_actor_id
                           OR access_room.channel_human_actor_id = v_actor_id
                           OR (access_room.side_chat_kind = 'btw' AND access_room.owner_human_actor_id = v_actor_id)
                       )
                   ) AS is_personal_creator,
                   membership.membership_epoch_id,
                   membership.joined_at,
                   COALESCE(parent_floor.floor_room_seq, 0::bigint) AS parent_floor_seq,
                   COALESCE(room_floor.floor_room_seq, 0::bigint) AS room_floor_seq
            FROM tenant_captures tc
            LEFT JOIN capture_enterprise_blocked eb ON true
            JOIN public.rooms room
              ON room.id = tc.room_id
             AND room.tenant_id = tc.tenant_id
             AND room.deleted_at IS NULL
             AND room.deletion_started_at IS NULL
             AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = v_actor_id)
            JOIN public.rooms access_room
              ON access_room.id = COALESCE(room.parent_room_id, room.id)
             AND access_room.tenant_id = room.tenant_id
             AND access_room.parent_room_id IS NULL
             AND access_room.deleted_at IS NULL
             AND access_room.deletion_started_at IS NULL
             AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = v_actor_id)
            LEFT JOIN public.room_members membership
              ON membership.tenant_id = tc.tenant_id
             AND membership.room_id = access_room.id
             AND membership.actor_id = v_actor_id
            LEFT JOIN public.room_membership_event_floors parent_floor
              ON parent_floor.membership_epoch_id = membership.membership_epoch_id
             AND parent_floor.room_id = access_room.id
            LEFT JOIN public.room_membership_event_floors room_floor
              ON room_floor.membership_epoch_id = membership.membership_epoch_id
             AND room_floor.room_id = room.id
            WHERE tc.hidden_at IS NULL
              AND eb.blocked IS NULL
        ),
        capture_member_states AS (
            SELECT rms.room_id,
                   bool_or(rms.left_at IS NOT NULL AND (cr.membership_epoch_id IS NULL OR rms.participation_epoch_id IS NULL OR rms.participation_epoch_id = cr.membership_epoch_id)) AS departed_personal,
                   bool_or(rms.left_at IS NOT NULL AND rms.participation_epoch_id = cr.membership_epoch_id) AS departed_member,
                   bool_or(rms.left_at IS NOT NULL AND rms.participation_epoch_id IS DISTINCT FROM cr.membership_epoch_id) AS had_prior_departure
            FROM (SELECT DISTINCT cr0.access_room_id, cr0.membership_epoch_id FROM capture_rooms cr0) cr
            JOIN public.room_member_states rms
              ON rms.room_id = cr.access_room_id
             AND rms.actor_id = v_actor_id
            GROUP BY rms.room_id
        ),
        capture_rejoin_events AS (
            SELECT ev.room_id,
                   bool_or(
                       (ev.event_type = 'room.member.removed' AND ev.room_seq <= cr.parent_floor_seq)
                       OR (ev.event_type = 'room.participation.changed' AND ev.payload ->> 'status' = 'left' AND ev.room_seq <= cr.parent_floor_seq)
                   ) AS had_prior_exit,
                   COUNT(*) FILTER (WHERE ev.event_type = 'room.member.added') > 1 AS had_multi_add
            FROM (
                SELECT DISTINCT cr0.access_room_id, cr0.tenant_id, cr0.parent_floor_seq
                FROM capture_rooms cr0
                WHERE cr0.membership_epoch_id IS NOT NULL
                  AND (cr0.parent_floor_seq > 0 OR cr0.room_floor_seq > 0)
            ) cr
            JOIN public.room_events ev
              ON ev.room_id = cr.access_room_id
             AND ev.tenant_id = cr.tenant_id
             AND ev.resource_id = v_actor_id
             AND ev.event_type IN ('room.member.removed', 'room.participation.changed', 'room.member.added')
            GROUP BY ev.room_id
        ),
        capture_starting_seq AS (
            SELECT cr.capture_id, MIN(cap_ev.room_seq) AS starting_room_seq
            FROM (
                SELECT DISTINCT cr0.capture_id, cr0.room_id, cr0.tenant_id
                FROM capture_rooms cr0
                WHERE cr0.membership_epoch_id IS NOT NULL
                  AND cr0.room_floor_seq > 0
            ) cr
            JOIN public.room_events cap_ev
              ON cap_ev.room_id = cr.room_id
             AND cap_ev.tenant_id = cr.tenant_id
             AND cap_ev.event_type = 'capture.session.changed'
             AND cap_ev.payload ->> 'status' = 'starting'
             AND cap_ev.resource_id = cr.capture_id
            GROUP BY cr.capture_id
        ),
        allowed_captures AS (
            SELECT cr.capture_id
            FROM capture_rooms cr
            LEFT JOIN capture_member_states cms ON cms.room_id = cr.access_room_id
            LEFT JOIN capture_rejoin_events cre ON cre.room_id = cr.access_room_id
            LEFT JOIN capture_starting_seq css ON css.capture_id = cr.capture_id
            WHERE (cr.is_personal_creator AND NOT COALESCE(cms.departed_personal, false))
               OR (
                   cr.membership_epoch_id IS NOT NULL
                   AND NOT COALESCE(cms.departed_member, false)
                   AND (
                       (cr.parent_floor_seq = 0 AND cr.room_floor_seq = 0)
                       OR NOT (
                           COALESCE(cms.had_prior_departure, false)
                           OR COALESCE(cre.had_prior_exit, false)
                           OR COALESCE(cre.had_multi_add, false)
                       )
                       OR (
                           CASE
                               WHEN cr.room_floor_seq > 0 THEN
                                   CASE
                                       WHEN css.starting_room_seq IS NOT NULL THEN css.starting_room_seq > cr.room_floor_seq
                                       ELSE cr.created_at >= cr.joined_at
                                   END
                               ELSE cr.created_at >= cr.joined_at
                           END
                       )
                   )
               )
        ),
        blocked_capture_docs AS (
            SELECT DISTINCT doc_ids.document_id
            FROM tenant_captures tc
            LEFT JOIN allowed_captures ac ON ac.capture_id = tc.capture_id
            CROSS JOIN LATERAL (
                VALUES (tc.transcript_document_id), (tc.document_id), (tc.source_audio_document_id)
            ) AS doc_ids(document_id)
            WHERE ac.capture_id IS NULL
              AND doc_ids.document_id IS NOT NULL
        ),
        wiki_pages AS (
            SELECT DISTINCT page.document_id
            FROM public.document_context_bindings page
            WHERE page.tenant_id = v_tenant_id
              AND page.binding_kind = 'wiki_page'
        )
        SELECT d.id,
               v_tenant_id,
               v_actor_id,
               v_actor_kind,
               v_actor_display_name,
               true,
               (wp.document_id IS NULL) AND g.role_rank >= 2,
               (wp.document_id IS NULL) AND g.role_rank >= 3,
               true,
               CASE
                   WHEN wp.document_id IS NOT NULL THEN 'viewer'
                   WHEN g.role_rank = 4 THEN 'owner'
                   WHEN g.role_rank = 3 THEN 'manager'
                   WHEN g.role_rank = 2 THEN 'editor'
                   ELSE 'viewer'
               END,
               CASE WHEN d.owner_actor_id = v_actor_id THEN jsonb_build_array(jsonb_build_object(
                   'schema_version', 2,
                   'source_id', 'owner:' || d.id,
                   'source_version', 1,
                   'source_kind', 'owner',
                   'status', 'active',
                   'role', 'owner',
                   'grantor_actor_id', d.owner_actor_id,
                   'target', jsonb_build_object('kind', 'human', 'id', v_actor_id),
                   'provenance', jsonb_build_object('schema_version', 2, 'kind', 'owner'),
                   'created_at', d.created_at,
                   'updated_at', d.updated_at
               ))
               ELSE '[]'::jsonb END
        FROM granted g
        JOIN public.documents d
          ON d.id = g.document_id
         AND d.tenant_id = v_tenant_id
         AND d.status = 'active'
        LEFT JOIN wiki_pages wp
          ON wp.document_id = d.id
        LEFT JOIN blocked_capture_docs bcd
          ON bcd.document_id = d.id
        WHERE bcd.document_id IS NULL;
    ELSIF v_candidate_count <= 200 THEN
        RETURN QUERY
        WITH candidate_docs AS MATERIALIZED (
            SELECT d.id,
                   d.tenant_id,
                   d.owner_actor_id,
                   d.owner_actor_kind,
                   d.created_at,
                   d.updated_at
            FROM (
                SELECT DISTINCT req_id
                FROM unnest(p_document_ids) AS req(req_id)
                WHERE req_id IS NOT NULL
            ) req
            JOIN public.documents d
              ON d.id = req.req_id
             AND d.tenant_id = v_tenant_id
             AND d.status = 'active'
        ),
        candidate_task_bindings AS MATERIALIZED (
            SELECT d.id AS document_id,
                   binding.work_item_id,
                   binding.tenant_id,
                   CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
            FROM candidate_docs d
            JOIN public.document_context_bindings binding
              ON binding.document_id = d.id
             AND binding.tenant_id = d.tenant_id
             AND binding.status = 'active'
             AND binding.binding_kind = 'task'
            WHERE d.owner_actor_id <> v_actor_id
        ),
        raw_grants AS (
            SELECT d.id AS document_id, 4 AS role_rank
            FROM candidate_docs d
            WHERE d.owner_actor_id = v_actor_id

            UNION ALL

            SELECT d.id AS document_id, 4 AS role_rank
            FROM candidate_docs d
            JOIN public.agent_registrations reg
              ON reg.actor_id = d.owner_actor_id
             AND reg.tenant_id = d.tenant_id
            WHERE d.owner_actor_id <> v_actor_id
              AND d.owner_actor_kind = 'agent'
              AND COALESCE(
                  reg.user_artifact_owner_actor_id,
                  reg.represented_human_actor_id,
                  reg.created_by_actor_id
              ) = v_actor_id

            UNION ALL

            SELECT d.id AS document_id,
                   CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
            FROM candidate_docs d
            JOIN public.document_direct_collaborators collab
              ON collab.document_id = d.id
             AND collab.target_actor_id = v_actor_id
             AND collab.tenant_id = d.tenant_id
             AND collab.status = 'active'
            WHERE d.owner_actor_id <> v_actor_id

            UNION ALL

            SELECT d.id AS document_id,
                   CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
            FROM candidate_docs d
            JOIN public.document_context_bindings binding
              ON binding.document_id = d.id
             AND binding.tenant_id = d.tenant_id
             AND binding.status = 'active'
             AND binding.binding_kind = 'room'
            JOIN public.active_room_members member
              ON member.room_id = binding.room_id
             AND member.actor_id = v_actor_id
             AND member.tenant_id = binding.tenant_id
            JOIN public.rooms room
              ON room.id = binding.room_id
             AND room.tenant_id = binding.tenant_id
             AND room.deletion_started_at IS NULL
            WHERE d.owner_actor_id <> v_actor_id

            UNION ALL

            SELECT tb.document_id, tb.role_rank
            FROM candidate_task_bindings tb
            JOIN public.work_items item
              ON item.id = tb.work_item_id
             AND item.tenant_id = tb.tenant_id
            WHERE item.created_by_actor_id = v_actor_id

            UNION ALL

            SELECT tb.document_id, tb.role_rank
            FROM candidate_task_bindings tb
            JOIN public.work_items item
              ON item.id = tb.work_item_id
             AND item.tenant_id = tb.tenant_id
            JOIN public.work_item_assignments assignment
              ON assignment.work_item_id = item.id
             AND assignment.tenant_id = item.tenant_id
             AND assignment.actor_id = v_actor_id

            UNION ALL

            SELECT tb.document_id, tb.role_rank
            FROM candidate_task_bindings tb
            JOIN public.work_items item
              ON item.id = tb.work_item_id
             AND item.tenant_id = tb.tenant_id
            JOIN public.work_item_description_references reference
              ON reference.work_item_id = item.id
             AND reference.tenant_id = item.tenant_id
             AND reference.actor_id = v_actor_id

            UNION ALL

            SELECT tb.document_id, tb.role_rank
            FROM candidate_task_bindings tb
            JOIN public.work_items item
              ON item.id = tb.work_item_id
             AND item.tenant_id = tb.tenant_id
            JOIN public.work_item_comment_references reference
              ON reference.work_item_id = item.id
             AND reference.tenant_id = item.tenant_id
             AND reference.actor_id = v_actor_id

            UNION ALL

            SELECT tb.document_id, tb.role_rank
            FROM candidate_task_bindings tb
            JOIN public.work_items item
              ON item.id = tb.work_item_id
             AND item.tenant_id = tb.tenant_id
            JOIN public.work_item_access_grants grant_row
              ON grant_row.work_item_id = item.id
             AND grant_row.tenant_id = item.tenant_id
             AND grant_row.actor_id = v_actor_id

            UNION ALL

            SELECT d.id AS document_id,
                   CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END AS role_rank
            FROM candidate_docs d
            JOIN public.document_context_bindings binding
              ON binding.document_id = d.id
             AND binding.tenant_id = d.tenant_id
             AND binding.status = 'active'
             AND binding.binding_kind IN ('wiki_source', 'wiki_page')
            JOIN public.personal_wikis wiki
              ON wiki.id = binding.wiki_id
             AND wiki.tenant_id = binding.tenant_id
             AND wiki.deleted_at IS NULL
             AND wiki.owner_actor_id = v_actor_id
            WHERE d.owner_actor_id <> v_actor_id
        ),
        granted AS (
            SELECT rg.document_id, MAX(rg.role_rank) AS role_rank
            FROM raw_grants rg
            GROUP BY rg.document_id
        ),
        tenant_captures AS MATERIALIZED (
            SELECT cap.id AS capture_id, cap.tenant_id, cap.room_id,
                   cap.created_by_actor_id, cap.created_at, cap.hidden_at,
                   cap.transcript_document_id, cap.document_id, cap.source_audio_document_id
            FROM public.capture_sessions cap
            WHERE cap.tenant_id = v_tenant_id
              AND (
                  cap.transcript_document_id = ANY(p_document_ids)
                  OR cap.document_id = ANY(p_document_ids)
                  OR cap.source_audio_document_id = ANY(p_document_ids)
              )
        ),
        capture_enterprise_blocked AS MATERIALIZED (
            SELECT true AS blocked
            FROM public.enterprise_memberships em
            WHERE em.tenant_id = v_tenant_id
              AND em.status IN ('suspended', 'offboarded')
              AND (em.actor_id = v_actor_id OR em.account_id = p_account_id)
            LIMIT 1
        ),
        capture_rooms AS MATERIALIZED (
            SELECT tc.capture_id, tc.tenant_id, tc.room_id,
                   tc.created_at, access_room.id AS access_room_id,
                   (
                       tc.created_by_actor_id = v_actor_id
                       AND (
                           access_room.direct_human_actor_id = v_actor_id
                           OR access_room.channel_human_actor_id = v_actor_id
                           OR (access_room.side_chat_kind = 'btw' AND access_room.owner_human_actor_id = v_actor_id)
                       )
                   ) AS is_personal_creator,
                   membership.membership_epoch_id,
                   membership.joined_at,
                   COALESCE(parent_floor.floor_room_seq, 0::bigint) AS parent_floor_seq,
                   COALESCE(room_floor.floor_room_seq, 0::bigint) AS room_floor_seq
            FROM tenant_captures tc
            LEFT JOIN capture_enterprise_blocked eb ON true
            JOIN public.rooms room
              ON room.id = tc.room_id
             AND room.tenant_id = tc.tenant_id
             AND room.deleted_at IS NULL
             AND room.deletion_started_at IS NULL
             AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = v_actor_id)
            JOIN public.rooms access_room
              ON access_room.id = COALESCE(room.parent_room_id, room.id)
             AND access_room.tenant_id = room.tenant_id
             AND access_room.parent_room_id IS NULL
             AND access_room.deleted_at IS NULL
             AND access_room.deletion_started_at IS NULL
             AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = v_actor_id)
            LEFT JOIN public.room_members membership
              ON membership.tenant_id = tc.tenant_id
             AND membership.room_id = access_room.id
             AND membership.actor_id = v_actor_id
            LEFT JOIN public.room_membership_event_floors parent_floor
              ON parent_floor.membership_epoch_id = membership.membership_epoch_id
             AND parent_floor.room_id = access_room.id
            LEFT JOIN public.room_membership_event_floors room_floor
              ON room_floor.membership_epoch_id = membership.membership_epoch_id
             AND room_floor.room_id = room.id
            WHERE tc.hidden_at IS NULL
              AND eb.blocked IS NULL
        ),
        capture_member_states AS (
            SELECT rms.room_id,
                   bool_or(rms.left_at IS NOT NULL AND (cr.membership_epoch_id IS NULL OR rms.participation_epoch_id IS NULL OR rms.participation_epoch_id = cr.membership_epoch_id)) AS departed_personal,
                   bool_or(rms.left_at IS NOT NULL AND rms.participation_epoch_id = cr.membership_epoch_id) AS departed_member,
                   bool_or(rms.left_at IS NOT NULL AND rms.participation_epoch_id IS DISTINCT FROM cr.membership_epoch_id) AS had_prior_departure
            FROM (SELECT DISTINCT cr0.access_room_id, cr0.membership_epoch_id FROM capture_rooms cr0) cr
            JOIN public.room_member_states rms
              ON rms.room_id = cr.access_room_id
             AND rms.actor_id = v_actor_id
            GROUP BY rms.room_id
        ),
        capture_rejoin_events AS (
            SELECT ev.room_id,
                   bool_or(
                       (ev.event_type = 'room.member.removed' AND ev.room_seq <= cr.parent_floor_seq)
                       OR (ev.event_type = 'room.participation.changed' AND ev.payload ->> 'status' = 'left' AND ev.room_seq <= cr.parent_floor_seq)
                   ) AS had_prior_exit,
                   COUNT(*) FILTER (WHERE ev.event_type = 'room.member.added') > 1 AS had_multi_add
            FROM (
                SELECT DISTINCT cr0.access_room_id, cr0.tenant_id, cr0.parent_floor_seq
                FROM capture_rooms cr0
                WHERE cr0.membership_epoch_id IS NOT NULL
                  AND (cr0.parent_floor_seq > 0 OR cr0.room_floor_seq > 0)
            ) cr
            JOIN public.room_events ev
              ON ev.room_id = cr.access_room_id
             AND ev.tenant_id = cr.tenant_id
             AND ev.resource_id = v_actor_id
             AND ev.event_type IN ('room.member.removed', 'room.participation.changed', 'room.member.added')
            GROUP BY ev.room_id
        ),
        capture_starting_seq AS (
            SELECT cr.capture_id, MIN(cap_ev.room_seq) AS starting_room_seq
            FROM (
                SELECT DISTINCT cr0.capture_id, cr0.room_id, cr0.tenant_id
                FROM capture_rooms cr0
                WHERE cr0.membership_epoch_id IS NOT NULL
                  AND cr0.room_floor_seq > 0
            ) cr
            JOIN public.room_events cap_ev
              ON cap_ev.room_id = cr.room_id
             AND cap_ev.tenant_id = cr.tenant_id
             AND cap_ev.event_type = 'capture.session.changed'
             AND cap_ev.payload ->> 'status' = 'starting'
             AND cap_ev.resource_id = cr.capture_id
            GROUP BY cr.capture_id
        ),
        allowed_captures AS (
            SELECT cr.capture_id
            FROM capture_rooms cr
            LEFT JOIN capture_member_states cms ON cms.room_id = cr.access_room_id
            LEFT JOIN capture_rejoin_events cre ON cre.room_id = cr.access_room_id
            LEFT JOIN capture_starting_seq css ON css.capture_id = cr.capture_id
            WHERE (cr.is_personal_creator AND NOT COALESCE(cms.departed_personal, false))
               OR (
                   cr.membership_epoch_id IS NOT NULL
                   AND NOT COALESCE(cms.departed_member, false)
                   AND (
                       (cr.parent_floor_seq = 0 AND cr.room_floor_seq = 0)
                       OR NOT (
                           COALESCE(cms.had_prior_departure, false)
                           OR COALESCE(cre.had_prior_exit, false)
                           OR COALESCE(cre.had_multi_add, false)
                       )
                       OR (
                           CASE
                               WHEN cr.room_floor_seq > 0 THEN
                                   CASE
                                       WHEN css.starting_room_seq IS NOT NULL THEN css.starting_room_seq > cr.room_floor_seq
                                       ELSE cr.created_at >= cr.joined_at
                                   END
                               ELSE cr.created_at >= cr.joined_at
                           END
                       )
                   )
               )
        ),
        blocked_capture_docs AS (
            SELECT DISTINCT doc_ids.document_id
            FROM tenant_captures tc
            LEFT JOIN allowed_captures ac ON ac.capture_id = tc.capture_id
            CROSS JOIN LATERAL (
                VALUES (tc.transcript_document_id), (tc.document_id), (tc.source_audio_document_id)
            ) AS doc_ids(document_id)
            WHERE ac.capture_id IS NULL
              AND doc_ids.document_id IS NOT NULL
        ),
        wiki_pages AS (
            SELECT DISTINCT page.document_id
            FROM public.document_context_bindings page
            WHERE page.tenant_id = v_tenant_id
              AND page.binding_kind = 'wiki_page'
              AND page.document_id = ANY(p_document_ids)
        )
        SELECT d.id,
               v_tenant_id,
               v_actor_id,
               v_actor_kind,
               v_actor_display_name,
               true,
               (wp.document_id IS NULL) AND g.role_rank >= 2,
               (wp.document_id IS NULL) AND g.role_rank >= 3,
               true,
               CASE
                   WHEN wp.document_id IS NOT NULL THEN 'viewer'
                   WHEN g.role_rank = 4 THEN 'owner'
                   WHEN g.role_rank = 3 THEN 'manager'
                   WHEN g.role_rank = 2 THEN 'editor'
                   ELSE 'viewer'
               END,
               CASE WHEN d.owner_actor_id = v_actor_id THEN jsonb_build_array(jsonb_build_object(
                   'schema_version', 2,
                   'source_id', 'owner:' || d.id,
                   'source_version', 1,
                   'source_kind', 'owner',
                   'status', 'active',
                   'role', 'owner',
                   'grantor_actor_id', d.owner_actor_id,
                   'target', jsonb_build_object('kind', 'human', 'id', v_actor_id),
                   'provenance', jsonb_build_object('schema_version', 2, 'kind', 'owner'),
                   'created_at', d.created_at,
                   'updated_at', d.updated_at
               ))
               ELSE '[]'::jsonb END
        FROM granted g
        JOIN candidate_docs d
          ON d.id = g.document_id
        LEFT JOIN wiki_pages wp
          ON wp.document_id = d.id
        LEFT JOIN blocked_capture_docs bcd
          ON bcd.document_id = d.id
        WHERE bcd.document_id IS NULL;
    ELSE
        RETURN QUERY
        WITH requested_ids AS (
            SELECT DISTINCT req_id
            FROM unnest(p_document_ids) AS req(req_id)
            WHERE req_id IS NOT NULL
        ),
        owned_agents AS (
            SELECT reg.actor_id
            FROM public.agent_registrations reg
            WHERE reg.tenant_id = v_tenant_id
              AND COALESCE(
                  reg.user_artifact_owner_actor_id,
                  reg.represented_human_actor_id,
                  reg.created_by_actor_id
              ) = v_actor_id
        ),
        accessible_tasks AS (
            SELECT assignment.work_item_id
            FROM public.work_item_assignments assignment
            WHERE assignment.actor_id = v_actor_id
              AND assignment.tenant_id = v_tenant_id
            UNION
            SELECT reference.work_item_id
            FROM public.work_item_description_references reference
            WHERE reference.actor_id = v_actor_id
              AND reference.tenant_id = v_tenant_id
            UNION
            SELECT reference.work_item_id
            FROM public.work_item_comment_references reference
            WHERE reference.actor_id = v_actor_id
              AND reference.tenant_id = v_tenant_id
            UNION
            SELECT grant_row.work_item_id
            FROM public.work_item_access_grants grant_row
            WHERE grant_row.actor_id = v_actor_id
              AND grant_row.tenant_id = v_tenant_id
        ),
        raw_grants AS (
            SELECT d.id AS document_id, 4 AS role_rank
            FROM public.documents d
            WHERE d.tenant_id = v_tenant_id
              AND d.owner_actor_id = v_actor_id
              AND d.status = 'active'

            UNION ALL

            SELECT d.id AS document_id, 4 AS role_rank
            FROM owned_agents oa
            JOIN public.documents d
              ON d.tenant_id = v_tenant_id
             AND d.owner_actor_id = oa.actor_id
             AND d.status = 'active'
             AND d.owner_actor_kind = 'agent'

            UNION ALL

            SELECT collab.document_id,
                   CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
            FROM public.document_direct_collaborators collab
            WHERE collab.target_actor_id = v_actor_id
              AND collab.tenant_id = v_tenant_id
              AND collab.status = 'active'

            UNION ALL

            SELECT binding.document_id,
                   CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
            FROM public.active_room_members member
            JOIN public.rooms room
              ON room.id = member.room_id
             AND room.tenant_id = member.tenant_id
             AND room.deletion_started_at IS NULL
            JOIN public.document_context_bindings binding
              ON binding.room_id = member.room_id
             AND binding.tenant_id = member.tenant_id
             AND binding.status = 'active'
             AND binding.binding_kind = 'room'
            WHERE member.actor_id = v_actor_id
              AND member.tenant_id = v_tenant_id

            UNION ALL

            SELECT binding.document_id,
                   CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
            FROM public.document_context_bindings binding
            JOIN public.work_items item
              ON item.id = binding.work_item_id
             AND item.tenant_id = binding.tenant_id
            WHERE binding.tenant_id = v_tenant_id
              AND binding.status = 'active'
              AND binding.binding_kind = 'task'
              AND item.created_by_actor_id = v_actor_id

            UNION ALL

            SELECT binding.document_id,
                   CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
            FROM accessible_tasks ta
            JOIN public.work_items item
              ON item.id = ta.work_item_id
             AND item.tenant_id = v_tenant_id
            JOIN public.document_context_bindings binding
              ON binding.work_item_id = item.id
             AND binding.tenant_id = item.tenant_id
             AND binding.status = 'active'
             AND binding.binding_kind = 'task'

            UNION ALL

            SELECT binding.document_id,
                   CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END AS role_rank
            FROM public.personal_wikis wiki
            JOIN public.document_context_bindings binding
              ON binding.wiki_id = wiki.id
             AND binding.tenant_id = wiki.tenant_id
             AND binding.status = 'active'
             AND binding.binding_kind IN ('wiki_source', 'wiki_page')
            WHERE wiki.tenant_id = v_tenant_id
              AND wiki.owner_actor_id = v_actor_id
              AND wiki.deleted_at IS NULL
        ),
        granted AS (
            SELECT rg.document_id, MAX(rg.role_rank) AS role_rank
            FROM raw_grants rg
            JOIN requested_ids req ON req.req_id = rg.document_id
            GROUP BY rg.document_id
        ),
        tenant_captures AS MATERIALIZED (
            SELECT cap.id AS capture_id, cap.tenant_id, cap.room_id,
                   cap.created_by_actor_id, cap.created_at, cap.hidden_at,
                   cap.transcript_document_id, cap.document_id, cap.source_audio_document_id
            FROM public.capture_sessions cap
            WHERE cap.tenant_id = v_tenant_id
        ),
        capture_enterprise_blocked AS MATERIALIZED (
            SELECT true AS blocked
            FROM public.enterprise_memberships em
            WHERE em.tenant_id = v_tenant_id
              AND em.status IN ('suspended', 'offboarded')
              AND (em.actor_id = v_actor_id OR em.account_id = p_account_id)
            LIMIT 1
        ),
        capture_rooms AS MATERIALIZED (
            SELECT tc.capture_id, tc.tenant_id, tc.room_id,
                   tc.created_at, access_room.id AS access_room_id,
                   (
                       tc.created_by_actor_id = v_actor_id
                       AND (
                           access_room.direct_human_actor_id = v_actor_id
                           OR access_room.channel_human_actor_id = v_actor_id
                           OR (access_room.side_chat_kind = 'btw' AND access_room.owner_human_actor_id = v_actor_id)
                       )
                   ) AS is_personal_creator,
                   membership.membership_epoch_id,
                   membership.joined_at,
                   COALESCE(parent_floor.floor_room_seq, 0::bigint) AS parent_floor_seq,
                   COALESCE(room_floor.floor_room_seq, 0::bigint) AS room_floor_seq
            FROM tenant_captures tc
            LEFT JOIN capture_enterprise_blocked eb ON true
            JOIN public.rooms room
              ON room.id = tc.room_id
             AND room.tenant_id = tc.tenant_id
             AND room.deleted_at IS NULL
             AND room.deletion_started_at IS NULL
             AND (room.side_chat_kind <> 'btw' OR room.owner_human_actor_id = v_actor_id)
            JOIN public.rooms access_room
              ON access_room.id = COALESCE(room.parent_room_id, room.id)
             AND access_room.tenant_id = room.tenant_id
             AND access_room.parent_room_id IS NULL
             AND access_room.deleted_at IS NULL
             AND access_room.deletion_started_at IS NULL
             AND (access_room.side_chat_kind <> 'btw' OR access_room.owner_human_actor_id = v_actor_id)
            LEFT JOIN public.room_members membership
              ON membership.tenant_id = tc.tenant_id
             AND membership.room_id = access_room.id
             AND membership.actor_id = v_actor_id
            LEFT JOIN public.room_membership_event_floors parent_floor
              ON parent_floor.membership_epoch_id = membership.membership_epoch_id
             AND parent_floor.room_id = access_room.id
            LEFT JOIN public.room_membership_event_floors room_floor
              ON room_floor.membership_epoch_id = membership.membership_epoch_id
             AND room_floor.room_id = room.id
            WHERE tc.hidden_at IS NULL
              AND eb.blocked IS NULL
        ),
        capture_member_states AS (
            SELECT rms.room_id,
                   bool_or(rms.left_at IS NOT NULL AND (cr.membership_epoch_id IS NULL OR rms.participation_epoch_id IS NULL OR rms.participation_epoch_id = cr.membership_epoch_id)) AS departed_personal,
                   bool_or(rms.left_at IS NOT NULL AND rms.participation_epoch_id = cr.membership_epoch_id) AS departed_member,
                   bool_or(rms.left_at IS NOT NULL AND rms.participation_epoch_id IS DISTINCT FROM cr.membership_epoch_id) AS had_prior_departure
            FROM (SELECT DISTINCT cr0.access_room_id, cr0.membership_epoch_id FROM capture_rooms cr0) cr
            JOIN public.room_member_states rms
              ON rms.room_id = cr.access_room_id
             AND rms.actor_id = v_actor_id
            GROUP BY rms.room_id
        ),
        capture_rejoin_events AS (
            SELECT ev.room_id,
                   bool_or(
                       (ev.event_type = 'room.member.removed' AND ev.room_seq <= cr.parent_floor_seq)
                       OR (ev.event_type = 'room.participation.changed' AND ev.payload ->> 'status' = 'left' AND ev.room_seq <= cr.parent_floor_seq)
                   ) AS had_prior_exit,
                   COUNT(*) FILTER (WHERE ev.event_type = 'room.member.added') > 1 AS had_multi_add
            FROM (
                SELECT DISTINCT cr0.access_room_id, cr0.tenant_id, cr0.parent_floor_seq
                FROM capture_rooms cr0
                WHERE cr0.membership_epoch_id IS NOT NULL
                  AND (cr0.parent_floor_seq > 0 OR cr0.room_floor_seq > 0)
            ) cr
            JOIN public.room_events ev
              ON ev.room_id = cr.access_room_id
             AND ev.tenant_id = cr.tenant_id
             AND ev.resource_id = v_actor_id
             AND ev.event_type IN ('room.member.removed', 'room.participation.changed', 'room.member.added')
            GROUP BY ev.room_id
        ),
        capture_starting_seq AS (
            SELECT cr.capture_id, MIN(cap_ev.room_seq) AS starting_room_seq
            FROM (
                SELECT DISTINCT cr0.capture_id, cr0.room_id, cr0.tenant_id
                FROM capture_rooms cr0
                WHERE cr0.membership_epoch_id IS NOT NULL
                  AND cr0.room_floor_seq > 0
            ) cr
            JOIN public.room_events cap_ev
              ON cap_ev.room_id = cr.room_id
             AND cap_ev.tenant_id = cr.tenant_id
             AND cap_ev.event_type = 'capture.session.changed'
             AND cap_ev.payload ->> 'status' = 'starting'
             AND cap_ev.resource_id = cr.capture_id
            GROUP BY cr.capture_id
        ),
        allowed_captures AS (
            SELECT cr.capture_id
            FROM capture_rooms cr
            LEFT JOIN capture_member_states cms ON cms.room_id = cr.access_room_id
            LEFT JOIN capture_rejoin_events cre ON cre.room_id = cr.access_room_id
            LEFT JOIN capture_starting_seq css ON css.capture_id = cr.capture_id
            WHERE (cr.is_personal_creator AND NOT COALESCE(cms.departed_personal, false))
               OR (
                   cr.membership_epoch_id IS NOT NULL
                   AND NOT COALESCE(cms.departed_member, false)
                   AND (
                       (cr.parent_floor_seq = 0 AND cr.room_floor_seq = 0)
                       OR NOT (
                           COALESCE(cms.had_prior_departure, false)
                           OR COALESCE(cre.had_prior_exit, false)
                           OR COALESCE(cre.had_multi_add, false)
                       )
                       OR (
                           CASE
                               WHEN cr.room_floor_seq > 0 THEN
                                   CASE
                                       WHEN css.starting_room_seq IS NOT NULL THEN css.starting_room_seq > cr.room_floor_seq
                                       ELSE cr.created_at >= cr.joined_at
                                   END
                               ELSE cr.created_at >= cr.joined_at
                           END
                       )
                   )
               )
        ),
        blocked_capture_docs AS (
            SELECT DISTINCT doc_ids.document_id
            FROM tenant_captures tc
            LEFT JOIN allowed_captures ac ON ac.capture_id = tc.capture_id
            CROSS JOIN LATERAL (
                VALUES (tc.transcript_document_id), (tc.document_id), (tc.source_audio_document_id)
            ) AS doc_ids(document_id)
            WHERE ac.capture_id IS NULL
              AND doc_ids.document_id IS NOT NULL
        ),
        wiki_pages AS (
            SELECT DISTINCT page.document_id
            FROM public.document_context_bindings page
            WHERE page.tenant_id = v_tenant_id
              AND page.binding_kind = 'wiki_page'
        )
        SELECT d.id,
               v_tenant_id,
               v_actor_id,
               v_actor_kind,
               v_actor_display_name,
               true,
               (wp.document_id IS NULL) AND g.role_rank >= 2,
               (wp.document_id IS NULL) AND g.role_rank >= 3,
               true,
               CASE
                   WHEN wp.document_id IS NOT NULL THEN 'viewer'
                   WHEN g.role_rank = 4 THEN 'owner'
                   WHEN g.role_rank = 3 THEN 'manager'
                   WHEN g.role_rank = 2 THEN 'editor'
                   ELSE 'viewer'
               END,
               CASE WHEN d.owner_actor_id = v_actor_id THEN jsonb_build_array(jsonb_build_object(
                   'schema_version', 2,
                   'source_id', 'owner:' || d.id,
                   'source_version', 1,
                   'source_kind', 'owner',
                   'status', 'active',
                   'role', 'owner',
                   'grantor_actor_id', d.owner_actor_id,
                   'target', jsonb_build_object('kind', 'human', 'id', v_actor_id),
                   'provenance', jsonb_build_object('schema_version', 2, 'kind', 'owner'),
                   'created_at', d.created_at,
                   'updated_at', d.updated_at
               ))
               ELSE '[]'::jsonb END
        FROM granted g
        JOIN public.documents d
          ON d.id = g.document_id
         AND d.tenant_id = v_tenant_id
         AND d.status = 'active'
        LEFT JOIN wiki_pages wp
          ON wp.document_id = d.id
        LEFT JOIN blocked_capture_docs bcd
          ON bcd.document_id = d.id
        WHERE bcd.document_id IS NULL;
    END IF;
END;
$$;
-- +goose StatementEnd

-- 6. Harden memory_source.human_can_read_document: enforce enterprise
-- suspension/offboarding exclusion alongside hardened resolve_human_document_access_v2.
-- +goose StatementBegin
CREATE OR REPLACE FUNCTION memory_source.human_can_read_document(p_actor_id text, p_tenant_id text, p_document_id text) RETURNS boolean
    LANGUAGE sql STABLE
    AS $$
SELECT EXISTS (
    SELECT 1
    FROM public.actors principal
    CROSS JOIN LATERAL public.resolve_human_document_access_v2(principal.account_id, p_document_id) access
    WHERE principal.id = p_actor_id
      AND principal.tenant_id = p_tenant_id
      AND principal.kind = 'human'
      AND principal.account_id IS NOT NULL
      AND access.tenant_id = p_tenant_id
      AND access.can_read
      AND NOT EXISTS (
          SELECT 1
          FROM public.enterprise_memberships em
          WHERE em.tenant_id = principal.tenant_id
            AND em.actor_id = principal.id
            AND em.status IN ('suspended', 'offboarded')
      )
      AND NOT EXISTS (
          SELECT 1
          FROM public.enterprise_memberships em
          WHERE em.tenant_id = principal.tenant_id
            AND em.account_id = principal.account_id
            AND em.status IN ('suspended', 'offboarded')
      )
)
$$;
-- +goose StatementEnd

-- +goose Down

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION memory_source.human_can_read_document(p_actor_id text, p_tenant_id text, p_document_id text) RETURNS boolean
    LANGUAGE sql STABLE
    AS $$
SELECT EXISTS (
    SELECT 1
    FROM actors principal
    CROSS JOIN LATERAL public.resolve_human_document_access_v2(principal.account_id, p_document_id) access
    WHERE principal.id = p_actor_id
      AND principal.tenant_id = p_tenant_id
      AND principal.kind = 'human'
      AND principal.account_id IS NOT NULL
      AND access.tenant_id = p_tenant_id
      AND access.can_read
)
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.resolve_human_documents_access_v2(
    p_account_id text,
    p_document_ids text[] DEFAULT NULL
)
RETURNS TABLE(
    document_id text,
    tenant_id text,
    actor_id text,
    actor_kind text,
    actor_display_name text,
    can_read boolean,
    can_write boolean,
    can_manage boolean,
    can_comment boolean,
    content_role text,
    access_sources jsonb
)
    LANGUAGE plpgsql STABLE ROWS 500
    AS $$
DECLARE
    v_actor_id text;
    v_tenant_id text;
    v_actor_kind text;
    v_actor_display_name text;
    v_candidate_count integer;
BEGIN
    IF p_account_id IS NULL OR p_account_id = '' THEN
        RETURN;
    END IF;

    IF p_document_ids IS NOT NULL THEN
        v_candidate_count := cardinality(p_document_ids);
        IF v_candidate_count = 0 THEN
            RETURN;
        END IF;
    END IF;

    SELECT actor.id, actor.tenant_id, actor.kind, actor.display_name
    INTO v_actor_id, v_tenant_id, v_actor_kind, v_actor_display_name
    FROM public.actors actor
    WHERE actor.account_id = p_account_id
      AND actor.kind = 'human';

    IF NOT FOUND THEN
        RETURN;
    END IF;

    IF p_document_ids IS NULL THEN
        RETURN QUERY
        WITH owned_agents AS (
            SELECT reg.actor_id
            FROM public.agent_registrations reg
            WHERE reg.tenant_id = v_tenant_id
              AND COALESCE(
                  reg.user_artifact_owner_actor_id,
                  reg.represented_human_actor_id,
                  reg.created_by_actor_id
              ) = v_actor_id
        ),
        accessible_tasks AS (
            SELECT assignment.work_item_id
            FROM public.work_item_assignments assignment
            WHERE assignment.actor_id = v_actor_id
              AND assignment.tenant_id = v_tenant_id
            UNION
            SELECT reference.work_item_id
            FROM public.work_item_description_references reference
            WHERE reference.actor_id = v_actor_id
              AND reference.tenant_id = v_tenant_id
            UNION
            SELECT reference.work_item_id
            FROM public.work_item_comment_references reference
            WHERE reference.actor_id = v_actor_id
              AND reference.tenant_id = v_tenant_id
            UNION
            SELECT grant_row.work_item_id
            FROM public.work_item_access_grants grant_row
            WHERE grant_row.actor_id = v_actor_id
              AND grant_row.tenant_id = v_tenant_id
        ),
        raw_grants AS (
            SELECT d.id AS document_id, 4 AS role_rank
            FROM public.documents d
            WHERE d.tenant_id = v_tenant_id
              AND d.owner_actor_id = v_actor_id
              AND d.status = 'active'

            UNION ALL

            SELECT d.id AS document_id, 4 AS role_rank
            FROM owned_agents oa
            JOIN public.documents d
              ON d.tenant_id = v_tenant_id
             AND d.owner_actor_id = oa.actor_id
             AND d.status = 'active'
             AND d.owner_actor_kind = 'agent'

            UNION ALL

            SELECT collab.document_id,
                   CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
            FROM public.document_direct_collaborators collab
            WHERE collab.target_actor_id = v_actor_id
              AND collab.tenant_id = v_tenant_id
              AND collab.status = 'active'

            UNION ALL

            SELECT binding.document_id,
                   CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
            FROM public.active_room_members member
            JOIN public.rooms room
              ON room.id = member.room_id
             AND room.tenant_id = member.tenant_id
             AND room.deletion_started_at IS NULL
            JOIN public.document_context_bindings binding
              ON binding.room_id = member.room_id
             AND binding.tenant_id = member.tenant_id
             AND binding.status = 'active'
             AND binding.binding_kind = 'room'
            WHERE member.actor_id = v_actor_id
              AND member.tenant_id = v_tenant_id

            UNION ALL

            SELECT binding.document_id,
                   CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
            FROM public.document_context_bindings binding
            JOIN public.work_items item
              ON item.id = binding.work_item_id
             AND item.tenant_id = binding.tenant_id
            WHERE binding.tenant_id = v_tenant_id
              AND binding.status = 'active'
              AND binding.binding_kind = 'task'
              AND item.created_by_actor_id = v_actor_id

            UNION ALL

            SELECT binding.document_id,
                   CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
            FROM accessible_tasks ta
            JOIN public.work_items item
              ON item.id = ta.work_item_id
             AND item.tenant_id = v_tenant_id
            JOIN public.document_context_bindings binding
              ON binding.work_item_id = item.id
             AND binding.tenant_id = item.tenant_id
             AND binding.status = 'active'
             AND binding.binding_kind = 'task'

            UNION ALL

            SELECT binding.document_id,
                   CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END AS role_rank
            FROM public.personal_wikis wiki
            JOIN public.document_context_bindings binding
              ON binding.wiki_id = wiki.id
             AND binding.tenant_id = wiki.tenant_id
             AND binding.status = 'active'
             AND binding.binding_kind IN ('wiki_source', 'wiki_page')
            WHERE wiki.tenant_id = v_tenant_id
              AND wiki.owner_actor_id = v_actor_id
              AND wiki.deleted_at IS NULL
        ),
        granted AS (
            SELECT rg.document_id, MAX(rg.role_rank) AS role_rank
            FROM raw_grants rg
            GROUP BY rg.document_id
        ),
        wiki_pages AS (
            SELECT DISTINCT page.document_id
            FROM public.document_context_bindings page
            WHERE page.tenant_id = v_tenant_id
              AND page.binding_kind = 'wiki_page'
        )
        SELECT d.id,
               v_tenant_id,
               v_actor_id,
               v_actor_kind,
               v_actor_display_name,
               true,
               (wp.document_id IS NULL) AND g.role_rank >= 2,
               (wp.document_id IS NULL) AND g.role_rank >= 3,
               true,
               CASE
                   WHEN wp.document_id IS NOT NULL THEN 'viewer'
                   WHEN g.role_rank = 4 THEN 'owner'
                   WHEN g.role_rank = 3 THEN 'manager'
                   WHEN g.role_rank = 2 THEN 'editor'
                   ELSE 'viewer'
               END,
               CASE WHEN d.owner_actor_id = v_actor_id THEN jsonb_build_array(jsonb_build_object(
                   'schema_version', 2,
                   'source_id', 'owner:' || d.id,
                   'source_version', 1,
                   'source_kind', 'owner',
                   'status', 'active',
                   'role', 'owner',
                   'grantor_actor_id', d.owner_actor_id,
                   'target', jsonb_build_object('kind', 'human', 'id', v_actor_id),
                   'provenance', jsonb_build_object('schema_version', 2, 'kind', 'owner'),
                   'created_at', d.created_at,
                   'updated_at', d.updated_at
               ))
               ELSE '[]'::jsonb END
        FROM granted g
        JOIN public.documents d
          ON d.id = g.document_id
         AND d.tenant_id = v_tenant_id
         AND d.status = 'active'
        LEFT JOIN wiki_pages wp
          ON wp.document_id = d.id;
    ELSIF v_candidate_count <= 200 THEN
        RETURN QUERY
        WITH candidate_docs AS MATERIALIZED (
            SELECT d.id,
                   d.tenant_id,
                   d.owner_actor_id,
                   d.owner_actor_kind,
                   d.created_at,
                   d.updated_at
            FROM (
                SELECT DISTINCT req_id
                FROM unnest(p_document_ids) AS req(req_id)
                WHERE req_id IS NOT NULL
            ) req
            JOIN public.documents d
              ON d.id = req.req_id
             AND d.tenant_id = v_tenant_id
             AND d.status = 'active'
        ),
        candidate_task_bindings AS MATERIALIZED (
            SELECT d.id AS document_id,
                   binding.work_item_id,
                   binding.tenant_id,
                   CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
            FROM candidate_docs d
            JOIN public.document_context_bindings binding
              ON binding.document_id = d.id
             AND binding.tenant_id = d.tenant_id
             AND binding.status = 'active'
             AND binding.binding_kind = 'task'
            WHERE d.owner_actor_id <> v_actor_id
        ),
        raw_grants AS (
            SELECT d.id AS document_id, 4 AS role_rank
            FROM candidate_docs d
            WHERE d.owner_actor_id = v_actor_id

            UNION ALL

            SELECT d.id AS document_id, 4 AS role_rank
            FROM candidate_docs d
            JOIN public.agent_registrations reg
              ON reg.actor_id = d.owner_actor_id
             AND reg.tenant_id = d.tenant_id
            WHERE d.owner_actor_id <> v_actor_id
              AND d.owner_actor_kind = 'agent'
              AND COALESCE(
                  reg.user_artifact_owner_actor_id,
                  reg.represented_human_actor_id,
                  reg.created_by_actor_id
              ) = v_actor_id

            UNION ALL

            SELECT d.id AS document_id,
                   CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
            FROM candidate_docs d
            JOIN public.document_direct_collaborators collab
              ON collab.document_id = d.id
             AND collab.target_actor_id = v_actor_id
             AND collab.tenant_id = d.tenant_id
             AND collab.status = 'active'
            WHERE d.owner_actor_id <> v_actor_id

            UNION ALL

            SELECT d.id AS document_id,
                   CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
            FROM candidate_docs d
            JOIN public.document_context_bindings binding
              ON binding.document_id = d.id
             AND binding.tenant_id = d.tenant_id
             AND binding.status = 'active'
             AND binding.binding_kind = 'room'
            JOIN public.active_room_members member
              ON member.room_id = binding.room_id
             AND member.actor_id = v_actor_id
             AND member.tenant_id = binding.tenant_id
            JOIN public.rooms room
              ON room.id = binding.room_id
             AND room.tenant_id = binding.tenant_id
             AND room.deletion_started_at IS NULL
            WHERE d.owner_actor_id <> v_actor_id

            UNION ALL

            SELECT tb.document_id, tb.role_rank
            FROM candidate_task_bindings tb
            JOIN public.work_items item
              ON item.id = tb.work_item_id
             AND item.tenant_id = tb.tenant_id
            WHERE item.created_by_actor_id = v_actor_id

            UNION ALL

            SELECT tb.document_id, tb.role_rank
            FROM candidate_task_bindings tb
            JOIN public.work_items item
              ON item.id = tb.work_item_id
             AND item.tenant_id = tb.tenant_id
            JOIN public.work_item_assignments assignment
              ON assignment.work_item_id = item.id
             AND assignment.tenant_id = item.tenant_id
             AND assignment.actor_id = v_actor_id

            UNION ALL

            SELECT tb.document_id, tb.role_rank
            FROM candidate_task_bindings tb
            JOIN public.work_items item
              ON item.id = tb.work_item_id
             AND item.tenant_id = tb.tenant_id
            JOIN public.work_item_description_references reference
              ON reference.work_item_id = item.id
             AND reference.tenant_id = item.tenant_id
             AND reference.actor_id = v_actor_id

            UNION ALL

            SELECT tb.document_id, tb.role_rank
            FROM candidate_task_bindings tb
            JOIN public.work_items item
              ON item.id = tb.work_item_id
             AND item.tenant_id = tb.tenant_id
            JOIN public.work_item_comment_references reference
              ON reference.work_item_id = item.id
             AND reference.tenant_id = item.tenant_id
             AND reference.actor_id = v_actor_id

            UNION ALL

            SELECT tb.document_id, tb.role_rank
            FROM candidate_task_bindings tb
            JOIN public.work_items item
              ON item.id = tb.work_item_id
             AND item.tenant_id = tb.tenant_id
            JOIN public.work_item_access_grants grant_row
              ON grant_row.work_item_id = item.id
             AND grant_row.tenant_id = item.tenant_id
             AND grant_row.actor_id = v_actor_id

            UNION ALL

            SELECT d.id AS document_id,
                   CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END AS role_rank
            FROM candidate_docs d
            JOIN public.document_context_bindings binding
              ON binding.document_id = d.id
             AND binding.tenant_id = d.tenant_id
             AND binding.status = 'active'
             AND binding.binding_kind IN ('wiki_source', 'wiki_page')
            JOIN public.personal_wikis wiki
              ON wiki.id = binding.wiki_id
             AND wiki.tenant_id = binding.tenant_id
             AND wiki.deleted_at IS NULL
             AND wiki.owner_actor_id = v_actor_id
            WHERE d.owner_actor_id <> v_actor_id
        ),
        granted AS (
            SELECT rg.document_id, MAX(rg.role_rank) AS role_rank
            FROM raw_grants rg
            GROUP BY rg.document_id
        ),
        wiki_pages AS (
            SELECT DISTINCT page.document_id
            FROM public.document_context_bindings page
            WHERE page.tenant_id = v_tenant_id
              AND page.binding_kind = 'wiki_page'
              AND page.document_id = ANY(p_document_ids)
        )
        SELECT d.id,
               v_tenant_id,
               v_actor_id,
               v_actor_kind,
               v_actor_display_name,
               true,
               (wp.document_id IS NULL) AND g.role_rank >= 2,
               (wp.document_id IS NULL) AND g.role_rank >= 3,
               true,
               CASE
                   WHEN wp.document_id IS NOT NULL THEN 'viewer'
                   WHEN g.role_rank = 4 THEN 'owner'
                   WHEN g.role_rank = 3 THEN 'manager'
                   WHEN g.role_rank = 2 THEN 'editor'
                   ELSE 'viewer'
               END,
               CASE WHEN d.owner_actor_id = v_actor_id THEN jsonb_build_array(jsonb_build_object(
                   'schema_version', 2,
                   'source_id', 'owner:' || d.id,
                   'source_version', 1,
                   'source_kind', 'owner',
                   'status', 'active',
                   'role', 'owner',
                   'grantor_actor_id', d.owner_actor_id,
                   'target', jsonb_build_object('kind', 'human', 'id', v_actor_id),
                   'provenance', jsonb_build_object('schema_version', 2, 'kind', 'owner'),
                   'created_at', d.created_at,
                   'updated_at', d.updated_at
               ))
               ELSE '[]'::jsonb END
        FROM granted g
        JOIN candidate_docs d
          ON d.id = g.document_id
        LEFT JOIN wiki_pages wp
          ON wp.document_id = d.id;
    ELSE
        RETURN QUERY
        WITH requested_ids AS (
            SELECT DISTINCT req_id
            FROM unnest(p_document_ids) AS req(req_id)
            WHERE req_id IS NOT NULL
        ),
        owned_agents AS (
            SELECT reg.actor_id
            FROM public.agent_registrations reg
            WHERE reg.tenant_id = v_tenant_id
              AND COALESCE(
                  reg.user_artifact_owner_actor_id,
                  reg.represented_human_actor_id,
                  reg.created_by_actor_id
              ) = v_actor_id
        ),
        accessible_tasks AS (
            SELECT assignment.work_item_id
            FROM public.work_item_assignments assignment
            WHERE assignment.actor_id = v_actor_id
              AND assignment.tenant_id = v_tenant_id
            UNION
            SELECT reference.work_item_id
            FROM public.work_item_description_references reference
            WHERE reference.actor_id = v_actor_id
              AND reference.tenant_id = v_tenant_id
            UNION
            SELECT reference.work_item_id
            FROM public.work_item_comment_references reference
            WHERE reference.actor_id = v_actor_id
              AND reference.tenant_id = v_tenant_id
            UNION
            SELECT grant_row.work_item_id
            FROM public.work_item_access_grants grant_row
            WHERE grant_row.actor_id = v_actor_id
              AND grant_row.tenant_id = v_tenant_id
        ),
        raw_grants AS (
            SELECT d.id AS document_id, 4 AS role_rank
            FROM public.documents d
            WHERE d.tenant_id = v_tenant_id
              AND d.owner_actor_id = v_actor_id
              AND d.status = 'active'

            UNION ALL

            SELECT d.id AS document_id, 4 AS role_rank
            FROM owned_agents oa
            JOIN public.documents d
              ON d.tenant_id = v_tenant_id
             AND d.owner_actor_id = oa.actor_id
             AND d.status = 'active'
             AND d.owner_actor_kind = 'agent'

            UNION ALL

            SELECT collab.document_id,
                   CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
            FROM public.document_direct_collaborators collab
            WHERE collab.target_actor_id = v_actor_id
              AND collab.tenant_id = v_tenant_id
              AND collab.status = 'active'

            UNION ALL

            SELECT binding.document_id,
                   CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
            FROM public.active_room_members member
            JOIN public.rooms room
              ON room.id = member.room_id
             AND room.tenant_id = member.tenant_id
             AND room.deletion_started_at IS NULL
            JOIN public.document_context_bindings binding
              ON binding.room_id = member.room_id
             AND binding.tenant_id = member.tenant_id
             AND binding.status = 'active'
             AND binding.binding_kind = 'room'
            WHERE member.actor_id = v_actor_id
              AND member.tenant_id = v_tenant_id

            UNION ALL

            SELECT binding.document_id,
                   CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
            FROM public.document_context_bindings binding
            JOIN public.work_items item
              ON item.id = binding.work_item_id
             AND item.tenant_id = binding.tenant_id
            WHERE binding.tenant_id = v_tenant_id
              AND binding.status = 'active'
              AND binding.binding_kind = 'task'
              AND item.created_by_actor_id = v_actor_id

            UNION ALL

            SELECT binding.document_id,
                   CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END AS role_rank
            FROM accessible_tasks ta
            JOIN public.work_items item
              ON item.id = ta.work_item_id
             AND item.tenant_id = v_tenant_id
            JOIN public.document_context_bindings binding
              ON binding.work_item_id = item.id
             AND binding.tenant_id = item.tenant_id
             AND binding.status = 'active'
             AND binding.binding_kind = 'task'

            UNION ALL

            SELECT binding.document_id,
                   CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END AS role_rank
            FROM public.personal_wikis wiki
            JOIN public.document_context_bindings binding
              ON binding.wiki_id = wiki.id
             AND binding.tenant_id = wiki.tenant_id
             AND binding.status = 'active'
             AND binding.binding_kind IN ('wiki_source', 'wiki_page')
            WHERE wiki.tenant_id = v_tenant_id
              AND wiki.owner_actor_id = v_actor_id
              AND wiki.deleted_at IS NULL
        ),
        granted AS (
            SELECT rg.document_id, MAX(rg.role_rank) AS role_rank
            FROM raw_grants rg
            JOIN requested_ids req ON req.req_id = rg.document_id
            GROUP BY rg.document_id
        ),
        wiki_pages AS (
            SELECT DISTINCT page.document_id
            FROM public.document_context_bindings page
            WHERE page.tenant_id = v_tenant_id
              AND page.binding_kind = 'wiki_page'
        )
        SELECT d.id,
               v_tenant_id,
               v_actor_id,
               v_actor_kind,
               v_actor_display_name,
               true,
               (wp.document_id IS NULL) AND g.role_rank >= 2,
               (wp.document_id IS NULL) AND g.role_rank >= 3,
               true,
               CASE
                   WHEN wp.document_id IS NOT NULL THEN 'viewer'
                   WHEN g.role_rank = 4 THEN 'owner'
                   WHEN g.role_rank = 3 THEN 'manager'
                   WHEN g.role_rank = 2 THEN 'editor'
                   ELSE 'viewer'
               END,
               CASE WHEN d.owner_actor_id = v_actor_id THEN jsonb_build_array(jsonb_build_object(
                   'schema_version', 2,
                   'source_id', 'owner:' || d.id,
                   'source_version', 1,
                   'source_kind', 'owner',
                   'status', 'active',
                   'role', 'owner',
                   'grantor_actor_id', d.owner_actor_id,
                   'target', jsonb_build_object('kind', 'human', 'id', v_actor_id),
                   'provenance', jsonb_build_object('schema_version', 2, 'kind', 'owner'),
                   'created_at', d.created_at,
                   'updated_at', d.updated_at
               ))
               ELSE '[]'::jsonb END
        FROM granted g
        JOIN public.documents d
          ON d.id = g.document_id
         AND d.tenant_id = v_tenant_id
         AND d.status = 'active'
        LEFT JOIN wiki_pages wp
          ON wp.document_id = d.id;
    END IF;
END;
$$;
-- +goose StatementEnd

-- +goose StatementBegin
CREATE OR REPLACE FUNCTION public.resolve_human_document_access_v2(p_account_id text, p_document_id text)
RETURNS TABLE(
    tenant_id text,
    actor_id text,
    actor_kind text,
    actor_display_name text,
    can_read boolean,
    can_write boolean,
    can_manage boolean,
    can_comment boolean,
    content_role text,
    access_sources jsonb
)
    LANGUAGE sql STABLE
    AS $$
SELECT principal.tenant_id,
       principal.id,
       principal.kind,
       principal.display_name,
       true,
       NOT target.read_only AND effective.role IN ('owner', 'manager', 'editor'),
       NOT target.read_only AND effective.role IN ('owner', 'manager'),
       true,
       CASE WHEN target.read_only THEN 'viewer' ELSE effective.role END,
       CASE WHEN document.owner_actor_id = principal.id THEN jsonb_build_array(jsonb_build_object(
         'schema_version', 2, 'source_id', 'owner:' || document.id,
         'source_version', 1, 'source_kind', 'owner', 'status', 'active', 'role', 'owner',
         'grantor_actor_id', document.owner_actor_id,
         'target', jsonb_build_object('kind', 'human', 'id', principal.id),
         'provenance', jsonb_build_object('schema_version', 2, 'kind', 'owner'),
         'created_at', document.created_at, 'updated_at', document.updated_at))
       ELSE '[]'::jsonb END
FROM documents document
JOIN actors principal
  ON principal.account_id = p_account_id
 AND principal.kind = 'human'
 AND principal.tenant_id = document.tenant_id
CROSS JOIN LATERAL (
    SELECT GREATEST(
        CASE WHEN document.owner_actor_id = principal.id THEN 4 ELSE 0 END,
        CASE WHEN document.owner_actor_kind = 'agent' AND EXISTS (
            SELECT 1 FROM agent_registrations reg
            WHERE reg.actor_id = document.owner_actor_id
              AND reg.tenant_id = document.tenant_id
              AND COALESCE(
                  reg.user_artifact_owner_actor_id,
                  reg.represented_human_actor_id,
                  reg.created_by_actor_id
              ) = principal.id
        ) THEN 4 ELSE 0 END,
        COALESCE((
            SELECT MAX(CASE collab.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
            FROM document_direct_collaborators collab
            WHERE collab.document_id = document.id
              AND collab.tenant_id = document.tenant_id
              AND collab.target_actor_id = principal.id
              AND collab.status = 'active'
        ), 0),
        COALESCE((
            SELECT MAX(CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
            FROM document_context_bindings binding
            JOIN rooms room
              ON room.id = binding.room_id
             AND room.tenant_id = binding.tenant_id
             AND room.deletion_started_at IS NULL
            JOIN active_room_members member
              ON member.room_id = binding.room_id
             AND member.tenant_id = binding.tenant_id
             AND member.actor_id = principal.id
            WHERE binding.document_id = document.id
              AND binding.tenant_id = document.tenant_id
              AND binding.status = 'active'
              AND binding.binding_kind = 'room'
        ), 0),
        COALESCE((
            SELECT MAX(CASE binding.role WHEN 'manager' THEN 3 WHEN 'editor' THEN 2 ELSE 1 END)
            FROM document_context_bindings binding
            JOIN work_items item
              ON item.id = binding.work_item_id
             AND item.tenant_id = binding.tenant_id
            WHERE binding.document_id = document.id
              AND binding.tenant_id = document.tenant_id
              AND binding.status = 'active'
              AND binding.binding_kind = 'task'
              AND (
                  item.created_by_actor_id = principal.id
                  OR EXISTS (SELECT 1 FROM work_item_assignments assignment
                      WHERE assignment.work_item_id = item.id
                        AND assignment.tenant_id = item.tenant_id
                        AND assignment.actor_id = principal.id)
                  OR EXISTS (SELECT 1 FROM work_item_description_references reference
                      WHERE reference.work_item_id = item.id
                        AND reference.tenant_id = item.tenant_id
                        AND reference.actor_id = principal.id)
                  OR EXISTS (SELECT 1 FROM work_item_comment_references reference
                      WHERE reference.work_item_id = item.id
                        AND reference.tenant_id = item.tenant_id
                        AND reference.actor_id = principal.id)
                  OR EXISTS (SELECT 1 FROM work_item_access_grants grant_row
                      WHERE grant_row.work_item_id = item.id
                        AND grant_row.tenant_id = item.tenant_id
                        AND grant_row.actor_id = principal.id)
              )
        ), 0),
        COALESCE((
            SELECT MAX(CASE WHEN binding.binding_kind = 'wiki_source' THEN 4 ELSE 1 END)
            FROM document_context_bindings binding
            JOIN personal_wikis wiki
              ON wiki.id = binding.wiki_id
             AND wiki.tenant_id = binding.tenant_id
             AND wiki.deleted_at IS NULL
             AND wiki.owner_actor_id = principal.id
            WHERE binding.document_id = document.id
              AND binding.tenant_id = document.tenant_id
              AND binding.status = 'active'
              AND binding.binding_kind IN ('wiki_source', 'wiki_page')
        ), 0)
    ) AS role_rank
) granted
CROSS JOIN LATERAL (
    SELECT CASE granted.role_rank
        WHEN 4 THEN 'owner'
        WHEN 3 THEN 'manager'
        WHEN 2 THEN 'editor'
        WHEN 1 THEN 'viewer'
    END AS role
) effective
CROSS JOIN LATERAL (
    SELECT EXISTS (
        SELECT 1 FROM document_context_bindings page
        WHERE page.document_id = document.id
          AND page.tenant_id = document.tenant_id
          AND page.binding_kind = 'wiki_page'
    ) AS read_only
) target
WHERE document.id = p_document_id
  AND document.status = 'active'
  AND granted.role_rank > 0
$$;
-- +goose StatementEnd

CREATE OR REPLACE VIEW memory_source.meeting_summary_inputs AS
SELECT
    recording.*,
    account.generation_language AS output_language,
    COALESCE(memo.memo_markdown, '')::text AS owner_memo_markdown,
    memo.updated_at AS owner_memo_updated_at,
    COALESCE(cfg.template_id, series.template_id, pref.default_template_id, 'auto')::text AS summary_template_id,
    COALESCE(cfg.length_mode, series.length_mode, pref.default_length_mode, 'standard')::text AS summary_length_mode,
    COALESCE(pref.auto_format_instructions, '')::text AS auto_format_instructions,
    COALESCE(pref.auto_format_variables, '[]'::jsonb) AS auto_format_variables,
    COALESCE(pref.auto_summarize_meetings, true) AS auto_summarize_meetings,
    cfg.manual_requested_at AS manual_summary_requested_at,
    rev.updated_at AS transcript_revision_updated_at,
    COALESCE(tpl.name_en, '')::text AS summary_template_name_en,
    COALESCE(tpl.sections, '[]'::jsonb) AS summary_template_sections,
    COALESCE(tpl.prompt_instructions, '')::text AS summary_template_prompt_instructions,
    COALESCE(tpl.allowed_variables, '[]'::jsonb) AS summary_template_allowed_variables,
    COALESCE(
        (
            SELECT jsonb_agg(b.display_name ORDER BY b.is_self DESC, b.speaker_id)
            FROM public.meeting_speaker_bindings b
            WHERE b.tenant_id = recording.tenant_id
              AND b.owner_actor_id = subject.represented_human_actor_id
              AND b.capture_session_id = recording.capture_id
              AND length(btrim(b.display_name)) > 0
        ),
        CASE
            WHEN length(btrim(COALESCE(pref.self_speaker_display_name, ''))) > 0
                THEN jsonb_build_array(btrim(pref.self_speaker_display_name))
            WHEN length(btrim(COALESCE(recording.creator_name, ''))) > 0
                THEN jsonb_build_array(btrim(recording.creator_name))
            ELSE '[]'::jsonb
        END
    ) AS summary_attendees,
    COALESCE(vs.custom_vocabulary, '[]'::jsonb) AS custom_vocabulary,
    vs.summary_output_language AS summary_output_language
FROM memory_source.subject_recordings recording
JOIN public.capture_sessions capture
  ON capture.id = recording.capture_id AND capture.tenant_id = recording.tenant_id
JOIN memory_source.another_me_subjects subject
  ON subject.agent_management_id = recording.agent_management_id AND subject.tenant_id = recording.tenant_id
LEFT JOIN public.accounts account
  ON account.id = subject.represented_human_account_id
LEFT JOIN public.voice_settings vs
  ON vs.account_id = subject.represented_human_account_id
 AND vs.tenant_id = recording.tenant_id
LEFT JOIN public.meeting_memos memo
  ON memo.tenant_id = recording.tenant_id
 AND memo.owner_actor_id = subject.represented_human_actor_id
 AND memo.capture_session_id = recording.capture_id
LEFT JOIN public.meeting_workspace_preferences pref
  ON pref.tenant_id = recording.tenant_id
 AND pref.owner_actor_id = subject.represented_human_actor_id
LEFT JOIN public.meeting_summary_configs cfg
  ON cfg.tenant_id = recording.tenant_id
 AND cfg.owner_actor_id = subject.represented_human_actor_id
 AND cfg.capture_session_id = recording.capture_id
LEFT JOIN public.meeting_series_template_defaults series
  ON series.tenant_id = recording.tenant_id
 AND series.owner_actor_id = subject.represented_human_actor_id
 AND series.calendar_series_id = cfg.calendar_series_id
LEFT JOIN public.meeting_summary_templates tpl
  ON tpl.tenant_id = recording.tenant_id
 AND tpl.owner_actor_id = subject.represented_human_actor_id
 AND tpl.id = COALESCE(cfg.template_id, series.template_id, pref.default_template_id, 'auto')
LEFT JOIN public.meeting_transcript_revisions rev
  ON rev.tenant_id = recording.tenant_id
 AND rev.owner_actor_id = subject.represented_human_actor_id
 AND rev.capture_session_id = recording.capture_id
WHERE capture.quick_notes_state IS DISTINCT FROM 'pending'
   OR recording.ready_at <= now() - interval '12 minutes';

CREATE OR REPLACE VIEW memory_source.subject_recordings AS
 SELECT subject.agent_management_id,
    capture.id AS capture_id,
    capture.tenant_id,
    capture.room_id,
    room.name AS room_name,
    version.document_id,
    version.id AS version_id,
    version.sha256,
    version.size_bytes,
    capture.created_at AS started_at,
    GREATEST(capture.updated_at, version.created_at) AS ready_at,
    document.created_at AS source_date_at,
    (capture.transcript_end_offset_ms - capture.transcript_start_offset_ms) AS duration_ms,
    creator.id AS creator_id,
    creator.display_name AS creator_name,
    (EXISTS ( SELECT 1
           FROM public.active_room_members member
          WHERE ((member.tenant_id = capture.tenant_id) AND (member.room_id = capture.room_id) AND (member.actor_id = subject.agent_actor_id)))) AS agent_is_member,
    (EXISTS ( SELECT 1
           FROM public.active_room_members member
          WHERE ((member.tenant_id = capture.tenant_id) AND (member.room_id = capture.room_id) AND (member.actor_id = subject.represented_human_actor_id)))) AS human_is_member,
    capture.requested_transcript_start_offset_ms AS recording_start_offset_ms,
        CASE
            WHEN (capture.created_by_actor_id = subject.represented_human_actor_id) THEN ( SELECT json_agg(json_build_object('kind', question.kind, 'task_sent', (question.sent_message_id IS NOT NULL), 'question', question.question, 'answer', question.answer, 'answered', question.answered, 'cutoff_offset_ms', question.cutoff_offset_ms) ORDER BY question.created_at, question.id) AS json_agg
               FROM public.voice_capture_questions question
              WHERE (question.capture_session_id = capture.id))
            ELSE NULL::json
        END AS private_questions,
        CASE
            WHEN (capture.created_by_actor_id = subject.represented_human_actor_id) THEN ( SELECT max(question.created_at) AS max
               FROM public.voice_capture_questions question
              WHERE (question.capture_session_id = capture.id))
            ELSE NULL::timestamp with time zone
        END AS private_changed_at,
        CASE
            WHEN capture.quick_notes_state = 'ready'::text THEN NULLIF(btrim(capture.quick_notes ->> 'title'::text), ''::text)
            ELSE NULL::text
        END AS title
   FROM (((((memory_source.another_me_subjects subject
     JOIN public.capture_sessions capture ON (((capture.tenant_id = subject.tenant_id) AND (capture.status = 'finalized'::text) AND (capture.transcript_start_offset_ms IS NOT NULL) AND (capture.transcript_end_offset_ms IS NOT NULL))))
     JOIN public.rooms room ON (((room.id = capture.room_id) AND (room.tenant_id = capture.tenant_id) AND (room.deleted_at IS NULL))))
     JOIN public.actors creator ON (((creator.id = capture.created_by_actor_id) AND (creator.tenant_id = capture.tenant_id))))
     JOIN public.document_versions version ON (((version.id = capture.transcript_document_version_id) AND (version.document_id = capture.transcript_document_id) AND (version.tenant_id = capture.tenant_id) AND (version.representation_format = ANY (ARRAY['markdown'::text, 'plain_text'::text])))))
     JOIN public.documents document ON (((document.id = version.document_id) AND (document.tenant_id = version.tenant_id))))
  WHERE (EXISTS ( SELECT 1
           FROM public.active_room_members member
          WHERE ((member.tenant_id = capture.tenant_id) AND (member.room_id = capture.room_id) AND (member.actor_id = ANY (ARRAY[subject.agent_actor_id, subject.represented_human_actor_id])))));

CREATE OR REPLACE VIEW memory_source.finalized_meetings AS
 SELECT capture.id,
    capture.tenant_id,
    capture.room_id,
    capture.created_at AS started_at,
    capture.updated_at,
    audio.document_id AS recording_document_id,
    audio.id AS recording_version_id,
    audio.filename AS recording_filename,
    transcript.document_id AS transcript_document_id,
    transcript.id AS transcript_version_id,
    transcript.sha256 AS transcript_sha256,
    transcript_document.created_at AS transcript_created_at,
    CASE
        WHEN capture.quick_notes_state = 'ready'::text THEN NULLIF(btrim(capture.quick_notes ->> 'title'::text), ''::text)
        ELSE NULL::text
    END AS title
   FROM (((((public.capture_sessions capture
     JOIN public.rooms room ON (((room.id = capture.room_id) AND (room.tenant_id = capture.tenant_id) AND (room.deleted_at IS NULL))))
     JOIN public.document_versions audio ON (((audio.id = capture.document_version_id) AND (audio.document_id = capture.document_id) AND (audio.tenant_id = capture.tenant_id))))
     JOIN public.documents audio_document ON (((audio_document.id = audio.document_id) AND (audio_document.status = 'active'::text))))
     JOIN public.document_versions transcript ON (((transcript.id = capture.transcript_document_version_id) AND (transcript.document_id = capture.transcript_document_id) AND (transcript.tenant_id = capture.tenant_id))))
     JOIN public.documents transcript_document ON (((transcript_document.id = transcript.document_id) AND (transcript_document.status = 'active'::text))))
  WHERE (capture.status = 'finalized'::text);

DROP INDEX IF EXISTS public.idx_capture_sessions_source_audio_document_id;
DROP INDEX IF EXISTS public.idx_capture_sessions_document_id;
DROP INDEX IF EXISTS public.idx_capture_sessions_transcript_document_id;
