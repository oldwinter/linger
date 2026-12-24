import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { describe, expect, it, vi } from "vitest";

import type { DesktopVaultMirrorBridge } from "@/app/desktop-shell";
import type {
  RecoverySnapshotDiffResponse,
  RecoverySnapshotListResponse,
  RecoverySnapshotRestoreResponse,
  VaultMirrorClient,
  VaultMirrorFileDetail,
  VaultMirrorStatus,
  VaultMirrorTreeEntry,
  VaultMirrorTreeResponse,
} from "@/features/teamhub/teamhub-vault-mirror-client";
import { setLanguage, translate } from "@/i18n/language";

import { mirrorFileRows } from "./vault-mirror-file-labels";
import { vaultRecoveryMessages as m } from "./vault-recovery.messages";
import { VaultRecoveryPage } from "./vault-recovery-page";
import { vaultMirrorTreeQueryKey } from "./vault-recovery-queries";

function makeStatus(overrides?: Partial<VaultMirrorStatus>): VaultMirrorStatus {
  return {
    tenant_id: "ten_demo",
    owner_actor_id: "act_owner",
    is_local_installation: true,
    local_mirror_path:
      "/Users/alex/.lingerx/instances/desktop/data/vault-mirror/ten_demo/act_owner",
    local_recovery_path:
      "/Users/alex/.lingerx/instances/desktop/data/local-recovery/ten_demo/act_owner",
    auto_sync: true,
    last_synced_at: "2026-12-13T10:00:00Z",
    file_count: 3,
    total_mirror_bytes: 4096,
    pending_external_edits: 1,
    conflict_count: 0,
    redaction_count: 0,
    snapshot_count: 2,
    recovery_total_bytes: 8192,
    policy: {
      auto_sync: true,
      debounce_ms: 1500,
      retention_days: 30,
      max_snapshots: 200,
      max_total_bytes: 100 * 1024 * 1024,
    },
    ...overrides,
  };
}

function makeFakeClient(statusOverride?: Partial<VaultMirrorStatus>) {
  const status = makeStatus(statusOverride);
  const tree: VaultMirrorTreeResponse = {
    status,
    entries: [
      {
        relative_path: "agents/release-writer--123456/SOUL.md",
        asset_kind: "agent_soul",
        agent_actor_id: "act_writer",
        agent_name: "Release Writer",
        editable: true,
        sync_status: "local_modified",
        size_bytes: 512,
        base_revision: "3",
        authority_sha256:
          "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        disk_sha256:
          "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        redaction_count: 0,
        apply_back_blocked: false,
        updated_at: "2026-12-13T10:00:00Z",
      },
      {
        relative_path: "profile/RULES.md",
        asset_kind: "rules",
        editable: true,
        sync_status: "synced",
        size_bytes: 256,
        base_revision: "2",
        authority_sha256:
          "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
        disk_sha256:
          "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
        redaction_count: 0,
        apply_back_blocked: false,
        updated_at: "2026-12-13T10:00:00Z",
      },
    ],
  };

  const fileDetail: VaultMirrorFileDetail = {
    entry: tree.entries[0]!,
    authority_content: "You draft concise release notes.",
    disk_content: "You draft crisp release notes with migration notes.",
    added_lines: 1,
    removed_lines: 1,
    redactions: [],
    diff_hunks: [
      {
        old_start: 1,
        old_count: 1,
        new_start: 1,
        new_count: 1,
        lines: [
          {
            kind: "removed",
            old_line: 1,
            text: "You draft concise release notes.",
          },
          {
            kind: "added",
            new_line: 1,
            text: "You draft crisp release notes with migration notes.",
          },
        ],
      },
    ],
  };

  const snapshots: RecoverySnapshotListResponse = {
    items: [
      {
        id: "snap_v1",
        created_at: "2026-12-13T09:30:00Z",
        trigger: "pre_soul_edit",
        scope: "workspace",
        note: "Before editing Release Writer",
        pinned: false,
        composite_sha256:
          "dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd",
        asset_count: 2,
        total_bytes: 1024,
        assets_summary: ["agents/release-writer--123456/SOUL.md"],
        redaction_count: 0,
      },
    ],
    has_more: false,
    total_count: 1,
    total_bytes: 4096,
  };

  const diffResponse: RecoverySnapshotDiffResponse = {
    snapshot_id: "snap_v1",
    compare_to: "current",
    added_total: 1,
    removed_total: 1,
    files: [
      {
        relative_path: "agents/release-writer--123456/SOUL.md",
        asset_kind: "agent_soul",
        agent_actor_id: "act_writer",
        agent_name: "Release Writer",
        status: "modified",
        added_lines: 1,
        removed_lines: 1,
        truncated: false,
        hunks: fileDetail.diff_hunks,
      },
    ],
  };

  const restoreResponse: RecoverySnapshotRestoreResponse = {
    safety_snapshot_id: "snap_safety_pre_rollback",
    restored_from_snapshot_id: "snap_v1",
    applied_paths: ["agents/release-writer--123456/SOUL.md"],
    skipped_items: [],
    mirror_synced_at: "2026-12-13T10:05:00Z",
    status,
  };

  const client: VaultMirrorClient = {
    getStatus: vi.fn(async () => status),
    updateSettings: vi.fn(async () => status),
    syncNow: vi.fn(async () => ({
      status,
      written_files: ["agents/release-writer--123456/SOUL.md"],
      unchanged_files: 1,
      removed_files: [],
      preserved_external_edits: [],
      redactions: [],
    })),
    getTree: vi.fn(async () => tree),
    getFile: vi.fn(async () => fileDetail),
    applyEdits: vi.fn(async () => ({
      kind: "applied" as const,
      response: {
        safety_snapshot_id: "snap_pre_apply",
        applied_paths: ["agents/release-writer--123456/SOUL.md"],
        conflicts: [],
        blocked_secrets: [],
        status,
      },
    })),
    discardEdits: vi.fn(async () => ({
      restored_paths: ["agents/release-writer--123456/SOUL.md"],
      status,
    })),
    downloadArchive: vi.fn(async () => ({
      blob: new Blob(["zip"], { type: "application/zip" }),
      filename: "linger-vault-mirror.zip",
    })),
    listSnapshots: vi.fn(async () => snapshots),
    createSnapshot: vi.fn(async () => ({
      summary: snapshots.items[0]!,
      entries: [],
    })),
    getSnapshot: vi.fn(async () => ({
      summary: snapshots.items[0]!,
      entries: [],
    })),
    updateSnapshot: vi.fn(async () => ({
      summary: { ...snapshots.items[0]!, pinned: true },
      entries: [],
    })),
    deleteSnapshot: vi.fn(async () => undefined),
    diffSnapshot: vi.fn(async () => diffResponse),
    restoreSnapshot: vi.fn(async () => restoreResponse),
  };

  return client;
}

