import { createElement, StrictMode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import type {
  TeamHubLocalComputerPage,
  TeamHubRoomListItem,
  TeamHubTenantAgent,
  TeamHubTenantAgentAvailabilitySnapshot,
} from "@/features/teamhub/teamhub-types";

import {
  buildAgentComputerMap,
  buildComputerDirectoryIndex,
  deriveOwnerShortName,
  deriveShortComputerLabels,
  groupDirectRoomsByComputer,
  hasUnownedLocalPlacement,
  needsComputerDisambiguation,
  normalizeComputerHostName,
  OTHER_COMPUTER_GROUP_ID,
  shouldShowAgentHostTag,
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
  createdBy: { id: string; display_name: string } = {
    display_name: "Human",
    id: "actor-human",
  },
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
      display_name: createdBy.display_name,
      id: createdBy.id,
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

function makeAvailability(
  actorId: string,
  computerId: string,
  displayName: string,
  computerStatus: "online" | "offline" | "unknown" = "online",
  runtimeType: "claude" | "codex" | "antigravity" = "claude",
): TeamHubTenantAgentAvailabilitySnapshot {
  return {
    actor_id: actorId,
    availability: {
      active_task_count: 0,
      label: computerStatus === "online" ? "Online" : "Offline",
      status: computerStatus === "online" ? "online" : "offline",
    },
    local_runtime_status: {
      computer_id: computerId,
      computer_status: computerStatus,
      display_name: displayName,
      runtime_type: runtimeType,
      status: computerStatus === "online" ? "ready" : "error",
    },
  };
}

function makeDirectRoom(
  id: string,
  actorId: string,
  latestIso: string,
): TeamHubRoomListItem {
  return {
    created_at: latestIso,
    created_by: {
      display_name: "Human",
      id: "actor-human",
      kind: "human",
      tenant_id: "tenant-a",
    },
    description: "",
    direct_peer: {
      display_name: actorId,
      id: actorId,
      kind: "agent",
      tenant_id: "tenant-a",
    },
    direct_peer_active: true,
    id,
    kind: "direct",
    latest_message: {
      author: {
        display_name: actorId,
        id: actorId,
        kind: "agent",
        tenant_id: "tenant-a",
      },
      created_at: latestIso,
      id: `msg-${id}`,
      raw_message: "Hello",
      room_seq: 1,
    },
    latest_room_seq: 1,
    name: actorId,
    read_through_room_seq: 1,
    tenant_id: "tenant-a",
    unread_mention_count: 0,
    unread_message_count: 0,
    updated_at: latestIso,
  };
}

describe("agent-computer-identity", () => {
  it("strips structural host suffixes while preserving raw host names", () => {
    expect(normalizeComputerHostName("cdddeMac-Mini.local")).toBe(
      "cdddeMac-Mini",
    );
    expect(normalizeComputerHostName("studio.tail1234.ts.net")).toBe("studio");
    expect(normalizeComputerHostName("workstation.lan")).toBe("workstation");
    expect(normalizeComputerHostName("box.home.arpa")).toBe("box");
    expect(normalizeComputerHostName("192.168.1.42")).toBe("192.168.1.42");
  });

  it("derives concise teammate owner names", () => {
    expect(deriveOwnerShortName("Alice Wang")).toBe("Alice");
    expect(deriveOwnerShortName("\u9648\u51ac\u51ac")).toBe(
      "\u9648\u51ac\u51ac",
    );
    expect(deriveOwnerShortName("   ")).toBeUndefined();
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

  it("disables multi-computer UI and returns an empty map when only one owned Computer exists", () => {
    const directory = buildComputerDirectoryIndex(
      [makeComputer("c1", "cdddeMac-Mini.local")],
      "c1",
    );
    expect(directory.showMultiComputerUI).toBe(false);
    expect(directory.hasThisComputer).toBe(true);

    const map = buildAgentComputerMap([makeAgent("agent-1", "c1")], directory);
    expect(map.size).toBe(0);
    expect(shouldShowAgentHostTag(map.get("agent-1"), directory)).toBe(false);
    expect(needsComputerDisambiguation(["agent-1"], map, directory)).toBe(
      false,
    );
  });

  it("orders owned computers cleanly and assigns collision-free Town Nature tones", () => {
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
    expect(local.isRemoteTeammate).toBe(false);

    expect(mbp.tone).not.toBe("local");
    expect(mbp.isThisComputer).toBe(false);
    expect(mbp.isRemoteTeammate).toBe(false);

    expect(win.tone).not.toBe("local");
    expect(win.tone).not.toBe(mbp.tone);
    expect(win.online).toBe(false);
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

  it("bridges multiplayer teammates' computers from availability local_runtime_status and created_by", () => {
    const owned = [makeComputer("c-mine", "My-Mac-Mini.local", "online")];
    const agents = [
      makeAgent("agent-mine", "c-mine", "codex", {
        display_name: "Jenny",
        id: "actor-jenny",
      }),
      makeAgent("agent-alice", "c-alice", "claude", {
        display_name: "Alice Wang",
        id: "actor-alice",
      }),
      makeAgent("agent-bob", "c-bob", "antigravity", {
        display_name: "Bob Chen",
        id: "actor-bob",
      }),
    ];
    const availability = [
      makeAvailability(
        "agent-alice",
        "c-alice",
        "Alice-MacBook-Pro.local",
        "online",
        "claude",
      ),
      makeAvailability(
        "agent-bob",
        "c-bob",
        "GPU-Box.tail99.ts.net",
        "offline",
        "antigravity",
      ),
    ];

    expect(hasUnownedLocalPlacement(agents, owned)).toBe(true);

    const directory = buildComputerDirectoryIndex(owned, "c-mine", {
      agents,
      availability,
      currentActorId: "actor-jenny",
    });

    expect(directory.showMultiComputerUI).toBe(true);
    expect(directory.computers.map((c) => c.computerId)).toEqual([
      "c-mine",
      "c-alice",
      "c-bob",
    ]);

    const aliceComputer = directory.byId.get("c-alice")!;
    expect(aliceComputer.isRemoteTeammate).toBe(true);
    expect(aliceComputer.ownerLabel).toBe("Alice");
    expect(aliceComputer.ownerDisplayName).toBe("Alice Wang");
    expect(aliceComputer.shortLabel).toBe("MacBook-Pro");
    expect(aliceComputer.online).toBe(true);
    expect(aliceComputer.tone).not.toBe("local");

    const bobComputer = directory.byId.get("c-bob")!;
    expect(bobComputer.isRemoteTeammate).toBe(true);
    expect(bobComputer.ownerLabel).toBe("Bob");
    expect(bobComputer.shortLabel).toBe("GPU-Box");
    expect(bobComputer.online).toBe(false);

    const map = buildAgentComputerMap(agents, directory, availability);
    expect(map.get("agent-mine")?.computer.isThisComputer).toBe(true);
    expect(map.get("agent-alice")?.computer.isRemoteTeammate).toBe(true);
    expect(map.get("agent-bob")?.runtimeType).toBe("antigravity");
    expect(
      needsComputerDisambiguation(
        ["agent-mine", "agent-alice"],
        map,
        directory,
      ),
    ).toBe(true);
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

  it("groups Specialist Agent direct rooms in local -> remote online (by recency) -> offline -> Other order", () => {
    const directory = buildComputerDirectoryIndex(
      [
        makeComputer("c-local", "Mac-Mini", "online"),
        makeComputer("c-remote-a", "Studio-A", "online"),
        makeComputer("c-remote-b", "Studio-B", "online"),
        makeComputer("c-offline", "Win-GPU", "offline"),
      ],
      "c-local",
    );
    const map = buildAgentComputerMap(
      [
        makeAgent("a-local-1", "c-local"),
        makeAgent("a-local-2", "c-local"),
        makeAgent("a-remote-a", "c-remote-a"),
        makeAgent("a-remote-b", "c-remote-b"),
        makeAgent("a-offline", "c-offline"),
        makeAgent("a-cloud"),
      ],
      directory,
    );

    const rooms = [
      makeDirectRoom("r-remote-b", "a-remote-b", "2026-12-10T05:00:00Z"),
      makeDirectRoom("r-remote-a", "a-remote-a", "2026-12-10T03:00:00Z"),
      makeDirectRoom("r-offline", "a-offline", "2026-12-10T06:00:00Z"),
      makeDirectRoom("r-local-1", "a-local-1", "2026-12-10T02:00:00Z"),
      makeDirectRoom("r-cloud", "a-cloud", "2026-12-10T07:00:00Z"),
      makeDirectRoom("r-local-2", "a-local-2", "2026-12-10T01:00:00Z"),
    ];

    const groups = groupDirectRoomsByComputer({
      agentComputerByActorId: map,
      directory,
      rooms,
    });

    expect(groups?.map((group) => group.id)).toEqual([
      "c-local",
      "c-remote-b",
      "c-remote-a",
      "c-offline",
      OTHER_COMPUTER_GROUP_ID,
    ]);
    // Relative ordering within each group is preserved.
    expect(groups?.[0]?.rooms.map((room) => room.id)).toEqual([
      "r-local-1",
      "r-local-2",
    ]);
    expect(groups?.[4]?.computer).toBeUndefined();
    expect(groups?.[4]?.rooms.map((room) => room.id)).toEqual(["r-cloud"]);
  });

  it("returns null from groupDirectRoomsByComputer when single-computer workspace is flat", () => {
    const directory = buildComputerDirectoryIndex(
      [makeComputer("c1", "Mac-Mini")],
      "c1",
    );
    const map = buildAgentComputerMap([makeAgent("a1", "c1")], directory);
    expect(
      groupDirectRoomsByComputer({
        agentComputerByActorId: map,
        directory,
        rooms: [makeDirectRoom("r1", "a1", "2026-12-10T02:00:00Z")],
      }),
    ).toBeNull();
  });

  it("handles null, undefined, and non-string display_name and null computer entries cleanly under StrictMode", () => {
    expect(normalizeComputerHostName(null)).toBe("");
    expect(normalizeComputerHostName(undefined)).toBe("");
    expect(normalizeComputerHostName(123 as unknown as string)).toBe("");
    expect(deriveOwnerShortName(null)).toBeUndefined();
    expect(deriveOwnerShortName(123 as unknown as string)).toBeUndefined();

    const labels = deriveShortComputerLabels([
      {
        computer_id: "comp-mac-1",
        display_name: null,
        owner_label: null,
      },
      null,
      {
        computer_id: "comp-mac-2",
        display_name: 456 as unknown as string,
      },
      {
        computer_id: "" as unknown as string,
        display_name: "ignored",
      },
    ]);
    expect(labels.get("comp-mac-1")).toBe("comp-mac-1");
    expect(labels.get("comp-mac-2")).toBe("comp-mac-2");
    expect(labels.size).toBe(2);

    const malformedComputers = [
      {
        ...makeComputer("comp-mac-1", ""),
        display_name: null as unknown as string,
      },
      null as unknown as LocalComputer,
      {
        ...makeComputer("comp-linux-2", "Workstation.local"),
      },
    ];

    function DirectoryProbe() {
      const directory = buildComputerDirectoryIndex(malformedComputers);
      const item = directory.byId.get("comp-mac-1");
      return createElement(
        "div",
        { "data-testid": "computer-probe" },
        `${item?.displayName ?? ""}|${item?.shortLabel ?? ""}|${directory.computers.length}`,
      );
    }

    const html = renderToStaticMarkup(
      createElement(StrictMode, null, createElement(DirectoryProbe)),
    );
    expect(html).toContain("comp-mac-1|comp-mac-1|2");
    expect(
      hasUnownedLocalPlacement(
        [makeAgent("agent-1", "comp-mac-1")],
        malformedComputers,
      ),
    ).toBe(false);
  });
});
