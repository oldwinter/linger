import path from "node:path";

import type { DesktopPermissionHost } from "../system-permissions.js";
import { PointChatController } from "./controller.js";
import type { PointNativeBridge } from "./native-bridge-types.js";

export interface WirePointChatOptions {
  readonly here: string;
  readonly sessionCookie: (serverUrl: string) => Promise<string | undefined>;
  readonly permissions?: DesktopPermissionHost;
  readonly nativeBridge?: PointNativeBridge;
}

/**
 * Single Desktop entry point for Point & Chat so `apps/desktop/src/main/index.ts`
 * stays minimal and well under its readiness line ceiling.
 */
export function wirePointChat(
  options: WirePointChatOptions,
): PointChatController {
  return new PointChatController({
    overlayPreload: path.join(options.here, "../preload/point-chat-overlay.cjs"),
    cardPreload: path.join(options.here, "../preload/point-chat-card.cjs"),
    sessionCookie: options.sessionCookie,
    ...(options.permissions ? { permissions: options.permissions } : {}),
    ...(options.nativeBridge ? { nativeBridge: options.nativeBridge } : {}),
  });
}
