import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { OnboardingLxContext } from "@/features/onboarding-lx/bridge";
import { MessageMarkdown } from "@/features/rooms/chat/message-markdown";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { DeepLinkAskBanner } from "./deep-link-ask-banner";
import { DeepLinkShellBridge } from "./deep-link-bridge";
import {
  dismissPendingDeepLinkAsk,
  setPendingDeepLinkAsk,
} from "./deep-link-store";
import { LocalVaultCitationsCard } from "./local-vault-citations-card";
import { LocalVaultsPanel } from "./local-vaults-panel";
import { LocalVaultsSettingsPage } from "./local-vaults-settings-page";
import {
  buildLingerAskDeepLink,
  buildLingerVaultDeepLink,
  parseVaultCitations,
  resolveSettingsSectionPath,
  type LocalVaultStatus,
} from "./types";

const SAMPLE_VAULT: LocalVaultStatus = {
  vault_id: "lvlt_obsidian_demo_01",
  label: "Research Vault",
  vault_name: "Research Vault",
  is_obsidian_vault: true,
  access_mode: "read_only",
  status: "ready",
  note_count: 3042,
  chunk_count: 9120,
  link_count: 615,
  tag_count: 48,
  index_size_bytes: 3_510_248,
  indexed_at: "2026-12-13T10:00:00Z",
  watcher_mode: "adaptive_stat",
  created_at: "2026-12-13T09:00:00Z",
  updated_at: "2026-12-13T10:00:00Z",
};

function renderWithProviders(ui: React.ReactElement) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const fakeApi = {
    GET: vi.fn(),
    POST: vi.fn(),
    PATCH: vi.fn(),
    DELETE: vi.fn(),
  };
  const fakeRuntime = {
    client: { api: fakeApi },
    events: { subscribe: vi.fn(() => () => undefined) },
    runStatuses: { subscribe: vi.fn(() => () => undefined) },
  };
  return {
    fakeClient: fakeApi,
    ...render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider runtime={fakeRuntime as never}>
          {ui}
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    ),
  };
}

afterEach(() => {
  dismissPendingDeepLinkAsk();
  resetLanguageForTest();
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
});

