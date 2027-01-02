import crypto from "node:crypto";
import postgres from "postgres";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  loadAnotherMeSubjects,
  loadMemoryRooms,
  loadRoomMessages,
} from "../../src/memory/collector.js";
import { queryMeetingSummaryActivity } from "../../src/memory/ready-meetings.js";
import {
  queryRoomActivity,
  sessionTriggerTargetKey,
} from "../../src/memory/session-triggers.js";
import { queryRecordingCandidates } from "../../src/memory/recording-collector.js";
import type { AnotherMeSubject } from "../../src/memory/types.js";

// Explicit opt-in to a disposable database that TeamHub migrations created
// (`TEAMHUB_DATABASE_URL=... go run ./cmd/migrate`). Memory reads it only
// through the memory_source views, so fixtures go into the TeamHub tables.
const testDatabase = process.env.MEMORY_SOURCE_TEST_DATABASE_URL;
const subject: AnotherMeSubject = {
  tenantId: "tenant_1",
  agentActorId: "agent_actor",
  agentManagementId: "agent_1",
  agentDisplayName: "Agent",
  representedHumanActorId: "human_1",
  representedHumanDisplayName: "Alice",
  representedHumanAccountId: "account_1",
  memorySubjectKey: "agent_1",
};
const segments = (text: string) =>
  JSON.stringify([{ type: "text", text }]).replaceAll("'", "''");