function renderPage(options?: {
  client?: VaultMirrorClient;
  desktopBridge?: DesktopVaultMirrorBridge;
  initialEntry?: string;
  isExpertOverride?: boolean;
}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const client = options?.client ?? makeFakeClient();
  const page = (isExpertOverride?: boolean) => (
    <QueryClientProvider client={queryClient}>
      <MemoryRouter
        initialEntries={[
          options?.initialEntry ?? "/t/ten_demo/settings/recovery",
        ]}
      >
        <Routes>
          <Route
            element={
              <VaultRecoveryPage
                client={client}
                desktopBridge={options?.desktopBridge}
                isExpertOverride={isExpertOverride}
                tenantId="ten_demo"
              />
            }
            path="/t/:tenantId/settings/recovery"
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
  const view = render(page(options?.isExpertOverride));
  return {
    client,
    queryClient,
    ...view,
    setExpert: (expert: boolean) => view.rerender(page(expert)),
  };
}

describe("VaultRecoveryPage", () => {
  function mirrorEntry(
    relative_path: string,
    agent_name?: string,
    agent_actor_id?: string,
    asset_kind: VaultMirrorTreeEntry["asset_kind"] = "agent_soul",
  ): VaultMirrorTreeEntry {
    return {
      relative_path,
      agent_actor_id,
      agent_name,
      asset_kind,
      editable: false,
      sync_status: "synced",
      redaction_count: 0,
      size_bytes: 120,
      updated_at: "2026-12-13T10:00:00Z",
      apply_back_blocked: false,
    };
  }

  it("reserves literal suffixes and keeps private or missing metadata out of mirror names", () => {
    const first = mirrorEntry(
      "agents/private--123456/SOUL.md",
      "Atlas",
      "act_secret",
    );
    const files = [
      first,
      first,
      {
        ...mirrorEntry("agents/private--123456/MEMORY.md"),
        asset_kind: "agent_memory" as const,
      },
      mirrorEntry("agents/second--654321/SOUL.md", " Atlas "),
      mirrorEntry("agents/third--123456/SOUL.md", "Atlas (1)"),
      mirrorEntry("/Users/private/SOUL.md", "private@example.invalid"),
      mirrorEntry("C:\\Users\\private\\SOUL.md", "act_hidden", "act_hidden"),
    ];
    const rows = mirrorFileRows(files, true, translate);
    const names = rows.map((row) => row.accessibleName);
    expect(names).toHaveLength(6);
    expect(new Set(names).size).toBe(6);
    expect(names).toContain("SOUL.md · Atlas (1)");
    expect(names).toContain("SOUL.md · Atlas (2)");
    expect(names).toContain("MEMORY.md · Atlas (2)");
    expect(names.join(" ")).not.toMatch(/act_|private|123456|654321|Users|@/u);
    expect(
      mirrorFileRows([...files].reverse(), true, translate).map(
        (row) => row.accessibleName,
      ),
    ).toEqual([...names].reverse());
  });

  it("hides inherited IDs and private prefixes without hiding ordinary filenames", () => {
    const dir = "agents/private--123456/";
    const files = [
      mirrorEntry(dir + "SOUL.md", "Atlas", " act_secret "),
      ...[
        "act_secret.md",
        "notes-act_secret.md",
        "notes_act_secret.md",
        "act_secret_v2.md",
        "act_secretary.md",
        "notes.md",
      ].map((path) =>
        mirrorEntry(
          ` ${dir}${path} `,
          undefined,
          undefined,
          "agent_skill_file",
        ),
      ),
      mirrorEntry(dir + "MEMORY.md", "A_act_secret", undefined, "agent_memory"),
    ];
    const rows = mirrorFileRows(files, true, translate);
    expect(rows.map((row) => row.label)).toEqual([
      "SOUL.md",
      ...Array(4).fill(translate(m.tabMirror)),
      "act_secretary.md",
      "notes.md",
      "MEMORY.md",
    ]);
    expect(rows.every((row) => row.accessibleName.endsWith(" · Atlas"))).toBe(
      true,
    );
    expect(new Set(rows.map((row) => row.accessibleName)).size).toBe(
      files.length,
    );
  });

  it("leaves conflicting directory ownership neutral and stable", () => {
    const dir = "agents/shared--111111/";
    const files = [
      mirrorEntry(dir + "SOUL.md", "Alpha", "act_a"),
      mirrorEntry(dir + "MEMORY.md", "Beta", "act_b", "agent_memory"),
      mirrorEntry(dir + "mcps.yaml", undefined, undefined, "agent_mcps"),
      mirrorEntry(
        dir + "notes_act_b.md",
        undefined,
        undefined,
        "agent_skill_file",
      ),
    ];
    const rows = mirrorFileRows(files, true, translate);
    expect(rows.map((row) => row.heading)).toEqual([
      "Alpha",
      "Beta",
      ...Array(2).fill(`${translate(m.mirrorGroupAgents)} (1)`),
    ]);
    expect(rows[3]!.label).toBe(translate(m.tabMirror));
    expect(mirrorFileRows(files.reverse(), true, translate)).toEqual(
      rows.reverse(),
    );
  });

  it("keeps missing and blank owners together and a literal undefined name separate", () => {
    const [missing, blank, named] = mirrorFileRows(
      [
        mirrorEntry(" /Users/private/SOUL.md"),
        mirrorEntry("custom/other.md", " "),
        mirrorEntry("custom/MEMORY.md", "undefined"),
      ],
      true,
      translate,
    );
    expect(missing!.key).toBe(blank!.key);
    expect(missing!.key).not.toBe(named!.key);
    expect(missing!.label).toBe("SOUL.md");
    expect(missing!.heading).not.toBe(translate(m.mirrorGroupAgents));
    expect(named!.heading).toBe("undefined");
  });

  it.each([true, false])(
    "reserves complete names with separator collisions (expert %s)",
    (expert) => {
      const files = [
        mirrorEntry("agents/a/SOUL.md", "Team · Ops"),
        mirrorEntry(
          "agents/b/SOUL.md · Team",
          "Ops",
          undefined,
          "agent_skill_file",
        ),
        mirrorEntry(
          "agents/b/journal/2026-12.md",
          "Ops",
          undefined,
          "agent_journal",
        ),
        mirrorEntry(
          "agents/c/Journal",
          "2026-12 · Ops",
          undefined,
          "agent_skill_file",
        ),
      ];
      const names = () =>
        mirrorFileRows(files, expert, translate).map(
          (row) => row.accessibleName,
        );
      const initial = names();
      expect(new Set(initial).size).toBe(files.length);
      files.reverse();
      expect(names()).toEqual(initial.reverse());
    },
  );

  it.each([true, false])(
    "keeps skill versions and scopes but hides private accounts and paths (expert %s)",
    (expert) => {
      const skill = (dir: string, path: string, owner: string) =>
        mirrorEntry(
          `agents/${dir}/skills/ui-kit/${path}`,
          owner,
          undefined,
          "agent_skill_file",
        );
      const examples = [
        ["docs/guide@v2.md", "Ops @ Tokyo"],
        ["packages/@scope/README.md", "A: Support"],
        ["scripts/tool@v2.ts", "Ops@Work"],
        ["assets/icon@2x.svg", "@Writer"],
        ["docs/guide@2.0.md", "Writer@v2"],
        ["docs/@index.md", "/plan Helper"],
        ["packages/react@19/README.md", "UI /UX"],
      ] as const;
      const rows = mirrorFileRows(
        examples.map(([path, name], i) => skill(String(i), path, name)),
        expert,
        translate,
      );
      for (const [i, [path, name]] of examples.entries()) {
        expect(rows[i]!.label).toBe("skills/ui-kit/" + path);
        expect(rows[i]!.heading).toBe(name);
        expect(rows[i]!.accessibleName).toBe(`skills/ui-kit/${path} · ${name}`);
      }
      const privateRows = mirrorFileRows(
        [
          skill("a", "docs/private@example.invalid", "private@example.invalid"),
          skill("b", "docs/file.md", "C:\\Users\\private"),
          skill(
            "c",
            "docs/private@example.invalid.md",
            "private@example.invalid",
          ),
          skill("d", "private@example.invalid/file.md", "/Users/private"),
          skill("e", "docs/file.md", "C:/Users/private"),
          {
            ...skill("f", "docs/file.md", "Atlas_act_secret"),
            agent_actor_id: "act_secret",
          },
        ],
        expert,
        translate,
      );
      for (const row of privateRows) {
        expect(row.accessibleName).not.toMatch(/private|@|Users|act_secret/u);
      }
    },
  );

  it("reserves the global heading and matches each numbered heading to its button", () => {
    const global = translate(m.mirrorGroupProfile);
    const files = [
      mirrorEntry("profile/RULES.md", undefined, undefined, "rules"),
      mirrorEntry("agents/first/SOUL.md", "Atlas", "act_z"),
      mirrorEntry("agents/last/SOUL.md", "Atlas", "act_a"),
      mirrorEntry("agents/other/SOUL.md", global, "act_c"),
    ];
    const rows = mirrorFileRows(files, true, translate);
    expect(rows.map((row) => row.heading)).toEqual([
      global,
      "Atlas (2)",
      "Atlas (1)",
      `${global} (1)`,
    ]);
    for (const row of rows) {
      expect(row.accessibleName).toBe(`${row.label} · ${row.heading}`);
    }
    expect(mirrorFileRows(files.reverse(), true, translate)).toEqual(
      rows.reverse(),
    );
  });

  it.each([
    ["en", true],
    ["zh-CN", true],
    ["en", false],
    ["zh-CN", false],
  ] as const)(
    "keeps %s mirror buttons distinct after filtering and reordering (expert %s)",
    async (language, expert) => {
      await setLanguage(language);
      const client = makeFakeClient();
      const tree = await client.getTree("ten_demo");
      const target = "agents/summer--def456/MEMORY.md";
      const config = "agents/spring--abc123/mcps.yaml";
      const entries = [
        tree.entries[1]!,
        mirrorEntry(config, "Atlas", "act_a", "agent_mcps"),
        mirrorEntry(target, "Atlas", "act_b", "agent_memory"),
        mirrorEntry(
          "agents/spring--abc123/MEMORY.md",
          "Atlas",
          "act_a",
          "agent_memory",
        ),
        mirrorEntry(
          "agents/old--abc123/MEMORY.md",
          "Atlas",
          "act_a",
          "agent_memory",
        ),
        mirrorEntry(
          "agents/private--abc456/MEMORY.md",
          " ",
          undefined,
          "agent_memory",
        ),
      ];
      client.getTree = vi.fn(async () => ({ ...tree, entries }));
      client.getFile = vi.fn(async (_tenant, path) => ({
        entry: entries.find((entry) => entry.relative_path === path)!,
        authority_content: path === target ? "Summer notes" : "Other notes",
        redactions: [],
        diff_hunks: [],
        added_lines: 0,
        removed_lines: 0,
      }));
      const { queryClient, setExpert } = renderPage({
        client,
        isExpertOverride: expert,
      });
      const label = expert ? "MEMORY.md" : translate(m.simpleLabelMemory);
      const rules = expert ? "profile/RULES.md" : translate(m.simpleLabelRules);
      const button = (name: string) => screen.getByRole("button", { name });
      const summer = await screen.findByRole("button", {
        name: `${label} · Atlas (2)`,
      });
      expect(summer.textContent).toBe(label);
      expect(screen.getByText("Atlas (2)").parentElement).toContainElement(
        summer,
      );
      expect(within(summer).getByTitle(label)).toHaveTextContent(label);
      expect(summer).not.toHaveAccessibleDescription();
      expect(button(`${label} (1) · Atlas (1)`)).toBeVisible();
      expect(button(`${label} (2) · Atlas (1)`)).toBeVisible();
      expect(
        button(`${label} · ${translate(m.mirrorGroupAgents)} (1)`),
      ).toBeVisible();
      const profile = button(`${rules} · ${translate(m.mirrorGroupProfile)}`);
      expect(profile).toHaveAttribute("aria-current", "true");
      if (!expert) {
        const advanced = "mcps.yaml · Atlas (1)";
        expect(screen.queryByRole("button", { name: advanced })).toBeNull();
        fireEvent.click(
          button(translate(m.mirrorShowAdvancedFiles, { count: 1 })),
        );
        expect(button(advanced)).toBeVisible();
        fireEvent.click(button(advanced));
        const preview = await screen.findByText(config);
        expect(button(advanced)).toHaveAttribute("aria-current", "true");
        fireEvent.click(button(translate(m.mirrorHideAdvancedFiles)));
        expect(screen.queryByRole("button", { name: advanced })).toBeNull();
        expect(screen.queryByRole("button", { current: true })).toBeNull();
        expect(preview).toBeVisible();
      }
      summer.focus();
      fireEvent.click(summer);
      expect(await screen.findByText("Summer notes")).toBeVisible();
      expect(summer).toHaveFocus();
      expect(profile).not.toHaveAttribute("aria-current");
      expect(summer).toHaveAttribute("aria-current", "true");
      const filter = screen.getByRole("searchbox");
      fireEvent.change(filter, { target: { value: "summer" } });
      expect(button(`${label} · Atlas (2)`)).toBe(summer);
      fireEvent.change(filter, { target: { value: "" } });
      queryClient.setQueryData(vaultMirrorTreeQueryKey("ten_demo"), {
        ...tree,
        entries: [...entries].reverse(),
      });
      await waitFor(() =>
        expect(screen.getAllByText(label).at(-1)?.closest("button")).toBe(
          summer,
        ),
      );
      expect(summer).toHaveAccessibleName(`${label} · Atlas (2)`);
      expect(summer).toHaveAttribute("aria-current", "true");
      fireEvent.change(filter, { target: { value: "spring" } });
      expect(screen.queryByRole("button", { current: true })).toBeNull();
      expect(screen.getByText("Summer notes")).toBeVisible();
      fireEvent.change(filter, { target: { value: "" } });
      expect(button(`${label} · Atlas (2)`)).toHaveAttribute(
        "aria-current",
        "true",
      );
      expect(
        screen.getByTestId("vault-mirror-detail-header"),
      ).toHaveTextContent(target);
      setExpert(!expert);
      await act(() => setLanguage(language === "en" ? "zh-CN" : "en"));
      const nextLabel = expert ? translate(m.simpleLabelMemory) : "MEMORY.md";
      const current = button(`${nextLabel} · Atlas (2)`);
      expect(current).toHaveAttribute("aria-current", "true");
      expect(screen.getByText("Atlas (2)").parentElement).toContainElement(
        current,
      );
      expect(screen.getByTestId("vault-mirror-detail-meta")).toHaveTextContent(
        translate(m.readOnlyBadge),
      );
      expect(screen.getByText("Summer notes")).toBeVisible();
      expect(client.applyEdits).not.toHaveBeenCalled();
      expect(client.discardEdits).not.toHaveBeenCalled();
    },
  );

  it("renders external edit diff and applies local changes back to authority", async () => {
    const desktopBridge = makeDesktopBridge();
    const { client } = renderPage({ desktopBridge, isExpertOverride: true });

    await screen.findByText("External edits detected on disk");
    expect(
      screen.getByText("You draft crisp release notes with migration notes."),
    ).toBeInTheDocument();

    // Desktop actions invoke scoped bridge.
    fireEvent.click(screen.getByRole("button", { name: "Open in Obsidian" }));
    await waitFor(() =>
      expect(desktopBridge.openInObsidian).toHaveBeenCalledOnce(),
    );

    // Apply local changes calls applyEdits.
    fireEvent.click(
      screen.getByRole("button", { name: "Apply Local Changes" }),
    );
    await waitFor(() =>
      expect(client.applyEdits).toHaveBeenCalledWith("ten_demo", {
        force: false,
        paths: ["agents/release-writer--123456/SOUL.md"],
      }),
    );
    await screen.findByText("Local edits applied. Safety snapshot saved.");
  });

  function makeDesktopBridge(): DesktopVaultMirrorBridge {
    return {
      openFolder: vi.fn(async () => ({ ok: true as const })),
      revealPath: vi.fn(async () => ({ ok: true as const })),
      openInObsidian: vi.fn(async () => ({ ok: true as const })),
    };
  }

  function holdTree(client: VaultMirrorClient) {
    let release!: (tree: VaultMirrorTreeResponse) => void;
    vi.mocked(client.getTree).mockReturnValueOnce(
      new Promise<VaultMirrorTreeResponse>((resolve) => {
        release = resolve;
      }),
    );
    return release;
  }

  it.each(["desktop", "web"])(
    "keeps %s mirror commands and focus in place across loading and refresh (#2103)",
    async (platform) => {
      const desktopBridge =
        platform === "desktop" ? makeDesktopBridge() : undefined;
      const client = makeFakeClient();
      const tree = await client.getTree("ten_demo");
      const load = holdTree(client);
      const refresh = holdTree(client);
      const { queryClient } = renderPage({ client, desktopBridge });
      const actions = within(
        screen.getByTestId("vault-recovery-header-actions"),
      );
      const initial = actions.getAllByRole("button");
      const names = [
        ...(desktopBridge ? ["Open Local Folder", "Open in Obsidian"] : []),
        "Download Mirror (.zip)",
        "Sync Now",
        "Save Backup Now",
      ];
      function checkCommands() {
        const buttons = actions.getAllByRole("button");
        expect(buttons).toHaveLength(names.length);
        names.forEach((name, index) => {
          expect(buttons[index]).toBe(initial[index]);
          expect(buttons[index]).toHaveAccessibleName(name);
        });
      }
      checkCommands();
      if (desktopBridge) {
        for (const button of initial.slice(0, 2)) {
          expect(button).toBeDisabled();
          fireEvent.click(button);
        }
        expect(desktopBridge.openFolder).not.toHaveBeenCalled();
        expect(desktopBridge.openInObsidian).not.toHaveBeenCalled();
      }
      const backup = actions.getByRole("button", { name: "Save Backup Now" });
      backup.focus();
      load(tree);
      await screen.findByRole("button", { name: "Copy Path" });
      checkCommands();
      expect(backup).toHaveFocus();
      if (desktopBridge) {
        fireEvent.click(initial[0]!);
        expect(desktopBridge.openFolder).toHaveBeenCalledWith(
          tree.status.local_mirror_path,
        );
      }
      const refetch = queryClient.invalidateQueries({
        queryKey: vaultMirrorTreeQueryKey("ten_demo"),
      });
      checkCommands();
      expect(backup).toHaveFocus();
      refresh({
        entries: [],
        status: makeStatus({ local_mirror_path: undefined, file_count: 0 }),
      });
      await refetch;
      await screen.findByText(/No mirrored files yet/);
      checkCommands();
      expect(backup).toHaveFocus();
      expect(screen.queryByRole("button", { name: "Copy Path" })).toBeNull();
      if (desktopBridge) {
        expect(initial[0]).toBeDisabled();
        expect(initial[1]).toBeDisabled();
      }
      vi.mocked(client.downloadArchive).mockRejectedValueOnce(
        new Error("offline"),
      );
      fireEvent.click(
        actions.getByRole("button", { name: "Download Mirror (.zip)" }),
      );
      await screen.findByText("offline");
      expect(client.downloadArchive).toHaveBeenCalledExactlyOnceWith(
        "ten_demo",
      );
      expect(client.syncNow).not.toHaveBeenCalled();
      expect(client.createSnapshot).not.toHaveBeenCalled();
    },
  );

  it("keeps the ZIP fallback and retries a failed mirror load without exposing a path", async () => {
    const client = makeFakeClient();
    vi.mocked(client.getTree).mockRejectedValueOnce(new Error("offline"));
    renderPage({ client, desktopBridge: makeDesktopBridge() });
    const zip = screen.getByRole("button", { name: "Download Mirror (.zip)" });
    const folder = screen.getByRole("button", { name: "Open Local Folder" });
    await screen.findByRole("alert");
    expect(folder).toBeDisabled();
    expect(zip).toBeEnabled();
    expect(screen.queryByText(/No mirrored files yet/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(folder).toBeEnabled());
    expect(screen.getByRole("button", { name: "Download Mirror (.zip)" })).toBe(
      zip,
    );
    expect(client.getTree).toHaveBeenCalledTimes(2);
  });

  it("keeps the title readable when desktop header actions are present (#1843)", async () => {
    const desktopBridge = makeDesktopBridge();
    renderPage({ desktopBridge });

    await screen.findByRole("button", { name: "Open Local Folder" });
    const header = screen.getByTestId("vault-recovery-header");
    const headerTitle = screen.getByTestId("vault-recovery-header-title");
    const headerActions = screen.getByTestId("vault-recovery-header-actions");

    expect(header).toHaveClass("flex-col");
    expect(headerTitle).toHaveClass("w-full");
    expect(headerActions).toHaveClass("w-full");
    expect(within(headerActions).getAllByRole("button")).toHaveLength(5);
  });

  it("lays out mirror policy fields and Save Policy as independent items at card breakpoints", async () => {
    renderPage({ isExpertOverride: true });
    const save = await screen.findByRole("button", { name: "Save Policy" });
    const form = save.closest("form")!;
    expect(form.parentElement).toHaveClass("@container");
    expect(form).toHaveClass(
      "grid",
      "grid-cols-1",
      "@sm:grid-cols-2",
      "@xl:grid-cols-3",
      "@4xl:grid-cols-[max-content_repeat(4,minmax(0,1fr))_auto]",
    );
    const fields = within(form).getAllByRole("spinbutton");
    const sync = within(form).getByRole("checkbox", {
      name: "Auto-sync mirror on changes",
    });
    expect(sync).toBeChecked();
    expect([...form.children]).toEqual([
      ...[sync, ...fields].map((field) => field.closest("label")),
      save,
    ]);
    expect(save).toHaveAttribute("type", "submit");
    expect(save).toBeEnabled();
    expect(save.tabIndex).toBe(0);
    save.focus();
    expect(save).toHaveFocus();
  });

  it("validates mirror policy units and saves the edited limits once in bytes", async () => {
    const { client } = renderPage({ isExpertOverride: true });
    const save = await screen.findByRole("button", { name: "Save Policy" });
    for (const [name, initial, min, max, edited] of [
      ["Coalesce debounce (ms)", 1500, 250, 15000, 750],
      ["Keep snapshots (days)", 30, 7, 365, 45],
      ["Max snapshots", 200, 20, 2000, 300],
      ["Storage cap (MiB)", 100, 10, 1024, 128],
    ] as const) {
      const field = screen.getByRole("spinbutton", { name });
      expect(field).toHaveValue(initial);
      for (const value of [min - 1, max + 1]) {
        fireEvent.change(field, { target: { value } });
        expect(field).toBeInvalid();
        fireEvent.click(save);
      }
      for (const value of [min, max, edited]) {
        fireEvent.change(field, { target: { value } });
        expect(field).toBeValid();
      }
    }
    expect(client.updateSettings).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole("checkbox", { name: "Auto-sync mirror on changes" }),
    );
    fireEvent.click(save);
    await screen.findByText("Mirror and Time Machine policy updated.");
    expect(client.updateSettings).toHaveBeenCalledExactlyOnceWith("ten_demo", {
      auto_sync: false,
      debounce_ms: 750,
      retention_days: 45,
      max_snapshots: 300,
      max_total_bytes: 128 * 1024 * 1024,
    });
  });

  it("shows Web-only ZIP download fallback when desktop bridge is absent", async () => {
    const client = makeFakeClient({
      is_local_installation: false,
      local_mirror_path: undefined,
      local_recovery_path: undefined,
    });
    renderPage({ client, isExpertOverride: false });

    await screen.findByRole("button", { name: "Download Mirror (.zip)" });
    expect(
      screen.queryByRole("button", { name: "Open in Obsidian" }),
    ).not.toBeInTheDocument();
    // Simple Mode hides Expert retention policy form.
    expect(
      screen.queryByText("Sync & Retention Policy"),
    ).not.toBeInTheDocument();
  });

  it("keeps the expert detail ID in sync with the selected card and labels its full digest separately", async () => {
    const client = makeFakeClient();
    const page = await client.listSnapshots("ten_demo");
    const snapshots = [
      {
        id: "snap_a255ca50b19f9876543210",
        composite_sha256: "ef99775d481a".padEnd(64, "0"),
      },
      {
        id: "snap_f9b7828119ca0123456789",
        composite_sha256: "c28fcb8daa9f".padEnd(64, "1"),
      },
    ];
    client.listSnapshots = vi.fn(async () => ({
      ...page,
      items: snapshots.map((entry) => ({ ...page.items[0]!, ...entry })),
      total_count: snapshots.length,
    }));
    renderPage({
      client,
      initialEntry: "/t/ten_demo/settings/recovery?tab=snapshots",
      isExpertOverride: true,
    });

    for (const [index, snapshot] of snapshots.entries()) {
      const idLabel = "ID: " + snapshot.id.slice(5, 17);
      const card = await screen.findByRole("button", {
        name: new RegExp(idLabel),
      });
      expect(within(card).getByText(idLabel)).toHaveAttribute(
        "title",
        snapshot.id,
      );
      if (index > 0) fireEvent.click(card);
      const digest = await screen.findByText(
        "SHA-256: " + snapshot.composite_sha256.slice(0, 12),
      );
      expect(digest).toHaveAttribute("title", snapshot.composite_sha256);
      expect(within(digest.parentElement!).getByText(idLabel)).toHaveAttribute(
        "title",
        snapshot.id,
      );
      expect(screen.getAllByText(/^SHA-256:/)).toHaveLength(1);
    }
  });

  it("keeps technical snapshot identifiers out of Simple Mode", async () => {
    renderPage({
      initialEntry: "/t/ten_demo/settings/recovery?tab=snapshots",
      isExpertOverride: false,
    });
    await screen.findByText("1 file differs from current state");
    expect(screen.queryByTitle("snap_v1")).toBeNull();
    expect(screen.queryByText(/^(ID|SHA-256):/)).toBeNull();
  });

  it("distinguishes an empty trigger filter and returns to all snapshots in one click", async () => {
    const client = makeFakeClient();
    const list = client.listSnapshots;
    client.listSnapshots = vi.fn<VaultMirrorClient["listSnapshots"]>(
      async (tenantId, options) =>
        options?.trigger
          ? { items: [], has_more: false, total_count: 0, total_bytes: 0 }
          : list(tenantId, options),
    );
    renderPage({
      client,
      initialEntry: "/t/ten_demo/settings/recovery?tab=snapshots",
      isExpertOverride: true,
    });
    const trigger = await screen.findByRole("combobox", {
      name: "All triggers",
    });
    const card = { name: /Before editing Release Writer/ };
    expect(await screen.findByRole("button", card)).toBeVisible();
    fireEvent.click(trigger);
    fireEvent.click(
      await screen.findByRole("option", { name: "Manual Backup" }),
    );
    expect(
      await screen.findByText("No snapshots match this trigger."),
    ).toBeVisible();
    expect(screen.queryByText(/No snapshots yet/)).toBeNull();
    expect(screen.queryByRole("button", card)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(trigger).toHaveTextContent("All triggers");
    expect(await screen.findByRole("button", card)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();
  });

  it("restores a Time Machine snapshot and surfaces one-click Undo Rollback", async () => {
    const { client } = renderPage({
      initialEntry: "/t/ten_demo/settings/recovery?tab=snapshots",
      isExpertOverride: true,
    });

    const matches = await screen.findAllByText("Before editing Release Writer");
    expect(matches.length).toBeGreaterThan(0);
    await screen.findByText("1 file differs from current state");

    fireEvent.click(
      screen.getByRole("button", { name: "Restore This Snapshot" }),
    );
    await screen.findByText("Restore workspace to this snapshot?");
    fireEvent.click(screen.getByRole("button", { name: "Restore Now" }));

    await waitFor(() =>
      expect(client.restoreSnapshot).toHaveBeenCalledWith(
        "ten_demo",
        "snap_v1",
        undefined,
      ),
    );

    // One-click Undo Rollback banner appears with safety_snapshot_id!
    const undoBtn = await screen.findByRole("button", {
      name: "Undo This Rollback",
    });
    fireEvent.click(undoBtn);

    await waitFor(() =>
      expect(client.restoreSnapshot).toHaveBeenCalledWith(
        "ten_demo",
        "snap_safety_pre_rollback",
        undefined,
      ),
    );
  });

  it("groups agent files with relative subpaths, hides advanced files in Simple mode, and renders orphaned edits", async () => {
    const client = makeFakeClient();
    const baseTree = await client.getTree("ten_demo");
    client.getTree = vi.fn(async () => ({
      ...baseTree,
      entries: [
        ...baseTree.entries,
        {
          agent_actor_id: "act_writer",
          agent_name: "Release Writer",
          apply_back_blocked: false,
          asset_kind: "agent_mcps" as const,
          editable: false,
          redaction_count: 0,
          relative_path: "agents/release-writer--123456/mcps.yaml",
          size_bytes: 120,
          sync_status: "synced" as const,
          updated_at: "2026-12-13T10:00:00Z",
        },
        {
          agent_actor_id: "act_deleted",
          agent_name: "Deleted Helper",
          apply_back_blocked: true,
          asset_kind: "agent_soul" as const,
          editable: false,
          readonly_reason: "authority_removed",
          redaction_count: 0,
          relative_path: "agents/deleted-helper--999999/SOUL.md",
          size_bytes: 90,
          sync_status: "orphaned_local_edit" as const,
          updated_at: "2026-12-13T10:00:00Z",
        },
      ],
    }));
    const origGetFile = client.getFile;
    client.getFile = vi.fn(async (tenantId, relPath) => {
      if (relPath === "agents/deleted-helper--999999/SOUL.md") {
        return {
          added_lines: 0,
          authority_content: "",
          diff_hunks: [],
          disk_content: "# Preserved local notes for deleted helper",
          entry: {
            agent_actor_id: "act_deleted",
            agent_name: "Deleted Helper",
            apply_back_blocked: true,
            asset_kind: "agent_soul" as const,
            editable: false,
            readonly_reason: "authority_removed",
            redaction_count: 0,
            relative_path: relPath,
            size_bytes: 90,
            sync_status: "orphaned_local_edit" as const,
            updated_at: "2026-12-13T10:00:00Z",
          },
          redactions: [],
          removed_lines: 0,
        };
      }
      return origGetFile(tenantId, relPath);
    });

    renderPage({ client, isExpertOverride: false });

    // Agent group heading appears, and Simple mode hides mcps.yaml until expanded.
    await screen.findByText("Release Writer");
    expect(screen.queryByText("mcps.yaml")).not.toBeInTheDocument();
    const showAdvanced = await screen.findByRole("button", {
      name: /Show 1 advanced config file/i,
    });
    fireEvent.click(showAdvanced);
    await screen.findByText("mcps.yaml");

    // Clicking the orphaned file opens the orphaned review bar + disk content + discard button.
    const orphanedBtn = screen.getByRole("button", {
      name: "Instructions (SOUL.md) · Deleted Helper",
    });
    fireEvent.click(orphanedBtn);
    await screen.findByText("Orphaned local edit preserved on disk");
    await screen.findByText("# Preserved local notes for deleted helper");
    fireEvent.click(
      screen.getByRole("button", { name: "Discard Leftover File" }),
    );
    await waitFor(() =>
      expect(client.discardEdits).toHaveBeenCalledWith("ten_demo", {
        paths: ["agents/deleted-helper--999999/SOUL.md"],
      }),
    );
  });

  it("paginates snapshots with Load more and localizes empty-note auto snapshot titles", async () => {
    const client = makeFakeClient();
    client.listSnapshots = vi.fn(async (_tenantId, opts) => {
      if (opts?.cursor === "cursor_page_2") {
        return {
          has_more: false,
          items: [
            {
              asset_count: 1,
              assets_summary: ["profile/RULES.md"],
              composite_sha256: "ccc333",
              created_at: "2026-12-12T08:00:00Z",
              id: "snap_page2",
              note: "",
              pinned: false,
              redaction_count: 0,
              restored_from_snapshot_id: "snap_v1",
              scope: "workspace" as const,
              total_bytes: 512,
              trigger: "pre_rollback" as const,
            },
          ],
          total_bytes: 1536,
          total_count: 2,
        };
      }
      return {
        has_more: true,
        items: [
          {
            asset_count: 2,
            assets_summary: ["agents/release-writer--123456/SOUL.md"],
            composite_sha256: "aaa111",
            created_at: "2026-12-13T10:00:00Z",
            id: "snap_v1",
            note: "",
            pinned: false,
            redaction_count: 0,
            scope: "asset" as const,
            target_agent_actor_id: "act_writer",
            target_agent_name: "Release Writer",
            total_bytes: 1024,
            trigger: "pre_soul_edit" as const,
          },
        ],
        next_cursor: "cursor_page_2",
        total_bytes: 1536,
        total_count: 2,
      };
    });

    renderPage({
      client,
      initialEntry: "/t/ten_demo/settings/recovery?tab=snapshots",
      isExpertOverride: true,
    });

    const autoTitles = await screen.findAllByText(
      "Before SOUL Edit · Release Writer",
    );
    expect(autoTitles.length).toBeGreaterThan(0);

    const loadMoreBtn = await screen.findByRole("button", {
      name: "Load more snapshots",
    });
    fireEvent.click(loadMoreBtn);

    await screen.findByText("Safety snapshot before restoring snap_v1");
    await screen.findByText("1 asset");
  });

  it("renders inline alert and Retry action when mirrored file fetch fails (#1196)", async () => {
    const client = makeFakeClient();
    const okGetFile = client.getFile;
    let calls = 0;
    client.getFile = vi.fn(async (tenantId, relativePath) => {
      calls += 1;
      if (calls === 1) {
        throw new Error("Mirror file HTTP 500");
      }
      return okGetFile(tenantId, relativePath);
    });

    renderPage({ client, isExpertOverride: true });

    const alert = await screen.findByTestId("vault-mirror-file-error");
    expect(alert).toHaveAttribute("role", "alert");
    expect(alert.textContent).toContain("Could not load mirrored file.");
    expect(alert.textContent).toContain("Mirror file HTTP 500");

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("External edits detected on disk");
    expect(client.getFile).toHaveBeenCalledTimes(2);
  });

  it("renders inline alert and Retry action when snapshot diff fetch fails (#1196)", async () => {
    const client = makeFakeClient();
    const okDiff = client.diffSnapshot;
    let calls = 0;
    client.diffSnapshot = vi.fn(async (tenantId, snapshotId) => {
      calls += 1;
      if (calls === 1) {
        throw new Error("Snapshot diff HTTP 500");
      }
      return okDiff(tenantId, snapshotId);
    });

    renderPage({
      client,
      initialEntry: "/t/ten_demo/settings/recovery?tab=snapshots",
      isExpertOverride: true,
    });

    const alert = await screen.findByTestId("recovery-diff-error");
    expect(alert).toHaveAttribute("role", "alert");
    expect(alert.textContent).toContain("Could not load snapshot diff.");
    expect(alert.textContent).toContain("Snapshot diff HTTP 500");

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByText("1 file differs from current state");
    expect(client.diffSnapshot).toHaveBeenCalledTimes(2);
  });

  it("handles Go null items/composite_sha256/written_files, unknown triggers, and wraps header actions without shrink-0 (#1327)", async () => {
    const client = makeFakeClient();
    client.listSnapshots = vi.fn(
      async () =>
        ({
          items: null,
          has_more: false,
          total_count: 0,
          total_bytes: 0,
        }) as unknown as RecoverySnapshotListResponse,
    );
    client.syncNow = vi.fn(
      async () =>
        ({
          status: makeStatus(),
          written_files: null,
          unchanged_files: 2,
          removed_files: null,
          preserved_external_edits: null,
          redactions: null,
        }) as unknown as Awaited<ReturnType<VaultMirrorClient["syncNow"]>>,
    );

    const view = renderPage({
      client,
      initialEntry: "/t/ten_demo/settings/recovery?tab=snapshots",
      isExpertOverride: true,
    });

    await screen.findByText(/No snapshots yet/i);
    expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();
    const headerActions = screen.getByTestId("vault-recovery-header-actions");
    expect(headerActions).not.toHaveClass("shrink-0");
    expect(headerActions).toHaveClass("flex-wrap", "min-w-0", "max-w-full");

    // Sync Now survives written_files: null without throwing raw JS errors.
    fireEvent.click(screen.getByRole("button", { name: "Sync Now" }));
    await screen.findByText("Mirror synced: 0 updated, 2 unchanged.");

    view.unmount();

    // Expert mode survives composite_sha256: null and unknown forward trigger enum.
    const expertClient = makeFakeClient();
    expertClient.listSnapshots = vi.fn(
      async () =>
        ({
          items: [
            null,
            {
              id: "snap_unknown_trigger",
              created_at: "2026-12-13T09:30:00Z",
              trigger: "pre_automation_edit",
              scope: "workspace",
              note: "",
              pinned: false,
              composite_sha256: null,
              asset_count: 1,
              total_bytes: 512,
              assets_summary: [],
              redaction_count: 0,
            },
          ],
          has_more: false,
          total_count: 1,
          total_bytes: 512,
        }) as unknown as RecoverySnapshotListResponse,
    );
    expertClient.restoreSnapshot = vi.fn(
      async () =>
        ({
          safety_snapshot_id: "snap_safety_1",
          restored_from_snapshot_id: "snap_unknown_trigger",
          applied_paths: null,
          skipped_items: null,
          mirror_synced_at: "2026-12-13T10:05:00Z",
          status: makeStatus(),
        }) as unknown as RecoverySnapshotRestoreResponse,
    );

    renderPage({
      client: expertClient,
      initialEntry: "/t/ten_demo/settings/recovery?tab=snapshots",
      isExpertOverride: true,
    });

    const triggerLabels = await screen.findAllByText("pre automation edit");
    expect(triggerLabels.length).toBeGreaterThanOrEqual(2);
    expect(screen.getAllByTitle("snap_unknown_trigger")).toHaveLength(2);
    expect(screen.queryByText(/^SHA-256:/)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("blocks duplicate Sync, Backup, Pin, Delete, and Restore mutations on rapid double-clicks (#1327)", async () => {
    const client = makeFakeClient();
    let releaseSync!: () => void;
    let releaseCreate!: () => void;
    let releasePin!: () => void;
    let releaseDelete!: () => void;
    let releaseRestore!: () => void;

    const baseSync = client.syncNow;
    client.syncNow = vi.fn<VaultMirrorClient["syncNow"]>(
      (tenantId) =>
        new Promise((resolve) => {
          releaseSync = () => void baseSync(tenantId).then(resolve);
        }),
    );
    const baseCreate = client.createSnapshot;
    client.createSnapshot = vi.fn<VaultMirrorClient["createSnapshot"]>(
      (tenantId, req) =>
        new Promise((resolve) => {
          releaseCreate = () => void baseCreate(tenantId, req).then(resolve);
        }),
    );
    const baseUpdate = client.updateSnapshot;
    client.updateSnapshot = vi.fn<VaultMirrorClient["updateSnapshot"]>(
      (tenantId, snapId, patch) =>
        new Promise((resolve) => {
          releasePin = () =>
            void baseUpdate(tenantId, snapId, patch).then(resolve);
        }),
    );
    const baseDelete = client.deleteSnapshot;
    client.deleteSnapshot = vi.fn<VaultMirrorClient["deleteSnapshot"]>(
      (tenantId, snapId) =>
        new Promise((resolve) => {
          releaseDelete = () => void baseDelete(tenantId, snapId).then(resolve);
        }),
    );
    const baseRestore = client.restoreSnapshot;
    client.restoreSnapshot = vi.fn<VaultMirrorClient["restoreSnapshot"]>(
      (tenantId, snapId, req) =>
        new Promise((resolve) => {
          releaseRestore = () =>
            void baseRestore(tenantId, snapId, req).then(resolve);
        }),
    );

    renderPage({
      client,
      initialEntry: "/t/ten_demo/settings/recovery?tab=snapshots",
      isExpertOverride: true,
    });

    await screen.findAllByText("Before editing Release Writer");

    // 1. Sync Now double-click
    const syncBtn = screen.getByRole("button", { name: "Sync Now" });
    fireEvent.click(syncBtn);
    fireEvent.click(syncBtn);
    await waitFor(() => expect(client.syncNow).toHaveBeenCalledTimes(1));
    releaseSync();
    await screen.findByText(/Mirror synced:/);

    // 2. Save Backup Now double-submit
    fireEvent.click(screen.getByRole("button", { name: "Save Backup Now" }));
    const createForm = document.getElementById(
      "vault-recovery-create-backup-form",
    )!;
    fireEvent.submit(createForm);
    fireEvent.submit(createForm);
    await waitFor(() => expect(client.createSnapshot).toHaveBeenCalledTimes(1));
    releaseCreate();
    await screen.findByText("Manual backup saved.");

    // 3. Pin double-click
    const pinBtn = screen.getByRole("button", { name: "Pin snapshot" });
    fireEvent.click(pinBtn);
    fireEvent.click(pinBtn);
    await waitFor(() => expect(client.updateSnapshot).toHaveBeenCalledTimes(1));
    releasePin();

    // 4. Restore double-click (via dialog confirm)
    fireEvent.click(
      screen.getByRole("button", { name: "Restore This Snapshot" }),
    );
    const restoreConfirm = await screen.findByRole("button", {
      name: "Restore Now",
    });
    fireEvent.click(restoreConfirm);
    fireEvent.click(restoreConfirm);
    await waitFor(() =>
      expect(client.restoreSnapshot).toHaveBeenCalledTimes(1),
    );
    releaseRestore();
    await screen.findByRole("button", { name: "Undo This Rollback" });

    // 5. Delete double-click (via dialog confirm)
    fireEvent.click(screen.getByRole("button", { name: "Delete snapshot" }));
    const deleteConfirm = await screen.findByRole("button", {
      name: "Delete Snapshot",
    });
    fireEvent.click(deleteConfirm);
    fireEvent.click(deleteConfirm);
    await waitFor(() => expect(client.deleteSnapshot).toHaveBeenCalledTimes(1));
    releaseDelete();
    await screen.findByText("Snapshot deleted.");
  });

  it("distinguishes mirror filter empty state with Clear filter action and shortens long revision/snapshot IDs without orphan dots (#1565, #1388)", async () => {
    const longRevision =
      "personal_profile_revision_dd94f05b388e9bed2a1aacae0ef667c6";
    const longSnapId = "snap_36c89ffa8761badb1715a9cf4eaa0ff2";
    const client = makeFakeClient();
    const baseTree = client.getTree;
    client.getTree = vi.fn(async (tenantId, agentId) => {
      const tree = await baseTree(tenantId, agentId);
      return {
        ...tree,
        entries: tree.entries.map((entry) =>
          entry.relative_path === "profile/USER_PROFILE.md"
            ? { ...entry, base_revision: longRevision }
            : entry,
        ),
      };
    });
    const baseGetFile = client.getFile;
    client.getFile = vi.fn(async (tenantId, relativePath) => {
      const file = await baseGetFile(tenantId, relativePath);
      return {
        ...file,
        entry: {
          ...file.entry,
          base_revision: longRevision,
          authority_sha256: "4bc6db704f9f1234567890abcdef",
        },
      };
    });
    client.listSnapshots = vi.fn(async () => ({
      items: [
        {
          id: longSnapId,
          created_at: "2026-12-13T09:30:00Z",
          trigger: "pre_memory_edit" as const,
          scope: "asset" as const,
          target_agent_name: "LingerX CLI Agent",
          note: "",
          pinned: false,
          composite_sha256: "c6ab5cd89c9c000011112222",
          asset_count: 2,
          total_bytes: 1024,
          assets_summary: [],
          redaction_count: 0,
        },
      ],
      has_more: false,
      total_count: 1,
      total_bytes: 1024,
    }));

    const view = renderPage({
      client,
      initialEntry: "/t/ten_demo/settings/recovery?tab=mirror",
      isExpertOverride: true,
    });

    // #1388: long 58-char revision ID is shortened with full title tooltip & no literal leading middle dot
    const revEl = await screen.findByTestId("vault-mirror-detail-revision");
    expect(revEl).toHaveAttribute("title", longRevision);
    expect(revEl.textContent).not.toContain(longRevision);
    expect(revEl.textContent?.trim().startsWith("·")).toBe(false);
    const digestEl = screen.getByTestId("vault-mirror-detail-digest");
    expect(digestEl.textContent?.trim().startsWith("·")).toBe(false);

    // #1565: non-matching search shows dedicated filter empty state + Clear filter button
    const searchInput = screen.getByPlaceholderText("Filter files...");
    fireEvent.change(searchInput, { target: { value: "nonexistent_xyz" } });
    const filterEmpty = await screen.findByTestId("vault-mirror-filter-empty");
    expect(filterEmpty).toHaveTextContent(
      "No mirrored files match your filter.",
    );
    expect(screen.queryByText(/No mirrored files yet/i)).toBeNull();

    fireEvent.click(
      within(filterEmpty).getByRole("button", { name: "Clear filter" }),
    );
    expect(screen.queryByTestId("vault-mirror-filter-empty")).toBeNull();
    view.unmount();

    // #1388: Time Machine card omits duplicate trigger prefix and shortens 37-char snap_ ID
    renderPage({
      client,
      initialEntry: "/t/ten_demo/settings/recovery?tab=snapshots",
      isExpertOverride: true,
    });
    const card = await waitFor(() => {
      const el = document.querySelector(`[data-snapshot-card="${longSnapId}"]`);
      expect(el).toBeTruthy();
      return el as HTMLElement;
    });
    expect(within(card).getAllByText("Before Memory Edit")).toHaveLength(1);
    expect(within(card).getByText("LingerX CLI Agent")).toBeVisible();
    const shortIdEl = card.querySelector("[data-snapshot-short-id]")!;
    expect(shortIdEl).toHaveAttribute("title", longSnapId);
    expect(shortIdEl.textContent).toBe("ID: 36c89ffa8761");
  });
});
