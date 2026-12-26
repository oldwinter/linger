import * as fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { IPC } from "../shared/api.js";
import { registerStorageManagerIpcHandlers } from "./desktop-ipc-storage-manager.js";
import { StorageManagerBridge } from "./storage-manager.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("StorageManagerBridge Tier 2 history reclaim IPC routing", () => {
  it("routes history reclaim preview, policy update, and execute over existing storageManager IPC channels", async () => {
    const root = await makeTempDir("linger-sm-history-");
    const userDataDir = path.join(root, "userData");
    const homeDir = path.join(root, "home");
    const lingerHomeDir = path.join(homeDir, ".lingerx");
    await fs.mkdir(userDataDir, { recursive: true });
    await fs.mkdir(lingerHomeDir, { recursive: true });

    let previewUnavailable = false;
    let policyEnabled = false;
    let policyIdleDays = 14;
    const daemonCalls: Array<{
      method: string;
      endpoint: string;
      body?: unknown;
    }> = [];

    const requestDaemon = vi.fn(
      async (
        method: "GET" | "POST" | "PUT" | "DELETE",
        endpoint: string,
        body?: unknown,
      ) => {
        daemonCalls.push({ method, endpoint, body });
        if (endpoint.startsWith("/v1/storage/summary")) {
          return {
            status: 200,
            body: {
              scanned_at_ms: 1_700_000_000_000,
              categories: [],
              contexts: [],
              total_bytes: 0,
              reclaimable_bytes: 0,
              active_operations_count: 0,
            },
          };
        }
        if (endpoint.startsWith("/v1/storage/history-reclaim/preview")) {
          if (previewUnavailable) return { status: 503, body: {} };
          const match = /idle_days=(\d+)/.exec(endpoint);
          const days = match ? Number(match[1]) : policyIdleDays;
          return {
            status: 200,
            body: {
              scanned_at_ms: 1_700_000_000_000,
              idle_days: days,
              incomplete: false,
              policy: {
                enabled: policyEnabled,
                idle_days: policyIdleDays,
              },
              stale_caches: {
                reclaimable_bytes: 5_000_000,
                empty_dir_count: 2,
                clean_worktree_count: 1,
                cache_dir_count: 3,
                skipped_dirty_worktree_count: 1,
                skipped_active_count: 0,
                items: [],
              },
              archived_tasks: {
                total_bytes: 20_000_000,
                reclaimable_bytes: 15_000_000,
                eligible_count: 1,
                protected_count: 1,
                items: [
                  {
                    id: "tenants/t1/agents/a1/rooms/r1/tasks/workitem_old",
                    task_id: "workitem_old",
                    label: "Task old",
                    bytes: 15_000_000,
                    idle_days: 22,
                    updated_at_ms: 1_698_000_000_000,
                    locked_or_active: false,
                    has_dirty_worktree: false,
                    dirty_worktree_count: 0,
                    has_bound_link: true,
                    eligible: true,
                  },
                ],
              },
              context_views: {
                total_bytes: 10_000_000,
                reclaimable_bytes: 10_000_000,
                projection_cache_bytes: 10_000_000,
                migrated_legacy_bytes: 0,
                unmigrated_legacy_bytes: 0,
                eligible_count: 1,
                protected_count: 0,
                items: [],
              },
            },
          };
        }
        if (
          endpoint === "/v1/storage/history-reclaim/policy" &&
          method === "PUT"
        ) {
          const rec = (body ?? {}) as { enabled?: boolean; idle_days?: number };
          if (typeof rec.enabled === "boolean") policyEnabled = rec.enabled;
          if (typeof rec.idle_days === "number") policyIdleDays = rec.idle_days;
          return {
            status: 200,
            body: {
              enabled: policyEnabled,
              idle_days: policyIdleDays,
              updated_at_ms: 1_700_000_001_000,
            },
          };
        }
        if (
          endpoint === "/v1/storage/history-reclaim/execute" &&
          method === "POST"
        ) {
          return {
            status: 200,
            body: {
              mode: "trash",
              idle_days: 14,
              freed_bytes: 0,
              trashed_bytes: 15_000_000,
              quarantined_bytes: 0,
              cleaned_items: 0,
              trashed_items: 1,
              quarantined_items: 0,
              skipped_items: 0,
              skipped_active_items: 0,
              skipped_dirty_worktrees: 0,
              unlinked_symlinks: 1,
              pruned_link_rows: 1,
              incomplete: false,
              errors: [],
              results: [
                {
                  category: "task_workspaces_archived",
                  status: "succeeded",
                  mode: "trash",
                  freed_bytes: 0,
                  trashed_bytes: 15_000_000,
                  quarantined_bytes: 0,
                  cleaned_items: 0,
                  trashed_items: 1,
                  quarantined_items: 0,
                  skipped_items: 0,
                  skipped_active_items: 0,
                  skipped_dirty_worktrees: 0,
                  unlinked_symlinks: 1,
                  pruned_link_rows: 1,
                  errors: [],
                },
              ],
            },
          };
        }
        return { status: 404, body: {} };
      },
    );

    const bridge = new StorageManagerBridge({
      requestDaemon,
      userDataDir,
      homeDir,
      lingerHomeDir,
      openPath: vi.fn(async () => ""),
    });

    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    registerStorageManagerIpcHandlers(
      (channel, handler) => handlers.set(channel, handler),
      (v) => v,
      bridge,
    );

    const getSummary = handlers.get(IPC.storageManagerGetSummary)!;
    const cleanup = handlers.get(IPC.storageManagerCleanup)!;

    // 1. Initial getSummary includes historyReclaim preview (default policy OFF).
    const initial = (await getSummary({ historyReclaimIdleDays: 14 })) as {
      historyReclaim?: {
        policy: { enabled: boolean; idleDays: number };
        idleDays: number;
      };
    };
    expect(initial.historyReclaim?.policy.enabled).toBe(false);
    expect(initial.historyReclaim?.idleDays).toBe(14);

    previewUnavailable = true;
    const unavailable = (await getSummary({
      historyReclaimIdleDays: 7,
      historyReclaimOnly: true,
    })) as typeof initial;
    expect(unavailable.historyReclaim).toBeUndefined();
    previewUnavailable = false;

    // 2. Policy update via existing cleanup IPC channel.
    const policyRes = (await cleanup({
      historyReclaimPolicyUpdate: { enabled: true, idleDays: 7 },
    })) as { historyReclaimPolicy?: { enabled: boolean; idleDays: number } };
    expect(policyRes.historyReclaimPolicy).toEqual({
      enabled: true,
      idleDays: 7,
      updatedAtMs: 1_700_000_001_000,
    });

    // 3. Trash execute via existing cleanup IPC channel.
    const execRes = (await cleanup({
      historyReclaimExecute: {
        categories: ["task_workspaces_archived"],
        idleDays: 14,
        mode: "trash",
        selectedItemIds: ["tenants/t1/agents/a1/rooms/r1/tasks/workitem_old"],
      },
    })) as {
      historyReclaimResult?: {
        trashedItems: number;
        trashedBytes: number;
        unlinkedSymlinks: number;
      };
    };
    expect(execRes.historyReclaimResult?.trashedItems).toBe(1);
    expect(execRes.historyReclaimResult?.trashedBytes).toBe(15_000_000);
    expect(execRes.historyReclaimResult?.unlinkedSymlinks).toBe(1);

    // 4. Reject unknown/invalid historyReclaim fields strictly.
    expect(() =>
      cleanup({
        historyReclaimPolicyUpdate: { idleDays: 99 },
      }),
    ).toThrow();
    expect(() =>
      cleanup({
        historyReclaimExecute: {
          categories: ["invalid_cat"],
        },
      }),
    ).toThrow();
    expect(
      daemonCalls.some(
        (c) => c.endpoint === "/v1/storage/history-reclaim/execute",
      ),
    ).toBe(true);
  });
});
