// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.

import type { CrystalApi } from "@linger/service-kit/crystal-lingerx";
export const CRYSTAL_IPC = {
  overview: "crystal:overview",
  get: "crystal:get",
  getConfig: "crystal:getConfig",
  putConfig: "crystal:putConfig",
  createBundle: "crystal:createBundle",
  createSeed: "crystal:createSeed",
  setSlot: "crystal:setSlot",
  setDormant: "crystal:setDormant",
  setType: "crystal:setType",
  editChecklist: "crystal:editChecklist",
  addMaterial: "crystal:addMaterial",
  removeMaterial: "crystal:removeMaterial",
  prefill: "crystal:prefill",
  validate: "crystal:validate",
  confirm: "crystal:confirm",
  cancel: "crystal:cancel",
  search: "crystal:search",
} as const satisfies Record<keyof CrystalApi, string>;
export type CrystalReply =
  | { ok: true; value: unknown }
  | { ok: false; code: string; status: number };

export function createCrystalPreloadApi(
  invoke: (channel: string, arg: unknown) => Promise<CrystalReply>,
): CrystalApi {
  // Electron strips custom properties from thrown main-process errors.
  const call = async <T>(
    key: keyof CrystalApi,
    arg: unknown = {},
  ): Promise<T> => {
    const r = await invoke(CRYSTAL_IPC[key], arg);
    if (!r.ok)
      throw Object.assign(new Error(r.code), {
        code: r.code,
        status: r.status,
      });
    return r.value as T;
  };
  return {
    overview: () => call("overview"),
    get: (r) => call("get", r),
    getConfig: () => call("getConfig"),
    putConfig: (r) => call("putConfig", r),
    createBundle: (r) => call("createBundle", r),
    createSeed: (r) => call("createSeed", r),
    setSlot: (r) => call("setSlot", r),
    setDormant: (r) => call("setDormant", r),
    setType: (r) => call("setType", r),
    editChecklist: (r) => call("editChecklist", r),
    addMaterial: (r) => call("addMaterial", r),
    removeMaterial: (r) => call("removeMaterial", r),
    prefill: (r) => call("prefill", r),
    validate: (r) => call("validate", r),
    confirm: (r) => call("confirm", r),
    cancel: (r) => call("cancel", r),
    search: (r) => call("search", r),
  };
}
