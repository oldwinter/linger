import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import { clearToasts, ToastViewport } from "@/components/ui/toast";
import { AirgapProvider } from "@/features/airgap/airgap-context";
import { OnboardingLxContext } from "@/features/onboarding-lx/bridge";
import { MessageMarkdown } from "@/features/rooms/chat/message-markdown";
import {
  TeamHubError,
  TeamHubTransportError,
} from "@/features/teamhub/teamhub-error";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import uxA11yW1ZhCN from "@/i18n/locales/lingerx/ux-a11y-w1.zh-CN.json";
import zhCN from "@/i18n/locales/zh-CN.json";

import {
  attachLocalVaultToHelper,
  listHelperKnowledgeSources,
  listMountedLocalVaults,
  reindexMountedLocalVault,
  searchMountedLocalVaults,
  updateMountedLocalVaultAccess,
} from "./api";
import { DeepLinkAskBanner } from "./deep-link-ask-banner";
import { DeepLinkShellBridge } from "./deep-link-bridge";
import {
  dismissPendingDeepLinkAirgapConfirmation,
  dismissPendingDeepLinkAsk,
  setPendingDeepLinkAsk,
} from "./deep-link-store";
import { LocalVaultCitationsCard } from "./local-vault-citations-card";
import { formatActionError } from "./local-vault-error";
import { LocalVaultSearchBox } from "./local-vault-search-box";
import { LocalVaultsPanel } from "./local-vaults-panel";
import { LocalVaultsSettingsPage } from "./local-vaults-settings-page";
import { searchModeCopy } from "./search-mode-copy";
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
  clearToasts();
  dismissPendingDeepLinkAirgapConfirmation();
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
      "/t/ten_1/settings/system?tab=network",
    );
    expect(resolveSettingsSectionPath("ten_1", "knowledge-vaults")).toBe(
      "/t/ten_1/settings/knowledge-vaults",
    );
    expect(resolveSettingsSectionPath("ten_1", "tools")).toBe(
      "/t/ten_1/settings/tools",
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

  function renderBridge(enabled: boolean) {
    const setEnabled = vi.fn(async () => {});
    function LocationProbe() {
      const location = useLocation();
      return (
        <span data-testid="location">
          {location.pathname + location.search}
        </span>
      );
    }
    const { fakeClient } = renderWithProviders(
      <MemoryRouter>
        <AirgapProvider initialState={{ available: true, enabled, setEnabled }}>
          <DeepLinkShellBridge tenantId="ten_1" />
          <LocationProbe />
          <ToastViewport />
        </AirgapProvider>
      </MemoryRouter>,
    );
    function send(detail: object) {
      fireEvent(
        window,
        new CustomEvent("linger:deep-link", {
          detail: {
            id: "dl_1",
            scheme: "linger",
            receivedAt: "2026-12-16T10:00:00Z",
            ...detail,
          },
        }),
      );
    }
    return { send, setEnabled, fakeClient };
  }

  it.each([
    { kind: "settings", section: "airgap" },
    { kind: "airgap", action: "on", requiresConfirmation: false },
    { kind: "airgap", action: "status", requiresConfirmation: false },
  ])("opens the manual network controls for %o", (detail) => {
    const { send, setEnabled } = renderBridge(false);
    send(detail);
    expect(screen.getByTestId("location").textContent).toBe(
      "/t/ten_1/settings/system?tab=network",
    );
    expect(setEnabled).not.toHaveBeenCalled();
  });

  it.each(["off", "toggle"])(
    "never applies an external %s request, even without a confirmation flag",
    (action) => {
      const { send, setEnabled } = renderBridge(true);
      send({ kind: "airgap", action, requiresConfirmation: false });
      expect(screen.getByTestId("location").textContent).toBe("/");
      expect(
        screen.getByRole("button", { name: "Keep Air-Gap locked" }),
      ).toBeVisible();
      fireEvent.click(
        screen.getByRole("button", { name: "Review Air-Gap settings" }),
      );
      expect(screen.getByTestId("location").textContent).toBe(
        "/t/ten_1/settings/system?tab=network",
      );
      expect(screen.queryByRole("alertdialog")).toBeNull();
      expect(setEnabled).not.toHaveBeenCalled();
    },
  );

  it("reports an already disabled Air-Gap accurately and allows dismissal", async () => {
    await setLanguage("zh-CN");
    const { send, setEnabled } = renderBridge(false);
    send({ kind: "airgap", action: "off", requiresConfirmation: true });
    expect(screen.getByRole("alertdialog")).toHaveTextContent(
      zhCN.localVaults.airgapAlreadyOff,
    );
    expect(screen.queryByText(zhCN.localVaults.airgapConfirmCancel)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: zhCN.common.close }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.getByTestId("location").textContent).toBe("/");
    expect(setEnabled).not.toHaveBeenCalled();
  });

  it("shows a dismissible notice for an unknown Agent without opening a room", async () => {
    await setLanguage("zh-CN");
    const { send, fakeClient } = renderBridge(false);
    fakeClient.GET.mockResolvedValue({
      data: { items: [] },
      response: new Response(),
    });
    send({ kind: "agent", agentRef: "<img src=unknown>" });
    const notice = await screen.findByRole("alert");
    expect(notice).toHaveTextContent(zhCN.localVaults.deepLinkAgentNotFound);
    expect(notice.querySelector("img")).toBeNull();
    expect(fakeClient.POST).not.toHaveBeenCalled();
    expect(screen.getByTestId("location").textContent).toBe("/");
    fireEvent.click(screen.getByRole("button", { name: zhCN.common.close }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("distinguishes a failed lookup from a missing Agent", async () => {
    const { send, fakeClient } = renderBridge(false);
    fakeClient.GET.mockRejectedValue(new Error("Offline"));
    send({ kind: "agent", agentRef: "@research" });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Couldn’t open this Agent’s chat.",
    );
    expect(fakeClient.POST).not.toHaveBeenCalled();
  });

  it("translates the Desktop inbox validation error and search failure without exposing IPC or stack frames", async () => {
    await setLanguage("zh-CN");
    const m = zhCN.localVaults;
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      localVaults: {
        list: async () => [SAMPLE_VAULT],
        updateAccess: vi
          .fn()
          .mockRejectedValue(
            new Error(
              "Error invoking remote method 'local-vaults.update-access': Error: Path traversal and empty segments are not allowed.\n    at ipc-handler:123",
            ),
          ),
        search: vi
          .fn()
          .mockRejectedValue(
            new Error(
              "Error invoking remote method 'local-vaults.search': Error: Mounted vault not found: vault_id",
            ),
          ),
      },
    };
    renderWithProviders(<LocalVaultsPanel tenantId="ten_1" />);
    fireEvent.click(
      await screen.findByRole("button", {
        name: uxA11yW1ZhCN.uxA11yW1.editVaultAccessTarget.replace(
          "{name}",
          "Research Vault",
        ),
      }),
    );
    fireEvent.click(
      screen.getByRole("radio", { name: m.accessAppendInboxOption }),
    );
    fireEvent.change(screen.getByLabelText(m.inboxSubpathLabel), {
      target: { value: "../outside" },
    });
    fireEvent.click(screen.getByRole("button", { name: m.saveAccessButton }));
    expect(await screen.findByText(m.vaultInvalidSubpath)).toBeVisible();
    fireEvent.change(screen.getByRole("searchbox"), {
      target: { value: "notes" },
    });
    fireEvent.click(screen.getByRole("button", { name: m.searchButton }));
    expect(await screen.findByText(m.vaultNotFound)).toBeVisible();
    expect(document.body).not.toHaveTextContent(
      /ipc-handler|Error invoking remote method|Path traversal/,
    );
  });

  it("formats mount, reindex and structured unmount failures in English", async () => {
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      localVaults: {
        list: async () => [SAMPLE_VAULT],
        pickAndMount: vi
          .fn()
          .mockRejectedValue(
            new Error(
              "Error invoking remote method 'local-vaults.mount': Error: Disk is full.\n    at ipc-handler:456",
            ),
          ),
        reindex: vi.fn().mockRejectedValue(
          Object.assign(new Error("blocked"), {
            code: "VAULT_SYMLINK_ESCAPE",
          }),
        ),
        unmount: async () => ({
          ok: false,
          code: "VAULT_NOT_FOUND",
          message: "missing",
        }),
      },
    };
    renderWithProviders(<LocalVaultsPanel tenantId="ten_1" />);
    fireEvent.click(
      screen.getByRole("button", { name: "Mount Obsidian Vault / Folder" }),
    );
    expect(await screen.findByText("Disk is full.")).toBeVisible();
    fireEvent.click(
      await screen.findByRole("button", { name: "Re-index Research Vault" }),
    );
    expect(
      await screen.findByText(/does not pass through a symbolic link/),
    ).toBeVisible();
    fireEvent.click(
      screen.getByRole("button", { name: "Unmount Research Vault" }),
    );
    const dialog = screen.getByRole("dialog");
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Unmount vault" }),
    );
    await waitFor(() => expect(dialog).toHaveTextContent("Vault not found."));
  });

  const shanghai = "Asia/Shanghai";
  const pacific = "America/Los_Angeles";
  it.each([
    [
      "zh-CN",
      shanghai,
      "2026-12-21T11:36:19.842211Z",
      "2026/12/21 GMT+8 19:36:19",
    ],
    ["en", shanghai, "2026-12-24T04:01:02Z", "12/24/2026, 12:01:02 PM GMT+8"],
    [
      "zh-CN",
      shanghai,
      "2026-12-23T23:59:59.987654321+08:00",
      "2026/12/23 GMT+8 23:59:59",
    ],
    ["zh-CN", shanghai, "2026-12-31T16:00:00Z", "2027/1/1 GMT+8 00:00:00"],
    ["en", pacific, "2026-12-31T16:00:00Z", "12/31/2026, 08:00:00 AM GMT-8"],
    ["en", pacific, "2027-01-01T07:59:59Z", "12/31/2026, 11:59:59 PM GMT-8"],
    ["en", pacific, "2027-01-01T08:00:00Z", "1/1/2027, 12:00:00 AM GMT-8"],
    ["en", pacific, "2026-03-08T09:59:59Z", "3/8/2026, 01:59:59 AM GMT-8"],
    ["en", pacific, "2026-03-08T10:00:00Z", "3/8/2026, 03:00:00 AM GMT-7"],
    ["en", pacific, "2026-11-01T08:30:00Z", "11/1/2026, 01:30:00 AM GMT-7"],
    ["en", pacific, "2026-11-01T09:30:00Z", "11/1/2026, 01:30:00 AM GMT-8"],
  ] as const)(
    "shows the full local index time in %s for %s at %s",
    async (language, timeZone, indexedAt, expected) => {
      await setLanguage(language);
      const DateTimeFormat = Intl.DateTimeFormat;
      const local = vi
        .spyOn(Intl, "DateTimeFormat")
        .mockImplementation(function (locales, options) {
          return new DateTimeFormat(locales, { timeZone, ...options });
        });
      try {
        (window as { lingerDesktop?: unknown }).lingerDesktop = {
          localVaults: {
            list: async () => [{ ...SAMPLE_VAULT, indexed_at: indexedAt }],
          },
        };
        renderWithProviders(<LocalVaultsPanel tenantId="ten_1" />);
        const card = await screen.findByRole("article", {
          name: SAMPLE_VAULT.label,
        });
        const time = within(card).getByRole("time");
        expect(time).toHaveAttribute(
          "datetime",
          new Date(indexedAt).toISOString(),
        );
        expect(time).not.toHaveAttribute("aria-label");
        const label =
          language === "en"
            ? "Last indexed {time}"
            : zhCN.localVaults.lastIndexed;
        expect(time.textContent).toBe(label.replace("{time}", expected));
      } finally {
        local.mockRestore();
      }
    },
  );

  it("omits missing or invalid index times without hiding the vault status", async () => {
    const invalid = [
      undefined,
      null,
      "",
      "  ",
      "not-a-date",
      "0",
      "2026-02-30T01:02:03Z",
    ];
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      localVaults: {
        list: async () =>
          invalid.map((indexed_at, i) => ({
            ...SAMPLE_VAULT,
            vault_id: `lvlt_demo_${i}`,
            indexed_at,
          })),
      },
    };
    renderWithProviders(<LocalVaultsPanel tenantId="ten_1" />);
    expect(await screen.findAllByText("Indexed")).toHaveLength(invalid.length);
    expect(screen.queryByRole("time")).toBeNull();
    expect(document.body).not.toHaveTextContent(/Last indexed|Invalid Date/);
  });

  it("groups each mounted vault's heading, counts and actions under its accessible name", async () => {
    const inbox = {
      ...SAMPLE_VAULT,
      vault_id: "lvlt_inbox_demo",
      label: "",
      vault_name: "Field Notes",
      access_mode: "append_inbox",
      writable_subpath: "Inbox/Research",
    };
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      localVaults: {
        list: async () => [{ ...SAMPLE_VAULT, label: "Archive" }, inbox],
      },
    };
    renderWithProviders(<LocalVaultsPanel tenantId="ten_1" />);

    for (const [name, access] of [
      ["Archive", "Read-only"],
      ["Field Notes", "Controlled inbox: Inbox/Research"],
    ] as const) {
      const card = within(await screen.findByRole("article", { name }));
      const heading = card.getByRole("heading", { name, level: 3 });
      expect(heading.querySelector("svg")).toHaveAttribute(
        "aria-hidden",
        "true",
      );
      expect(card.getByText(access)).toBeVisible();
      expect(card.getByText("Indexed")).toBeVisible();
      for (const count of ["3,042 notes", "615 wikilinks", "48 tags"]) {
        expect(card.getByText(count, { exact: true })).toBeVisible();
      }
      for (const action of [
        `Re-index ${name}`,
        `Configure access policy for ${name}`,
        `Unmount ${name}`,
      ]) {
        expect(card.getByRole("button", { name: action })).toBeEnabled();
      }
    }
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

    fireEvent.click(
      screen.getByRole("button", {
        name: "Open Privacy Architecture in Obsidian",
      }),
    );
    expect(openInObsidian).toHaveBeenCalledWith({
      vaultId: "lvlt_obsidian_demo_01",
      relativePath: "Architecture/Privacy.md",
      heading: "Local FTS5",
    });

    fireEvent.click(
      screen.getByRole("button", {
        name: /Reveal Privacy Architecture in (Finder|folder)/i,
      }),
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

  it("filters null entries in remote local-vaults items and search hits without crashing (#1750)", async () => {
    const validHit = {
      vault_id: SAMPLE_VAULT.vault_id,
      vault_name: SAMPLE_VAULT.vault_name,
      is_obsidian_vault: true,
      rel_path: "Architecture/Safety.md",
      title: "Null-Safe Vault Hit",
      heading_path: "Resilience",
      start_line: 3,
      end_line: 9,
      snippet: "Filters malformed null array items cleanly.",
      tags: ["safety", null as unknown as string],
      score: -0.9,
    };
    const fakeApi = {
      GET: vi.fn().mockResolvedValue({
        data: {
          online: true,
          supported: true,
          items: [null, "bad-entry", { label: "missing-id" }, SAMPLE_VAULT],
        },
        response: new Response(null, { status: 200 }),
      }),
      POST: vi.fn().mockResolvedValue({
        data: {
          query: "safety",
          total_hits: 3,
          duration_ms: 4,
          hits: [null, {}, validHit],
        },
        response: new Response(null, { status: 200 }),
      }),
      PATCH: vi.fn(),
      DELETE: vi.fn(),
    };
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider
          runtime={
            {
              client: { api: fakeApi },
              events: { subscribe: vi.fn(() => () => undefined) },
              runStatuses: { subscribe: vi.fn(() => () => undefined) },
            } as never
          }
        >
          <LocalVaultsPanel computerId="comp-1" tenantId="ten_1" />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Research Vault")).toBeVisible();

    const searchInput = screen.getByPlaceholderText(/Search notes/i);
    fireEvent.change(searchInput, { target: { value: "safety" } });
    fireEvent.click(
      document.querySelector(
        '[data-local-vault-search-submit="true"]',
      ) as HTMLButtonElement,
    );

    expect(await screen.findByText("Null-Safe Vault Hit")).toBeVisible();
    expect(screen.getByText("1 hit in 4 ms")).toBeVisible();
  });

  it("defensively filters null vaults passed directly to LocalVaultSearchBox (#1750)", () => {
    renderWithProviders(
      <LocalVaultSearchBox
        computerId="comp-1"
        tenantId="ten_1"
        vaults={[null as unknown as LocalVaultStatus, SAMPLE_VAULT]}
      />,
    );

    expect(
      document.querySelector('[data-local-vault-search-box="true"]'),
    ).toBeTruthy();
  });
});

