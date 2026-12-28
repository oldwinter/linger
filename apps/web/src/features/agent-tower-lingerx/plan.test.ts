import { describe, it, expect } from "vitest";
import * as T from "three";
import { plan, homeId, type Input, type Signal } from "./plan";
import { framing, overview, Camera } from "./camera";
import { pathToLift } from "./crew-director";
import { adapt, normalizeAgentState, safeTitle } from "./tower-data-adapter";
import { uniform, outfits } from "./wardrobe";
import { localResource } from "./models";
import { rotationDelta } from "./pose";
import { m } from "./tower.messages";
import { towerShortcut } from "./shortcut.messages";
import messages from "../../i18n/locales/lingerx/agent-tower.zh-CN.json";
import { disposeTree } from "./geometry";

function office(count: number, signals: Signal[] = []): Input {
  return {
    home: "Studio",
    people: [{ name: "Nova", id: "n", outfit: "codex" }],
    signals,
    rooms: Array.from({ length: count }, (_, i) => ({
      id: "r" + i,
      title: "Room " + i,
      state: "idle",
      members: ["n"],
    })),
  };
}
describe("Room architecture and physical seats", () => {
  it.each([0, 1, 2, 3, 6, 13])(
    "tiles %i rooms with a reachable lift",
    (count) => {
      const building = plan(office(count), "auto");
      expect(building.suites).toHaveLength(Math.max(count, 1));
      expect(building.roof).toBe(2 + Math.max(1, Math.ceil(count / 2)));
      for (const room of building.suites) {
        expect(Math.abs(room.x) + room.width / 2).toBeLessThanOrEqual(
          building.width / 2,
        );
        const path = pathToLift(room.slots[0]!, building);
        expect(path.at(-1)?.x).toBeGreaterThan(building.width / 2);
      }
    },
  );
  it("uses the gallery only for an unassigned actor or outside run", () => {
    expect(plan(office(0), "auto").slots[0]).toMatchObject({
      label: "Nova",
      room: homeId,
    });
    expect(plan(office(1), "tower").slots.map((s) => s.label)).toEqual([
      "Nova",
    ]);
    expect(
      plan(office(1, [{ actor: "n", state: "working" }]), "loft").slots,
    ).toHaveLength(2);
  });
  it("anchors each decision, task, name and sibling link to its own room", () => {
    const input = office(3, [
      { actor: "n", room: "r1", state: "needs_you", decision: "approval" },
      { actor: "n", room: "r2", state: "error" },
      { actor: "n", room: "r0", state: "working", active: true },
    ]);
    const a = plan(input, "auto");
    expect(a.slots.map((s) => s.label)).toEqual(["Nova'3", "Nova'1", "Nova'2"]);
    expect(a.slots[1]?.decision).toBe("approval");
    expect(a.slots[1]?.siblings).toEqual([
      a.slots[1]?.key,
      a.slots[2]?.key,
      a.slots[0]?.key,
    ]);
    expect(a.slots.every((s) => s.outfit === "codex")).toBe(true);
    expect(
      plan(
        {
          ...input,
          rooms: input.rooms.reverse(),
          signals: input.signals.reverse(),
        },
        "auto",
      ),
    ).toEqual(a);
    expect(plan(office(3), "auto").structureSignature).toBe(
      a.structureSignature,
    );
  });
  it("separates concurrent tasks without multiplying the matching decision", () => {
    const a = plan(
      office(1, [
        { actor: "n", room: "r0", state: "working", task: "first" },
        { actor: "n", room: "r0", state: "working", task: "second" },
        {
          actor: "n",
          room: "r0",
          state: "needs_you",
          task: "second",
          decision: "ok",
        },
      ]),
      "tower",
    );
    expect(a.slots).toHaveLength(2);
    expect(a.slots.filter((s) => s.decision === "ok")).toHaveLength(1);
  });
  it.each([true, false])(
    "fits both frustum axes in portrait and landscape, perspective=%s",
    (perspective) => {
      for (const aspect of [390 / 844, 1500 / 970]) {
        const building = plan(office(6), "auto"),
          camera = new Camera();
        camera.perspective = perspective;
        camera.update(building, aspect, 0.1, true);
        expect(
          framing(building, overview, aspect, 0.25, 0.25, perspective).size,
        ).toBeGreaterThan(building.width / aspect);
        for (const x of [-building.width / 2, building.width / 2 + 2.35])
          for (const z of [-building.depth / 2, building.depth / 2])
            for (const y of [-5, 4.65 * (building.roof - 1) + 3.3]) {
              const p = new T.Vector3(x, y, z).project(camera.current);
              expect(Math.max(Math.abs(p.x), Math.abs(p.y))).toBeLessThan(1);
            }
      }
    },
  );
});
describe("Offline sculptures and local labels", () => {
  it("retargets orientation without importing a source translation", () => {
    const q = new T.Quaternion().setFromAxisAngle(new T.Vector3(0, 1, 0), 0.4);
    const target = new T.Quaternion().setFromAxisAngle(
      new T.Vector3(1, 0, 0),
      0.35,
    );
    expect(rotationDelta(target, q, q).angleTo(target)).toBeLessThan(0.000001);
  });
  it("only loads local assets, generated blobs and inline images", () => {
    const origin = "https://office.local";
    for (const path of [
      "https://other.local/assets/a",
      "//other.local/b",
      "/assets/../a",
      "/api/a",
      "file:///tmp/a",
    ])
      expect(() => localResource(path, origin)).toThrow();
    for (const path of [
      "blob:local",
      "data:image/png,abc",
      "/assets/thing.glb",
    ])
      expect(localResource(path, origin)).toContain(path);
  });
  it("differentiates each engine and the lead, with matching translations", () => {
    const looks = [
      "claude",
      "codex",
      "gemini",
      "antigravity",
      "opencode",
      "kimi",
      "cursor",
      "hermes",
      "dsh",
      "pi",
    ].map((k) => uniform("n", k, false));
    expect(new Set([...looks, uniform("n", "pi", true)]).size).toBe(11);
    expect(Object.keys(towerShortcut)).toEqual(
      Object.keys(messages.agentTowerShortcut),
    );
    expect(Object.keys(m).length).toBeGreaterThanOrEqual(88);
    expect(Object.keys(m).sort()).toEqual(
      Object.keys(messages.agentTower).sort(),
    );
    expect(Object.keys(outfits).every((k) => Object.hasOwn(m, k))).toBe(true);
  });
  it("preserves authored room names and only joins assignments once the roster resolves", () => {
    const source = {
      activity: {
        runningRoomIds: [],
        failedRooms: [],
        failedRoomIds: [],
        runningTasks: [
          {
            task_id: "t",
            assignee_agent_id: "mgmt",
            origin_room_id: "a",
            work_item_id: "work",
            status: "running",
          },
        ],
      },
      snapshot: {
        agents: [
          { actor_id: "n", display_name: "Nova", state: "error", room_id: "a" },
        ],
      },
      inbox: { decisions: [], waiting_work_items: [] },
      clothes: {},
      home: "Studio",
      fallback: "Assistant",
      simple: true,
      untitled: "Room",
      rooms: [
        { id: "a", name: "Weekend Project", kind: "room" },
        { id: "b", name: "\u9879\u76ee\u8ba1\u5212", kind: "room" },
      ],
    } as unknown as Parameters<typeof adapt>[0];
    const early = adapt(source);
    expect(early.people.map((p) => p.id)).toEqual(["n"]);
    expect(early.rooms.map((r) => r.title)).toEqual([
      "Weekend Project",
      "\u9879\u76ee\u8ba1\u5212",
    ]);
    expect(early.signals[0]).not.toHaveProperty("work");
    const agents = [
      { agent_management_id: "mgmt", actor: { id: "n", display_name: "Nova" } },
    ] as NonNullable<typeof source.agents>;
    expect(plan(adapt({ ...source, agents }), "auto").slots).toMatchObject([
      { id: "n", state: "error", work: "work" },
    ]);
  });
  it("suppresses role jargon only in Everyday titles", () => {
    for (const word of [
      "git_sync",
      "repo",
      "KV_cache",
      "PID",
      "gpu",
      "tok/s",
      "work_item",
      "telemetry",
      "WebGL2",
      "graphics context",
      "oMLX",
      "api",
      "CLI",
      "harness",
      "daemon",
      "compacting",
      "SSE",
      "fps",
      "\u4ed3\u5e93",
      "\u9879\u76ee",
    ]) {
      expect(safeTitle(word, "Assistant", true)).toBe("Assistant");
      expect(safeTitle(word, "Assistant", false)).toBe(word);
    }
    expect(safeTitle("Digital Art", "Room", true)).toBe("Digital Art");
  });
  it("disposes instancing, shared textures and each cloned skeleton exactly once", () => {
    const root = new T.Group(),
      map = new T.Texture(),
      geometry = new T.BoxGeometry(),
      material = new T.MeshStandardMaterial({ map });
    const trees = new T.InstancedMesh(geometry, material, 3);
    const skin = new T.SkinnedMesh(geometry, material);
    skin.bind(new T.Skeleton([]));
    skin.skeleton.computeBoneTexture();
    const disposed: string[] = [];
    for (const [id, item] of Object.entries({
      trees,
      map,
      geometry,
      material,
      bones: skin.skeleton.boneTexture!,
    })) {
      const events: T.EventDispatcher<{ dispose: object }> = item;
      events.addEventListener("dispose", () => disposed.push(id));
    }
    root.add(trees, skin);
    disposeTree(root);
    expect(disposed.sort()).toEqual([
      "bones",
      "geometry",
      "map",
      "material",
      "trees",
    ]);
  });
  it("normalizes unknown or null agent states to idle and sorts unknown states deterministically without NaN", () => {
    expect(normalizeAgentState("working")).toBe("working");
    expect(normalizeAgentState("paused_rate_limit")).toBe("idle");
    expect(normalizeAgentState(null)).toBe("idle");
    expect(normalizeAgentState(undefined)).toBe("idle");
    expect(normalizeAgentState(123)).toBe("idle");

    const adapted = adapt({
      activity: {
        runningRoomIds: [],
        failedRooms: [],
        failedRoomIds: [],
        runningTasks: [],
      },
      snapshot: {
        agents: [
          {
            actor_id: "actor-future-bot",
            display_name: "Future Bot",
            room_id: "room-unlisted-future",
            state: "paused_rate_limit",
          },
          {
            actor_id: "actor-null-bot",
            display_name: "Null Bot",
            room_id: "room-unlisted-future",
            state: null,
          },
        ],
      },
      inbox: { decisions: [], waiting_work_items: [] },
      clothes: {},
      home: "Studio",
      fallback: "Assistant",
      simple: true,
      untitled: "Room",
      rooms: [],
    } as unknown as Parameters<typeof adapt>[0]);

    expect(adapted.signals).toMatchObject([
      { actor: "actor-future-bot", state: "idle" },
      { actor: "actor-null-bot", state: "idle" },
    ]);

    const directInput = office(3, [
      {
        actor: "n",
        room: "r0",
        state: "paused_rate_limit" as Signal["state"],
      },
      { actor: "n", room: "r1", state: "working" },
      { actor: "n", room: "r2", state: null as unknown as Signal["state"] },
    ]);
    const forward = plan(directInput, "auto");
    const reversed = plan(
      {
        ...directInput,
        signals: [...directInput.signals].reverse(),
      },
      "auto",
    );
    expect(forward.slots.map((s) => [s.room, s.label])).toEqual(
      reversed.slots.map((s) => [s.room, s.label]),
    );
    expect(forward.slots.find((s) => s.room === "r1")?.label).toBe("Nova'1");
    expect(forward.suites.find((suite) => suite.id === "r0")?.state).toBe(
      "idle",
    );
  });
});
