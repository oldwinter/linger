import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { localComputersQueryKey } from "@/features/local-computer/local-computer-queries";
import { ActionReceiptBar } from "@/features/rooms/chat/action-receipt/action-receipt-bar";
import {
  purgeMessageActionReceipts,
  upsertMessageActionReceipts,
  type MessageActionReceipt,
} from "@/features/rooms/chat/action-receipt/action-receipt-store";
import { RoomActionReceiptCollector } from "@/features/rooms/chat/action-receipt/room-action-receipt-collector";
import { InterfaceContext } from "@/features/rooms/interface-mode/workspace-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type {
  TeamHubMessage,
  TeamHubRunStatus,
  TeamHubRuntimePresentationEventRecord,
  TeamHubTenantAgent,
} from "@/features/teamhub/teamhub-types";
import { setLanguage } from "@/i18n/language";
import receiptZh from "@/i18n/locales/lingerx/action-receipt.zh-CN.json";
import guardrailsZh from "@/i18n/locales/lingerx/guardrails-lingerx.zh-CN.json";
import {
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";

import { ActiveGuardrailsPill } from "./active-guardrails-pill";
import {
  extractSandboxPassportFromComputers,
  parseSandboxPassport,
} from "./sandbox-passport-model";

const TENANT_ID = "tenant-northstar";
const HUMAN_ID = "actor-human-owner";

afterEach(async () => {
  purgeMessageActionReceipts();
  await setLanguage("en");
});

function makeAgent(
  overrides: Partial<TeamHubTenantAgent> = {},
): TeamHubTenantAgent {
  return {
    actor: {
      created_at: "2026-12-01T00:00:00Z",
      display_name: "Build Agent",
      handle: "@build_agent",
      id: "actor-build-1",
      kind: "agent",
      tenant_id: TENANT_ID,
    },
    agent_management_id: "mgmt-build-1",
    agent_type: "general",
    configuration_revision: 2,
    created_at: "2026-12-01T00:00:00Z",
    created_by: {
      display_name: "Owner",
      id: HUMAN_ID,
      kind: "human",
      tenant_id: TENANT_ID,
    },
    description: "Helps ship verified changes",
    instructions: "## Permanent Rules\n- Verify tests before reporting",
    runtime: {
      model: "claude-sonnet-4",
      placement: {
        computer_id: "comp-mac-1",
        runtime_type: "codex",
        type: "local",
        workspace_grant_id: "grant-1",
      },
    },
    skill_bindings: [],
    status: "active",
    updated_at: "2026-12-20T00:00:00Z",
    visibility_scope: "sponsor",
    ...overrides,
  };
}

function makeComputerWithPassport(
  sandboxPassport: Record<string, unknown>,
  overrides: Record<string, unknown> = {},
) {
  return {
    active_operations: 0,
    computer_id: "comp-mac-1",
    display_name: "Workstation",
    platform: "darwin",
    runtimes: [
      {
        health: {
          communication: {
            evidence: "isolated_channel_only",
            failure_reason: "none",
            next: "none",
            state: "healthy",
          },
          execution: {
            evidence: "terminal_evidence",
            failure_reason: "none",
            next: "none",
            state: "healthy",
          },
          files: {
            evidence: "scratch_round_trip",
            failure_reason: "none",
            next: "none",
            state: "healthy",
          },
          model: {
            evidence: "catalog_available",
            failure_reason: "none",
            next: "none",
            state: "healthy",
          },
          overall_state: "healthy",
          permissions: {
            evidence: "read_only_denial",
            failure_reason: "none",
            next: "none",
            state: "healthy",
          },
          sandbox_passport: sandboxPassport,
          trigger: "startup",
        },
        models: [],
        status: "ready",
        type: "codex",
      },
    ],
    status: "online",
    upgrade_required: false,
    workspace_grants: [],
    ...overrides,
  };
}

function createWrapper({
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  }),
  runtime = createTestTeamHubRuntime(),
}: {
  readonly queryClient?: QueryClient;
  readonly runtime?: TestTeamHubRuntime;
} = {}) {
  const modeValue = {
    ComposerTools: () => null,
    Invitation: () => null,
    busy: false,
    choose: vi.fn(),
    completed: vi.fn(),
    createRoom: vi.fn(),
    direct: true,
    explore: vi.fn(),
    inChat: true,
    invite: vi.fn(),
    markExplored: vi.fn(),
    openActions: vi.fn(),
    openSearch: vi.fn(),
    openSettings: vi.fn(),
    pending: 0,
    preview: false,
    returnToChat: vi.fn(),
    rooms: [],
    setRequest: vi.fn(),
    showExplore: false,
    simple: false,
  };

  function Wrapper({ children }: { readonly children: ReactNode }) {
    return (
      <MemoryRouter
        initialEntries={[`/t/${TENANT_ID}/rooms/room-direct-1/chat`]}
      >
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider runtime={runtime}>
            <InterfaceContext.Provider value={modeValue as never}>
              {children}
            </InterfaceContext.Provider>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>
      </MemoryRouter>
    );
  }

  return { Wrapper, queryClient, runtime };
}

