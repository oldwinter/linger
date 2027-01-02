import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { Component, type ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { exportAgentPackage } from "@/features/agents/package/agent-package-api";
import { createTeamHubApi } from "@/features/teamhub/teamhub-api";
import {
  readTeamHubError,
  TeamHubError,
} from "@/features/teamhub/teamhub-error";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { requestWikiGardenExport } from "@/features/wiki/wiki-garden-export-dialog";
import { resetLanguageForTest, translate } from "@/i18n/language";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";

import { LocalAiTopologyPanel } from "./local-ai-topology-panel";
import { modelSourceFailureCopy } from "./local-models-copy";
import { localModelsMessages as m } from "./local-models.messages";
import { normalizeByokModelList } from "./model-source-normalize";
import { useModelSourceSwitch } from "./model-source-panel";
import type { ModelSourceSwitchRequest } from "./model-source-queries";

const TENANT_ID = "tenant-qa";
const COMP_ID = "comp-mac-qa";
const MODEL_SOURCE_PATH =
  "/v0/tenants/{tenantId}/local-computers/{computerId}/model-source";

class TestErrorBoundary extends Component<
  { readonly children: ReactNode },
  { readonly error: Error | null }
> {
  override state: { readonly error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  override render() {
    if (this.state.error) {
      return (
        <div data-test-error-boundary="">
          {this.state.error.name}: {this.state.error.message}
        </div>
      );
    }
    return this.props.children;
  }
}

function Harness({ requestBody }: { requestBody: ModelSourceSwitchRequest }) {
  const { feedback, switcher } = useModelSourceSwitch({
    computerId: COMP_ID,
    computerName: "Mac mini QA",
    tenantId: TENANT_ID,
  });
  return (
    <div>
      <button onClick={() => switcher.request(requestBody)} type="button">
        Save BYOK
      </button>
      {switcher.failure ? <div role="alert">{switcher.failure}</div> : null}
      {feedback}
    </div>
  );
}

afterEach(() => {
  cleanup();
  resetLanguageForTest();
  vi.restoreAllMocks();
});

describe("Chaos QA #3673 P1-2: POST /model-source error.details normalization, crash guard, and socket redaction", () => {
  it("normalizes body.error.details defensively in readTeamHubError while preserving valid items and 422 blockedPayload", async () => {
    const malformedObjectDetails = await readTeamHubError(
      Response.json(
        {
          error: {
            code: "BYOK_GATEWAY_FAILED",
            details: { bad: 1 },
            message: "Gateway error",
            request_id: "req-1",
          },
        },
        { status: 502 },
      ),
    );
    expect(malformedObjectDetails.details).toBeUndefined();

    const mixedDetails = await readTeamHubError(
      Response.json(
        {
          error: {
            code: "AGENT_HAS_ACTIVE_RUNS",
            details: [
              null,
              "bad-string",
              { field: "agent", reason: { bad: 1 } },
              { field: { bad: 1 }, reason: "A2" },
              { field: "agent", reason: "A1" },
            ],
            message: "Agents busy",
            request_id: "req-2",
          },
        },
        { status: 409 },
      ),
    );
    expect(mixedDetails.details).toEqual([{ field: "agent", reason: "A1" }]);

    const limitDetails = await readTeamHubError(
      Response.json(
        {
          error: {
            code: "PAYLOAD_TOO_LARGE",
            details: [
              {
                code: "too_large",
                field: "content",
                limit_bytes: 10_485_760,
                reason: "exceeds limit",
              },
            ],
            message: "Too large",
            request_id: "req-3",
          },
        },
        { status: 413 },
      ),
    );
    expect(limitDetails.details).toEqual([
      {
        code: "too_large",
        field: "content",
        limit_bytes: 10_485_760,
        reason: "exceeds limit",
      },
    ]);

    const blocked422 = await readTeamHubError(
      Response.json(
        {
          blocked: true,
          code: "SECRET_SCAN_BLOCKED",
          findings: [{ rule: "token" }],
          message: "Blocked by secret scan",
        },
        { status: 422 },
      ),
    );
    expect(blocked422.status).toBe(422);
    expect(
      (blocked422.details as unknown as { blocked?: boolean })?.blocked,
    ).toBe(true);

    // HTTP 422 blockedPayload must also survive when body.error.details is null,
    // non-array, empty, or error is non-object.
    for (const payload of [
      {
        blocked: true,
        code: "SECRET_DETECTED",
        error: { details: null },
        findings: [{ file: "SOUL.md", rule: "openai_api_key" }],
        message: "Blocked with null error.details",
      },
      {
        blocked: true,
        code: "SECRET_DETECTED",
        error: { details: { bad: 1 } },
        findings: [{ file: "SOUL.md", rule: "openai_api_key" }],
        message: "Blocked with object error.details",
      },
      {
        blocked: true,
        code: "SECRET_DETECTED",
        error: { details: [null] },
        findings: [{ file: "SOUL.md", rule: "openai_api_key" }],
        message: "Blocked with empty normalized error.details",
      },
      {
        blocked: true,
        code: "SECRET_DETECTED",
        error: "non-object-error",
        findings: [{ file: "SOUL.md", rule: "openai_api_key" }],
        message: "Blocked with non-object error field",
      },
    ]) {
      const err = await readTeamHubError(
        Response.json(payload, { status: 422 }),
      );
      expect(err.status).toBe(422);
      expect(err.code).toBe("SECRET_DETECTED");
      const preserved = err.details as unknown as {
        blocked?: boolean;
        findings?: unknown[];
      };
      expect(preserved?.blocked).toBe(true);
      expect(preserved?.findings).toHaveLength(1);
    }

    // Non-422 JSON array bodies must never be treated as plain error records.
    const arrayBodyErr = await readTeamHubError(
      Response.json([1, 2, 3], { status: 502 }),
    );
    expect(arrayBodyErr.code).toBe("HTTP_502");
    expect(arrayBodyErr.details).toBeUndefined();
  });

  it("preserves HTTP 422 secret-scan blockedPayload end-to-end through createTeamHubApi for exportAgentPackage and requestWikiGardenExport", async () => {
    const sampleFinding = {
      column: 12,
      file: "SOUL.md",
      line: 7,
      masked_location: "SOUL.md:7:12 [redacted 38 chars]",
      rule: "openai_api_key",
      severity: "critical",
    };

    const makeApi = (payload: Record<string, unknown>) =>
      createTeamHubApi({
        baseUrl: new URL("https://teamhub.example.invalid"),
        fetchRequest: vi.fn(async () =>
          Response.json(payload, { status: 422 }),
        ),
        onAuthenticationRequired: vi.fn(),
      });

    for (const payload of [
      {
        blocked: true,
        code: "SECRET_DETECTED",
        findings: [sampleFinding],
        message: "Export blocked: secrets detected.",
        stripped: [],
      },
      {
        blocked: true,
        code: "SECRET_DETECTED",
        error: { details: null },
        findings: [sampleFinding],
        message: "Export blocked: secrets detected.",
        stripped: [],
      },
    ]) {
      const api = makeApi(payload);
      const pkgOutcome = await exportAgentPackage(
        { api },
        TENANT_ID,
        "agent-1",
        { include_memory: false },
      );
      expect(pkgOutcome.blocked).toBe(true);
      if (pkgOutcome.blocked) {
        expect(pkgOutcome.response.code).toBe("SECRET_DETECTED");
        expect(pkgOutcome.response.findings).toHaveLength(1);
      }

      const gardenOutcome = await requestWikiGardenExport({ api }, TENANT_ID, {
        paths: ["topics/notes.md"],
      } as never);
      expect(gardenOutcome.blocked).toBe(true);
      if (gardenOutcome.blocked) {
        expect(gardenOutcome.response.code).toBe("SECRET_DETECTED");
        expect(gardenOutcome.response.findings).toHaveLength(1);
      }
    }
  });

  it("guards malformed details and scrubs socket/errno leaks inside modelSourceFailureCopy", () => {
    expect(
      modelSourceFailureCopy(
        {
          code: "BYOK_GATEWAY_FAILED",
          details: { bad: 1 } as unknown as { field: string; reason: string }[],
          message: "Gateway failed",
        },
        translate,
      ),
    ).toBe(translate(m.sourceByokGatewayFailed));

    expect(
      modelSourceFailureCopy(
        {
          code: "BYOK_GATEWAY_FAILED",
          details: [
            null,
            { field: "gateway", reason: { bad: 1 } },
          ] as unknown as { field: string; reason: string }[],
          message: "Gateway failed",
        },
        translate,
      ),
    ).toBe(translate(m.sourceByokGatewayFailed));

    const socketSamples = [
      "dial unix /tmp/linger-daemon.sock: connect: ECONNREFUSED",
      "dial unix /Users/host/.lingerx/daemon.sock: connect: no such file or directory",
      "\\\\.\\pipe\\linger-byok-gateway: EPIPE",
      "connect: no such file or directory",
      "connect: connection refused",
      "cannot record Bifrost process identity ('/bin/ps'); dial unix /tmp/linger-daemon.sock: connect: ECONNREFUSED",
    ];
    for (const reason of socketSamples) {
      const rendered = modelSourceFailureCopy(
        {
          code: "BYOK_GATEWAY_FAILED",
          details: [{ field: "gateway", reason }],
        },
        translate,
      );
      expect(rendered).toBe(translate(m.sourceByokGatewayFailed));
      expect(rendered).not.toContain(".sock");
      expect(rendered).not.toContain("ECONNREFUSED");
      expect(rendered).not.toContain("dial unix");
    }

    const benignPs =
      "cannot record Bifrost process identity ([Errno 1] Operation not permitted: '/bin/ps'); stopped it";
    expect(
      modelSourceFailureCopy(
        {
          code: "BYOK_GATEWAY_FAILED",
          details: [{ field: "gateway", reason: benignPs }],
        },
        translate,
      ),
    ).toBe(`The computer couldn't configure its BYOK profile: ${benignPs}`);

    expect(
      modelSourceFailureCopy(
        {
          code: "BYOK_GATEWAY_FAILED",
          details: [{ field: "gateway", reason: "  port 18100 in use  " }],
        },
        translate,
      ),
    ).toBe(
      "The computer couldn't configure its BYOK profile: port 18100 in use",
    );
  });

  it("Case A & Case B: stays mounted and renders safe banner on malformed details and socket/errno leaks", async () => {
    const switchBody: ModelSourceSwitchRequest = {
      byok: {
        base_url: "https://api.example.invalid",
        endpoint: "/chat/completions",
        model_id: "gpt-4o-mini",
        path: "/v1",
        protocol: "openai-chat",
      },
      mode: "byok",
    };

    for (const details of [
      { bad: 1 },
      [{ field: "gateway", reason: { bad: 1 } }],
      [
        {
          field: "gateway",
          reason: "dial unix /tmp/linger-daemon.sock: connect: ECONNREFUSED",
        },
      ],
    ]) {
      const runtime = createTestTeamHubRuntime();
      runtime.server.on("POST", MODEL_SOURCE_PATH, () =>
        Response.json(
          {
            error: {
              code: "BYOK_GATEWAY_FAILED",
              details,
              message: "Gateway error",
              request_id: "req-gateway",
            },
          },
          { status: 502 },
        ),
      );
      const queryClient = new QueryClient({
        defaultOptions: { mutations: { retry: false } },
      });

      const { container } = render(
        <TeamHubRuntimeProvider runtime={runtime}>
          <QueryClientProvider client={queryClient}>
            <TestErrorBoundary>
              <Harness requestBody={switchBody} />
            </TestErrorBoundary>
          </QueryClientProvider>
        </TeamHubRuntimeProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: "Save BYOK" }));
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(translate(m.sourceByokGatewayFailed));
      expect(alert.textContent ?? "").not.toContain("/tmp/linger-daemon.sock");
      expect(alert.textContent ?? "").not.toContain("ECONNREFUSED");
      expect(alert.textContent ?? "").not.toContain("[object Object]");
      expect(container.querySelector("[data-test-error-boundary]")).toBeNull();
      cleanup();
    }
  });

  it("Case C: opens terminate-runs dialog cleanly on HTTP 409 with mixed null/valid details and malformed non-array details", async () => {
    const switchBody: ModelSourceSwitchRequest = {
      mode: "subscription",
      runtime: "codex",
    };

    // Mixed [null, { field: "agent", reason: "A1" }] preserves A1 and opens the dialog.
    const runtimeMixed = createTestTeamHubRuntime();
    runtimeMixed.server.on("POST", MODEL_SOURCE_PATH, () =>
      Response.json(
        {
          error: {
            code: "AGENT_HAS_ACTIVE_RUNS",
            details: [null, { field: "agent", reason: "A1" }],
            message: "Agents working",
            request_id: "req-409-mixed",
          },
        },
        { status: 409 },
      ),
    );
    const qcMixed = new QueryClient({
      defaultOptions: { mutations: { retry: false } },
    });
    render(
      <TeamHubRuntimeProvider runtime={runtimeMixed}>
        <QueryClientProvider client={qcMixed}>
          <TestErrorBoundary>
            <Harness requestBody={switchBody} />
          </TestErrorBoundary>
        </QueryClientProvider>
      </TeamHubRuntimeProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: "Save BYOK" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("End running tasks?");
    expect(dialog).toHaveTextContent("A1");
    expect(dialog.textContent ?? "").not.toContain("[object Object]");
    cleanup();

    // Malformed non-array details ({ bad: 1 }) or object reason still opens dialog cleanly with fallback copy.
    for (const details of [
      { bad: 1 },
      [null, { field: "agent", reason: { bad: 1 } }],
    ]) {
      const runtimeBad = createTestTeamHubRuntime();
      runtimeBad.server.on("POST", MODEL_SOURCE_PATH, () =>
        Response.json(
          {
            error: {
              code: "AGENT_HAS_ACTIVE_RUNS",
              details,
              message: "Agents working",
              request_id: "req-409-bad",
            },
          },
          { status: 409 },
        ),
      );
      const qcBad = new QueryClient({
        defaultOptions: { mutations: { retry: false } },
      });
      render(
        <TeamHubRuntimeProvider runtime={runtimeBad}>
          <QueryClientProvider client={qcBad}>
            <TestErrorBoundary>
              <Harness requestBody={switchBody} />
            </TestErrorBoundary>
          </QueryClientProvider>
        </TeamHubRuntimeProvider>,
      );

      fireEvent.click(screen.getByRole("button", { name: "Save BYOK" }));
      const fallbackDialog = await screen.findByRole("dialog");
      expect(fallbackDialog).toHaveTextContent("End running tasks?");
      expect(fallbackDialog).toHaveTextContent("Some Agents are working");
      expect(fallbackDialog.textContent ?? "").not.toContain("[object Object]");
      cleanup();
    }

    // Direct TeamHubError with malformed details bypassing readTeamHubError also stays safe.
    const directErr = new TeamHubError({
      code: "BYOK_GATEWAY_FAILED",
      details: { bad: 1 } as never,
      message: "Gateway failed",
      status: 502,
    });
    expect(modelSourceFailureCopy(directErr, translate)).toBe(
      translate(m.sourceByokGatewayFailed),
    );
  });

  it("deduplicates duplicate model ids in normalizeByokModelList, backfills missing or id-fallback names while preserving first-seen order, and guards non-string engine in LocalAiTopologyPanel", async () => {
    const normalized = normalizeByokModelList({
      models: [
        { id: "gpt-4o-mini", name: "GPT-4o mini" },
        { id: "gpt-4o-mini", name: "Duplicate entry" },
        { id: "claude-sonnet" },
        { id: "qwen3-4b", name: "qwen3-4b" },
        { id: "claude-sonnet", name: "Claude Sonnet 4.5" },
        { id: "qwen3-4b", name: "Qwen3 4B Instruct" },
      ],
      url: "https://api.example.invalid/v1/models",
    });
    expect(normalized.models.map((entry) => entry.id)).toEqual([
      "gpt-4o-mini",
      "claude-sonnet",
      "qwen3-4b",
    ]);
    expect(normalized.models.map((entry) => entry.name)).toEqual([
      "GPT-4o mini",
      "Claude Sonnet 4.5",
      "Qwen3 4B Instruct",
    ]);

    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-speech",
        () => ({
          available: true,
          computer: {
            computer_id: COMP_ID,
            display_name: "Mac mini QA",
            status: "online",
          },
          models: [],
          observed_at: "2027-01-02T03:00:00Z",
          viewer_is_owner: true,
        }),
      )
      .on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/local-tts",
        () => ({
          available: true,
          computer: {
            computer_id: COMP_ID,
            display_name: "Mac mini QA",
            status: "online",
          },
          models: [],
          observed_at: "2027-01-02T03:00:00Z",
          viewer_is_owner: true,
        }),
      )
      .on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers/{computerId}/privacy-router",
        () => ({
          airlock_active: false,
          computer_id: COMP_ID,
          online: true,
          supported: false,
        }),
      )
      .on("GET", "/v0/tenants/{tenantId}/system-model-routes", () => ({
        items: [],
      }));
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const { container } = render(
      <MemoryRouter>
        <TeamHubRuntimeProvider runtime={runtime}>
          <QueryClientProvider client={qc}>
            <LocalAiTopologyPanel
              computerId={COMP_ID}
              defaultOpen
              liveMultimodalStatus={
                {
                  models: [
                    {
                      engine: { bad: 1 },
                      id: "mflux-schnell",
                      installed: true,
                    },
                  ],
                } as never
              }
              tenantId={TENANT_ID}
            />
          </QueryClientProvider>
        </TeamHubRuntimeProvider>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(container.textContent ?? "").toContain("mflux-schnell");
    });
    expect(container.textContent ?? "").not.toContain("[object Object]");
  });
});
