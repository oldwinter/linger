import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { StrictMode, type ComponentProps, type ContextType } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { StudioApprovalDrawer } from "@/features/live-studio/studio-approval-drawer";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { setLanguage } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import type {
  OpsCanvasHandoffWire,
  OpsCanvasSnapshotResponse,
} from "../ops-canvas-types";
import OpsCanvasView from "../ops-canvas-view";
import { UNBOUND_VALUE } from "./ops-canvas-workflow-drawer-state";
import { downloadWorkflowYamlFile } from "./ops-canvas-workflow-queries";

const NOW = "2027-01-02T09:00:00Z";

function makeSnapshot(): OpsCanvasSnapshotResponse {
  const wire: OpsCanvasHandoffWire = {
    createdAt: NOW,
    enabled: true,
    handoffPromptTemplate: "Share reviewed brief.",
    lastRunReceipt: null,
    maxHops: 5,
    operationId: "hwui_sec_1",
    pendingRuns: [
      {
        approvalRequestId: "hwrev_sec_1",
        circuitBreakerTripped: false,
        hopCount: 1,
        operationId: "hwop_sec_1",
        reasonCode: "you_review_required",
        sendBackCount: 1,
        sendBackHistory: [],
        sendBackLimit: 3,
        status: "awaiting_review",
        updatedAt: NOW,
      },
    ],
    requireOwnerApproval: true,
    sendBackLimit: 3,
    source: { id: "room-draft", kind: "room" },
    target: { id: "room-share", kind: "room" },
    trigger: "on_complete",
    updatedAt: NOW,
    wireId: "hwire_sec_1",
    workflowTemplateId: "sec-flow",
    youReview: true,
  };
  return {
    conflicts: [],
    edges: [
      {
        fromNodeId: "room:room-draft",
        id: "edge:handoff_wire:hwire_sec_1",
        kind: "handoff_wire",
        toNodeId: "room:room-share",
      },
    ],
    generatedAt: NOW,
    handoffWires: [wire],
    layout: {
      groups: [],
      nodes: {
        "approval:hwrev_sec_1": { height: 140, width: 256, x: 360, y: 80 },
        "room:room-draft": { height: 140, width: 256, x: 80, y: 180 },
        "room:room-share": { height: 140, width: 256, x: 640, y: 180 },
      },
      updatedAt: NOW,
      version: 1,
      viewMode: "topology",
    },
    nodes: [
      {
        blockedBy: [],
        id: "room:room-draft",
        kind: "room",
        roomId: "room-draft",
        status: "working",
        summary: "Drafting",
        title: "Briefing Draft Room",
        triggers: [],
        updatedAt: NOW,
      },
      {
        blockedBy: [],
        id: "room:room-share",
        kind: "room",
        roomId: "room-share",
        status: "waiting",
        summary: "Sharing",
        title: "Team Sync Room",
        triggers: [],
        updatedAt: NOW,
      },
      {
        approvalId: "hwrev_sec_1",
        blockedBy: [],
        id: "approval:hwrev_sec_1",
        kind: "approval",
        roomId: "room-share",
        status: "needs_you",
        summary: "Waiting for review",
        title: "Review Brief",
        triggers: [],
        updatedAt: NOW,
      },
    ],
    queueRules: [],
    revision: "rev_sec_1",
    zones: [],
  };
}

function StubApprovalDrawer(
  props: ComponentProps<typeof StudioApprovalDrawer>,
) {
  return <div data-testid="stub-approval">{props.agent.display_name}</div>;
}

function renderCanvas(runtime: ReturnType<typeof createTestTeamHubRuntime>) {
  const queryClient = new QueryClient({
    defaultOptions: {
      mutations: { retry: false },
      queries: { gcTime: 0, retry: false },
    },
  });
  return render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={runtime}>
          <InterfaceContext.Provider
            value={
              { simple: false } as unknown as NonNullable<
                ContextType<typeof InterfaceContext>
              >
            }
          >
            <MemoryRouter initialEntries={["/t/tenant-sec/studio#canvas"]}>
              <Routes>
                <Route
                  element={
                    <OpsCanvasView StudioApprovalDrawer={StubApprovalDrawer} />
                  }
                  path="/t/:tenantId/studio"
                />
              </Routes>
            </MemoryRouter>
          </InterfaceContext.Provider>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    </StrictMode>,
  );
}

beforeEach(() => {
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    value: vi.fn(() => ({
      addEventListener: vi.fn(),
      addListener: vi.fn(),
      dispatchEvent: vi.fn(),
      matches: false,
      media: "",
      onchange: null,
      removeEventListener: vi.fn(),
      removeListener: vi.fn(),
    })),
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await setLanguage("en");
});