describe("SandboxPassport sanitizer and extractor", () => {
  it("strips absolute host path canaries and invalid repo entries while locking backend=none to enforced=false", () => {
    const enforced = parseSandboxPassport({
      backend: "seatbelt",
      denied_categories: [
        "ssh_keys",
        "/Users/alice/.ssh",
        "keychain",
        "C:\\Users\\alice\\Secrets",
      ],
      enforced: true,
      git_gateway_repos: [
        "oldwinter/linger",
        "simplexai-labs/*",
        "../evil/repo",
        "https://github.com/oldwinter/linger",
      ],
      network_mode: "loopback_only",
      read_only_sweep: true,
      writable_scope_labels: [
        "workspace",
        "/Users/alice/private-project",
        "operation_temp",
        "~/Desktop",
      ],
    });

    expect(enforced).toEqual({
      backend: "seatbelt",
      deniedCategories: ["ssh_keys", "keychain"],
      enforced: true,
      gitGatewayRepos: ["oldwinter/linger"],
      networkMode: "loopback_only",
      readOnlySweep: true,
      writableScopeLabels: ["workspace", "operation_temp"],
    });

    // Backend "none" MUST NEVER become enforced=true even if raw payload claims true.
    const fakeGreen = parseSandboxPassport({
      backend: "none",
      degraded_reason: "unsupported_os",
      denied_categories: [],
      enforced: true,
      git_gateway_repos: [],
      network_mode: "outbound_allowed",
      read_only_sweep: false,
      writable_scope_labels: [],
    });
    expect(fakeGreen?.enforced).toBe(false);
    expect(fakeGreen?.degradedReason).toBe("unsupported_os");

    // Unknown backend or network mode fails closed to null.
    expect(
      parseSandboxPassport({
        backend: "imaginary_jail",
        denied_categories: [],
        enforced: true,
        git_gateway_repos: [],
        network_mode: "outbound_allowed",
        read_only_sweep: false,
        writable_scope_labels: [],
      }),
    ).toBeNull();
  });

  it("ignores offline computers and prioritizes the Agent's placed computer and runtime", () => {
    const offline = makeComputerWithPassport(
      {
        backend: "seatbelt",
        denied_categories: ["ssh_keys"],
        enforced: true,
        git_gateway_repos: [],
        network_mode: "airgap_blocked",
        read_only_sweep: false,
        writable_scope_labels: ["workspace"],
      },
      { computer_id: "comp-offline", status: "offline" },
    );
    const online = makeComputerWithPassport(
      {
        backend: "landlock",
        denied_categories: ["credentials"],
        enforced: true,
        git_gateway_repos: ["oldwinter/linger"],
        network_mode: "outbound_allowed",
        read_only_sweep: false,
        writable_scope_labels: ["workspace"],
      },
      { computer_id: "comp-linux-1", status: "online" },
    );

    expect(extractSandboxPassportFromComputers([offline])).toBeNull();
    // Strict multi-computer isolation: explicit placement on offline computer must NOT borrow another online computer's passport.
    expect(
      extractSandboxPassportFromComputers([offline, online], {
        computer_id: "comp-offline",
        runtime_type: "codex",
      }),
    ).toBeNull();
    const extracted = extractSandboxPassportFromComputers([offline, online], {
      computer_id: "comp-linux-1",
      runtime_type: "codex",
    });
    expect(extractSandboxPassportFromComputers([online])).toBeNull();
    expect(
      extractSandboxPassportFromComputers([online], {
        computer_id: "comp-linux-1",
        runtime_type: "claude",
      }),
    ).toBeNull();
    expect(
      extractSandboxPassportFromComputers(
        [
          {
            ...online,
            runtimes: online.runtimes.map((rt) => ({
              ...rt,
              status: "unavailable",
            })),
          },
        ],
        { computer_id: "comp-linux-1", runtime_type: "codex" },
      ),
    ).toBeNull();
    expect(extracted?.backend).toBe("landlock");
    expect(extracted?.enforced).toBe(true);
  });
});

