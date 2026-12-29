import path from "node:path";
import { assertDateString } from "./date.js";
import {
  markMemoryChanged,
  readRecoverableJsonFile,
  writeAtomicJsonFile,
} from "./fs-utils.js";
import { memoryFilePath } from "./paths.js";
import { memoryLogger } from "./run-telemetry.js";
import { sessionFileName } from "./session-source.js";
import type {
  RoomMessage,
  SessionlyCheckpoint,
  SessionlyMessageCursor,
} from "./types.js";
import { isRecord } from "@linger/service-kit";

const ISO_TIMESTAMP_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/u;

function isValidIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !ISO_TIMESTAMP_PATTERN.test(value)) {
    return false;
  }
  if (!Number.isFinite(Date.parse(value))) return false;
  const datePart = value.slice(0, 10);
  const checkDate = new Date(`${datePart}T00:00:00Z`);
  if (
    !Number.isFinite(checkDate.getTime()) ||
    checkDate.toISOString().slice(0, 10) !== datePart
  ) {
    return false;
  }
  const hour = Number(value.slice(11, 13));
  const minute = Number(value.slice(14, 16));
  const second = Number(value.slice(17, 19));
  return hour <= 23 && minute <= 59 && second <= 59;
}

export async function readSessionlyCheckpoint(
  memoryRoot: string,
  input: {
    date: string;
    memorySubjectKey: string;
    roomId: string;
    recordingId?: string;
  },
): Promise<SessionlyCheckpoint | undefined> {
  const filePath = sessionlyCheckpointPath(memoryRoot, input);
  const result = await readRecoverableJsonFile(
    filePath,
    (raw) => parseCheckpoint(raw, input),
    { rootDir: memoryRoot },
  );
  if (result.status === "valid") {
    return result.value;
  }
  if (result.status === "corrupt") {
    memoryLogger().log("warn", "memory.sessionly_checkpoint_corrupt", {
      memory_subject_key: input.memorySubjectKey,
      date: input.date,
      room_id: input.roomId,
      ...(input.recordingId ? { recording_id: input.recordingId } : {}),
      reason: result.reason,
      quarantined: result.quarantinedPath !== undefined,
      ...(result.quarantinedPath
        ? { quarantine_file: path.basename(result.quarantinedPath) }
        : {}),
    });
  }
  return undefined;
}

export async function writeSessionlyCheckpoint(
  memoryRoot: string,
  input: {
    date: string;
    memorySubjectKey: string;
    roomId: string;
    lastMessage: SessionlyMessageCursor;
    recordingId?: string;
    sourceVersion?: string;
    recordingTitle?: string;
    summary?: SessionlyCheckpoint["summary"];
  },
): Promise<void> {
  await writeAtomicJsonFile(
    sessionlyCheckpointPath(memoryRoot, input),
    {
      schemaVersion: 1,
      date: input.date,
      memorySubjectKey: input.memorySubjectKey,
      roomId: input.roomId,
      lastMessage: input.lastMessage,
      updatedAt: new Date().toISOString(),
      ...(input.recordingId
        ? {
            recordingId: input.recordingId,
            sourceVersion: input.sourceVersion,
            recordingTitle: input.recordingTitle,
            summary: input.summary,
          }
        : {}),
    } satisfies SessionlyCheckpoint,
    memoryRoot,
  );
  await markMemoryChanged(memoryRoot, input.memorySubjectKey);
}

export function sessionlyCheckpointPath(
  memoryRoot: string,
  input: {
    date: string;
    memorySubjectKey: string;
    roomId: string;
    recordingId?: string;
  },
): string {
  assertDateString(input.date);
  return memoryFilePath(
    memoryRoot,
    input.memorySubjectKey,
    "evidence",
    input.date,
    "sessions",
    ".checkpoints",
    sessionFileName(input.roomId, input.recordingId).replace(/\.md$/u, ".json"),
  );
}

export function messageCursor(message: RoomMessage): SessionlyMessageCursor {
  return { messageId: message.id, createdAt: message.createdAt };
}

