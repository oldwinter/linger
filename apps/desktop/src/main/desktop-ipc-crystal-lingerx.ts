// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.

import path from "node:path";
import { z } from "zod";
import {
  CHECKLIST_SPECS,
  materialTag,
  metadataFields,
  type Checklist,
  type CrystalType,
  type Detail,
} from "@linger/service-kit/crystal-lingerx";
import {
  CrystalError,
  CrystalStore,
  CrystalObjects,
  type Scope,
} from "@linger/service-kit/crystal-store";
import { CRYSTAL_IPC, type CrystalReply } from "../shared/crystal-lingerx.js";
import { rejectForbiddenKeys } from "./desktop-ipc-sanitizers.js";

const none = z.object({}).strict();
const id = z.string().regex(/^cry_[0-9a-f-]{36}$/);
const byId = z.object({ id }).strict();
const slot = z.union([z.literal(1), z.literal(2), z.literal(3), z.null()]);
const tag = z.string().regex(/^(note|turn):[a-f0-9]{24}$/);
const pointer = z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/);
const gate = z
  .object({ count: z.number(), turns: z.number(), spread: z.number() })
  .strict();
const types = Object.keys(CHECKLIST_SPECS) as [CrystalType, ...CrystalType[]];
const field = z
  .object({
    value: z.string().max(800),
    sources: z.array(tag).max(100),
    conflict: z.boolean().optional(),
  })
  .strict();
const fields = z.record(z.string().max(32), field);
const settings = z
  .object({
    contour: gate,
    nucleus: gate,
    seedSlots: z.literal(3),
    dormantDays: z.number(),
    passiveEnabled: z.boolean(),
    semanticScanEnabled: z.boolean(),
  })
  .partial()
  .strict();

