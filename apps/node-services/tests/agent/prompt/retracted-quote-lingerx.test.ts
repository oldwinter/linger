import { expect, it } from "vitest";
import {
  acceptedNotificationInput,
  renderAcceptedNotification,
} from "../../../src/agent/prompt/accepted-notification.js";
import { RemoteCodexProvider } from "../../../src/agent/runner-gateway/remote-codex-provider.js";

const typed = "Please follow up on Tuesday";
const source = {
  id: "message-withdrawn",
  body: "555-0199-E19",
  attachments: [
    { id: "attachment-e19", filename: "retracted-invoice-e19.pdf" },
  ],
};

it.each([true, false])(
  "keeps expanded quotes out of run.start across a transient failure (already withdrawn: %s)",
  async (alreadyWithdrawn) => {
    const starts: string[] = [];
    const view = { view_digest: "a".repeat(64) };
    const provider = new RemoteCodexProvider({
      runtime: { type: "pi" },
      target: {
        tenantId: "tenant",
        agentId: "agent",
        runnerId: "runner",
        workspaceGrantId: "grant",
        executionContextKey: "context",
        runtimeInstanceId: "runtime",
        contextViewRef: view,
      },
      contextRunResources: {
        async resolve() {
          return { mcp_servers: [] };
        },
        currentContextViewRef: () => view,
      },
      dispatcher: {
        async startOperation({ request }) {
          expect(request.kind).toBe("run.start");
          starts.push(JSON.stringify(request));
          if (starts.length === 1) throw new Error("Transient failure");
          return {
            operationId: "op",
            events: (async function* () {
              yield {
                type: "run.started" as const,
                turn_id: "turn",
                session: { threadId: "thread" },
              };
              yield {
                type: "message.delta" as const,
                message_id: "msg",
                delta: "Done",
              };
            })(),
            result: Promise.resolve({
              type: "run" as const,
              final_response: "Done",
              session: { threadId: "thread" },
            }),
            async input() {
              return { turnId: "turn" };
            },
            async cancel() {},
          };
        },
      },
    });
    const session = await provider.createSession({
      workingDirectory: "/workspace",
      threadName: "room",
      sandboxMode: "workspace-write",
      resources: { mcpServers: [] },
    });
    async function attempt(withdrawn: boolean) {
      const input = acceptedNotificationInput({
        messageId: "input",
        rawMessage: "",
        segments: [{ type: "text", content: "" }],
        acceptedNotification: {
          inboxId: "room:room-a",
          after: "1",
          through: "2",
          messages: [
            {
              id: "reply",
              author: "User",
              authorType: "user",
              mentioned: true,
              body: typed,
              contextMessageIds: withdrawn ? [] : [source.id],
              // A stale client-side expansion outlives the reference.
              contextMessages: [source],
              reply_to_message: source,
              resourceReferences: [
                { type: "file", document_id: "own-file", content: "own.pdf" },
              ],
            },
          ],
        },
      });
      const rendered = renderAcceptedNotification(
        { ...input },
        ({ messages }) => [JSON.stringify(messages)],
        undefined,
        { compact: withdrawn },
      );
      expect(rendered.documentReferences).toEqual([{ documentId: "own-file" }]);
      for (const value of [input, rendered]) {
        expect(JSON.stringify(value)).not.toContain(source.body);
        expect(JSON.stringify(value)).not.toContain(
          source.attachments[0]!.filename,
        );
      }
      return provider.startRun(
        session,
        { type: "text", text: rendered.rawMessage },
        {
          runContext: {
            executionRunRef: "run",
            sourceInboxIds: ["room:room-a"],
          },
        },
      );
    }
    try {
      await expect(attempt(alreadyWithdrawn)).rejects.toThrow(
        "Transient failure",
      );
      const run = await attempt(true);
      await run.wait();
      expect(starts).toHaveLength(2);
      for (const payload of starts) {
        for (const secret of [
          source.body,
          source.attachments[0]!.filename,
          source.attachments[0]!.id,
        ])
          expect(payload.split(secret)).toHaveLength(1);
        expect(payload).toContain(typed);
        expect(payload).toContain("own-file");
      }
      expect(starts[0]!.includes(source.id)).toBe(!alreadyWithdrawn);
      expect(starts[1]).not.toContain(source.id);
    } finally {
      await provider.close();
    }
  },
);