describe.runIf(Boolean(testDatabase))(
  "Session source PostgreSQL queries",
  () => {
    let sql: postgres.Sql;
    beforeEach(async () => {
      const url = new URL(testDatabase!);
      if (
        url.pathname !== "/memory_source_test" ||
        !["127.0.0.1", "localhost"].includes(url.hostname)
      )
        throw new Error(
          "Use an isolated localhost memory_source_test database",
        );
      sql = postgres(testDatabase!, { max: 1, onnotice: () => undefined });
      const message = (
        id: string,
        room: string,
        author: string,
        at: string,
        kind = "conversation",
      ) =>
        `('${id}','tenant_1','${room}','${author}','${id}','${segments(id)}','${at}','${kind}')`;
      await sql.unsafe(`
      TRUNCATE accounts, actors, memory_index.scheduler_state, memory_index.session_trigger_targets CASCADE;
      INSERT INTO accounts(id,email,password_hash) VALUES ('account_1','memory-alice@example.com','x'), ('account_2','memory-bob@example.com','x');
      INSERT INTO actors(id,tenant_id,kind,display_name,account_id,handle) VALUES
        ('human_1','tenant_1','human','Alice','account_1',NULL), ('human_2','tenant_1','human','Bob','account_2',NULL),
        ('agent_actor','tenant_1','agent','Agent',NULL,'memory-agent'), ('agent_actor_2','tenant_1','agent','Agent 2',NULL,'memory-agent-2');
      INSERT INTO agent_registrations(actor_id,tenant_id,agent_management_id,status,instructions,runtime_model,created_by_actor_id,agent_type,represented_human_actor_id,computer_id,local_runtime_type,workspace_grant_id) VALUES
        ('agent_actor','tenant_1','agent_1','active','Remember.','test-model','human_1','anotherme','human_1','computer_1','codex','grant_1'),
        ('agent_actor_2','tenant_1','agent_2','active','Remember.','test-model','human_2','anotherme','human_2','computer_1','codex','grant_2');
      INSERT INTO rooms(id,tenant_id,name,created_by_actor_id) VALUES ('room_1','tenant_1','One','human_1'), ('room_2','tenant_1','Two','human_2'), ('room_lingering_agent','tenant_1','Lingering','human_2'), ('room_private','tenant_1','Private','human_2'), ('room_deleted','tenant_1','Deleted','human_1');
      INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES
        ('room_1','tenant_1','human_1','owner','human_1'), ('room_2','tenant_1','human_2','owner','human_2'), ('room_2','tenant_1','human_1','member','human_2'), ('room_2','tenant_1','agent_actor','member','human_2'),
        ('room_lingering_agent','tenant_1','human_2','owner','human_2'), ('room_lingering_agent','tenant_1','agent_actor','member','human_2'),
        ('room_private','tenant_1','human_2','owner','human_2'), ('room_deleted','tenant_1','human_1','owner','human_1');
      INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments,created_at,message_kind) VALUES
        ${message("message_a", "room_1", "human_1", "2026-09-15T10:00:00+08:00")}, ${message("message_z", "room_1", "human_1", "2026-09-15T10:00:00+08:00")},
        ${message("runtime", "room_1", "agent_actor", "2026-09-15T10:09:00+08:00", "agent_runtime")}, ${message("terminal", "room_1", "agent_actor", "2026-09-15T10:10:00+08:00", "task_terminal_notice")},
        ${message("next_day", "room_1", "human_1", "2026-09-16T00:01:00+08:00")}, ${message("room_two_message", "room_2", "human_2", "2026-09-15T10:00:00+08:00")},
        ${message("lingering_message", "room_lingering_agent", "human_2", "2026-09-15T10:00:00+08:00")},
        ${message("private_message", "room_private", "human_2", "2026-09-15T10:00:00+08:00")}, ${message("deleted_message", "room_deleted", "human_1", "2026-09-15T10:00:00+08:00")};
      UPDATE rooms SET deletion_started_at=now(), deletion_started_by_actor_id='human_1',
        deleted_at=now(), deleted_by_actor_id='human_1' WHERE id='room_deleted';
      INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status,created_at) VALUES
        ('transcript_1','tenant_1','One','markdown','human_1','human','human_1','human','active','2026-09-15T10:00:00+08:00'),
        ('transcript_2','tenant_1','Two','markdown','human_1','human','human_1','human','active','2026-09-15T10:01:00+08:00');
      INSERT INTO document_versions(id,tenant_id,document_id,version_number,filename,representation_format,media_type,size_bytes,sha256,content_object_id,source,created_by_actor_id,created_at) VALUES
        ('version_1','tenant_1','transcript_1',1,'one.md','markdown','text/markdown',100,repeat('a',64),'object_1','ordinary_upload','human_1','2026-09-15T10:00:00+08:00'),
        ('version_2','tenant_1','transcript_2',1,'two.md','markdown','text/markdown',200,repeat('b',64),'object_2','ordinary_upload','human_1','2026-09-15T10:01:00+08:00');
      INSERT INTO voice_sessions(id,tenant_id,room_id,created_by_actor_id,status,purpose,provider_room_name,participant_identity,closed_at)
      SELECT 'voice_' || capture, 'tenant_1', room, 'human_1', 'closed', 'hardware_control', capture, capture, now()
      FROM (VALUES ('capture_1','room_1'), ('capture_2','room_1'), ('capture_recovering','room_1'), ('capture_private','room_private')) capture(capture, room);
      INSERT INTO capture_sessions(id,tenant_id,room_id,created_by_actor_id,status,voice_session_id,document_id,document_version_id,transcript_document_id,transcript_document_version_id,transcript_start_offset_ms,transcript_end_offset_ms,requested_transcript_start_offset_ms,created_at,updated_at) VALUES
        ('capture_1','tenant_1','room_1','human_1','finalized','voice_capture_1','transcript_1','version_1','transcript_1','version_1',0,900000,0,'2026-09-14T23:55:00+08:00','2026-09-14T23:55:00+08:00'),
        ('capture_2','tenant_1','room_1','human_1','finalized','voice_capture_2','transcript_2','version_2','transcript_2','version_2',0,120000,0,'2026-09-15T09:00:00+08:00','2026-09-15T09:00:00+08:00'),
        ('capture_recovering','tenant_1','room_1','human_1','recovering','voice_capture_recovering',NULL,NULL,'transcript_2','version_2',0,120000,0,'2026-09-15T09:00:00+08:00','2026-09-15T09:00:00+08:00'),
        ('capture_private','tenant_1','room_private','human_1','finalized','voice_capture_private','transcript_2','version_2','transcript_2','version_2',0,120000,0,'2026-09-15T09:00:00+08:00','2026-09-15T09:00:00+08:00');
    `);
    });
    afterEach(async () => {
      vi.unstubAllEnvs();
      await sql?.end({ timeout: 5 });
    });

    it("reads each owner's current report language and leaves an unset choice absent", async () => {
      const languages = async () =>
        (await loadAnotherMeSubjects(sql)).map((owner) => [
          owner.memorySubjectKey,
          owner.reportLanguage,
        ]);
      await sql`UPDATE accounts SET generation_language = 'zh-CN' WHERE id = 'account_1'`;
      expect(await languages()).toEqual([
        ["agent_1", "zh-CN"],
        ["agent_2", undefined],
      ]);
      await sql`UPDATE accounts SET generation_language = 'en' WHERE id = 'account_1'`;
      expect(await languages()).toEqual([
        ["agent_1", "en"],
        ["agent_2", undefined],
      ]);
    });

    it("uses the Memory conversation cursor and latest whole-Room activity across midnight", async () => {
      const targets = await queryRoomActivity(
        sql,
        subject,
        "2026-09-15T00:00:00+08:00",
      );
      expect(
        targets.map((value) => [value.roomId, value.date, value.messageId]),
      ).toEqual([
        ["room_1", "2026-09-15", "message_z"],
        ["room_1", "2026-09-16", "next_day"],
        ["room_2", "2026-09-15", "room_two_message"],
      ]);
      expect(targets[0]!.lastActivityAt).toBe("2026-09-15T16:01:00.000Z");
      expect(
        await queryRoomActivity(
          sql,
          { ...subject, agentManagementId: "agent_unknown" },
          "2026-09-15T00:00:00Z",
        ),
      ).toEqual([]);
    });

    it("groups Room activity by the process time zone's days", async () => {
      vi.stubEnv("TZ", "America/New_York");
      const targets = await queryRoomActivity(
        sql,
        subject,
        "2026-09-14T00:00:00Z",
      );
      expect(
        targets.map((value) => [value.roomId, value.date, value.messageId]),
      ).toEqual([
        ["room_1", "2026-09-14", "message_z"],
        ["room_1", "2026-09-15", "next_day"],
        ["room_2", "2026-09-14", "room_two_message"],
      ]);
    });

    it("filters the target Room before collecting snapshots or attachments", async () => {
      const rooms = await loadMemoryRooms(
        sql,
        [subject],
        "2026-09-15",
        "room_2",
      );
      expect(rooms.map((room) => room.room_id)).toEqual(["room_2"]);
      expect(rooms[0]).toMatchObject({
        memory_subject_key: "agent_1",
        agent_is_member: true,
        represented_human_is_member: true,
      });
      expect(
        await loadMemoryRooms(
          sql,
          [subject],
          "2026-09-15",
          "room_lingering_agent",
        ),
      ).toEqual([]);
      expect(
        await loadMemoryRooms(sql, [subject], "2026-09-15", "room_private"),
      ).toEqual([]);
    });

    it("isolates shared-room rejoin gap messages strictly per subject", async () => {
      const subject2: AnotherMeSubject = {
        tenantId: "tenant_1",
        agentActorId: "agent_actor_2",
        agentManagementId: "agent_2",
        agentDisplayName: "Agent 2",
        representedHumanActorId: "human_2",
        representedHumanDisplayName: "Bob",
        representedHumanAccountId: "account_2",
        memorySubjectKey: "agent_2",
      };
      await sql.unsafe(`
        INSERT INTO rooms(id,tenant_id,name,created_by_actor_id,created_at)
        VALUES ('room_shared_gap','tenant_1','Shared Gap','human_2','2026-09-15T08:00:00+08:00');
        INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id,joined_at,membership_epoch_id) VALUES
          ('room_shared_gap','tenant_1','human_2','owner','human_2','2026-09-15T08:00:00+08:00','ep_sg_h2'),
          ('room_shared_gap','tenant_1','human_1','member','human_2','2026-09-15T08:00:00+08:00','ep_sg_h1');
        INSERT INTO room_events(event_id,tenant_id,room_id,room_seq,event_type,actor_id,resource_id,payload,occurred_at) VALUES
          ('ev_sg_1','tenant_1','room_shared_gap',1,'room.participation.changed','human_1','human_1','{"kind":"room.participation.changed","status":"left"}'::jsonb,'2026-09-15T09:00:00+08:00'),
          ('ev_sg_2','tenant_1','room_shared_gap',2,'message.created','human_2','msg_sg_gap','{"kind":"message.created"}'::jsonb,'2026-09-15T10:00:00+08:00'),
          ('ev_sg_3','tenant_1','room_shared_gap',3,'room.participation.changed','human_1','human_1','{"kind":"room.participation.changed","status":"joined"}'::jsonb,'2026-09-15T11:00:00+08:00');
        INSERT INTO room_membership_event_floors(membership_epoch_id,room_id,floor_room_seq,updated_at)
        VALUES ('ep_sg_h1','room_shared_gap',3,'2026-09-15T11:00:00+08:00')
        ON CONFLICT (membership_epoch_id,room_id) DO UPDATE
          SET floor_room_seq = 3, updated_at = '2026-09-15T11:00:00+08:00';
        INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments,created_at,message_kind,room_seq) VALUES
          ('msg_sg_gap','tenant_1','room_shared_gap','human_2','gap secret','${segments("gap secret")}','2026-09-15T10:00:00+08:00','conversation',2);
      `);
      // Gap-only: human_2 (never left) sees the room & message; human_1 (rejoined) sees 0 rows.
      expect(
        await loadMemoryRooms(sql, [subject], "2026-09-15", "room_shared_gap"),
      ).toEqual([]);
      expect(
        (
          await loadMemoryRooms(
            sql,
            [subject2],
            "2026-09-15",
            "room_shared_gap",
          )
        ).map((r) => r.room_id),
      ).toEqual(["room_shared_gap"]);

      // Post-rejoin message arrives on the same day: human_1 sees ONLY post-rejoin message, human_2 sees both.
      await sql.unsafe(`
        INSERT INTO room_events(event_id,tenant_id,room_id,room_seq,event_type,actor_id,resource_id,payload,occurred_at)
        VALUES ('ev_sg_4','tenant_1','room_shared_gap',4,'message.created','human_2','msg_sg_post','{"kind":"message.created"}'::jsonb,'2026-09-15T12:00:00+08:00');
        INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments,created_at,message_kind,room_seq) VALUES
          ('msg_sg_post','tenant_1','room_shared_gap','human_2','post rejoin','${segments("post rejoin")}','2026-09-15T12:00:00+08:00','conversation',4);
      `);
      const h1Rows = await sql<{ id: string }[]>`
        SELECT id FROM memory_source.subject_conversation_messages
        WHERE agent_management_id = 'agent_1' AND room_id = 'room_shared_gap'
        ORDER BY created_at, id
      `;
      const h2Rows = await sql<{ id: string }[]>`
        SELECT id FROM memory_source.subject_conversation_messages
        WHERE agent_management_id = 'agent_2' AND room_id = 'room_shared_gap'
        ORDER BY created_at, id
      `;
      expect(h1Rows.map((r) => r.id)).toEqual(["msg_sg_post"]);
      expect(h2Rows.map((r) => r.id)).toEqual(["msg_sg_gap", "msg_sg_post"]);
    });

    it("discovers each ready Capture independently of Room message activity", async () => {
      const captures = await queryRecordingCandidates(
        sql,
        subject,
        "2026-09-15T00:00:00+08:00",
      );
      expect(captures.map((value) => value.captureId)).toEqual([
        "capture_1",
        "capture_2",
      ]);
      expect(captures[0]).toMatchObject({
        date: "2026-09-15",
        documentVersionId: "version_1",
        startedAt: "2026-09-14T15:55:00.000Z",
        endedAt: "2026-09-14T16:10:00.000Z",
        humanIsMember: true,
        agentIsMember: false,
      });
      expect(
        await queryRecordingCandidates(
          sql,
          subject,
          "2026-09-16T00:00:00+08:00",
        ),
      ).toEqual([]);
      expect(
        await queryRecordingCandidates(
          sql,
          subject,
          "2026-09-16T00:00:00+08:00",
          "capture_1",
        ),
      ).toHaveLength(1);
    });

    it("waits for promised Quick Notes, including a bounded wait for orphaned jobs", async () => {
      const read = () =>
        queryRecordingCandidates(
          sql,
          subject,
          new Date(0).toISOString(),
          "capture_1",
        );
      await sql`UPDATE accounts SET generation_language = 'en' WHERE id = 'account_1'`;
      await sql`UPDATE capture_sessions SET quick_notes_state = 'pending', updated_at = now() WHERE id = 'capture_1'`;
      expect(await read()).toEqual([]);
      await sql`UPDATE capture_sessions SET updated_at = now() - interval '13 minutes' WHERE id = 'capture_1'`;
      expect(await read()).toHaveLength(1);
      await sql`UPDATE capture_sessions SET quick_notes_state = 'failed', updated_at = now() WHERE id = 'capture_1'`;
      expect(await read()).toHaveLength(1);
      await sql`UPDATE capture_sessions SET quick_notes_state = 'ready', quick_notes = '{"title":"Budget"}' WHERE id = 'capture_1'`;
      expect(await read()).toMatchObject([
        { title: "Budget", outputLanguage: "en" },
      ]);
    });

    it("wakes discovery only on commit, without exposing capture data", async () => {
      const notified = vi.fn();
      const listener = await sql.listen("memory_meeting_ready", notified);
      try {
        await sql`UPDATE capture_sessions SET quick_notes_state='pending' WHERE id='capture_1'`;
        await expect(
          sql.begin(async (tx) => {
            await tx`UPDATE capture_sessions SET quick_notes_state='failed' WHERE id='capture_1'`;
            throw new Error("rollback");
          }),
        ).rejects.toThrow("rollback");
        await sql.begin(async (tx) => {
          await tx`UPDATE capture_sessions SET quick_notes_state='ready', quick_notes='{"title":"Budget"}' WHERE id='capture_1'`;
          expect(notified).not.toHaveBeenCalled();
        });
        await vi.waitFor(() =>
          expect(notified).toHaveBeenCalledExactlyOnceWith(""),
        );
        await sql`UPDATE capture_sessions SET quick_notes_state='failed', quick_notes=NULL WHERE id='capture_1'`;
        await vi.waitFor(() => expect(notified).toHaveBeenCalledTimes(2));
      } finally {
        await listener.unlisten();
      }
    });

    it("routes a summary wake to the authorized account without sending the capture or text", async () => {
      const hints: unknown[] = [];
      const listener = await sql.listen("teamhub_realtime", (payload) => {
        const hint = JSON.parse(payload);
        if (hint.kind === "invalidate.meetings") hints.push(hint);
      });
      try {
        await sql`SELECT memory_source.notify_meeting_summary_ready('agent_1', 'capture_private')`;
        await sql`SELECT memory_source.notify_meeting_summary_ready('agent_missing', 'capture_1')`;
        await sql`SELECT memory_source.notify_meeting_summary_ready('agent_1', 'capture_1')`;
        await vi.waitFor(() =>
          expect(hints).toEqual([
            {
              topic: "tenant:tenant_1",
              kind: "invalidate.meetings",
              resource_id: "account_1",
              sequence: 0,
              revision: 0,
            },
          ]),
        );
      } finally {
        await listener.unlisten();
      }
    });

    it("rechecks Room membership before reading a recording", async () => {
      await sql`DELETE FROM room_members WHERE room_id = 'room_1'`;
      expect(
        await queryRecordingCandidates(
          sql,
          subject,
          "2026-09-15T00:00:00+08:00",
          "capture_1",
        ),
      ).toEqual([]);
    });

    it("discovers delayed finalization without moving the stable Session date", async () => {
      await sql`UPDATE capture_sessions SET updated_at = '2026-09-20T12:00:00+08:00' WHERE id = 'capture_1'`;
      const [recording] = await queryRecordingCandidates(
        sql,
        subject,
        "2026-09-20T00:00:00+08:00",
      );
      expect(recording).toMatchObject({
        captureId: "capture_1",
        date: "2026-09-15",
        readyAt: "2026-09-20T04:00:00.000Z",
      });
    });

    it("adds only the recorder's private context and rediscovers later Ask questions and requests", async () => {
      expect(
        await queryRecordingCandidates(
          sql,
          subject,
          "2026-09-21T00:00:00+08:00",
        ),
      ).toEqual([]);
      await sql.unsafe(`
        UPDATE capture_sessions SET requested_transcript_start_offset_ms = 60000 WHERE id = 'capture_1';
        INSERT INTO voice_capture_questions (id,capture_session_id,kind,question,answer,answered,cutoff_offset_ms,sources,task_title,created_at) VALUES
          ('q1','capture_1','answer','Budget?','37.5k USD',true,180000,'[]','','2026-09-21T10:00:00+08:00'),
          ('q2','capture_1','task','Prepare the follow-up','','false',180000,'[]','Prepare the follow-up','2026-09-21T10:01:00+08:00');
        INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id) VALUES ('room_1','tenant_1','human_2','member','human_1');
      `);
      const [recording] = await queryRecordingCandidates(
        sql,
        subject,
        "2026-09-21T00:00:00+08:00",
      );
      expect(recording?.captureId).toBe("capture_1");
      expect(recording?.privateContext).toContain("Q: Budget?");
      expect(recording?.privateContext).toContain(
        "- [02:00] Prepare the follow-up (not sent)",
      );
      expect(recording?.privateContext).toContain(
        "(based on the recording up to 02:00)",
      );
      const other = await queryRecordingCandidates(
        sql,
        { agentManagementId: "agent_2" },
        "2026-09-15T00:00:00+08:00",
        "capture_1",
      );
      expect(other).toHaveLength(1);
      expect(other[0]?.privateContext).toBeUndefined();
    });

    it("reads trigger attempts, quick-notes hold state, and discovery cursor for meeting summaries", async () => {
      const target1 = sessionTriggerTargetKey({
        tenantId: "tenant_1",
        memorySubjectKey: "agent_1",
        date: "2026-09-15",
        roomId: "room_1",
        recordingId: "capture_1",
      });
      const target2 = sessionTriggerTargetKey({
        tenantId: "tenant_1",
        memorySubjectKey: "agent_1",
        date: "2026-09-15",
        roomId: "room_1",
        recordingId: "capture_2",
      });
      await sql.unsafe(`
        INSERT INTO memory_index.scheduler_state(singleton, triggers_activated_at, triggers_scanned_at)
        VALUES (true, '2026-09-14T00:00:00Z', '2026-09-15T05:00:00Z')
        ON CONFLICT (singleton) DO UPDATE
          SET triggers_activated_at = EXCLUDED.triggers_activated_at,
              triggers_scanned_at = EXCLUDED.triggers_scanned_at;
        INSERT INTO memory_index.session_trigger_targets(target_key, target, attempts, next_attempt_at, started)
        VALUES ('${target1}', '{}'::jsonb, 5, '2026-09-15T05:00:00Z', true);
        UPDATE capture_sessions SET quick_notes_state = 'pending', updated_at = now() WHERE id = 'capture_2';
      `);
      const rows = await queryMeetingSummaryActivity(
        "agent_1",
        [
          { captureId: "capture_1", targetKey: target1 },
          { captureId: "capture_2", targetKey: target2 },
        ],
        sql,
      );
      const byId = new Map(rows.map((item) => [item.capture_id, item]));
      expect(byId.get("capture_1")).toMatchObject({
        trigger_attempts: 5,
        eligible_recording: true,
        ready_for_trigger: true,
      });
      expect(byId.get("capture_2")).toMatchObject({
        trigger_attempts: null,
        eligible_recording: true,
        ready_for_trigger: false,
      });
      expect(byId.get("capture_1")?.triggers_activated_at?.toISOString()).toBe(
        "2026-09-14T00:00:00.000Z",
      );
    });

    it("excludes withdrawn queued messages, revoked room-binding attachments, and trashed attachments without crashing collection", async () => {
      const subject2: AnotherMeSubject = {
        tenantId: "tenant_1",
        agentActorId: "agent_actor_2",
        agentManagementId: "agent_2",
        agentDisplayName: "Agent 2",
        representedHumanActorId: "human_2",
        representedHumanDisplayName: "Bob",
        representedHumanAccountId: "account_2",
        memorySubjectKey: "agent_2",
      };
      const activeBytes = Buffer.from("# active shared attachment", "utf8");
      const activeSha = crypto
        .createHash("sha256")
        .update(activeBytes)
        .digest("hex");
      const revokedBytes = Buffer.from("# revoked room attachment", "utf8");
      const revokedSha = crypto
        .createHash("sha256")
        .update(revokedBytes)
        .digest("hex");
      const trashedBytes = Buffer.from("# trashed attachment", "utf8");
      const trashedSha = crypto
        .createHash("sha256")
        .update(trashedBytes)
        .digest("hex");
      const att = (
        docId: string,
        verId: string,
        filename: string,
        size: number,
        sha: string,
      ) =>
        JSON.stringify([
          {
            id: `att_${verId}`,
            document_id: docId,
            document_version_id: verId,
            filename,
            media_type: "text/markdown",
            size_bytes: size,
            sha256: sha,
          },
        ]).replaceAll("'", "''");

      await sql.unsafe(`
        INSERT INTO rooms(id,tenant_id,name,created_by_actor_id) VALUES
          ('room_sec_att','tenant_1','Sec Att','human_1'),
          ('room_withdrawn_only','tenant_1','Withdrawn Only','human_1');
        INSERT INTO room_members(room_id,tenant_id,actor_id,role,added_by_actor_id,membership_epoch_id) VALUES
          ('room_sec_att','tenant_1','human_1','owner','human_1','ep_sec_h1'),
          ('room_sec_att','tenant_1','human_2','member','human_1','ep_sec_h2'),
          ('room_sec_att','tenant_1','agent_actor','member','human_1','ep_sec_a1'),
          ('room_withdrawn_only','tenant_1','human_1','owner','human_1','ep_wo_h1'),
          ('room_withdrawn_only','tenant_1','human_2','member','human_1','ep_wo_h2'),
          ('room_withdrawn_only','tenant_1','agent_actor','member','human_1','ep_wo_a1');
        INSERT INTO documents(id,tenant_id,title,format,owner_actor_id,owner_actor_kind,creator_actor_id,creator_actor_kind,status) VALUES
          ('doc_active_att','tenant_1','Active','markdown','human_1','human','human_1','human','active'),
          ('doc_revoked_att','tenant_1','Revoked','markdown','human_1','human','human_1','human','active'),
          ('doc_trashed_att','tenant_1','Trashed','markdown','human_1','human','human_1','human','active');
        INSERT INTO document_versions(id,tenant_id,document_id,version_number,filename,representation_format,media_type,size_bytes,sha256,content_object_id,source,created_by_actor_id) VALUES
          ('ver_active_att','tenant_1','doc_active_att',1,'active.md','markdown','text/markdown',${activeBytes.byteLength},'${activeSha}','obj_active_att','ordinary_upload','human_1'),
          ('ver_revoked_att','tenant_1','doc_revoked_att',1,'revoked.md','markdown','text/markdown',${revokedBytes.byteLength},'${revokedSha}','obj_revoked_att','ordinary_upload','human_1'),
          ('ver_trashed_att','tenant_1','doc_trashed_att',1,'trashed.md','markdown','text/markdown',${trashedBytes.byteLength},'${trashedSha}','obj_trashed_att','ordinary_upload','human_1');
        UPDATE documents SET current_version_id='ver_active_att' WHERE id='doc_active_att';
        UPDATE documents SET current_version_id='ver_revoked_att' WHERE id='doc_revoked_att';
        UPDATE documents SET current_version_id='ver_trashed_att' WHERE id='doc_trashed_att';
        UPDATE documents SET status='trashed', trashed_at=GREATEST(updated_at, now()), updated_at=GREATEST(updated_at, now()) WHERE id='doc_trashed_att';
        INSERT INTO document_context_bindings(id,tenant_id,document_id,binding_kind,room_id,role,status) VALUES
          ('bnd_active_att','tenant_1','doc_active_att','room','room_sec_att','editor','active'),
          ('bnd_revoked_att','tenant_1','doc_revoked_att','room','room_sec_att','editor','suspended'),
          ('bnd_trashed_att','tenant_1','doc_trashed_att','room','room_sec_att','editor','active');
        INSERT INTO messages(id,tenant_id,room_id,author_actor_id,body,segments,attachments,created_at,message_kind) VALUES
          ('msg_att_ok','tenant_1','room_sec_att','human_1','Normal ok','${segments("Normal ok")}','${att("doc_active_att", "ver_active_att", "active.md", activeBytes.byteLength, activeSha)}','2026-09-18T10:00:00+08:00','conversation'),
          ('msg_att_revoked','tenant_1','room_sec_att','human_1','Revoked shared','${segments("Revoked shared")}','${att("doc_revoked_att", "ver_revoked_att", "revoked.md", revokedBytes.byteLength, revokedSha)}','2026-09-18T10:05:00+08:00','conversation'),
          ('msg_att_trashed','tenant_1','room_sec_att','human_1','Trashed shared','${segments("Trashed shared")}','${att("doc_trashed_att", "ver_trashed_att", "trashed.md", trashedBytes.byteLength, trashedSha)}','2026-09-18T10:06:00+08:00','conversation'),
          ('msg_att_withdrawn','tenant_1','room_sec_att','human_1','WITHDRAWN SECRET','${segments("WITHDRAWN SECRET")}','${att("doc_active_att", "ver_active_att", "active.md", activeBytes.byteLength, activeSha)}','2026-09-18T10:10:00+08:00','conversation'),
          ('msg_only_withdrawn','tenant_1','room_withdrawn_only','human_1','ONLY WITHDRAWN','${segments("ONLY WITHDRAWN")}','[]'::jsonb,'2026-09-18T10:12:00+08:00','conversation');
        INSERT INTO agent_execution_contexts(context_key,tenant_id,agent_actor_id,agent_management_id,context_kind,target_residency,room_id,membership_epoch_id,room_kind) VALUES
          ('ctx_sec_1','tenant_1','agent_actor','agent_1','meta','active','room_sec_att','ep_sec_a1','collaboration'),
          ('ctx_sec_2','tenant_1','agent_actor','agent_1','meta','active','room_withdrawn_only','ep_wo_a1','collaboration');
        INSERT INTO agent_runtime_inputs(context_key,input_id,payload,payload_hash,created_at,source_kind,source_message_id,source_inbox_id,status,selection_result) VALUES
          ('ctx_sec_1','inp_w1','{}'::jsonb,decode(repeat('0',64),'hex'),'2026-09-18T10:10:00+08:00','inbox','msg_att_withdrawn','room:room_sec_att','handled','{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb),
          ('ctx_sec_2','inp_w2','{}'::jsonb,decode(repeat('0',64),'hex'),'2026-09-18T10:12:00+08:00','inbox','msg_only_withdrawn','room:room_withdrawn_only','handled','{"selected":"trusted_inbox_notification","effective":"canceled"}'::jsonb);
      `);

      const activity = await queryRoomActivity(
        sql,
        subject2,
        "2026-09-18T00:00:00+08:00",
      );
      expect(activity.map((a) => [a.roomId, a.messageId])).toEqual([
        ["room_sec_att", "msg_att_trashed"],
      ]);

      const rooms = await loadMemoryRooms(sql, [subject2], "2026-09-18");
      expect(rooms.map((r) => r.room_id)).toEqual(["room_sec_att"]);

      const fetchedUrls: string[] = [];
      const contentAccess = {
        baseUrl: "http://teamhub.test",
        token: "tok",
        fetch: vi.fn(async (input: string | URL | Request) => {
          const url =
            typeof input === "string"
              ? input
              : input instanceof URL
                ? input.toString()
                : input.url;
          fetchedUrls.push(url);
          if (url.includes("ver_active_att"))
            return new Response(activeBytes, { status: 200 });
          if (url.includes("ver_revoked_att"))
            return new Response(revokedBytes, { status: 200 });
          return new Response(null, { status: 404 });
        }),
      };

      const bobMsgs = await loadRoomMessages(
        sql,
        subject2.agentManagementId,
        subject2.representedHumanActorId,
        "room_sec_att",
        "2026-09-18T00:00:00+08:00",
        "2026-09-19T00:00:00+08:00",
        contentAccess,
      );
      expect(bobMsgs.map((m) => m.id)).toEqual([
        "msg_att_ok",
        "msg_att_revoked",
        "msg_att_trashed",
      ]);
      expect(
        bobMsgs.flatMap((m) => m.attachments.map((a) => a.documentId)),
      ).toEqual(["doc_active_att"]);
      expect(fetchedUrls.some((u) => u.includes("ver_revoked_att"))).toBe(
        false,
      );
      expect(fetchedUrls.some((u) => u.includes("ver_trashed_att"))).toBe(
        false,
      );

      const aliceMsgs = await loadRoomMessages(
        sql,
        subject.agentManagementId,
        subject.representedHumanActorId,
        "room_sec_att",
        "2026-09-18T00:00:00+08:00",
        "2026-09-19T00:00:00+08:00",
        contentAccess,
      );
      expect(
        aliceMsgs.flatMap((m) => m.attachments.map((a) => a.documentId)),
      ).toEqual(["doc_active_att", "doc_revoked_att"]);
    });
  },
);