interface Host {
  handleMainFrame: (
    channel: string,
    handler: (...args: unknown[]) => unknown,
  ) => void;
  config: () => {
    tenantId?: string | undefined;
    ownerActorId?: string | undefined;
    serverUrl?: string | undefined;
  };
  home: () => string;
  localServer:
    | {
        home?: string | undefined;
        activeHome?: () => Promise<string>;
        ownsWindow: (url?: string) => Promise<boolean>;
      }
    | undefined;
  signedInAs: (tenantId: string, actorId: string) => Promise<boolean>;
  rootOverride?: () => string | undefined;
  endpoint?: () => Promise<{ baseUrl: string; token: string } | undefined>;
}
async function resolve(host: Host) {
  const { tenantId, ownerActorId, serverUrl } = host.config();
  if (
    !host.localServer ||
    !serverUrl ||
    !tenantId ||
    !ownerActorId ||
    !(await host.localServer.ownsWindow(serverUrl)) ||
    !(await host.signedInAs(tenantId, ownerActorId))
  )
    throw Error("Not allowed");
  const activeHome = (await host.localServer.activeHome?.())?.trim();
  const current = host.config();
  if (
    current.tenantId !== tenantId ||
    current.ownerActorId !== ownerActorId ||
    current.serverUrl !== serverUrl
  )
    throw Error("Not allowed");
  const scope = { accountId: ownerActorId, tenantId };
  const root = path.resolve(
    host.rootOverride?.()?.trim() ||
      path.join(
        activeHome || host.localServer.home?.trim() || host.home(),
        "crystal",
      ),
  );
  return { scope, store: new CrystalStore(root, scope) };
}
async function suggest(host: Host, scope: Scope, c: Detail) {
  const tags = new Set(c.materials.map(materialTag));
  let suggestions: Checklist = {};
  let offline = true;
  try {
    const endpoint = await host.endpoint?.();
    if (endpoint && new URL(endpoint.baseUrl).hostname === "127.0.0.1") {
      const reply = await fetch(
        new URL("/internal/v1/crystal/prefill", endpoint.baseUrl),
        {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(20000),
          headers: {
            authorization: "Bearer " + endpoint.token,
            "content-type": "application/json",
          },
          body: JSON.stringify({ ...scope, id: c.id }),
        },
      );
      if (reply.ok) {
        const data = z
          .object({ fields, offline: z.boolean() })
          .strict()
          .parse(await reply.json());
        suggestions = data.fields;
        offline = data.offline;
      }
    }
  } catch {
    /* Manual review remains available offline. */
  }
  const clean: Checklist = {};
  for (const key of CHECKLIST_SPECS[c.type]) {
    if (c.fields[key]?.value.trim()) continue;
    const f = suggestions[key];
    if (
      f?.value.trim() &&
      f.sources.length &&
      f.sources.every((s) => tags.has(s))
    )
      clean[key] = f;
  }
  return { fields: { ...metadataFields(c), ...clean }, offline };
}
export function registerCrystalIpc(host: Host) {
  function register<T>(
    key: keyof typeof CRYSTAL_IPC,
    schema: z.ZodType<T>,
    action: (o: CrystalObjects, r: T) => unknown,
  ) {
    host.handleMainFrame(
      CRYSTAL_IPC[key],
      async (...args): Promise<CrystalReply> => {
        if (args.length !== 1) throw Error("Invalid IPC payload");
        const input = schema.parse(rejectForbiddenKeys(args[0]));
        const { scope, store } = await resolve(host);
        try {
          const value = await store.locked(() =>
            action(new CrystalObjects(store), input),
          );
          if (key === "prefill")
            return {
              ok: true,
              value: await suggest(host, scope, value as Detail),
            };
          return { ok: true, value };
        } catch (error) {
          if (error instanceof CrystalError)
            return { ok: false, status: error.status, code: error.code };
          return { ok: false, status: 500, code: "unavailable" };
        }
      },
    );
  }
  register("overview", none, (o) => o.overview());
  register("get", byId, (o, r) => o.get(r.id));
  register("getConfig", none, (o) => o.store.config());
  register("putConfig", settings, (o, r) =>
    o.putConfig({ ...o.store.config(), ...r }),
  );
  register(
    "createBundle",
    z
      .object({ roomId: pointer, messageIds: z.array(pointer).min(1).max(100) })
      .strict(),
    (o, r) => o.createBundle(r.roomId, r.messageIds),
  );
  register(
    "createSeed",
    z
      .object({
        name: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .regex(/^[^\n\r[\]<>{}]+$/),
        slot: slot.optional(),
      })
      .strict(),
    (o, r) => o.createSeed(r.name, r.slot),
  );
  register("setSlot", byId.extend({ slot }), (o, r) => o.setSlot(r.id, r.slot));
  register("setDormant", byId.extend({ dormant: z.boolean() }), (o, r) =>
    o.setDormant(r.id, r.dormant),
  );
  register("setType", byId.extend({ type: z.enum(types) }), (o, r) =>
    o.setType(r.id, r.type),
  );
  register("editChecklist", byId.extend({ fields }), (o, r) =>
    o.editChecklist(r.id, r.fields as Checklist),
  );
  register(
    "addMaterial",
    z.union([
      byId.extend({ note: z.string().trim().min(1).max(800) }),
      byId.extend({ bundleId: z.string().regex(/^bun_[0-9a-f-]{36}$/) }),
    ]),
    (o, r) => o.addMaterial(r.id, r),
  );
  register("removeMaterial", byId.extend({ tag }), (o, r) =>
    o.removeMaterial(r.id, r.tag),
  );
  register("prefill", byId, (o, r) => o.get(r.id));
  register("validate", byId, (o, r) => o.validate(r.id));
  register("confirm", byId, (o, r) => o.confirmFormal(r.id));
  register("cancel", byId, (o, r) => o.cancelCrystallization(r.id));
  register(
    "search",
    z.object({ query: z.string().max(160) }).strict(),
    (o, r) => o.search(r.query),
  );
}
