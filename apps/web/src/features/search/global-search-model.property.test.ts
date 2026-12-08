import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { TeamHubMessageSearchHit } from "@/features/teamhub/teamhub-types";

import { resultTarget } from "./global-search-model";

// Covers commit e96fe2f64 (global-search-thread-reply-url-construction).
describe("global-search resultTarget thread reply URL construction [e96fe2f64]", () => {
  const idArb = fc
    .array(fc.constantFrom("a", "1", "?", "&", "#", "/", "%", "=", "-", "_"), {
      minLength: 1,
      maxLength: 14,
    })
    .map((parts) => parts.join(""));

  it("always sets thread=root_message_id, sets message=replyId iff replyId !== root_message_id, and never injects extra query params", () => {
    fc.assert(
      fc.property(
        idArb,
        idArb,
        idArb,
        idArb,
        fc.boolean(),
        (
          tenantId,
          parentRoomId,
          rootMessageId,
          distinctReplyId,
          isRootMatch,
        ) => {
          const messageId = isRootMatch ? rootMessageId : distinctReplyId;
          const hit: TeamHubMessageSearchHit = {
            message: {
              attachments: [],
              author: {
                display_name: "Alice",
                id: "actor-1",
                kind: "human",
                tenant_id: tenantId,
              },
              created_at: "2026-06-01T00:00:00Z",
              id: messageId,
              message_kind: "conversation",
              raw_message: "Found reply",
              room_id: "thread-room-1",
              segments: [],
              tenant_id: tenantId,
            },
            room: {
              id: "thread-room-1",
              kind: "thread",
              name: "Thread",
              parent_room_id: parentRoomId,
              root_message_id: rootMessageId,
            },
          };

          const target = resultTarget(
            { hit, id: `msg:${messageId}`, kind: "message" },
            {
              directRoomIdByPeer: new Map(),
              roomNames: new Map([[parentRoomId, "Parent Room"]]),
              tenantId,
            },
          );

          expect(target.kind).toBe("message");
          if (target.kind !== "message") return;

          const parsed = new URL(target.path, "https://app.invalid");
          expect(parsed.hash).toBe("");
          expect(parsed.searchParams.get("thread")).toBe(rootMessageId);

          if (messageId === rootMessageId) {
            expect(parsed.searchParams.get("message")).toBeNull();
            expect([...parsed.searchParams.keys()]).toEqual(["thread"]);
          } else {
            expect(parsed.searchParams.get("message")).toBe(messageId);
            expect([...parsed.searchParams.keys()].sort()).toEqual([
              "message",
              "thread",
            ]);
          }
        },
      ),
      { numRuns: 150 },
    );
  });
});
