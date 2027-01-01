import { z } from "zod";

import { IPC, type DesktopRuntimeHealthRecheckResult } from "../shared/api.js";
import type { AgentPackagesHost } from "./agent-packages.js";
import type { SafeStorageBackend } from "./companion-vault-keys.js";
import type { DeepLinkRouter } from "./deep-link.js";
import {
  registerCredentialVaultIpcHandlers,
  type CredentialVaultIpcTarget,
} from "./desktop-ipc-credential-vault.js";
import { registerOpenKitchenIpcHandlers } from "./desktop-ipc-open-kitchen.js";
import { registerAssistantWorkspacesIpcHandlers } from "./desktop-ipc-assistant-workspaces.js";
import {
  registerResourceManagerIpcHandlers,
  type ResourceSnapshotObserver,
} from "./desktop-ipc-resource-manager.js";
import { registerStorageManagerIpcHandlers } from "./desktop-ipc-storage-manager.js";
import { registerUnifiedGatewayIpcHandlers } from "./desktop-ipc-unified-gateway.js";
import { registerLocalModelsUxIpcHandlers } from "./desktop-ipc-local-models-ux.js";
import { registerModelStorageIpcHandlers } from "./desktop-ipc-model-storage-lingerx.js";
import type { AssistantWorkspacesBridge } from "./assistant-workspaces.js";
import type { FileOrganizerBridge } from "./file-organizer.js";
import type { LocalModelsUxBridge } from "./local-models-ux-bridge.js";
import type { LocalVaultsBridge } from "./local-vaults.js";
import type { OpenKitchenBridge } from "./open-kitchen.js";
import type { ResourceManagerBridge } from "./resource-manager.js";
import type { StorageManagerBridge } from "./storage-manager.js";
import type { UnifiedGatewayBridge } from "./unified-gateway.js";

export interface DesktopLocalVaultsIpcHost {
  readonly fileOrganizer?: FileOrganizerBridge;
  readonly localVaults: LocalVaultsBridge;
  readonly deepLinkRouter: DeepLinkRouter;
  readonly openKitchen?: OpenKitchenBridge;
  readonly resourceManager?: ResourceManagerBridge;
  readonly storageManager?: StorageManagerBridge;
  readonly assistantWorkspaces?: AssistantWorkspacesBridge;
  readonly unifiedGateway?: UnifiedGatewayBridge;
  readonly localModelsUx?: LocalModelsUxBridge;
  readonly setDeepLinkDeliverer: (deliver: (event: unknown) => boolean) => void;
  readonly markDaemonReady?: () => void;
  readonly recheckRuntimeHealth?: () => Promise<DesktopRuntimeHealthRecheckResult>;
  readonly createCredentialVault?: (
    safeStorage?: SafeStorageBackend,
  ) => CredentialVaultIpcTarget;
}

const vaultIdSchema = z
  .string()
  .regex(/^lvlt_[A-Za-z0-9_-]{8,64}$/, "Invalid vault ID");
const accessModeSchema = z.enum(["read_only", "append_inbox"]);
const pickMountSchema = z
  .object({
    label: z.string().max(200).optional(),
    accessMode: accessModeSchema.optional(),
    writableSubpath: z.string().max(240).optional(),
  })
  .strict()
  .optional();
const updateAccessSchema = z
  .object({
    vaultId: vaultIdSchema,
    accessMode: accessModeSchema,
    writableSubpath: z.string().max(240).optional(),
    label: z.string().max(200).optional(),
  })
  .strict();
const reindexSchema = z
  .object({
    vaultId: z.string().max(200).optional(),
    full: z.boolean().optional(),
  })
  .strict()
  .optional();
const searchSchema = z
  .object({
    query: z.string().max(500),
    tenantId: z.string().max(200).optional(),
    mode: z.enum(["all", "filename", "content"]).optional(),
    vaultId: z.string().max(200).optional(),
    tags: z.array(z.string().min(1).max(100)).max(20).optional(),
    pathPrefix: z.string().max(400).optional(),
    limit: z.number().int().min(1).max(20).optional(),
  })
  .strict();