describe("GuardrailsHygienePopover OS Kernel Sandbox Passport", () => {
  it("renders enforced passport in popover with 0 leaked host path bytes", async () => {
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/me/proactive-rules", () => ({
        clues: [],
        divergences: [],
        mandates: [],
        rules: [],
      }))
      .on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
        items: [
          makeComputerWithPassport({
            backend: "seatbelt",
            denied_categories: ["ssh_keys", "keychain", "/Users/alice/.ssh"],
            enforced: true,
            git_gateway_repos: ["oldwinter/linger", "simplexai-labs/*"],
            network_mode: "airgap_blocked",
            read_only_sweep: true,
            writable_scope_labels: [
              "workspace",
              "/Users/alice/secret-repo",
              "operation_temp",
            ],
          }),
        ],
      }));

    const { Wrapper } = createWrapper({ runtime });
    render(
      <Wrapper>
        <ActiveGuardrailsPill
          agent={makeAgent()}
          canEdit
          embeddedInWorkspaceBar
          knowledgeSources={[]}
          tenantId={TENANT_ID}
        />
      </Wrapper>,
    );

    fireEvent.click(screen.getByTestId("active-guardrails-pill"));
    const passportSection = await screen.findByTestId(
      "guardrails-sandbox-passport",
    );

    expect(passportSection).toHaveAttribute("data-passport-enforced", "true");
    expect(passportSection).toHaveAttribute(
      "data-passport-backend",
      "seatbelt",
    );
    expect(
      screen.getByTestId("guardrails-sandbox-passport-status"),
    ).toHaveTextContent("Seatbelt available");
    expect(passportSection).toHaveTextContent("Air-Gap blocked");
    expect(passportSection).toHaveTextContent("Read-only sweep");
    expect(passportSection).toHaveTextContent("Workspace");
    expect(passportSection).toHaveTextContent("SSH keys");
    expect(passportSection).toHaveTextContent("oldwinter/linger");

    // Host path canaries and wildcard repos MUST have 0 leaked bytes in DOM.
    const fullText = document.body.textContent ?? "";
    expect(fullText).not.toContain("/Users/alice");
    expect(fullText).not.toContain("secret-repo");
    expect(fullText).not.toContain("simplexai-labs");
  });

  it("renders zero green shields anywhere when sandbox enforcement is degraded (enforced=false)", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const degradedPayload = {
      items: [
        makeComputerWithPassport({
          backend: "none",
          degraded_reason: "unsupported_os",
          denied_categories: ["cloud_credentials"],
          enforced: false,
          git_gateway_repos: [],
          network_mode: "outbound_allowed",
          read_only_sweep: false,
          writable_scope_labels: ["workspace"],
        }),
      ],
    };
    queryClient.setQueryData(
      localComputersQueryKey(TENANT_ID),
      degradedPayload,
    );

    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/me/proactive-rules", () => ({
        clues: [],
        divergences: [],
        mandates: [],
        rules: [],
      }))
      .on(
        "GET",
        "/v0/tenants/{tenantId}/local-computers",
        () => degradedPayload,
      );

    const { Wrapper } = createWrapper({ queryClient, runtime });
    render(
      <Wrapper>
        <ActiveGuardrailsPill
          agent={makeAgent()}
          canEdit
          embeddedInWorkspaceBar
          knowledgeSources={[]}
          tenantId={TENANT_ID}
        />
      </Wrapper>,
    );

    const pill = screen.getByTestId("active-guardrails-pill");
    expect(pill).toHaveAttribute("data-sandbox-enforced", "false");
    // Pill shield icon must NOT carry any green/success token.
    expect(pill.innerHTML).not.toContain("status-success");

    fireEvent.click(pill);
    const popover = await screen.findByTestId("guardrails-hygiene-popover");
    const statusBadge = await screen.findByTestId(
      "guardrails-sandbox-passport-status",
    );

    expect(statusBadge).toHaveAttribute("data-passport-enforced", "false");
    expect(statusBadge).toHaveTextContent("Not enforced (degraded)");
    expect(
      screen.getByTestId("guardrails-sandbox-degraded-reason"),
    ).toHaveTextContent(/does not support kernel sandboxing/i);

    expect(popover).not.toHaveTextContent("Configured restrictions");
    expect(popover).not.toHaveTextContent("Writable scopes");
    expect(popover).not.toHaveTextContent("Outbound allowed");
    // Zero green/success classes inside popover when degraded and style unmounted.
    expect(popover.innerHTML).not.toContain("status-success");
    expect(popover.innerHTML).not.toContain("text-app-success");
  });

  it("renders zh-CN SandboxPassport copy cleanly", async () => {
    await setLanguage("zh-CN");
    const runtime = createTestTeamHubRuntime();
    runtime.server
      .on("GET", "/v0/tenants/{tenantId}/me/proactive-rules", () => ({
        clues: [],
        divergences: [],
        mandates: [],
        rules: [],
      }))
      .on("GET", "/v0/tenants/{tenantId}/local-computers", () => ({
        items: [
          makeComputerWithPassport({
            backend: "seatbelt",
            denied_categories: ["ssh_keys"],
            enforced: true,
            git_gateway_repos: ["oldwinter/linger"],
            network_mode: "loopback_only",
            read_only_sweep: false,
            writable_scope_labels: ["workspace"],
          }),
        ],
      }));

    const { Wrapper } = createWrapper({ runtime });
    render(
      <Wrapper>
        <ActiveGuardrailsPill
          agent={makeAgent()}
          canEdit
          embeddedInWorkspaceBar
          knowledgeSources={[]}
          tenantId={TENANT_ID}
        />
      </Wrapper>,
    );

    fireEvent.click(screen.getByTestId("active-guardrails-pill"));
    const passportSection = await screen.findByTestId(
      "guardrails-sandbox-passport",
    );
    expect(passportSection).toHaveTextContent(
      guardrailsZh.guardrailsLingerx.sectionSandboxTitle,
    );
    expect(passportSection).toHaveTextContent(
      guardrailsZh.guardrailsLingerx.sandboxEnforcedStatus.replace(
        "{backend}",
        "Seatbelt",
      ),
    );
    expect(passportSection).toHaveTextContent(
      guardrailsZh.guardrailsLingerx.sandboxNetworkLoopback,
    );
    expect(passportSection).toHaveTextContent(
      guardrailsZh.guardrailsLingerx.sandboxGitReposLabel,
    );
  });
});

