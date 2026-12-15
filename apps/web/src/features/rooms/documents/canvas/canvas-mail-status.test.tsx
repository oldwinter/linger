import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  render,
  renderHook,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it } from "vitest";

import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import type { RoomDocumentCollaborationSession } from "../room-document-collaboration";
import type { RoomDocumentSaveSnapshot } from "../room-document-save-tracker";
import { useMailCanvasSend } from "./canvas-mail-send";
import { MailCanvasStatus } from "./canvas-mail-status";

function session(status: RoomDocumentSaveSnapshot["status"]) {
  const snapshot = { canEdit: true, status } as RoomDocumentSaveSnapshot;
  return {
    getSaveSnapshot: () => snapshot,
    readOnly: false,
    subscribeSaveState: () => () => {},
  } as unknown as RoomDocumentCollaborationSession;
}

describe("Mail canvas status", () => {
  it.each([
    ["Local pending", "Drafting"],
    ["Synced", "Drafting"],
    ["Saved", "Saved"],
  ] as const)("reads %s as %s", (status, label) => {
    render(
      <MailCanvasStatus isEditing sent={false} session={session(status)} />,
    );
    expect(screen.getByRole("status")).toHaveTextContent(label);
  });

  it("reads Sent once delivered, whatever the save state", () => {
    render(
      <MailCanvasStatus isEditing sent session={session("Local pending")} />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Sent");
  });

  it("handles Go {connections: null} and blocks same-tick duplicate send with stable request_id (#1404)", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/external-connections", () => ({
        connections: null as never,
      }))
      .on("GET", "/v0/documents/{documentId}/mail", () => ({
        can_edit: true,
        source_digest: "digest-1",
        status: "draft",
        subject: "Quarterly update",
        target: "gmail",
        to: "team@example.com",
      }));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );

    const { result, unmount } = renderHook(
      () => useMailCanvasSend(runtime.client, "doc-mail-null", true),
      { wrapper },
    );

    await waitFor(() => expect(result.current.mail?.status).toBe("draft"));
    expect(result.current.accounts).toEqual([]);
    unmount();

    const runtime2 = createTestTeamHubRuntime();
    const requestIds: string[] = [];
    const sendGate: { resolve?: () => void } = {};
    runtime2.server
      .on("GET", "/v0/external-connections", () => ({
        connections: [
          {
            account_label: "alice@example.com",
            id: "conn-gmail-1",
            provider: "gmail",
            status: "active",
          },
        ],
      }))
      .on("GET", "/v0/documents/{documentId}/mail", () => ({
        can_edit: true,
        source_digest: "digest-1",
        status: "draft",
        subject: "Quarterly update",
        target: "gmail",
        to: "team@example.com",
      }))
      .on("POST", "/v0/documents/{documentId}/mail", async ({ body }) => {
        const req = body as { request_id: string };
        requestIds.push(req.request_id);
        await new Promise<void>((resolve) => {
          sendGate.resolve = resolve;
        });
        return {
          can_edit: false,
          source_digest: "digest-1",
          status: "sent",
          subject: "Quarterly update",
          target: "gmail",
          to: "team@example.com",
        };
      });

    const queryClient2 = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const wrapper2 = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient2}>
        {children}
      </QueryClientProvider>
    );

    const hook2 = renderHook(
      () => useMailCanvasSend(runtime2.client, "doc-mail-1", true),
      { wrapper: wrapper2 },
    );
    await waitFor(() => expect(hook2.result.current.canSend).toBe(true));

    await act(async () => {
      hook2.result.current.send();
      hook2.result.current.send();
    });
    await waitFor(() => expect(requestIds).toHaveLength(1));

    await act(async () => {
      sendGate.resolve?.();
    });
    await waitFor(() => expect(hook2.result.current.status).toBe("sent"));
    expect(requestIds).toHaveLength(1);
  });
});