describe("Local vault search scope", () => {
  it.each(["__proto__", "toString", "constructor"])(
    "uses English copy for inherited locale key %s",
    (language) => {
      expect(searchModeCopy(language)).toBe(searchModeCopy("en"));
    },
  );

  const hit = {
    vault_id: SAMPLE_VAULT.vault_id,
    vault_name: SAMPLE_VAULT.label,
    rel_path: "allowed/report-q4.md",
    title: "Quarterly report",
    start_line: 1,
    end_line: 1,
    snippet: "",
    matchKind: "filename",
  };
  const gap = {
    query: "report",
    contentIndexState: "disabled",
    degraded: true,
    searchedScope: "none",
    hits: [],
  };

  function mount() {
    const rendered = renderWithProviders(
      <LocalVaultSearchBox
        tenantId="ten_1"
        computerId="computer"
        vaults={[SAMPLE_VAULT]}
      />,
    );
    fireEvent.change(screen.getByRole("searchbox"), {
      target: { value: "report" },
    });
    return rendered.fakeClient.POST;
  }

  it("labels each match and sends the selected mode to the computer", async () => {
    const post = mount();
    post.mockResolvedValueOnce({
      data: {
        hits: [
          hit,
          { ...hit, rel_path: "allowed/notes.md", matchKind: "content" },
          { ...hit, rel_path: "allowed/report.md", matchKind: "both" },
        ],
        searchedScope: "all",
      },
    });
    expect(screen.getByRole("button", { name: "All" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    const rows = await screen.findAllByRole("article");
    expect(within(rows[0]!).getByText("Filename")).toBeVisible();
    expect(within(rows[1]!).getByText("Content")).toBeVisible();
    expect(within(rows[2]!).getByText("Filename and content")).toBeVisible();
    expect(post).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        body: expect.objectContaining({ mode: "all" }),
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Content" }));
    expect(screen.queryByRole("article")).toBeNull();
    post.mockResolvedValueOnce({
      data: {
        hits: [],
        degraded: false,
        contentIndexState: "ready",
        searchedScope: "content",
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(await screen.findByText("No matching notes found.")).toBeVisible();
    expect(screen.queryByRole("status")).toBeNull();
    expect(post).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.objectContaining({
        body: expect.objectContaining({ mode: "content" }),
      }),
    );
  });

  it.each(["disabled", "unavailable", "unindexed"])(
    "offers a filename retry for a %s content index",
    async (contentIndexState) => {
      const search = vi
        .fn()
        .mockResolvedValueOnce({ ...gap, contentIndexState })
        .mockResolvedValueOnce({ hits: [hit], searchedScope: "filename_only" });
      (window as { lingerDesktop?: unknown }).lingerDesktop = {
        localVaults: { list: async () => [SAMPLE_VAULT], search },
      };
      mount();
      fireEvent.click(screen.getByRole("button", { name: "Content" }));
      fireEvent.click(screen.getByRole("button", { name: "Search" }));
      expect(await screen.findByRole("status")).toHaveTextContent(
        "Searching file contents requires an active local index.",
      );
      expect(screen.queryByText("No matching notes found.")).toBeNull();
      expect(search).toHaveBeenCalledWith(
        expect.objectContaining({ mode: "content" }),
      );
      fireEvent.click(
        screen.getByRole("button", { name: "Search filenames only" }),
      );
      expect(await screen.findByRole("article")).toHaveTextContent(
        hit.rel_path,
      );
      expect(search).toHaveBeenLastCalledWith(
        expect.objectContaining({ mode: "filename", query: "report" }),
      );
      expect(screen.getByRole("button", { name: "Filename" })).toHaveAttribute(
        "aria-pressed",
        "true",
      );
      expect(screen.queryByRole("status")).toBeNull();
    },
  );

  it("shows a filename-only notice alongside degraded All hits in Chinese", async () => {
    await setLanguage("zh-CN");
    const post = mount();
    for (const label of [
      "\u5168\u90e8",
      "\u6587\u4ef6\u540d",
      "\u6b63\u6587",
    ]) {
      expect(screen.getByRole("button", { name: label })).toBeVisible();
    }
    post.mockResolvedValueOnce({
      data: { ...gap, searchedScope: "filename_only", hits: [hit] },
    });
    fireEvent.click(
      screen.getByRole("button", { name: zhCN.localVaults.searchButton }),
    );
    expect(await screen.findByRole("status")).toHaveTextContent(
      "\u672c\u6b21\u4ec5\u641c\u7d22\u4e86\u6587\u4ef6\u540d",
    );
    expect(screen.getByRole("article")).toHaveTextContent(hit.rel_path);
    expect(screen.queryByText(zhCN.localVaults.searchEmpty)).toBeNull();
  });

  it.each(["en", "zh-CN"] as const)(
    "defaults omitted, null, NaN, and negative vault stats to 0 without leaking literal {count} in %s",
    async (language) => {
      await setLanguage(language);
      const zh = language === "zh-CN";
      const fakeApi = {
        GET: vi.fn().mockResolvedValue({
          data: {
            online: true,
            supported: true,
            items: [
              {
                vault_id: "lvlt_omitted_stats",
                label: "Sparse Vault",
                vault_name: "Sparse Vault",
                is_obsidian_vault: true,
                access_mode: "read_only",
                status: "ready",
                note_count: undefined,
                link_count: null,
                tag_count: Number.NaN,
              },
            ],
          },
          response: new Response(null, { status: 200 }),
        }),
        POST: vi.fn(),
        PATCH: vi.fn(),
        DELETE: vi.fn(),
      };
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });

      render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider
            runtime={
              {
                client: { api: fakeApi },
                events: { subscribe: vi.fn(() => () => undefined) },
                runStatuses: { subscribe: vi.fn(() => () => undefined) },
              } as never
            }
          >
            <LocalVaultsPanel computerId="comp-1" tenantId="ten_1" />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const card = await screen.findByRole("article", { name: "Sparse Vault" });
      expect(card.textContent).not.toContain("{count}");
      expect(card.textContent).toContain(
        zh
          ? zhCN.localVaults.noteCountLabel.other.replace("{count}", "0")
          : "0 notes",
      );
      expect(card.textContent).toContain(
        zh
          ? zhCN.localVaults.wikilinkCountLabel.other.replace("{count}", "0")
          : "0 wikilinks",
      );
      expect(card.textContent).toContain(
        zh
          ? zhCN.localVaults.tagCountLabel.other.replace("{count}", "0")
          : "0 tags",
      );
    },
  );

  it("handles 200 OK JSON null across LocalVaultsPanel and local-vaults api helpers without raw TypeError", async () => {
    const nullApi = {
      GET: vi.fn().mockResolvedValue({
        data: null,
        response: new Response("null", {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      }),
      POST: vi.fn().mockResolvedValue({
        data: null,
        response: new Response("null", {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      }),
      PATCH: vi.fn(),
      DELETE: vi.fn(),
    };

    const listResult = await listMountedLocalVaults({
      client: nullApi as never,
      computerId: "comp-1",
      tenantId: "ten_1",
    });
    expect(listResult).toEqual({
      items: [],
      online: false,
      source: "remote",
      supported: true,
    });

    const searchResult = await searchMountedLocalVaults({
      client: nullApi as never,
      computerId: "comp-1",
      query: "architecture",
      tenantId: "ten_1",
    });
    expect(searchResult).toEqual({
      duration_ms: 0,
      hits: [],
      query: "architecture",
      total_hits: 0,
    });

    expect(
      await reindexMountedLocalVault({
        client: nullApi as never,
        computerId: "comp-1",
        tenantId: "ten_1",
      }),
    ).toEqual([]);
    expect(
      await listHelperKnowledgeSources({
        agentId: "ag-1",
        client: nullApi as never,
        tenantId: "ten_1",
      }),
    ).toEqual([]);

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider
          runtime={
            {
              client: { api: nullApi },
              events: { subscribe: vi.fn(() => () => undefined) },
              runStatuses: { subscribe: vi.fn(() => () => undefined) },
            } as never
          }
        >
          <LocalVaultsPanel computerId="comp-1" tenantId="ten_1" />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(
        document.querySelector('[data-local-vaults-offline="true"]'),
      ).toBeTruthy(),
    );
    expect(screen.queryByText(/Cannot read properties of null/i)).toBeNull();
    expect(
      document.querySelector('[data-local-vaults-error="true"]'),
    ).toBeNull();
  });

  it.each(["en", "zh-CN"] as const)(
    "normalizes fractional note, link, and tag counts to integer 0 in both list API and seeded panel (%s)",
    async (language) => {
      await setLanguage(language);
      const zh = language === "zh-CN";
      const fractionalApi = {
        GET: vi.fn().mockResolvedValue({
          data: {
            online: true,
            supported: true,
            items: [
              {
                ...SAMPLE_VAULT,
                vault_id: "lvlt_fractional",
                label: "Fractional Vault",
                note_count: 1.5,
                link_count: 1.5,
                tag_count: 1.5,
              },
            ],
          },
          response: new Response(null, { status: 200 }),
        }),
        POST: vi.fn(),
        PATCH: vi.fn(),
        DELETE: vi.fn(),
      };

      const apiResult = await listMountedLocalVaults({
        client: fractionalApi as never,
        computerId: "comp-1",
        tenantId: "ten_1",
      });
      expect(apiResult.items[0]).toEqual(
        expect.objectContaining({
          link_count: 0,
          note_count: 0,
          tag_count: 0,
        }),
      );

      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      queryClient.setQueryData(["local-vaults", "ten_1", "comp-1"], {
        items: [
          {
            ...SAMPLE_VAULT,
            vault_id: "lvlt_fractional",
            label: "Fractional Vault",
            note_count: 1.5,
            link_count: 1.5,
            tag_count: 1.5,
          },
        ],
        online: true,
        source: "remote",
        supported: true,
      });

      render(
        <QueryClientProvider client={queryClient}>
          <TeamHubRuntimeProvider
            runtime={
              {
                client: { api: fractionalApi },
                events: { subscribe: vi.fn(() => () => undefined) },
                runStatuses: { subscribe: vi.fn(() => () => undefined) },
              } as never
            }
          >
            <LocalVaultsPanel computerId="comp-1" tenantId="ten_1" />
          </TeamHubRuntimeProvider>
        </QueryClientProvider>,
      );

      const card = await screen.findByRole("article", {
        name: "Fractional Vault",
      });
      expect(card.textContent).not.toContain("1.5");
      expect(card.textContent).toContain(
        zh
          ? zhCN.localVaults.noteCountLabel.other.replace("{count}", "0")
          : "0 notes",
      );
      expect(card.textContent).toContain(
        zh
          ? zhCN.localVaults.wikilinkCountLabel.other.replace("{count}", "0")
          : "0 wikilinks",
      );
      expect(card.textContent).toContain(
        zh
          ? zhCN.localVaults.tagCountLabel.other.replace("{count}", "0")
          : "0 tags",
      );
    },
  );

  it("treats non-boolean online flags like string 'false' as offline fail-closed", async () => {
    const stringFalseApi = {
      GET: vi.fn().mockResolvedValue({
        data: { online: "false", items: [] },
        response: new Response(null, { status: 200 }),
      }),
      POST: vi.fn(),
      PATCH: vi.fn(),
      DELETE: vi.fn(),
    };

    const result = await listMountedLocalVaults({
      client: stringFalseApi as never,
      computerId: "comp-1",
      tenantId: "ten_1",
    });
    expect(result).toEqual({
      items: [],
      online: false,
      source: "remote",
      supported: true,
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider
          runtime={
            {
              client: { api: stringFalseApi },
              events: { subscribe: vi.fn(() => () => undefined) },
              runStatuses: { subscribe: vi.fn(() => () => undefined) },
            } as never
          }
        >
          <LocalVaultsPanel computerId="comp-1" tenantId="ten_1" />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    await waitFor(() =>
      expect(
        document.querySelector('[data-local-vaults-offline="true"]'),
      ).toBeTruthy(),
    );
  });

  it("rejects all malformed 200 payloads on updateMountedLocalVaultAccess and attachLocalVaultToHelper while normalizing valid responses", async () => {
    const malformedPayloads: unknown[] = [
      null,
      undefined,
      13,
      "bad",
      false,
      [null, {}],
      {},
      { items: "bad", results: [null], hits: [null] },
      { items: [null, {}], online: false },
    ];

    for (const payload of malformedPayloads) {
      const api = {
        GET: vi.fn(),
        POST: vi.fn().mockResolvedValue({
          data: payload,
          response: new Response(null, { status: 200 }),
        }),
        PATCH: vi.fn().mockResolvedValue({
          data: payload,
          response: new Response(null, { status: 200 }),
        }),
        DELETE: vi.fn(),
      };

      await expect(
        updateMountedLocalVaultAccess({
          accessMode: "append_inbox",
          client: api as never,
          computerId: "comp-1",
          tenantId: "ten_1",
          vaultId: SAMPLE_VAULT.vault_id,
          writableSubpath: "Inbox",
        }),
      ).rejects.toThrow("VAULT_INVALID_RESPONSE");

      await expect(
        attachLocalVaultToHelper({
          agentId: "ag-1",
          client: api as never,
          computerId: "comp-1",
          tenantId: "ten_1",
          vault: SAMPLE_VAULT,
        }),
      ).rejects.toThrow("VAULT_INVALID_RESPONSE");
    }

    // Desktop IPC updateAccess also rejects malformed payloads fail-closed.
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      localVaults: {
        list: async () => [SAMPLE_VAULT],
        updateAccess: vi.fn().mockResolvedValueOnce(null),
      },
    };
    await expect(
      updateMountedLocalVaultAccess({
        accessMode: "read_only",
        client: {} as never,
        tenantId: "ten_1",
        vaultId: SAMPLE_VAULT.vault_id,
      }),
    ).rejects.toThrow("VAULT_INVALID_RESPONSE");
    delete (window as { lingerDesktop?: unknown }).lingerDesktop;

    // formatActionError maps VAULT_INVALID_RESPONSE to localized fallback text.
    const err = Object.assign(new Error("VAULT_INVALID_RESPONSE"), {
      code: "VAULT_INVALID_RESPONSE",
    });
    expect(formatActionError(err, translate)).toBe(
      "Couldn’t complete the vault operation. Try again.",
    );
    await setLanguage("zh-CN");
    expect(formatActionError(err, translate)).toBe(
      zhCN.localVaults.vaultActionFailed,
    );
    resetLanguageForTest();

    // Valid responses resolve cleanly and normalize fractional counts.
    const validApi = {
      GET: vi.fn(),
      PATCH: vi.fn().mockResolvedValue({
        data: { ...SAMPLE_VAULT, note_count: 1.5 },
        response: new Response(null, { status: 200 }),
      }),
      POST: vi.fn().mockResolvedValue({
        data: {
          agent_actor_id: "ag-1",
          id: "ks_1",
          local_computer_id: "comp-1",
          local_vault_id: SAMPLE_VAULT.vault_id,
          local_vault_meta: { note_count: 2.5 },
          source_kind: "local_vault",
          title: "Research Vault",
        },
        response: new Response(null, { status: 200 }),
      }),
      DELETE: vi.fn(),
    };
    const updated = await updateMountedLocalVaultAccess({
      accessMode: "read_only",
      client: validApi as never,
      computerId: "comp-1",
      tenantId: "ten_1",
      vaultId: SAMPLE_VAULT.vault_id,
    });
    expect(updated.note_count).toBe(0);
    const attached = await attachLocalVaultToHelper({
      agentId: "ag-1",
      client: validApi as never,
      computerId: "comp-1",
      tenantId: "ten_1",
      vault: SAMPLE_VAULT,
    });
    expect(attached.id).toBe("ks_1");
    expect(attached.local_vault_meta?.note_count).toBe(0);
  });

  it("normalizes non-string writable_subpath so badge, draft input, and Apply access policy never render [object Object] or throw TypeError", async () => {
    const patchMock = vi.fn().mockResolvedValue({
      data: {
        ...SAMPLE_VAULT,
        access_mode: "append_inbox",
        writable_subpath: "Inbox/LingerX",
      },
      response: new Response(null, { status: 200 }),
    });
    const fakeApi = {
      GET: vi.fn().mockResolvedValue({
        data: {
          online: true,
          supported: true,
          items: [
            {
              ...SAMPLE_VAULT,
              access_mode: "append_inbox",
              writable_subpath: { bad: true },
            },
          ],
        },
        response: new Response(null, { status: 200 }),
      }),
      PATCH: patchMock,
      POST: vi.fn(),
      DELETE: vi.fn(),
    };

    const listed = await listMountedLocalVaults({
      client: fakeApi as never,
      computerId: "comp-1",
      tenantId: "ten_1",
    });
    expect(listed.items[0]?.writable_subpath).toBeUndefined();

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <TeamHubRuntimeProvider
          runtime={
            {
              client: { api: fakeApi },
              events: { subscribe: vi.fn(() => () => undefined) },
              runStatuses: { subscribe: vi.fn(() => () => undefined) },
            } as never
          }
        >
          <LocalVaultsPanel computerId="comp-1" tenantId="ten_1" />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>,
    );

    const card = await screen.findByRole("article", { name: "Research Vault" });
    expect(card.textContent).not.toContain("[object Object]");
    expect(card.textContent).toContain("Inbox");

    fireEvent.click(
      screen.getByRole("button", {
        name: "Configure access policy for Research Vault",
      }),
    );
    const subpathInput = screen.getByLabelText<HTMLInputElement>(
      "Allowed relative inbox subfolder",
    );
    expect(subpathInput.value).toBe("Inbox/LingerX");
    expect(subpathInput.value).not.toContain("[object Object]");

    fireEvent.click(
      screen.getByRole("button", { name: "Apply access policy" }),
    );
    await waitFor(() => expect(patchMock).toHaveBeenCalledTimes(1));
    expect(patchMock).toHaveBeenCalledWith(
      "/v0/tenants/{tenantId}/local-computers/{computerId}/local-vaults/{vaultId}/access",
      expect.objectContaining({
        body: expect.objectContaining({
          access_mode: "append_inbox",
          writable_subpath: "Inbox/LingerX",
        }),
      }),
    );
    expect(screen.queryByText(/is not a function/i)).toBeNull();
  });

  it("rejects mismatched mutation target responses on Desktop IPC access update, remote PATCH access update, and helper attach POST", async () => {
    // 1. Desktop IPC updateAccess returning another vault_id
    (window as { lingerDesktop?: unknown }).lingerDesktop = {
      localVaults: {
        list: async () => [SAMPLE_VAULT],
        updateAccess: vi.fn().mockResolvedValueOnce({
          ...SAMPLE_VAULT,
          vault_id: "lvlt_other_vault",
        }),
      },
    };
    await expect(
      updateMountedLocalVaultAccess({
        accessMode: "read_only",
        client: {} as never,
        tenantId: "ten_1",
        vaultId: SAMPLE_VAULT.vault_id,
      }),
    ).rejects.toThrow("VAULT_INVALID_RESPONSE");
    delete (window as { lingerDesktop?: unknown }).lingerDesktop;

    // 2. Remote PATCH returning another vault_id
    const mismatchedPatchApi = {
      GET: vi.fn(),
      PATCH: vi.fn().mockResolvedValue({
        data: { ...SAMPLE_VAULT, vault_id: "lvlt_other_vault" },
        response: new Response(null, { status: 200 }),
      }),
      POST: vi.fn(),
      DELETE: vi.fn(),
    };
    await expect(
      updateMountedLocalVaultAccess({
        accessMode: "read_only",
        client: mismatchedPatchApi as never,
        computerId: "comp-1",
        tenantId: "ten_1",
        vaultId: SAMPLE_VAULT.vault_id,
      }),
    ).rejects.toThrow("VAULT_INVALID_RESPONSE");

    // 3. Helper attach POST returning mismatched source_kind, agent_actor_id, local_vault_id, or local_computer_id
    const mismatchedAttachPayloads = [
      {
        agent_actor_id: "ag-1",
        id: "ks_note",
        source_kind: "note",
        title: "Not a vault",
      },
      {
        agent_actor_id: "ag-other",
        id: "ks_other_agent",
        local_computer_id: "comp-1",
        local_vault_id: SAMPLE_VAULT.vault_id,
        source_kind: "local_vault",
        title: "Research Vault",
      },
      {
        agent_actor_id: "ag-1",
        id: "ks_other_vault",
        local_computer_id: "comp-1",
        local_vault_id: "lvlt_other_vault",
        source_kind: "local_vault",
        title: "Research Vault",
      },
      {
        agent_actor_id: "ag-1",
        id: "ks_other_comp",
        local_computer_id: "comp-other",
        local_vault_id: SAMPLE_VAULT.vault_id,
        source_kind: "local_vault",
        title: "Research Vault",
      },
    ];
    for (const payload of mismatchedAttachPayloads) {
      const api = {
        GET: vi.fn(),
        PATCH: vi.fn(),
        POST: vi.fn().mockResolvedValue({
          data: payload,
          response: new Response(null, { status: 200 }),
        }),
        DELETE: vi.fn(),
      };
      await expect(
        attachLocalVaultToHelper({
          agentId: "ag-1",
          client: api as never,
          computerId: "comp-1",
          tenantId: "ten_1",
          vault: SAMPLE_VAULT,
        }),
      ).rejects.toThrow("VAULT_INVALID_RESPONSE");
    }
  });

  it.each(["en", "zh-CN"] as const)(
    "sanitizes daemon socket/IPC offline errors, host paths, POSIX/Win32 errnos, and TeamHubError/TeamHubTransportError in formatActionError and LocalVaultsPanel (%s)",
    async (language) => {
      await setLanguage(language);
      try {
        const zh = language === "zh-CN";
        const expectedUnavailable = zh
          ? zhCN.localVaults.localComputerUnavailable
          : "Local Computer is unavailable.";
        const expectedFallback = zh
          ? zhCN.localVaults.vaultActionFailed
          : "Couldn’t complete the vault operation. Try again.";
        const expectedUnreachable = zh
          ? zhCN.teamHubErrors.unreachable
          : "Couldn't reach the server. Check your connection and try again.";
        const expectedServerUnavailable = zh
          ? zhCN.teamHubErrors.unavailable
          : "The server is temporarily unavailable. Try again shortly.";
        const expectedInternal = zh
          ? zhCN.teamHubErrors.internal
          : "Something went wrong on the server. Try again.";

        // 1. Offline socket / daemon IPC errors map cleanly to localized localComputerUnavailable.
        const offlineCauses: unknown[] = [
          new Error(
            "Error invoking remote method 'local-vaults.update-access': DaemonControlRequestError: connect ENOENT /synthetic/qa-host/local-service.sock",
          ),
          new Error("connect ECONNREFUSED 127.0.0.1:4567"),
          new Error("write EPIPE"),
          new Error("connect ETIMEDOUT 10.0.0.1:443"),
          new Error("connect \\\\.\\pipe\\linger-local-service"),
          { kind: "daemon_offline", message: "offline" },
          Object.assign(
            new Error("connect /synthetic/qa-host/local-service.sock"),
            { code: "ENOENT" },
          ),
        ];
        for (const cause of offlineCauses) {
          const formatted = formatActionError(cause, translate);
          expect(formatted).toBe(expectedUnavailable);
          expect(formatted).not.toMatch(
            /DaemonControlRequestError|ENOENT|ECONNREFUSED|EPIPE|ETIMEDOUT|\/synthetic|\.sock|pipe\\/i,
          );
        }

        // 2. Host filesystem paths, POSIX/Win32/NTSTATUS errnos, IPC wrappers, and JS runtime TypeErrors fall back cleanly.
        const unsafeCauses: unknown[] = [
          new Error(
            "Error invoking remote method 'local-vaults.pick-and-mount': Error: EACCES: permission denied, scandir '/Users/qa-user/PrivateVault'",
          ),
          new Error("open C:\\Users\\qa-user\\PrivateVault\\secret.md"),
          new Error("stat \\\\qa-server\\share\\vault"),
          new Error("read ../secrets/vault.db"),
          new Error("WinError 5: access denied"),
          new Error("STATUS_ACCESS_VIOLATION at 0x80070005"),
          new TypeError("Cannot read properties of null (reading 'vault_id')"),
          new Error("local-vaults.pick-and-mount failed"),
          new Error(
            "ENOENT: no such file or directory, scandir '/Users/qa-user/Missing'",
          ),
          new TeamHubError({
            code: "CONFLICT",
            message:
              "EACCES: permission denied, scandir '/Users/qa-user/PrivateVault'",
            status: 409,
          }),
          new TeamHubError({
            code: "CONFLICT",
            message:
              "DaemonControlRequestError: connect ENOENT /synthetic/qa-host/local-service.sock",
            status: 409,
          }),
        ];
        for (const cause of unsafeCauses) {
          const formatted = formatActionError(cause, translate);
          expect(formatted).toBe(expectedFallback);
          expect(formatted).not.toMatch(
            /EACCES|ENOENT|scandir|\/Users|C:\\Users|PrivateVault|DaemonControlRequestError|\.sock|WinError|STATUS_ACCESS_VIOLATION|Cannot read properties|local-vaults\./i,
          );
        }

        // 3. TeamHubTransportError and 5xx / internal TeamHubError never echo raw strings.
        expect(
          formatActionError(
            new TeamHubTransportError(
              "connect ENOENT /synthetic/qa-host/local-service.sock",
            ),
            translate,
          ),
        ).toBe(expectedUnreachable);
        expect(
          formatActionError(
            new TeamHubError({
              code: "INTERNAL_ERROR",
              message: "panic: /srv/internal/vault.go:42",
              status: 500,
            }),
            translate,
          ),
        ).toBe(expectedInternal);
        expect(
          formatActionError(
            new TeamHubError({
              code: "BAD_GATEWAY",
              message: "upstream /var/run/daemon.sock failed",
              status: 502,
            }),
            translate,
          ),
        ).toBe(expectedServerUnavailable);
        expect(
          formatActionError(
            new TeamHubError({
              code: "LOCAL_COMPUTER_OFFLINE",
              message: "raw offline detail",
              status: 409,
            }),
            translate,
          ),
        ).toBe(expectedUnavailable);

        // 4. Legitimate non-path user-facing business copy (including ERP/EUR/ETA and CJK slash text) passes through.
        const safeBusinessMessages = [
          "Only the workspace owner can update ERP Production vault access.",
          "EUR transfer ETA pending owner review.",
          "\u8bf7\u9009\u62e9\u5141\u8bb8/\u62d2\u7edd/\u7a0d\u540e\u518d\u8bf4",
        ];
        for (const text of safeBusinessMessages) {
          expect(
            formatActionError(
              new TeamHubError({
                code: "CONFLICT",
                message: text,
                status: 409,
              }),
              translate,
            ),
          ).toBe(text);
          expect(formatActionError(new Error(text), translate)).toBe(text);
        }

        // 5. End-to-end UI proof on LocalVaultsPanel + LocalVaultsSettingsPage CLI install.
        (window as { lingerDesktop?: unknown }).lingerDesktop = {
          localVaults: {
            list: async () => [SAMPLE_VAULT],
            pickAndMount: vi
              .fn()
              .mockRejectedValue(
                new Error(
                  "Error invoking remote method 'local-vaults.pick-and-mount': Error: EACCES: permission denied, scandir '/Users/qa-user/PrivateVault'",
                ),
              ),
            updateAccess: vi
              .fn()
              .mockRejectedValue(
                new Error(
                  "Error invoking remote method 'local-vaults.update-access': DaemonControlRequestError: connect ENOENT /synthetic/qa-host/local-service.sock",
                ),
              ),
            getCliStatus: async () => ({
              daemonPath: "",
              installed: false,
              lingerPath: "",
              lingerxPath: "",
              onPath: true,
              shellSnippet: "",
              supported: true,
              targetDir: "",
            }),
            installCli: vi
              .fn()
              .mockRejectedValue(
                new Error(
                  "Error invoking remote method 'local-vaults.install-cli': Error: EACCES: permission denied, symlink '/usr/local/bin/linger'",
                ),
              ),
          },
        };

        renderWithProviders(
          <MemoryRouter
            initialEntries={["/t/ten_1/settings/tools/knowledge-vaults"]}
          >
            <Routes>
              <Route
                element={<LocalVaultsSettingsPage />}
                path="/t/:tenantId/settings/tools/knowledge-vaults"
              />
            </Routes>
          </MemoryRouter>,
        );
        const card = await screen.findByLabelText("Research Vault");
        fireEvent.click(
          within(card).getByRole("button", {
            name: zh
              ? uxA11yW1ZhCN.uxA11yW1.editVaultAccessTarget.replace(
                  "{name}",
                  "Research Vault",
                )
              : "Configure access policy for Research Vault",
          }),
        );
        fireEvent.click(
          within(card).getByRole("button", {
            name: zh
              ? zhCN.localVaults.saveAccessButton
              : "Apply access policy",
          }),
        );
        expect(await screen.findByText(expectedUnavailable)).toBeVisible();
        expect(document.body.textContent).not.toMatch(
          /DaemonControlRequestError|ENOENT|\/synthetic|\.sock/i,
        );

        fireEvent.click(
          screen.getByRole("button", {
            name: zh
              ? zhCN.localVaults.mountVaultButton
              : "Mount Obsidian Vault / Folder",
          }),
        );
        expect(await screen.findByText(expectedFallback)).toBeVisible();
        expect(document.body.textContent).not.toMatch(
          /EACCES|scandir|\/Users|PrivateVault/i,
        );

        fireEvent.click(
          await screen.findByRole("button", {
            name: zh
              ? zhCN.localVaults.cliInstallButton
              : "Install linger CLI to PATH",
          }),
        );
        expect(
          await screen.findByText(
            zh
              ? zhCN.localVaults.cliInstallFailed
              : "Could not install linger CLI.",
          ),
        ).toBeVisible();
        expect(document.body.textContent).not.toMatch(
          /EACCES|symlink|\/usr\/local\/bin/i,
        );
      } finally {
        delete (window as { lingerDesktop?: unknown }).lingerDesktop;
        resetLanguageForTest();
      }
    },
  );
});