describe("P1-1, P1-2, P1-4, P2-1, P2-3: Workflow drawer hardening (#3762)", () => {
  it("blocks stale stepBindings across templates, handles prototype step IDs & Escape on Select, and survives malformed payloads", async () => {
    const runtime = createTestTeamHubRuntime();
    const capturedImports: Array<Record<string, unknown>> = [];
    let validateMode: "tplA" | "tplB" | "proto" | "badHint" = "tplA";
    let exportMode: "malformed" | "empty" = "malformed";

    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () =>
        makeSnapshot(),
      )
      .on("GET", "/v0/tenants/{tenantId}/ops-canvas/workflow/export", () => {
        if (exportMode === "empty") return {};
        return {
          filename: "../../etc/passwd.linger-workflow.yaml",
          sha256: 99999 as unknown as string,
          sizeBytes: 64,
          template: {
            handoffs: [null],
            id: "bad-export",
            name: "Bad Export",
            schemaVersion: "1",
            steps: [null],
          },
          yaml: "schema_version: '1'\nid: bad-export\nname: Bad Export\n",
        };
      })
      .on("POST", "/v0/tenants/{tenantId}/ops-canvas/workflow/validate", () => {
        const step = (id: string, name: string, assigneeHint?: unknown) => ({
          ...(assigneeHint !== undefined ? { assigneeHint } : {}),
          handIn: "note" as const,
          id,
          name,
          prompt: "p",
          sendBackLimit: 3,
          youReview: true,
        });
        const tpl = (id: string, name: string, steps: unknown[]) => ({
          errors: [],
          template: { handoffs: [], id, name, schemaVersion: "1", steps },
          valid: true,
        });
        if (validateMode === "tplA") {
          return tpl("tpl-a", "Template A", [
            step("draft", "Draft Step", "agent:unbound-a"),
          ]);
        }
        if (validateMode === "tplB") {
          return tpl("tpl-b", "Template B", [
            step("draft", "Draft Step", "room:room-share"),
          ]);
        }
        if (validateMode === "proto") {
          return tpl("tpl-proto", "Proto Template", [
            step("toString", "toString"),
            step("constructor", "constructor"),
            step("__proto__", "__proto__"),
          ]);
        }
        return tpl("tpl-bad-hint", "Bad Hint", [
          step("s1", "Broken Hint Step", 12345),
          null,
        ]);
      })
      .on("POST", "/v0/tenants/{tenantId}/ops-canvas/workflow/diff", () => ({
        changes: [],
        nextSha256: "b".repeat(64),
        previousSha256: "a".repeat(64),
        reasons: [],
        riskLevel: "low",
        summary: {
          elevatedReasonCount: 0,
          handoffsAdded: 0,
          handoffsModified: 0,
          handoffsRemoved: 0,
          stepsAdded: 0,
          stepsModified: 0,
          stepsRemoved: 0,
        },
      }))
      .on(
        "POST",
        "/v0/tenants/{tenantId}/ops-canvas/workflow/import",
        ({ body }) => {
          capturedImports.push(body as Record<string, unknown>);
          return {
            createdWireCount: 1,
            dryRun: false,
            idempotentReplay: false,
            normalizedYaml: "name: ok",
            removedWireCount: 0,
            sha256: "c".repeat(64),
            template: {
              handoffs: [],
              id: "ok",
              name: "OK",
              schemaVersion: "1",
              steps: [],
            },
            updatedWireCount: 0,
            wires: [],
          };
        },
      );

    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:sec-test");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);

    renderCanvas(runtime);
    fireEvent.click(await screen.findByTestId("ops-canvas-workflow-btn"));
    await screen.findByTestId("ops-canvas-workflow-drawer");

    // P1-4 + P2-1 Export: null steps/handoffs, numeric sha256, traversal filename sanitized
    fireEvent.click(screen.getByTestId("ops-canvas-workflow-export-refresh"));
    expect(
      await screen.findByTestId("ops-canvas-workflow-export-filename"),
    ).toHaveTextContent("passwd.linger-workflow.yaml");
    expect(
      screen.queryByTestId("ops-canvas-workflow-drawer-error"),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("ops-canvas-workflow-export-download"));
    expect(
      screen.getByTestId("ops-canvas-workflow-local-notice"),
    ).toHaveTextContent("Downloaded passwd.linger-workflow.yaml.");
    expect(
      screen.getByTestId("ops-canvas-workflow-local-notice").textContent,
    ).not.toContain("..");

    // P2-1 Export 200 {} surfaces error and never downloads "undefined"
    exportMode = "empty";
    fireEvent.click(screen.getByTestId("ops-canvas-workflow-export-refresh"));
    expect(
      await screen.findByTestId("ops-canvas-workflow-export-error"),
    ).toBeInTheDocument();
    expect(downloadWorkflowYamlFile(undefined as unknown as string)).toBe(
      false,
    );

    // Switch to Import tab: P1-4 numeric assigneeHint + null step does not crash
    fireEvent.click(screen.getByTestId("ops-canvas-workflow-tab-import"));
    validateMode = "badHint";
    fireEvent.change(screen.getByTestId("ops-canvas-workflow-yaml-input"), {
      target: { value: "name: bad-hint\n" },
    });
    fireEvent.click(screen.getByTestId("ops-canvas-workflow-validate-btn"));
    await screen.findByTestId("ops-canvas-workflow-step-bindings");
    expect(
      screen.queryByTestId("ops-canvas-workflow-drawer-error"),
    ).not.toBeInTheDocument();

    // P1-2 Prototype keys render __default__ (never "undefined:undefined")
    validateMode = "proto";
    fireEvent.change(screen.getByTestId("ops-canvas-workflow-yaml-input"), {
      target: { value: "name: proto\n" },
    });
    fireEvent.click(screen.getByTestId("ops-canvas-workflow-validate-btn"));
    const protoSection = await screen.findByTestId(
      "ops-canvas-workflow-step-bindings",
    );
    const protoCombos = within(protoSection).getAllByRole("combobox");
    expect(protoCombos).toHaveLength(3);
    for (const combo of protoCombos) {
      expect(combo).toHaveAttribute("value", UNBOUND_VALUE);
      expect(combo.getAttribute("value")).not.toContain("undefined");
    }

    // P2-3: Opening Select and pressing Escape closes Select but keeps drawer open
    fireEvent.click(protoCombos[0]!);
    await screen.findByRole("listbox");
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("listbox")).not.toBeInTheDocument(),
    );
    expect(
      screen.getByTestId("ops-canvas-workflow-drawer"),
    ).toBeInTheDocument();

    // P1-1: Bind Template A step -> switch to Template B -> stale stepBindings NOT sent
    validateMode = "tplA";
    fireEvent.change(screen.getByTestId("ops-canvas-workflow-yaml-input"), {
      target: { value: "name: tpl-a\n" },
    });
    fireEvent.click(screen.getByTestId("ops-canvas-workflow-validate-btn"));
    const tplASection = await screen.findByTestId(
      "ops-canvas-workflow-step-bindings",
    );
    fireEvent.click(within(tplASection).getByRole("combobox"));
    fireEvent.click(
      await screen.findByRole("option", { name: /Briefing Draft Room/i }),
    );

    validateMode = "tplB";
    fireEvent.change(screen.getByTestId("ops-canvas-workflow-yaml-input"), {
      target: { value: "name: tpl-b\n" },
    });
    fireEvent.click(screen.getByTestId("ops-canvas-workflow-validate-btn"));
    await screen.findByTestId("ops-canvas-workflow-diff-view");
    expect(
      screen.queryByTestId("ops-canvas-workflow-step-bindings"),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId("ops-canvas-workflow-apply-btn"));
    await waitFor(() => expect(capturedImports).toHaveLength(1));
    expect(capturedImports[0]?.stepBindings).toBeUndefined();
  });

  it("P2-1: preserves revision feedback draft and surfaces error when send-back returns empty 200 {}", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/ops-canvas/snapshot", () =>
        makeSnapshot(),
      )
      .on(
        "POST",
        "/v0/tenants/{tenantId}/ops-canvas/handoff-wires/{wireId}/send-back",
        () => ({}),
      );

    renderCanvas(runtime);
    const reviewPill = await screen.findByTestId(
      "ops-canvas-handoff-review-hwire_sec_1",
    );
    fireEvent.click(reviewPill);
    await screen.findByTestId("ops-canvas-handoff-approval-card");

    fireEvent.click(
      screen.getByTestId("ops-canvas-handoff-sendback-toggle-btn"),
    );
    const feedbackInput = screen.getByTestId(
      "ops-canvas-handoff-sendback-feedback-input",
    );
    fireEvent.change(feedbackInput, {
      target: { value: "Keep this important revision note intact." },
    });
    fireEvent.click(
      screen.getByTestId("ops-canvas-handoff-sendback-submit-btn"),
    );

    await waitFor(() =>
      expect(
        screen.getByTestId("ops-canvas-handoff-approval-card"),
      ).toHaveTextContent(/unavailable|try again/i),
    );
    expect(feedbackInput).toHaveValue(
      "Keep this important revision note intact.",
    );
    expect(document.body.textContent).not.toContain("{count}");
    expect(document.body.textContent).not.toContain("{limit}");
  });
});