describe("local-vaults types, citations, UI, and deep-link safety", () => {
  it("parses valid local vault citations and rejects traversal / malformed paths", () => {
    const md = [
      "See [vault:lvlt_obsidian_demo_01|Architecture/Privacy.md#Zero-Copy Design|L14-L28].",
      "Blocked traversal: [vault:lvlt_obsidian_demo_01|../../etc/passwd|L1-L5].",
      "Blocked absolute: [vault:lvlt_obsidian_demo_01|/etc/shadow|L1].",
      "Blocked bad id: [vault:invalid|Notes/a.md|L1].",
    ].join("\n");

    const parsed = parseVaultCitations(md);
    expect(parsed).toHaveLength(1);
    expect(parsed[0]).toEqual({
      vaultId: "lvlt_obsidian_demo_01",
      relativePath: "Architecture/Privacy.md",
      heading: "Zero-Copy Design",
      startLine: 14,
      endLine: 28,
      rawMarker:
        "[vault:lvlt_obsidian_demo_01|Architecture/Privacy.md#Zero-Copy Design|L14-L28]",
    });
  });

  it("maps cross-lane settings deep-link sections cleanly", () => {
    expect(resolveSettingsSectionPath("ten_1", "recovery")).toBe(
      "/t/ten_1/settings/recovery",
    );
    expect(resolveSettingsSectionPath("ten_1", "modules")).toBe(
      "/t/ten_1/settings/modules",
    );
    expect(resolveSettingsSectionPath("ten_1", "airgap")).toBe(
      "/t/ten_1/settings/privacy-router?section=airgap",
    );
    expect(resolveSettingsSectionPath("ten_1", "knowledge-vaults")).toBe(
      "/t/ten_1/settings/knowledge-vaults",
    );
    expect(buildLingerVaultDeepLink("lvlt_obsidian_demo_01")).toBe(
      "linger://vault/lvlt_obsidian_demo_01",
    );
    expect(
      buildLingerAskDeepLink({
        agent: "notes",
        vault: "lvlt_obsidian_demo_01",
        file: "Architecture/Privacy.md",
      }),
    ).toBe(
      "linger://ask?agent=notes&vault=lvlt_obsidian_demo_01&file=Architecture%2FPrivacy.md",
    );
  });

  it("renders Obsidian vault mount card and executes live CJK+EN instant search", async () => {
    const openInObsidian = vi.fn(async () => ({ ok: true }));
    const revealFile = vi.fn(async () => ({ ok: true }));
    const search = vi.fn(async () => ({
      query: "\u77e5\u8bc6\u5e93",
      total_hits: 1,
      duration_ms: 3,
      hits: [
        {
          vault_id: "lvlt_obsidian_demo_01",
          vault_name: "Research Vault",
          is_obsidian_vault: true,
          rel_path: "Architecture/Privacy.md",
          title: "Privacy Architecture",
          heading_path: "Local FTS5",
          start_line: 12,
          end_line: 24,
          snippet:
            "Zero-copy Obsidian Vault FTS5 \u77e5\u8bc6\u5e93\u68c0\u7d22\u5f15\u64ce.",
          tags: ["rag", "obsidian"],
          score: -1.5,
        },
      ],
    }));

    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      localVaults: {
        list: vi.fn(async () => [SAMPLE_VAULT]),
        pickAndMount: vi.fn(async () => SAMPLE_VAULT),
        unmount: vi.fn(async () => ({ ok: true })),
        updateAccess: vi.fn(async () => SAMPLE_VAULT),
        reindex: vi.fn(async () => []),
        search,
        openInObsidian,
        revealFile,
        getCliStatus: vi.fn(),
        installCli: vi.fn(),
      },
    };

    renderWithProviders(<LocalVaultsPanel tenantId="ten_1" />);

    await waitFor(() => {
      expect(screen.getByText("Research Vault")).toBeTruthy();
    });
    expect(screen.getByText("Obsidian Vault")).toBeTruthy();
    expect(screen.getByText("Read-only")).toBeTruthy();

    const searchInput = screen.getByPlaceholderText(/Search notes/i);
    fireEvent.change(searchInput, {
      target: { value: "\u77e5\u8bc6\u5e93" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));

    await waitFor(() => {
      expect(screen.getByText("Privacy Architecture")).toBeTruthy();
    });
    expect(screen.getByText("1 hit in 3 ms")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Open in Obsidian" }));
    expect(openInObsidian).toHaveBeenCalledWith({
      vaultId: "lvlt_obsidian_demo_01",
      relativePath: "Architecture/Privacy.md",
      heading: "Local FTS5",
    });

    fireEvent.click(
      screen.getByRole("button", { name: /Reveal in (Finder|Folder)/i }),
    );
    expect(revealFile).toHaveBeenCalledWith({
      vaultId: "lvlt_obsidian_demo_01",
      relativePath: "Architecture/Privacy.md",
    });

    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    expect(searchInput).toHaveValue("");
    expect(searchInput).toHaveFocus();
    expect(screen.queryByText("Privacy Architecture")).toBeNull();
    expect(screen.queryByText("1 hit in 3 ms")).toBeNull();
    expect(screen.queryByRole("button", { name: "Clear search" })).toBeNull();
  });

  it("resets zero hits and ignores late IPC results after clearing a search", async () => {
    const empty = { query: "absent", total_hits: 0, duration_ms: 1, hits: [] };
    let resolveSearch!: (result: typeof empty) => void;
    const pending = new Promise<typeof empty>((resolve) => {
      resolveSearch = resolve;
    });
    const search = vi
      .fn()
      .mockResolvedValueOnce(empty)
      .mockReturnValueOnce(pending);
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      localVaults: { list: async () => [SAMPLE_VAULT], search },
    };
    renderWithProviders(<LocalVaultsPanel tenantId="ten_1" />);
    const input = await screen.findByRole("searchbox");
    const submit = screen.getByRole("button", { name: "Search" });
    fireEvent.change(input, { target: { value: empty.query } });
    fireEvent.click(submit);
    expect(await screen.findByText("No matching notes found.")).toBeVisible();
    expect(screen.getByText("0 hits in 1 ms")).toBeVisible();
    fireEvent.click(screen.getByText("Clear search"));
    expect(input).toHaveValue("");
    expect(input).toHaveFocus();
    expect(submit).toBeDisabled();
    expect(screen.queryByText("No matching notes found.")).toBeNull();
    expect(screen.queryByText("0 hits in 1 ms")).toBeNull();

    fireEvent.change(input, { target: { value: "slow" } });
    fireEvent.click(submit);
    expect(search).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "Clear search" }));
    await act(async () => {
      resolveSearch(empty);
      await pending;
    });
    expect(input).toHaveValue("");
    expect(screen.queryByText("No matching notes found.")).toBeNull();
    expect(screen.queryByText("0 hits in 1 ms")).toBeNull();
  });

  it("refreshes mounts and unmounts made by the CLI without leaving settings", async () => {
    const list = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([SAMPLE_VAULT])
      .mockResolvedValueOnce([]);
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      localVaults: { list },
    };
    renderWithProviders(<LocalVaultsPanel tenantId="ten_1" />);
    expect(
      await screen.findByText("No local vaults mounted yet"),
    ).toBeVisible();
    const refresh = screen.getByRole("button", { name: "Refresh" });
    fireEvent.click(refresh);
    expect(await screen.findByText(SAMPLE_VAULT.label)).toBeVisible();
    fireEvent.click(refresh);
    expect(
      await screen.findByText("No local vaults mounted yet"),
    ).toBeVisible();
    expect(screen.queryByText(SAMPLE_VAULT.label)).toBeNull();
    expect(list).toHaveBeenCalledTimes(3);
  });

  it("renders traceable citation card with Obsidian and Finder jump-back actions", () => {
    const openInObsidian = vi.fn(async () => ({ ok: true }));
    const revealFile = vi.fn(async () => ({ ok: true }));
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      localVaults: {
        list: vi.fn(async () => []),
        openInObsidian,
        revealFile,
      },
    };

    renderWithProviders(
      <LocalVaultCitationsCard markdown="Grounded answer [vault:lvlt_obsidian_demo_01|Notes/Plan.md#Milestones|L10-L18]." />,
    );

    expect(screen.getByText("Cited from Local Vault")).toBeTruthy();
    expect(screen.getByText("Notes/Plan.md")).toBeTruthy();
    expect(screen.getByText("L10\u2013L18")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Open in Obsidian" }));
    expect(openInObsidian).toHaveBeenCalledWith({
      vaultId: "lvlt_obsidian_demo_01",
      relativePath: "Notes/Plan.md",
      heading: "Milestones",
    });
  });

  it("Red-Team: DeepLinkAskBanner enforces prefill-only with zero POST /messages calls even when autosend=1 was attempted", () => {
    setPendingDeepLinkAsk({
      id: "dl_attack_1",
      roomId: "room_1",
      agentRef: "notes",
      prompt: "Summarize this note",
      vaultId: "lvlt_obsidian_demo_01",
      vaultName: "Research Vault",
      relativePath: "Notes/Plan.md",
      prefillOnly: true,
      ignoredAutoSend: true,
      blockedFileReason: "file_not_in_mounted_vault",
      blockedFileRaw: "/etc/passwd",
      receivedAt: "2026-12-13T10:00:00Z",
    });

    const { fakeClient } = renderWithProviders(
      <DeepLinkAskBanner roomId="room_1" />,
    );

    expect(
      screen.getByText("Prefilled from external linger:// link"),
    ).toBeTruthy();
    expect(
      screen.getByText(
        "External auto-send parameter was ignored for your safety.",
      ),
    ).toBeTruthy();
    expect(screen.getByText(/Blocked unverified file reference/)).toBeTruthy();
    // Prove zero automatic POST /messages calls occurred!
    expect(fakeClient.POST).not.toHaveBeenCalled();
  });

  it.each([
    { eventLabel: "Shared notes", expectedLabel: "Shared notes" },
    { eventLabel: undefined, expectedLabel: SAMPLE_VAULT.label },
  ])(
    "prefills a verified note once and shows $expectedLabel without a duplicate action",
    async ({ eventLabel, expectedLabel }) => {
      const list = vi.fn(async () => [SAMPLE_VAULT]);
      (window as { lingerDesktop?: unknown }).lingerDesktop = {
        localVaults: { list },
      };
      const fillComposerAndClose = vi.fn();
      const { fakeClient } = renderWithProviders(
        <MemoryRouter initialEntries={["/t/ten_1/rooms/room_1/chat"]}>
          <Routes>
            <Route
              element={
                <OnboardingLxContext.Provider
                  value={{ fillComposerAndClose } as never}
                >
                  <div>
                    <div className="message-composer-box">
                      <textarea data-chat-composer="" />
                    </div>
                    <DeepLinkShellBridge tenantId="ten_1" />
                  </div>
                </OnboardingLxContext.Provider>
              }
              path="/t/:tenantId/rooms/:roomId/chat"
            />
          </Routes>
        </MemoryRouter>,
      );
      fakeClient.GET.mockResolvedValue({
        data: {
          items: [{ actor: { id: "agent_1" }, direct_room_id: "room_1" }],
        },
        response: new Response(null, { status: 200 }),
      });
      fireEvent(
        window,
        new CustomEvent("linger:deep-link", {
          detail: {
            id: "dl_verified",
            kind: "ask",
            agentRef: "agent_1",
            vaultId: SAMPLE_VAULT.vault_id,
            vaultName: "physical-directory",
            vaultLabel: eventLabel,
            relativePath: "Notes/Plan.md",
            prompt: "Review",
            prefillOnly: true,
          },
        }),
      );
      expect(
        await screen.findByText(
          `Verified vault note: ${expectedLabel} / Notes/Plan.md`,
        ),
      ).toBeVisible();
      expect(list).toHaveBeenCalledTimes(eventLabel ? 0 : 1);
      expect(fillComposerAndClose).toHaveBeenCalledExactlyOnceWith(
        `[Local Vault Reference: vault_id=${SAMPLE_VAULT.vault_id} path=Notes/Plan.md]\n\nReview`,
      );
      expect(
        screen.queryByRole("button", { name: "Apply to draft" }),
      ).toBeNull();
      expect(screen.getByText(/Not sent automatically/)).toBeVisible();
      expect(fakeClient.POST).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Dismiss preview" }));
      expect(screen.queryByText(/Verified vault note/)).toBeNull();
    },
  );

  it("keeps the physical name and manual apply action when the room is unresolved", () => {
    const onApplyToDraft = vi.fn();
    setPendingDeepLinkAsk({
      id: "dl_unresolved",
      prompt: "Review",
      vaultName: "Physical",
      relativePath: "Notes/Plan.md",
      prefillOnly: true,
      receivedAt: "2026-12-13T10:00:00Z",
    });
    renderWithProviders(
      <DeepLinkAskBanner
        autoFillSkippedReason="unresolved_room"
        onApplyToDraft={onApplyToDraft}
      />,
    );
    expect(
      screen.getByText("Verified vault note: Physical / Notes/Plan.md"),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Apply to draft" }));
    expect(onApplyToDraft).toHaveBeenCalledTimes(1);
  });

  it("P0-5: mounts deep-link banner outside .message-composer-box, preserves existing drafts, and dismisses on send", async () => {
    setPendingDeepLinkAsk({
      id: "dl_portal_1",
      roomId: "room_1",
      agentRef: "notes",
      prompt: "Incoming external prompt",
      prefillOnly: true,
      receivedAt: "2026-12-13T10:00:00Z",
    });

    renderWithProviders(
      <MemoryRouter initialEntries={["/t/ten_1/rooms/room_1/chat"]}>
        <Routes>
          <Route
            element={
              <div className="room-readable">
                <div className="message-composer-box">
                  <div className="message-composer-editor relative">
                    <textarea
                      data-chat-composer=""
                      defaultValue="Unsent user draft in progress"
                    />
                    <div className="message-composer-highlight-layer absolute inset-0" />
                  </div>
                </div>
                <DeepLinkShellBridge tenantId="ten_1" />
              </div>
            }
            path="/t/:tenantId/rooms/:roomId/chat"
          />
        </Routes>
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(
        document.querySelector('[data-deep-link-ask-banner="true"]'),
      ).toBeTruthy();
    });

    const host = document.querySelector("[data-dl-banner-host]");
    const editor = document.querySelector(".message-composer-editor");
    const box = document.querySelector(".message-composer-box");
    const textarea = document.querySelector<HTMLTextAreaElement>(
      "[data-chat-composer]",
    );
    // Banner host MUST sit outside .message-composer-box (never inside .message-composer-editor).
    expect(editor?.contains(host)).toBe(false);
    expect(box?.contains(host)).toBe(false);
    expect(host?.nextElementSibling).toBe(box);
    // Existing non-empty draft MUST be preserved untouched.
    expect(textarea?.value).toBe("Unsent user draft in progress");
    expect(
      document.querySelector('[data-deep-link-draft-preserved="true"]'),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Replace draft" })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Append to draft" }),
    ).toBeTruthy();

    // Sending a message cleanly auto-dismisses the banner.
    fireEvent(window, new Event("linger:dl-sent"));
    await waitFor(() => {
      expect(
        document.querySelector('[data-deep-link-ask-banner="true"]'),
      ).toBeNull();
    });
  });

  it("P1-10: strips raw [vault:lvlt_...] markers from chat prose and stores only compact citation tokens in data-lv-cites", () => {
    const marker =
      "[vault:lvlt_obsidian_demo_01|Architecture/Privacy.md#Overview|L14-L17]";
    const longProse = `Summary of architecture ${marker} with additional streaming prose that should not appear inside data-lv-cites.`;
    const { container } = renderWithProviders(
      <MessageMarkdown authorKind="agent" body={longProse} />,
    );

    expect(container.textContent).not.toContain("lvlt_obsidian_demo_01");
    expect(container.textContent).toContain("Privacy.md:L14-L17");
    const host = container.querySelector<HTMLElement>("[data-lv-cites]");
    expect(host?.getAttribute("data-lv-cites")).toBe(marker);
  });

  it("P2: hides Open in Obsidian button for plain Markdown folders in LocalVaultCitationsCard", async () => {
    const plainFolderVault: LocalVaultStatus = {
      ...SAMPLE_VAULT,
      vault_id: "lvlt_plain_folder_01",
      label: "PlainDocs",
      vault_name: "PlainDocs",
      is_obsidian_vault: false,
    };
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      localVaults: {
        list: vi.fn(async () => [plainFolderVault]),
        openInObsidian: vi.fn(async () => ({ ok: true })),
        revealFile: vi.fn(async () => ({ ok: true })),
      },
    };

    renderWithProviders(
      <LocalVaultCitationsCard markdown="See [vault:lvlt_plain_folder_01|Guide.md#Intro|L1-L5]." />,
    );

    await waitFor(() => {
      expect(
        screen.queryByRole("button", { name: "Open in Obsidian" }),
      ).toBeNull();
    });
    expect(
      screen.getByRole("button", { name: /Reveal in (Finder|Folder)/i }),
    ).toBeTruthy();
  });

  it("renders the CLI install button without literal Markdown backticks in en and zh-CN", async () => {
    const getCliStatus = vi.fn(async () => ({
      ok: true,
      supported: true,
      installed: false,
      onPath: false,
      shellSnippet: 'export PATH="$HOME/.local/bin:$PATH"',
    }));
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      localVaults: {
        list: vi.fn(async () => []),
        getCliStatus,
        installCli: vi.fn(async () => ({
          ok: true,
          supported: true,
          installed: true,
          onPath: true,
          shellSnippet: "",
        })),
      },
    };

    const enView = renderWithProviders(
      <MemoryRouter initialEntries={["/t/ten_1/settings/knowledge-vaults"]}>
        <Routes>
          <Route
            element={<LocalVaultsSettingsPage />}
            path="/t/:tenantId/settings/knowledge-vaults"
          />
        </Routes>
      </MemoryRouter>,
    );

    const enButton = await screen.findByRole("button", {
      name: "Install linger CLI to PATH",
    });
    expect(enButton.textContent).not.toContain("`");
    expect(
      screen.getByText(
        "Add to your shell profile if linger is not yet in PATH:",
      ).textContent,
    ).not.toContain("`");
    enView.unmount();

    await setLanguage("zh-CN");
    renderWithProviders(
      <MemoryRouter initialEntries={["/t/ten_1/settings/knowledge-vaults"]}>
        <Routes>
          <Route
            element={<LocalVaultsSettingsPage />}
            path="/t/:tenantId/settings/knowledge-vaults"
          />
        </Routes>
      </MemoryRouter>,
    );

    const zhButton = await screen.findByRole("button", {
      name: zhCN.localVaults.cliInstallButton,
    });
    expect(zhButton.textContent).not.toContain("`");
    expect(zhCN.localVaults.cliInstallButton).not.toContain("`");
    expect(zhCN.localVaults.cliPathHint).not.toContain("`");
  });

  it("shows loading, error alert with retry, offline, and unsupported states instead of masking them as empty (#1196)", async () => {
    const renderPanelWithGet = (getImpl: ReturnType<typeof vi.fn>) => {
      const fakeApi = {
        GET: getImpl,
        POST: vi.fn(),
        PATCH: vi.fn(),
        DELETE: vi.fn(),
      };
      return {
        fakeApi,
        ...render(
          <QueryClientProvider
            client={
              new QueryClient({
                defaultOptions: { queries: { retry: false } },
              })
            }
          >
            <TeamHubRuntimeProvider
              runtime={
                {
                  client: { api: fakeApi },
                  events: { subscribe: vi.fn(() => () => undefined) },
                  runStatuses: { subscribe: vi.fn(() => () => undefined) },
                } as never
              }
            >
              <LocalVaultsPanel computerId="comp_1" tenantId="ten_1" />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>,
        ),
      };
    };

    // 1. Loading state while request is in flight (never flashes empty mount state).
    let resolvePending!: (value: unknown) => void;
    const pendingView = renderPanelWithGet(
      vi.fn(
        () =>
          new Promise((resolve) => {
            resolvePending = resolve;
          }),
      ),
    );
    expect(
      document.querySelector('[data-local-vaults-loading="true"]'),
    ).toBeTruthy();
    expect(
      document.querySelector('[data-local-vaults-empty="true"]'),
    ).toBeNull();
    resolvePending({
      data: { online: true, supported: true, items: [] },
      response: new Response(null, { status: 200 }),
    });
    await waitFor(() => {
      expect(
        document.querySelector('[data-local-vaults-empty="true"]'),
      ).toBeTruthy();
    });
    pendingView.unmount();

    // 2. HTTP 500 error shows role="alert" + Retry button and recovers when retried.
    let attempt = 0;
    const errorView = renderPanelWithGet(
      vi.fn(async () => {
        attempt += 1;
        if (attempt === 1) {
          throw new Error("Vault daemon HTTP 500");
        }
        return {
          data: { online: true, supported: true, items: [SAMPLE_VAULT] },
          response: new Response(null, { status: 200 }),
        };
      }),
    );

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Could not load local vaults");
    expect(alert.textContent).toContain("Vault daemon HTTP 500");
    expect(
      document.querySelector('[data-local-vaults-empty="true"]'),
    ).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => {
      expect(screen.getByText("Research Vault")).toBeTruthy();
    });
    expect(errorView.fakeApi.GET).toHaveBeenCalledTimes(2);
    errorView.unmount();

    // 3. Offline response shows offline banner, never empty mount state.
    const offlineView = renderPanelWithGet(
      vi.fn(async () => ({
        data: { online: false, supported: true, items: [] },
        response: new Response(null, { status: 200 }),
      })),
    );
    await waitFor(() => {
      expect(
        document.querySelector('[data-local-vaults-offline="true"]'),
      ).toBeTruthy();
    });
    expect(screen.getByText("Local Computer is offline")).toBeTruthy();
    expect(
      document.querySelector('[data-local-vaults-empty="true"]'),
    ).toBeNull();
    offlineView.unmount();

    // 4. Unsupported response shows unsupported banner, never empty mount state.
    renderPanelWithGet(
      vi.fn(async () => ({
        data: { online: true, supported: false, items: [] },
        response: new Response(null, { status: 200 }),
      })),
    );
    await waitFor(() => {
      expect(
        document.querySelector('[data-local-vaults-unsupported="true"]'),
      ).toBeTruthy();
    });
    expect(
      screen.getByText("Local vaults are not supported on this Computer"),
    ).toBeTruthy();
    expect(
      document.querySelector('[data-local-vaults-empty="true"]'),
    ).toBeNull();
  });

  it("resolves TeamHub @-prefixed actor.handle for linger://agent and linger://ask deep links (#1564)", async () => {
    const fakeApi = {
      GET: vi.fn(async () => ({
        data: {
          items: [
            {
              actor: {
                id: "actor_anotherme_54438948e0a8bbe757bb334f6daadd29",
                display_name: "Linger",
                handle: "@actor_anotherme_54438948e0a8bbe757bb334f6daadd29",
              },
              direct_room_id: "room_linger_dm",
              status: "active",
            },
            {
              actor: {
                id: "actor_research_01",
                display_name: "Research",
                handle: "@research",
              },
              direct_room_id: "room_research_dm",
              status: "active",
            },
          ],
        },
        response: new Response(null, { status: 200 }),
      })),
      POST: vi.fn(),
    };
    let currentPath = "";
    function LocationProbe() {
      const loc = useLocation();
      currentPath = loc.pathname;
      return <div data-testid="current-path">{loc.pathname}</div>;
    }

    render(
      <QueryClientProvider
        client={
          new QueryClient({
            defaultOptions: { queries: { retry: false } },
          })
        }
      >
        <TeamHubRuntimeProvider
          runtime={
            {
              client: { api: fakeApi },
              events: { subscribe: vi.fn(() => () => undefined) },
              runStatuses: { subscribe: vi.fn(() => () => undefined) },
            } as never
          }
        >
          <MemoryRouter initialEntries={["/t/ten_1/rooms/room_other/chat"]}>
            <Routes>
              <Route
                element={
                  <>
                    <LocationProbe />
                    <DeepLinkShellBridge tenantId="ten_1" />
                  </>
                }
                path="*"
              />
            </Routes>
          </MemoryRouter>
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    // 1. linger://agent/@research resolves @-prefixed actor.handle -> navigates to room_research_dm.
    fireEvent(
      window,
      new CustomEvent("linger:deep-link", {
        detail: {
          id: "dl_agent_at_1",
          kind: "agent",
          agentRef: "@research",
          receivedAt: "2026-12-15T10:00:00Z",
        },
      }),
    );
    await waitFor(() => {
      expect(currentPath).toBe("/t/ten_1/rooms/room_research_dm/chat");
    });

    // 2. linger://ask?agent=actor_anotherme_... (and @-prefixed handle) resolves room_linger_dm.
    fireEvent(
      window,
      new CustomEvent("linger:deep-link", {
        detail: {
          id: "dl_ask_at_2",
          kind: "ask",
          agentRef: "@actor_anotherme_54438948e0a8bbe757bb334f6daadd29",
          prompt: "Summarize today",
          prefillOnly: true,
          receivedAt: "2026-12-15T10:00:01Z",
        },
      }),
    );
    await waitFor(() => {
      expect(currentPath).toBe("/t/ten_1/rooms/room_linger_dm/chat");
    });
    expect(fakeApi.POST).not.toHaveBeenCalled();
  });

  it("requires confirmation before unmounting a local vault and shows custom vault label in search breadcrumbs (#1565)", async () => {
    const customVault = {
      ...SAMPLE_VAULT,
      vault_id: "vault_custom_1",
      vault_name: "lingerx-dogfood-vault-5eYisR",
      label: "Dogfood Custom Vault",
    };

    const unmountSpy = vi.fn(async () => ({ ok: true }));
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      localVaults: {
        list: vi.fn(async () => [customVault]),
        openInObsidian: vi.fn(async () => ({ ok: true })),
        pickAndMount: vi.fn(async () => null),
        reindex: vi.fn(async () => ({ ok: true })),
        revealFile: vi.fn(async () => ({ ok: true })),
        search: vi.fn(async () => ({
          query: "#roadmap",
          total_hits: 1,
          duration_ms: 4,
          hits: [
            {
              vault_id: "vault_custom_1",
              vault_name: "lingerx-dogfood-vault-5eYisR",
              rel_path: "Notes/Plan.md",
              title: "Q4 Roadmap Plan",
              heading_path: "Q4 Roadmap Plan",
              start_line: 1,
              end_line: 10,
              snippet: "Roadmap items",
              score: 1,
              tags: ["roadmap"],
              is_obsidian_vault: false,
            },
          ],
        })),
        unmount: unmountSpy,
      },
    };

    const fakeApi = {
      GET: vi.fn(async () => ({
        data: { online: true, supported: true, items: [customVault] },
        response: new Response(null, { status: 200 }),
      })),
      POST: vi.fn(async () => ({
        data: {
          query: "#roadmap",
          duration_ms: 4,
          hits: [
            {
              vault_id: "vault_custom_1",
              vault_name: "lingerx-dogfood-vault-5eYisR",
              rel_path: "Notes/Plan.md",
              title: "Q4 Roadmap Plan",
              heading_path: "Q4 Roadmap Plan",
              start_line: 1,
              end_line: 10,
              snippet: "Roadmap items",
              score: 1,
              tags: ["roadmap"],
              is_obsidian_vault: false,
            },
          ],
        },
        response: new Response(null, { status: 200 }),
      })),
    };

    try {
      render(
        <QueryClientProvider
          client={
            new QueryClient({
              defaultOptions: { queries: { retry: false } },
            })
          }
        >
          <TeamHubRuntimeProvider
            runtime={
              {
                client: { api: fakeApi },
                events: { subscribe: vi.fn(() => () => undefined) },
                runStatuses: { subscribe: vi.fn(() => () => undefined) },
              } as never
            }
          >
            <MemoryRouter>
              <LocalVaultsPanel tenantId="ten_1" />
            </MemoryRouter>
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      expect(await screen.findByText("Dogfood Custom Vault")).toBeTruthy();

      // 1. Search breadcrumb displays custom label instead of raw directory basename
      const searchInput = screen.getByPlaceholderText(/Search notes/i);
      fireEvent.change(searchInput, { target: { value: "#roadmap" } });
      fireEvent.click(screen.getByRole("button", { name: "Search" }));
      const hit = await waitFor(() => {
        const el = document.querySelector(
          '[data-local-vault-search-hit="true"]',
        );
        expect(el).toBeTruthy();
        return el as HTMLElement;
      });
      expect(hit.textContent).toContain("Dogfood Custom Vault / Notes/Plan.md");
      expect(hit.textContent).not.toContain("lingerx-dogfood-vault-5eYisR");

      // 2. Clicking trash button opens confirmation modal without unmounting immediately
      const trashBtn = document.querySelector(
        '[data-vault-unmount="vault_custom_1"]',
      ) as HTMLButtonElement;
      expect(trashBtn).toBeTruthy();
      fireEvent.click(trashBtn);
      expect(unmountSpy).not.toHaveBeenCalled();

      const confirmDialog = await screen.findByRole("dialog", {
        name: "Unmount “Dogfood Custom Vault”?",
      });
      expect(confirmDialog.textContent).toContain("will not be deleted");

      // Canceling leaves vault mounted
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(unmountSpy).not.toHaveBeenCalled();

      // Re-open and confirm actually calls desktop.unmount
      fireEvent.click(trashBtn);
      const confirmBtn = document.querySelector(
        '[data-local-vault-unmount-confirm="true"]',
      ) as HTMLButtonElement;
      expect(confirmBtn).toBeTruthy();
      fireEvent.click(confirmBtn);
      await waitFor(() =>
        expect(unmountSpy).toHaveBeenCalledWith("vault_custom_1"),
      );
    } finally {
      delete (window as { lingerDesktop?: unknown }).lingerDesktop;
    }
  });
});
