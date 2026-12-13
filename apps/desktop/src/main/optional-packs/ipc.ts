import { z } from "zod";

import { IPC } from "../../shared/api.js";
import type { OptionalPackManager } from "./manager.js";

const packIdInput = z.enum(["voice", "computer-use", "windows-shell"]);
const installInput = z
  .object({
    packId: packIdInput,
    confirmed: z.boolean(),
  })
  .strict();

export type DesktopIpcHandleRegistrar = (
  channel: string,
  handler: (...args: unknown[]) => unknown,
) => void;

/**
 * Registers origin-checked optional capability pack IPC endpoints through the
 * `handle` helper owned by `desktop-ipc.ts`, preserving the strict single-module
 * `ipcMain.handle` boundary.
 */
export function registerOptionalPacksIpc(
  handle: DesktopIpcHandleRegistrar,
  manager: OptionalPackManager | undefined,
  owns: () => Promise<boolean>,
): void {
  handle(IPC.optionalPacksSnapshot, async () => {
    if (!manager || !(await owns())) return null;
    return manager.snapshot();
  });
  handle(IPC.optionalPacksPreview, async (rawPackId) => {
    if (!manager || !(await owns())) return null;
    const packId = packIdInput.parse(rawPackId);
    return manager.previewInstall(packId);
  });
  handle(IPC.optionalPacksInstall, async (rawInput) => {
    if (!manager || !(await owns())) {
      throw new Error("Optional pack installation is unavailable here.");
    }
    const { packId, confirmed } = installInput.parse(rawInput);
    return manager.install(packId, { confirmed });
  });
  handle(IPC.optionalPacksCancel, async (rawPackId) => {
    if (!manager || !(await owns())) return false;
    const packId = packIdInput.parse(rawPackId);
    return manager.cancel(packId);
  });
}
