import { describe, expect, it } from "vitest";

import type {
  TeamHubLocalComputerPage,
  TeamHubTenantAgent,
  TeamHubTenantAgentAvailabilitySnapshot,
} from "@/features/teamhub/teamhub-types";

import {
  buildAgentComputerMap,
  buildComputerDirectoryIndex,
  deriveShortComputerLabels,
  mergeComputersWithAgentAvailability,
  normalizeComputerHostName,
} from "./agent-computer-identity";

type LocalComputer = TeamHubLocalComputerPage["items"][number];

function makeComputer(
  id: string,
  displayName: string,
  status: "online" | "offline" = "online",
  platform: LocalComputer["platform"] = "darwin",
): LocalComputer {
  return {
    active_operations: 0,
    computer_id: id,
    display_name: displayName,
    last_seen_at: "2026-12-10T02:00:00Z",
    platform,
    runtimes: [],
    status,
    upgrade_required: false,
    workspace_grants: [],
  };
}

function makeAgent(
  actorId: string,
  computerId?: string,
  runtimeType: "claude" | "codex" | "antigravity" = "claude",
): TeamHubTenantAgent {
  return {
    actor: {
      created_at: "2026-12-10T00:00:00Z",
      display_name: actorId,
      handle: `@${actorId}`,
      id: actorId,
      kind: "agent",
      tenant_id: "tenant-a",
    },
    agent_management_id: `mgmt-${actorId}`,
    agent_type: "general",
    configuration_revision: 1,
    created_at: "2026-12-10T00:00:00Z",
    created_by: {
      display_name: "Human",
      id: "actor-human",
      kind: "human",
      tenant_id: "tenant-a",
    },
    description: "",
    instructions: "Help the user.",
    runtime: {
      model: "claude-sonnet-4-6",
      ...(computerId
        ? {
            placement: {
              computer_id: computerId,
              runtime_type: runtimeType,
              type: "local",
              workspace_grant_id: "grant-1",
            },
          }
        : {}),
    },
    skill_bindings: [],
    updated_at: "2026-12-10T00:00:00Z",
    visibility_scope: "sponsor",
  };
}