export function compareSessionlyMessages(
  left: Pick<RoomMessage, "id" | "createdAt">,
  right: Pick<RoomMessage, "id" | "createdAt">,
): number {
  const leftTime = Date.parse(left.createdAt);
  const rightTime = Date.parse(right.createdAt);
  if (!Number.isFinite(leftTime) || !Number.isFinite(rightTime)) {
    return left.createdAt < right.createdAt
      ? -1
      : left.createdAt > right.createdAt
        ? 1
        : 0;
  }
  return (
    leftTime - rightTime ||
    (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
  );
}

export function messagesAfterCursor(
  messages: readonly RoomMessage[],
  cursor: SessionlyMessageCursor | undefined,
): RoomMessage[] {
  if (!cursor) return [...messages];
  return messages.filter(
    (message) =>
      compareSessionlyMessages(message, {
        id: cursor.messageId,
        createdAt: cursor.createdAt,
      }) > 0,
  );
}

function parseCheckpoint(
  value: unknown,
  expected: {
    date: string;
    memorySubjectKey: string;
    roomId: string;
    recordingId?: string;
  },
): SessionlyCheckpoint | undefined {
  if (!isRecord(value) || value.schemaVersion !== 1) {
    return undefined;
  }
  if (
    value.date !== expected.date ||
    value.memorySubjectKey !== expected.memorySubjectKey ||
    value.roomId !== expected.roomId ||
    value.recordingId !== expected.recordingId ||
    !isRecord(value.lastMessage) ||
    typeof value.lastMessage.messageId !== "string" ||
    value.lastMessage.messageId.length === 0 ||
    !isValidIsoTimestamp(value.lastMessage.createdAt) ||
    !isValidIsoTimestamp(value.updatedAt)
  ) {
    return undefined;
  }
  if (expected.recordingId !== undefined) {
    if (
      typeof value.sourceVersion !== "string" ||
      value.sourceVersion.length === 0
    ) {
      return undefined;
    }
    if (
      value.recordingTitle !== undefined &&
      typeof value.recordingTitle !== "string"
    ) {
      return undefined;
    }
    let summary: SessionlyCheckpoint["summary"];
    if (value.summary !== undefined) {
      if (
        !isRecord(value.summary) ||
        typeof value.summary.markdown !== "string" ||
        value.summary.markdown.trim().length === 0 ||
        typeof value.summary.rawSha256 !== "string" ||
        value.summary.rawSha256.trim().length === 0
      ) {
        return undefined;
      }
      summary = {
        markdown: value.summary.markdown,
        rawSha256: value.summary.rawSha256,
      };
    }
    return {
      schemaVersion: 1,
      recordingId: expected.recordingId,
      sourceVersion: value.sourceVersion,
      ...(value.recordingTitle !== undefined
        ? { recordingTitle: value.recordingTitle }
        : {}),
      ...(summary !== undefined ? { summary } : {}),
      date: value.date,
      memorySubjectKey: value.memorySubjectKey,
      roomId: value.roomId,
      lastMessage: {
        messageId: value.lastMessage.messageId,
        createdAt: value.lastMessage.createdAt,
      },
      updatedAt: value.updatedAt,
    };
  }
  if (
    value.sourceVersion !== undefined ||
    value.recordingTitle !== undefined ||
    value.summary !== undefined
  ) {
    return undefined;
  }
  return {
    schemaVersion: 1,
    date: value.date,
    memorySubjectKey: value.memorySubjectKey,
    roomId: value.roomId,
    lastMessage: {
      messageId: value.lastMessage.messageId,
      createdAt: value.lastMessage.createdAt,
    },
    updatedAt: value.updatedAt,
  };
}

/** True when a recorded source version is for this exact transcript version. */
export function sourceVersionCoversTranscript(
  sourceVersion: string | undefined,
  documentVersionId: string,
  sha256: string,
): boolean {
  const base = `${documentVersionId}:${sha256}`;
  return sourceVersion === base || !!sourceVersion?.startsWith(`${base}:`);
}