describe("ActionReceipt OS Kernel Sandbox Seal", () => {
  function makeReceipt(
    messageId: string,
    sandboxPassport?: MessageActionReceipt["sandboxPassport"],
  ): MessageActionReceipt {
    return {
      externalAppActions: [],
      inboundBytes: 0,
      messageId,
      outboundBytes: 0,
      outboundEstimated: false,
      outboundTargets: [],
      readItems: [{ count: 2, kind: "files", samples: ["notes.md"] }],
      roomId: "room-1",
      runId: `run-${messageId}`,
      ...(sandboxPassport ? { sandboxPassport } : {}),
      sentTargets: [],
      totalSteps: 2,
      untouched: ["local_files", "external_messages", "off_device"],
      writeItems: [],
    };
  }

  it("displays enforced kernel seal in EN and zh-CN and honest degraded seal with zero green", async () => {
    upsertMessageActionReceipts([
      makeReceipt("msg-enforced", {
        backend: "seatbelt",
        deniedCategories: ["ssh_keys", "keychain"],
        enforced: true,
        gitGatewayRepos: ["oldwinter/linger"],
        networkMode: "outbound_allowed",
        readOnlySweep: false,
        writableScopeLabels: ["workspace"],
      }),
      makeReceipt("msg-degraded", {
        backend: "none",
        degradedReason: "unsupported_os",
        deniedCategories: [],
        enforced: false,
        gitGatewayRepos: [],
        networkMode: "outbound_allowed",
        readOnlySweep: false,
        writableScopeLabels: [],
      }),
    ]);

    const { unmount } = render(
      <MemoryRouter>
        <ActionReceiptBar messageId="msg-enforced" tenantId={TENANT_ID} />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByTestId("action-receipt-toggle"));
    const enforcedSeal = screen.getByTestId("action-receipt-sandbox-seal");
    expect(enforcedSeal).toHaveAttribute("data-passport-enforced", "true");
    expect(enforcedSeal).toHaveTextContent(
      "Current runtime sandbox: Seatbelt available",
    );
    expect(enforcedSeal).not.toHaveTextContent("0 credential access");
    unmount();

    await setLanguage("zh-CN");
    const zhRender = render(
      <MemoryRouter>
        <ActionReceiptBar messageId="msg-enforced" tenantId={TENANT_ID} />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByTestId("action-receipt-toggle"));
    expect(screen.getByTestId("action-receipt-sandbox-seal")).toHaveTextContent(
      receiptZh.receiptSandbox.available.replace("{backend}", "Seatbelt"),
    );
    expect(
      screen.getByTestId("action-receipt-sandbox-seal"),
    ).not.toHaveTextContent(" 0 ");
    zhRender.unmount();

    await setLanguage("en");
    render(
      <MemoryRouter>
        <ActionReceiptBar messageId="msg-degraded" tenantId={TENANT_ID} />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByTestId("action-receipt-toggle"));
    const degradedSeal = screen.getByTestId("action-receipt-sandbox-seal");
    expect(degradedSeal).toHaveAttribute("data-passport-enforced", "false");
    expect(degradedSeal).toHaveTextContent(
      "Current runtime sandbox: Unavailable (unsupported OS)",
    );
    expect(degradedSeal.innerHTML).not.toContain("text-app-success");
    expect(degradedSeal.innerHTML).not.toContain("status-success");
  });

  it("RoomActionReceiptCollector passively attaches cached SandboxPassport with zero extra computer requests", async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const listSpy = vi.fn(() => ({ items: [] }));
    const runtime = createTestTeamHubRuntime();
    runtime.server.on("GET", "/v0/tenants/{tenantId}/local-computers", listSpy);

    queryClient.setQueryData(localComputersQueryKey(TENANT_ID), {
      items: [
        makeComputerWithPassport(
          {
            backend: "landlock",
            enforced: true,
            network_mode: "outbound_allowed",
          },
          { computer_id: "comp-unrelated" },
        ),
        makeComputerWithPassport({
          backend: "seatbelt",
          denied_categories: ["keychain"],
          enforced: true,
          git_gateway_repos: [],
          network_mode: "outbound_allowed",
          read_only_sweep: false,
          writable_scope_labels: ["workspace"],
        }),
      ],
    });

    const agentActor = {
      display_name: "Nova",
      id: makeAgent().actor.id,
      kind: "agent" as const,
      tenant_id: TENANT_ID,
    };
    const messages: TeamHubMessage[] = [
      {
        attachments: [],
        author: agentActor,
        created_at: "2026-12-25T10:00:08Z",
        id: "msg-collected",
        message_kind: "conversation",
        raw_message: "Checked files.",
        room_id: "room-collect",
        segments: [{ content: "Checked files.", type: "text" }],
        tenant_id: TENANT_ID,
      },
    ];
    const runStatuses: TeamHubRunStatus[] = [
      {
        agent: {
          display_name: agentActor.display_name,
          id: agentActor.id,
          kind: "agent",
        },
        created_at: "2026-12-25T10:00:00Z",
        finished_at: "2026-12-25T10:00:10Z",
        id: "rs-1",
        replied: true,
        revision: 3,
        room_id: "room-collect",
        run_id: "run-collect-1",
        status: "completed",
        updated_at: "2026-12-25T10:00:10Z",
      },
    ];
    const events: Record<
      string,
      readonly TeamHubRuntimePresentationEventRecord[]
    > = {
      "rs-1": [
        {
          event: {
            activity_id: "act-1",
            kind: "read",
            title: "Read README.md",
            type: "activity.started",
          },
          event_ordinal: "1",
          message_id: "msg-collected",
          segment_id: "seg-1",
        },
        {
          event: {
            activity_id: "act-2",
            kind: "read",
            title: "Read package.json",
            type: "activity.started",
          },
          event_ordinal: "2",
          message_id: "msg-collected",
          segment_id: "seg-1",
        },
      ],
    };

    render(
      <MemoryRouter>
        <QueryClientProvider client={queryClient}>
          <RoomActionReceiptCollector
            agents={[makeAgent()]}
            client={runtime.client}
            messages={messages}
            roomId="room-collect"
            runStatuses={runStatuses}
            runtimePresentationEventsByRunStatusId={events}
            tenantId={TENANT_ID}
          />
          <ActionReceiptBar messageId="msg-collected" tenantId={TENANT_ID} />
        </QueryClientProvider>
      </MemoryRouter>,
    );

    const toggle = await screen.findByTestId("action-receipt-toggle");
    fireEvent.click(toggle);
    const seal = await screen.findByTestId("action-receipt-sandbox-seal");
    expect(seal).toHaveAttribute("data-passport-enforced", "true");
    expect(seal).toHaveTextContent(
      "Current runtime sandbox: Seatbelt available",
    );
    queryClient.setQueryData(localComputersQueryKey(TENANT_ID), { items: [] });
    await waitFor(() =>
      expect(screen.queryByTestId("action-receipt-sandbox-seal")).toBeNull(),
    );
    expect(listSpy).not.toHaveBeenCalled();
  });
});