describe("agent-computer-identity", () => {
  it("strips structural host suffixes while preserving raw host names", () => {
    expect(normalizeComputerHostName("cdddeMac-Mini.local")).toBe(
      "cdddeMac-Mini",
    );
    expect(normalizeComputerHostName("studio.tail1234.ts.net")).toBe("studio");
    expect(normalizeComputerHostName("workstation.lan")).toBe("workstation");
    expect(normalizeComputerHostName("192.168.1.42")).toBe("192.168.1.42");
  });

  it("disambiguates shared prefixes at matching token boundaries without breaking dissimilar peers", () => {
    const macPair = deriveShortComputerLabels([
      makeComputer("c1", "cdddeMac-Mini.local"),
      makeComputer("c2", "cdddeMacBook-Pro.local"),
    ]);
    expect(macPair.get("c1")).toBe("Mac-Mini");
    expect(macPair.get("c2")).toBe("MacBook-Pro");

    const macBookPair = deriveShortComputerLabels([
      makeComputer("c1", "MacBook-Pro"),
      makeComputer("c2", "MacBook-Air"),
      makeComputer("c3", "Win-RTX4090"),
    ]);
    expect(macBookPair.get("c1")).toBe("Pro");
    expect(macBookPair.get("c2")).toBe("Air");
    expect(macBookPair.get("c3")).toBe("Win-RTX4090");

    const ownerPrefixed = deriveShortComputerLabels([
      makeComputer("c1", "oldwinter-mini"),
      makeComputer("c2", "oldwinter-mbp"),
    ]);
    expect(ownerPrefixed.get("c1")).toBe("mini");
    expect(ownerPrefixed.get("c2")).toBe("mbp");
  });

  it("disables multi-computer UI and returns an empty map when only one Computer exists", () => {
    const directory = buildComputerDirectoryIndex(
      [makeComputer("c1", "cdddeMac-Mini.local")],
      "c1",
    );
    expect(directory.showMultiComputerUI).toBe(false);
    expect(directory.hasThisComputer).toBe(true);

    const map = buildAgentComputerMap([makeAgent("agent-1", "c1")], directory);
    expect(map.size).toBe(0);
  });

  it("assigns distinct monograms and collision-free tones across multiple Computers", () => {
    const directory = buildComputerDirectoryIndex(
      [
        makeComputer("c-remote-2", "Win-RTX4090", "offline", "win32"),
        makeComputer("c-remote-1", "cdddeMacBook-Pro.local", "online"),
        makeComputer("c-local", "cdddeMac-Mini.local", "online"),
      ],
      "c-local",
    );

    expect(directory.showMultiComputerUI).toBe(true);
    expect(directory.hasThisComputer).toBe(true);
    // Ordered: this computer first, then online remotes, then offline remotes.
    expect(directory.computers.map((item) => item.computerId)).toEqual([
      "c-local",
      "c-remote-1",
      "c-remote-2",
    ]);

    const local = directory.byId.get("c-local")!;
    const mbp = directory.byId.get("c-remote-1")!;
    const win = directory.byId.get("c-remote-2")!;

    expect(local.tone).toBe("local");
    expect(local.isThisComputer).toBe(true);
    expect(local.monogram).toBe("M");

    expect(mbp.tone).not.toBe("local");
    expect(mbp.isThisComputer).toBe(false);
    expect(mbp.monogram).toBe("P");

    expect(win.tone).not.toBe("local");
    expect(win.tone).not.toBe(mbp.tone);
    expect(win.online).toBe(false);
    expect(win.monogram).toBe("W");
  });

  it("guarantees distinct remote palette tones for up to six Computers regardless of input order", () => {
    const computers = Array.from({ length: 6 }, (_, index) =>
      makeComputer(`computer-${index + 1}`, `Node-${index + 1}`),
    );
    const forward = buildComputerDirectoryIndex(computers);
    const reversed = buildComputerDirectoryIndex([...computers].reverse());

    expect(forward.hasThisComputer).toBe(false);
    expect(new Set(forward.computers.map((item) => item.tone)).size).toBe(6);
    for (const item of forward.computers) {
      expect(reversed.byId.get(item.computerId)?.tone).toBe(item.tone);
    }
  });

  it("maps Agents to their placed Computers and ignores unplaced or unknown placements", () => {
    const directory = buildComputerDirectoryIndex(
      [makeComputer("c1", "Mac-Mini"), makeComputer("c2", "MacBook-Pro")],
      "c1",
    );
    const map = buildAgentComputerMap(
      [
        makeAgent("agent-local", "c1", "codex"),
        makeAgent("agent-remote", "c2", "antigravity"),
        makeAgent("agent-unplaced"),
        makeAgent("agent-removed-computer", "c-gone"),
      ],
      directory,
    );

    expect(map.get("agent-local")?.computer.computerId).toBe("c1");
    expect(map.get("agent-local")?.runtimeType).toBe("codex");
    expect(map.get("agent-remote")?.computer.computerId).toBe("c2");
    expect(map.get("agent-remote")?.runtimeType).toBe("antigravity");
    expect(map.has("agent-unplaced")).toBe(false);
    expect(map.has("agent-removed-computer")).toBe(false);
  });

  it("merges owned Computers with remote teammates' Computers observed via agent availability", () => {
    const owned = [makeComputer("c-alice", "Alice-MacBook-Pro", "online")];
    const availability: TeamHubTenantAgentAvailabilitySnapshot[] = [
      {
        actor_id: "agent-alice",
        availability: {
          active_task_count: 0,
          label: "Online",
          status: "online",
        },
        local_runtime_status: {
          computer_id: "c-alice",
          computer_status: "online",
          display_name: "Alice-MacBook-Pro",
          runtime_type: "codex",
          status: "ready",
        },
      },
      {
        actor_id: "agent-bob",
        availability: {
          active_task_count: 0,
          label: "Online",
          status: "online",
        },
        local_runtime_status: {
          computer_id: "c-bob",
          computer_status: "online",
          display_name: "Bob-Linux-Rig",
          runtime_type: "claude",
          status: "ready",
        },
      },
    ];

    const merged = mergeComputersWithAgentAvailability(owned, availability);
    expect(merged.map((computer) => computer.computer_id)).toEqual([
      "c-alice",
      "c-bob",
    ]);

    const directory = buildComputerDirectoryIndex(merged, "c-alice");
    expect(directory.showMultiComputerUI).toBe(true);
    expect(directory.byId.get("c-alice")?.isThisComputer).toBe(true);
    expect(directory.byId.get("c-bob")?.isThisComputer).toBe(false);
    expect(directory.byId.get("c-bob")?.online).toBe(true);

    // Maps both directory-backed agents and availability-only remote agents.
    const map = buildAgentComputerMap(
      [makeAgent("agent-alice", "c-alice", "codex")],
      directory,
      availability,
    );
    expect(map.get("agent-alice")?.computer.isThisComputer).toBe(true);
    expect(map.get("agent-bob")?.computer.computerId).toBe("c-bob");
    expect(map.get("agent-bob")?.computer.isThisComputer).toBe(false);
    expect(map.get("agent-bob")?.runtimeType).toBe("claude");
  });
});
