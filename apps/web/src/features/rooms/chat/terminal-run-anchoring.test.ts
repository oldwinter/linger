import { describe, expect, it } from "vitest";

import type { TeamHubRunStatus } from "@/features/teamhub/teamhub-types";

import {
  anchorTerminalRunNotices,
  terminalRunAnchorTimestamp,
} from "./terminal-run-anchoring";

function makeRow(overrides: Partial<TeamHubRunStatus> = {}) {
  const runStatus: TeamHubRunStatus = {
    agent: {
      display_name: "Mission Control",
      id: "agent-mc",
      kind: "agent",
    },
    created_at: "2026-12-15T04:09:11Z",
    finished_at: "2026-12-15T04:09:15Z",
    id: "rs-1",
    replied: false,
    revision: 1,
    room_id: "room-1",
    run_id: "run-1",
    status: "aborted",
    updated_at: "2026-12-15T04:09:15Z",
    ...overrides,
  };
  return { runStatus };
}

describe("terminalRunAnchorTimestamp & anchorTerminalRunNotices", () => {
  it("prefers finished_at over updated_at and created_at", () => {
    const withFinished = makeRow({
      created_at: "2026-12-15T04:09:00Z",
      finished_at: "2026-12-15T04:09:15Z",
      updated_at: "2026-12-15T04:10:00Z",
    });
    expect(terminalRunAnchorTimestamp(withFinished.runStatus)?.iso).toBe(
      "2026-12-15T04:09:15Z",
    );

    const withoutFinished = makeRow({
      created_at: "2026-12-15T04:09:00Z",
      finished_at: undefined,
      updated_at: "2026-12-15T04:09:20Z",
    });
    expect(terminalRunAnchorTimestamp(withoutFinished.runStatus)?.iso).toBe(
      "2026-12-15T04:09:20Z",
    );
  });

  it("anchors an earlier failed run strictly above a newer unrelated message", () => {
    const oldFailure = makeRow({
      finished_at: "2026-12-15T04:09:15Z",
      id: "rs-old",
      run_id: "run-old",
    });
    const layout = anchorTerminalRunNotices({
      blocks: [
        { createdAt: "2026-12-15T04:09:10Z", index: 0 },
        { createdAt: "2026-12-15T04:12:06Z", index: 1 },
      ],
      rows: [oldFailure],
    });

    expect(layout.trailing).toEqual([]);
    expect(layout.beforeBlock.get(0)).toBeUndefined();
    const anchored = layout.beforeBlock.get(1);
    expect(anchored).toHaveLength(1);
    expect(anchored?.[0]?.row).toBe(oldFailure);
    expect(anchored?.[0]?.isHistorical).toBe(true);
    expect(anchored?.[0]?.anchorIso).toBe("2026-12-15T04:09:15Z");
    expect(anchored?.[0]?.followingMessageMs).toBe(
      Date.parse("2026-12-15T04:12:06Z"),
    );
  });

  it("keeps a failed run for the latest message in trailing without historical flag", () => {
    const latestFailure = makeRow({
      finished_at: "2026-12-15T04:12:10Z",
      id: "rs-latest",
      run_id: "run-latest",
    });
    const sameMsFailure = makeRow({
      finished_at: "2026-12-15T04:12:06Z",
      id: "rs-same-ms",
      run_id: "run-same-ms",
    });
    const layout = anchorTerminalRunNotices({
      blocks: [
        { createdAt: "2026-12-15T04:09:10Z", index: 0 },
        { createdAt: "2026-12-15T04:12:06Z", index: 1 },
      ],
      rows: [latestFailure, sameMsFailure],
    });

    expect(layout.beforeBlock.size).toBe(0);
    expect(layout.beforePending.size).toBe(0);
    expect(layout.trailing.map((item) => item.row.runStatus.id)).toEqual([
      "rs-same-ms",
      "rs-latest",
    ]);
    expect(layout.trailing.every((item) => !item.isHistorical)).toBe(true);
  });

  it("anchors an earlier failed run before a newer optimistic pending message with zero duplication", () => {
    const oldFailure = makeRow({
      finished_at: "2026-12-15T04:09:15Z",
      id: "rs-old",
    });
    const layout = anchorTerminalRunNotices({
      blocks: [{ createdAt: "2026-12-15T04:09:10Z", index: 0 }],
      pendingMessages: [
        {
          clientId: "pending-1",
          createdAt: Date.parse("2026-12-15T04:12:06Z"),
        },
      ],
      rows: [oldFailure],
    });

    expect(layout.beforeBlock.size).toBe(0);
    expect(layout.trailing).toEqual([]);
    const beforePending = layout.beforePending.get("pending-1");
    expect(beforePending).toHaveLength(1);
    expect(beforePending?.[0]?.isHistorical).toBe(true);
    expect(beforePending?.[0]?.row.runStatus.id).toBe("rs-old");
  });

  it("places multiple failures across distinct chronological turns and sorts ties deterministically", () => {
    const first = makeRow({
      finished_at: "2026-12-15T04:09:15Z",
      id: "rs-a",
    });
    const second = makeRow({
      finished_at: "2026-12-15T04:09:12Z",
      id: "rs-b",
    });
    const newest = makeRow({
      finished_at: "2026-12-15T04:13:00Z",
      id: "rs-c",
    });
    const layout = anchorTerminalRunNotices({
      blocks: [
        { createdAt: "2026-12-15T04:09:10Z", index: 0 },
        { createdAt: "2026-12-15T04:12:06Z", index: 2 },
      ],
      rows: [newest, first, second],
    });

    expect(
      layout.beforeBlock.get(2)?.map((item) => item.row.runStatus.id),
    ).toEqual(["rs-b", "rs-a"]);
    expect(layout.trailing.map((item) => item.row.runStatus.id)).toEqual([
      "rs-c",
    ]);
  });

  it("anchors an earlier failed run before a newer timestamped voice draft row", () => {
    const oldFailure = makeRow({
      finished_at: "2026-12-15T04:09:15Z",
      id: "rs-old",
    });
    const newerFailure = makeRow({
      finished_at: "2026-12-15T04:12:10Z",
      id: "rs-newer",
    });
    const layout = anchorTerminalRunNotices({
      blocks: [{ createdAt: "2026-12-15T04:09:10Z", index: 0 }],
      rows: [oldFailure, newerFailure],
      voiceDrafts: [
        {
          createdAt: Date.parse("2026-12-15T04:12:06Z"),
          key: "voice-live-draft",
        },
      ],
    });

    expect(layout.beforeBlock.size).toBe(0);
    expect(layout.beforePending.size).toBe(0);
    const beforeDraft = layout.beforeVoiceDraft.get("voice-live-draft");
    expect(beforeDraft).toHaveLength(1);
    expect(beforeDraft?.[0]?.isHistorical).toBe(true);
    expect(beforeDraft?.[0]?.row.runStatus.id).toBe("rs-old");
    expect(layout.trailing.map((item) => item.row.runStatus.id)).toEqual([
      "rs-newer",
    ]);
  });
});
