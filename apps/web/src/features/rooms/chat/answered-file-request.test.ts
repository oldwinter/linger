import { describe, expect, it } from "vitest";
import type { TeamHubRunStatus } from "@/features/teamhub/teamhub-types";
import {
  hasAnsweredFileRequest,
  hasCurrentRunFailure,
} from "./answered-file-request";
import { message } from "./room-chat.fixtures";

const request = {
  ...message("request", "Review the attachment"),
  author: {
    display_name: "Jenny",
    tenant_id: "tenant-northstar",
    id: "me",
    kind: "human" as const,
  },
  attachments: [
    {
      id: "file",
      document_id: "document",
      document_version_id: "v1",
      filename: "receipt.pdf",
      available: true,
      media_type: "application/pdf",
      size_bytes: 32,
      sha256: "a".repeat(64),
    },
  ],
};
const answer = {
  ...message("answer", "Done"),
  reply_to_message_id: request.id,
};
const run: TeamHubRunStatus = {
  id: "run",
  run_id: "run",
  agent: { ...answer.author, kind: "agent" },
  room_id: answer.room_id,
  created_at: request.created_at,
  updated_at: answer.created_at,
  status: "completed",
  replied: true,
  revision: 1,
};
describe("File result suggestions", () => {
  it("requires a delivered attachment and a reply to the same turn", () => {
    const eligible = (messages: Parameters<typeof hasAnsweredFileRequest>[0]) =>
      hasAnsweredFileRequest(messages, [], request.author.id, answer.author.id);
    expect(eligible([request, answer])).toBe(true);
    expect(eligible([request])).toBe(false);
    expect(eligible([{ ...request, attachments: [] }, answer])).toBe(false);
    expect(eligible([request, { ...answer, reply_to_message_id: "old" }])).toBe(
      false,
    );
    expect(eligible([request, { ...answer, segments: [] }])).toBe(false);
    expect(eligible([request, answer, message("next", "Next")])).toBe(false);
  });

  it("does not let a late failure update suppress a new request or a successful retry", () => {
    const failed: TeamHubRunStatus = {
      ...run,
      id: "previous",
      status: "aborted",
      replied: false,
      failure: { code: "authentication_required" },
    };
    const late = { ...failed, created_at: "2026-07-22T10:00:00Z" };
    for (const history of [[late], [failed, run]]) {
      const input = [
        [request, answer],
        history,
        request.author.id,
        answer.author.id,
      ] as const;
      expect(hasCurrentRunFailure(...input)).toBe(false);
      expect(hasAnsweredFileRequest(...input)).toBe(true);
    }
    expect(
      hasCurrentRunFailure(
        [request, answer],
        [failed],
        request.author.id,
        answer.author.id,
      ),
    ).toBe(true);
    expect(
      hasCurrentRunFailure(
        [request, answer],
        [failed],
        request.author.id,
        "another-agent",
      ),
    ).toBe(false);
  });

  it.each([
    { status: "active", replied: false },
    { queued: true },
    { status: "aborted" },
    { recovery_interrupted_cause: "disconnected" },
    { failure: { code: "authentication_required" } },
  ] satisfies Partial<TeamHubRunStatus>[])(
    "suppresses an unfinished or unsuccessful result %o",
    (status) => {
      const eligible = (current: TeamHubRunStatus) =>
        hasAnsweredFileRequest(
          [request, answer],
          [current],
          request.author.id,
          answer.author.id,
        );
      expect(eligible({ ...run, ...status })).toBe(false);
      expect(eligible(run)).toBe(true);
      expect(
        eligible({
          ...run,
          status: "aborted",
          updated_at: "2026-07-22T10:00:00Z",
        }),
      ).toBe(true);
    },
  );
});
