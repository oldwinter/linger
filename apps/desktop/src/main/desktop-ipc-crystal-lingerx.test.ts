// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CHECKLIST_SPECS,
  materialTag,
} from "@linger/service-kit/crystal-lingerx";
import { crystalDirectory } from "@linger/service-kit/crystal-store";
import {
  CRYSTAL_IPC,
  createCrystalPreloadApi,
  type CrystalReply,
} from "../shared/crystal-lingerx.js";
import type { LingerDesktopApi } from "../shared/api.js";
import { registerCrystalIpc } from "./desktop-ipc-crystal-lingerx.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});
function fixture(cold = false) {
  const root = mkdtempSync(path.join(tmpdir(), "host-crystal-"));
  roots.push(root);
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const host = {
    owned: true,
    signed: true,
    tenantId: "tenant",
    ownerActorId: "human",
    serverUrl: "http://localhost",
  };
  const home = path.join(root, "custom");
  registerCrystalIpc({
    handleMainFrame: (key, handler) => handlers.set(key, handler),
    config: () => host,
    home: () => root,
    localServer: {
      ...(cold ? { activeHome: async () => path.join(root, "installed") } : {}),
      home: " " + home + " ",
      ownsWindow: async () => host.owned,
    },
    signedInAs: async () => host.signed,
  });
  const invoke = async (channel: string, arg: unknown) =>
    (await handlers.get(channel)!(arg)) as CrystalReply;
  const client: NonNullable<LingerDesktopApi["crystal"]> =
    createCrystalPreloadApi(invoke);
  return { client, handlers, invoke, host, home, root };
}
describe("Crystal IPC", () => {
  it("resolves the recorded active home before a cold-start home hint", async () => {
    const { client, root, home } = fixture(true);
    await client.createSeed({ name: "Aurora" });
    const installed = crystalDirectory(
      path.join(root, "installed", "crystal"),
      { tenantId: "tenant", accountId: "human" },
    );
    expect(existsSync(path.join(installed, "crystals.json"))).toBe(true);
    expect(existsSync(path.join(home, "crystal"))).toBe(false);
    expect(existsSync(path.join(root, "crystal"))).toBe(false);
    await expect(client.createSeed({ name: "aURORA" })).rejects.toMatchObject({
      code: "duplicate_name",
      status: 409,
    });
  });
  it("validates every request and keeps privileged identity outside renderer input", async () => {
    const { client, invoke, handlers, host } = fixture();
    expect([...handlers.keys()].sort()).toEqual(
      Object.values(CRYSTAL_IPC).sort(),
    );
    expect(Object.keys(client).sort()).toEqual(Object.keys(CRYSTAL_IPC).sort());
    for (const key of Object.values(CRYSTAL_IPC)) {
      await expect(invoke(key, { tenantId: "elsewhere" })).rejects.toThrow();
      await expect(
        invoke(key, JSON.parse('{"fields":{"__proto__":{}}}')),
      ).rejects.toThrow("Invalid IPC payload");
    }
    await expect(
      invoke(CRYSTAL_IPC.createSeed, { name: "name", slot: 4 }),
    ).rejects.toThrow();
    await expect(
      invoke(CRYSTAL_IPC.putConfig, {
        nucleus: { count: 2, turns: 2, spread: 2, other: "bad" },
      }),
    ).rejects.toThrow();
    host.owned = false;
    await expect(client.overview()).rejects.toThrow("Not allowed");
    host.owned = true;
    host.signed = false;
    await expect(client.overview()).rejects.toThrow("Not allowed");
  });
  it("enforces the host's custom home, isolated scope, slot and confirmation gates through preload", async () => {
    const { client, host, root, home } = fixture();
    const c = await client.createSeed({ name: "Orion" });
    const id = c.id;
    expect(
      existsSync(
        path.join(
          crystalDirectory(path.join(home, "crystal"), {
            tenantId: "tenant",
            accountId: "human",
          }),
          "crystals.json",
        ),
      ),
    ).toBe(true);
    expect(existsSync(path.join(root, "crystal"))).toBe(false);
    host.tenantId = "other";
    expect((await client.overview()).crystals).toEqual([]);
    host.tenantId = "tenant";
    await client.createSeed({ name: "Atlas" });
    await client.createSeed({ name: "Ocean" });
    await expect(client.createSeed({ name: "South" })).rejects.toMatchObject({
      status: 409,
      code: "slots_full",
    });
    await expect(client.confirm({ id })).rejects.toMatchObject({
      status: 409,
      code: "not_ready",
    });
    await client.addMaterial({ id, note: "Documented" });
    const tag = materialTag((await client.get({ id })).materials[0]!);
    const suggested = await client.prefill({ id });
    expect(suggested.offline).toBe(true);
    expect(suggested.fields.time?.sources).toEqual([tag]);
    expect((await client.get({ id })).fields).toEqual({});
    await client.editChecklist({
      id,
      fields: Object.fromEntries(
        CHECKLIST_SPECS.entity.map((k) => [
          k,
          { value: "verified", sources: [tag] },
        ]),
      ),
    });
    expect((await client.validate({ id })).ready).toBe(true);
    expect(await client.confirm({ id })).toMatchObject({
      id,
      slot: null,
      stage: "formal",
    });
    expect((await client.createSeed({ name: "South" })).slot).toBe(1);
    expect((await client.search({ query: "" }))[0]?.id).toBe(id);
    await client.cancel({ id });
    expect(await client.search({ query: "Orion" })).toEqual([]);
  });
});
