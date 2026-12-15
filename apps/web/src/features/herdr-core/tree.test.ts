import { describe, expect, it } from "vitest";
import { sampleTerminal } from "./terminal-test-fixtures";
import type { HerdrCoreTerminal } from "./types";
import {
  buildHerdrAppAdoption,
  buildTerminalTree,
  filterTerminals,
  flattenTerminalTree,
  groupTerminalsBySpace,
  isMachineConnected,
  isMachineNeedsLogin,
  parseHerdrAppDoc,
  terminalStatusWord,
} from "./tree";

describe("herdr-core tree, filtering, and herdr-app doc sync helpers", () => {
  it("pins blocked trees at the top and preserves parent-child nesting safely", () => {
    const terminals: HerdrCoreTerminal[] = [
      sampleTerminal({
        address: "t1",
        name: "idle-shell",
        status: { status: "idle" },
        created_ms: 3000,
      }),
      sampleTerminal({
        address: "t2",
        name: "lead",
        status: { state: "working", msg: "Orchestrating", progress: 60 },
        created_ms: 2000,
      }),
      sampleTerminal({
        address: "t3",
        name: "helper",
        parent: "t2",
        status: { state: "blocked", msg: "Need permission" },
        created_ms: 2500,
      }),
    ];

    const tree = buildTerminalTree(terminals);
    const flat = flattenTerminalTree(tree);
    // Parent tree containing blocked child t3 pins ahead of idle t1.
    expect(flat.map((n) => [n.terminal.address, n.depth])).toEqual([
      ["t2", 0],
      ["t3", 1],
      ["t1", 0],
    ]);
    expect(tree[0]!.descendantCount).toBe(1);
    expect(terminalStatusWord(terminals[0]!)).toBe("idle");
    expect(terminalStatusWord(terminals[2]!)).toBe("blocked");
    expect(isMachineConnected({ name: "vps", state: "connected" })).toBe(true);
    expect(isMachineConnected({ name: "vps", state: "unreachable" })).toBe(
      false,
    );
    expect(isMachineNeedsLogin({ name: "vps", state: "needs_login" })).toBe(
      true,
    );
    expect(isMachineConnected({ name: "vps", online: true })).toBe(true);
    expect(isMachineConnected({ name: "vps", online: false })).toBe(false);
    expect(isMachineNeedsLogin({ name: "vps", status: "needs_login" })).toBe(
      true,
    );
  });

  it("filters by machine, Room, Work Item, and groups/adopts terminals into herdr-app Spaces", () => {
    const terminals: HerdrCoreTerminal[] = [
      sampleTerminal({
        address: "t1",
        name: "reviewer",
        labels: {
          "linger.room": "room-alpha",
          "linger.work_item": "wi-42",
          "herdr.space": "sp-core",
        },
      }),
      sampleTerminal({
        address: "vps/t2",
        name: "remote-build",
        labels: { "linger.room": "room-beta" },
      }),
    ];

    expect(
      filterTerminals(terminals, {
        machine: "vps",
        roomOnly: false,
        workItemId: "",
        status: "all",
        search: "",
        showFinished: false,
      }).map((t) => t.address),
    ).toEqual(["vps/t2"]);

    expect(
      filterTerminals(terminals, {
        machine: "all",
        roomId: "room-alpha",
        roomOnly: true,
        workItemId: "wi-42",
        status: "all",
        search: "",
        showFinished: false,
      }).map((t) => t.address),
    ).toEqual(["t1"]);

    const parsed = parseHerdrAppDoc({
      spaces: [{ id: "sp-core", name: "Core Work", tabs: [] }],
    });
    const groups = groupTerminalsBySpace(terminals, parsed);
    expect(groups).toHaveLength(2);
    expect(groups[0]!.spaceName).toBe("Core Work");
    expect(groups[1]!.spaceName).toBeNull();

    const adopted = buildHerdrAppAdoption({
      doc: parsed,
      terminal: terminals[1]!,
      spaceName: "Core Work",
    });
    expect(adopted.labels["herdr.space"]).toBe("sp-core");
    expect(adopted.labels["herdr.tab"]).toBe("tab-vps-t2");
    const updatedSpaces = adopted.nextDocValue.spaces as {
      readonly id: string;
      readonly tabs: readonly { readonly terminal?: string }[];
    }[];
    expect(updatedSpaces[0]!.tabs).toEqual(
      expect.arrayContaining([expect.objectContaining({ terminal: "vps/t2" })]),
    );
  });
});
