import path from "node:path";
import { assertDateString } from "./date.js";
import {
  markMemoryChanged,
  quarantineCorruptFile,
  readJsonFile,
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
import { isNodeError, isRecord } from "@linger/service-kit";

async function quarantineCorruptCheckpoint(
  filePath: string,
  input: {
    date: string;
    memorySubjectKey: string;
    roomId: string;
    recordingId?: string;
  },
  reason: "invalid_json" | "invalid_schema",
): Promise<void> {
  const quarantinedPath = await quarantineCorruptFile(filePath);
  memoryLogger().log("warn", "memory.sessionly_checkpoint_corrupt", {
    memory_subject_key: input.memorySubjectKey,
    date: input.date,
    room_id: input.roomId,
    ...(input.recordingId ? { recording_id: input.recordingId } : {}),
    reason,
    quarantined: quarantinedPath !== undefined,
    ...(quarantinedPath
      ? { quarantine_file: path.basename(quarantinedPath) }
      : {}),
  });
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
  let raw: unknown;
  try {
    raw = await readJsonFile<unknown>(filePath);
  } catch (error) {
    if (isNodeError(error, "ENOENT")) return undefined;
    if (error instanceof SyntaxError) {
      await quarantineCorruptCheckpoint(filePath, input, "invalid_json");
      return undefined;
    }
    throw error;
  }
  const checkpoint = parseCheckpoint(raw, input);
  if (!checkpoint) {
    await quarantineCorruptCheckpoint(filePath, input, "invalid_schema");
    return undefined;
  }
  return checkpoint;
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
  await writeAtomicJsonFile(sessionlyCheckpointPath(memoryRoot, input), {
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
  } satisfies SessionlyCheckpoint);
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
    typeof value.lastMessage.createdAt !== "string" ||
    typeof value.updatedAt !== "string"
  ) {
    return undefined;
  }
  if (expected.recordingId !== undefined) {
    if (typeof value.sourceVersion !== "string") return undefined;
    return {
      schemaVersion: 1,
      recordingId: expected.recordingId,
      sourceVersion: value.sourceVersion,
      ...(typeof value.recordingTitle === "string"
        ? { recordingTitle: value.recordingTitle }
        : {}),
      ...(isRecord(value.summary) &&
      typeof value.summary.markdown === "string" &&
      typeof value.summary.rawSha256 === "string"
        ? {
            summary: {
              markdown: value.summary.markdown,
              rawSha256: value.summary.rawSha256,
            },
          }
        : {}),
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
