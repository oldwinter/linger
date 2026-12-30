// Inspired by yetone/alma (MIT License, Copyright (c) 2025-2026 yetone), baseline b2511c5411ecae7a0f8262b4f86868805a6c8c7c.

import type { CrystalApi } from "@linger/service-kit/crystal-lingerx";
export function getCrystalClient(): CrystalApi | null {
  if (typeof window === "undefined") return null;
  const api = (window as { lingerDesktop?: { crystal?: CrystalApi } })
    .lingerDesktop?.crystal;
  return typeof api?.overview === "function" && typeof api.search === "function"
    ? api
    : null;
}