const openObsidianSchema = z
  .object({
    vaultId: vaultIdSchema,
    relativePath: z.string().min(1).max(1024),
    heading: z.string().max(400).optional(),
  })
  .strict();
const revealFileSchema = z
  .object({
    vaultId: vaultIdSchema,
    relativePath: z.string().min(1).max(1024),
  })
  .strict();

const readSourceSchema = revealFileSchema
  .extend({
    tenantId: z.string().min(1).max(200),
    actorId: z.string().min(1).max(200),
  })
  .strict();

export function registerLocalVaultsIpcHandlers(
  handleMainFrame: (
    channel: string,
    handler: (...args: unknown[]) => unknown,
  ) => void,
  sendToWindow: (channel: string, payload: unknown) => boolean,
  rejectForbiddenKeys: (value: unknown) => unknown,
  host: DesktopLocalVaultsIpcHost | undefined,
  getWebContents?: () => unknown,
  getSafeStorage?: () => SafeStorageBackend,
  handleMainOrGateway: (
    channel: string,
    handler: (...args: unknown[]) => unknown,
  ) => void = handleMainFrame,
  onResourceSnapshot?: ResourceSnapshotObserver,
): () => void {
  if (!host) return () => {};
  const { localVaults, deepLinkRouter, setDeepLinkDeliverer } = host;
  registerCredentialVaultIpcHandlers(
    handleMainFrame,
    rejectForbiddenKeys,
    host.createCredentialVault?.(getSafeStorage?.()),
  );

  if (host.fileOrganizer) {
    const organizer = host.fileOrganizer;
    handleMainFrame(IPC.fileOrganizer, (request) => {
      observeReset();
      return organizer.invoke(rejectForbiddenKeys(request));
    });
  }
  handleMainFrame(IPC.localVaultsList, () => localVaults.list());
  handleMainFrame(IPC.localVaultsPickAndMount, (opts) =>
    localVaults.pickAndMount(
      opts === undefined
        ? undefined
        : pickMountSchema.parse(rejectForbiddenKeys(opts)),
    ),
  );
  handleMainFrame(IPC.localVaultsUnmount, (vaultId) =>
    localVaults.unmount(vaultIdSchema.parse(vaultId)),
  );
  handleMainFrame(IPC.localVaultsUpdateAccess, (request) =>
    localVaults.updateAccess(
      updateAccessSchema.parse(rejectForbiddenKeys(request)),
    ),
  );
  handleMainFrame(IPC.localVaultsReindex, (request) =>
    localVaults.reindex(
      request === undefined
        ? undefined
        : reindexSchema.parse(rejectForbiddenKeys(request)),
    ),
  );
  handleMainFrame(IPC.localVaultsReadSource, (request) =>
    localVaults.readSource(
      readSourceSchema.parse(rejectForbiddenKeys(request)),
    ),
  );
  handleMainFrame(IPC.localVaultsSearch, (request) =>
    localVaults.search(searchSchema.parse(rejectForbiddenKeys(request))),
  );
  handleMainFrame(IPC.localVaultsOpenInObsidian, (request) =>
    localVaults.openInObsidian(
      openObsidianSchema.parse(rejectForbiddenKeys(request)),
    ),
  );
  handleMainFrame(IPC.localVaultsRevealFile, (request) =>
    localVaults.revealFile(
      revealFileSchema.parse(rejectForbiddenKeys(request)),
    ),
  );
  handleMainFrame(IPC.localVaultsCliStatus, () => localVaults.getCliStatus());
  handleMainFrame(IPC.localVaultsCliInstall, () => localVaults.installCli());
  handleMainFrame(IPC.computerRuntimeHealthRecheck, () => {
    if (!host.recheckRuntimeHealth) {
      throw new Error("Local Computer Daemon control is unavailable");
    }
    return host.recheckRuntimeHealth();
  });

  // Gate push delivery on an explicit renderer handshake (`consumePending`) so
  // deep links arriving while the SPA is still booting stay buffered instead of
  // being pushed before `DeepLinkShellBridge` attaches its listener.
  let rendererReady = false;
  const observedContents = new WeakSet<object>();
  const observeReset = () => {
    const contents = getWebContents?.() as
      | { on?: (event: string, listener: (...args: unknown[]) => void) => void }
      | undefined;
    if (
      !contents ||
      typeof contents.on !== "function" ||
      observedContents.has(contents)
    ) {
      return;
    }
    observedContents.add(contents);
    contents.on(
      "did-start-navigation",
      (
        _event: unknown,
        _url: unknown,
        isInPlace: unknown,
        isMainFrame: unknown,
      ) => {
        if (isMainFrame !== false && isInPlace !== true) {
          rendererReady = false;
          host.fileOrganizer?.close();
        }
      },
    );
    contents.on("destroyed", () => {
      host.fileOrganizer?.close();
      rendererReady = false;
    });
  };
  handleMainFrame(IPC.deepLinkConsumePending, async () => {
    rendererReady = true;
    observeReset();
    return deepLinkRouter.consumePending();
  });
  setDeepLinkDeliverer(
    (event) => rendererReady && sendToWindow(IPC.deepLinkEvent, event),
  );
  const disposeOpenKitchen = registerOpenKitchenIpcHandlers(
    handleMainFrame,
    sendToWindow,
    rejectForbiddenKeys,
    host.openKitchen,
    getWebContents,
  );
  const disposeResources = registerResourceManagerIpcHandlers(
    handleMainOrGateway,
    rejectForbiddenKeys,
    host.resourceManager,
    onResourceSnapshot,
  );
  const disposeStorageManager = registerStorageManagerIpcHandlers(
    handleMainFrame,
    rejectForbiddenKeys,
    host.storageManager,
  );
  const disposeAssistantWorkspaces = registerAssistantWorkspacesIpcHandlers(
    handleMainFrame,
    rejectForbiddenKeys,
    host.assistantWorkspaces,
  );
  const disposeUnifiedGateway = registerUnifiedGatewayIpcHandlers(
    handleMainOrGateway,
    rejectForbiddenKeys,
    host.unifiedGateway,
  );
  const disposeLocalModelsUx = registerLocalModelsUxIpcHandlers(
    handleMainFrame,
    rejectForbiddenKeys,
    host.localModelsUx,
    sendToWindow,
    getWebContents,
  );
  const disposeModelStorage = registerModelStorageIpcHandlers(
    handleMainFrame,
    rejectForbiddenKeys,
    host.localModelsUx,
  );
  return () => {
    host.fileOrganizer?.close();
    disposeOpenKitchen();
    disposeResources();
    disposeStorageManager();
    disposeAssistantWorkspaces();
    disposeUnifiedGateway();
    disposeLocalModelsUx();
    disposeModelStorage();
  };
}

export function registerAgentPackagesIpcHandlers(
  handleMainFrame: (
    channel: string,
    handler: (...args: unknown[]) => unknown,
  ) => void,
  agentPackages: AgentPackagesHost | undefined,
): void {
  if (!agentPackages) return;
  handleMainFrame(IPC.agentPackageSave, (request) => {
    if (
      !request ||
      typeof request !== "object" ||
      typeof (request as { filename?: unknown }).filename !== "string" ||
      !((request as { bytes?: unknown }).bytes instanceof Uint8Array)
    ) {
      return { ok: false, code: "INVALID_REQUEST" } as const;
    }
    const { bytes, filename } = request as {
      filename: string;
      bytes: Uint8Array;
    };
    return agentPackages.savePackage({ filename, bytes });
  });
  handleMainFrame(IPC.agentPackageReveal, (savedPath) => {
    if (typeof savedPath !== "string" || !savedPath.trim()) {
      return { ok: false, code: "NOT_ALLOWED" } as const;
    }
    return agentPackages.revealSavedPackage(savedPath);
  });
}
