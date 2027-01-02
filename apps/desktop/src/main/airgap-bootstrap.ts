import { readFileSync } from "node:fs";
import path from "node:path";

import type { App, Dialog, Net, Session } from "electron";

import { serviceCredential } from "@linger/service-kit/node";

import type { Translate } from "../i18n/language.js";
import {
  AirgapController,
  type AirgapSuspendableModule,
} from "./airgap-controller.js";
import {
  attachAirgapSessionGuard,
  checkDesktopSessionUrl,
  guardDesktopFetch,
  installDesktopMainProcessAirgapGuard,
  resolveInitialDesktopAirgapState,
  setDesktopAirgapEnabledFlag,
} from "./airgap-guard.js";
import { CoreModulesController } from "./core-modules-controller.js";
import { allowLoopbackUpdateFeed, type DesktopConfig } from "./config.js";
import type { Logger } from "./log.js";
import { createProxiedFetch } from "./system-proxy.js";
import { trayMessages as m } from "./tray.messages.js";
import {
  createUpdateTransportFetch,
  type NetworkInterfacesProvider,
} from "./update-fetch.js";

export interface ElectronAirgapFetchHost {
  readonly netFetch: Net["fetch"];
  readonly fromPartition: (
    partition: string,
    options: { cache: boolean },
  ) => Session;
  readonly resolveProxy: (url: string) => Promise<string>;
  readonly networkInterfaces?: NetworkInterfacesProvider;
}

/**
 * Derives TeamHub's `teamhub-internal` bearer credential from `LINGER_SECRET_SEED`
 * (checked in env first, then `<homeDir>/instances/local/secrets.env`) so
 * Desktop Main loopback control calls (`/v0/local/airgap`,
 * `/v0/local/runtime-modules`) authenticate reliably without browser cookies.
 */
export function resolveTeamHubLocalControlToken(
  homeDir: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const fromEnv = serviceCredential("teamhub-internal", env);
  if (fromEnv) return fromEnv;
  const trimmedHome = homeDir?.trim();
  if (!trimmedHome) return undefined;
  const candidates = [
    path.join(trimmedHome, "instances", "local", "secrets.env"),
    path.join(trimmedHome, "secrets.env"),
  ];
  for (const file of candidates) {
    try {
      const raw = readFileSync(file, "utf8");
      const match = /^\s*LINGER_SECRET_SEED\s*=\s*(.+?)\s*$/m.exec(raw);
      if (!match?.[1]) continue;
      const seed = match[1].trim().replace(/^['"]|['"]$/g, "");
      const derived = serviceCredential("teamhub-internal", {
        LINGER_SECRET_SEED: seed,
      });
      if (derived) return derived;
    } catch {
      // Missing or unreadable file — try next candidate.
    }
  }
  return undefined;
}

export function createAirgapGuardedFetches(
  loginShell: Promise<Readonly<Record<string, string>> | undefined>,
  log: Logger,
  host: ElectronAirgapFetchHost,
): {
  readonly outboundFetch: typeof fetch;
  readonly updateFetch: typeof fetch;
  readonly bundleUpdateFetch: typeof fetch;
} {
  const outboundFetch = guardDesktopFetch(
    createProxiedFetch({
      env: process.env,
      loginShellEnv: loginShell,
      defaultFetch: (input, init) => host.netFetch(input, init),
      createProxySession: () => {
        const ses = host.fromPartition("linger-outbound-proxy", {
          cache: false,
        });
        ses.webRequest?.onBeforeRequest?.((details, callback) => {
          callback({
            cancel: !checkDesktopSessionUrl(details.url, {
              source: "update",
              kind: "metadata",
            }),
          });
        });
        return ses;
      },
      onResolved: ({ source, ms }) =>
        log.info("desktop.outbound_proxy", { source, ms }),
      onError: (error) =>
        log.warn("desktop.outbound_proxy_failed", { error: String(error) }),
    }),
    "update",
    "metadata",
  );
  // Desktop Updater, BundleUpdater, and Changelog use Node's hardened update
  // transport (SSRF/DNS-pinning, anti-downgrade, proxy TLS, manual 3xx).
  const updateFetch = guardDesktopFetch(
    createUpdateTransportFetch({
      env: process.env,
      loginShellEnv: loginShell,
      resolveProxy: (url) => host.resolveProxy(url),
      allowLocal: () => allowLoopbackUpdateFeed(process.env),
      ...(host.networkInterfaces
        ? { networkInterfaces: host.networkInterfaces }
        : {}),
    }),
    "update",
    "metadata",
  );
  return { outboundFetch, updateFetch, bundleUpdateFetch: updateFetch };
}

export function createAirgapDisableConfirmer(
  dialogApi: Pick<Dialog, "showMessageBox">,
  getTranslator: () => Translate,
): () => Promise<boolean> {
  return async () => {
    const t = getTranslator();
    const result = await dialogApi.showMessageBox({
      type: "warning",
      title: t(m.airgapDisableConfirmTitle),
      message: t(m.airgapDisableConfirmMessage),
      detail: t(m.airgapDisableConfirmDetail),
      buttons: [t(m.airgapDisableConfirmKeep), t(m.airgapDisableConfirmAllow)],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    return result.response === 1;
  };
}

export function createWebSessionCookieReader(
  defaultSession: Session,
): (serverUrl: string) => Promise<string | undefined> {
  return async (serverUrl: string) => {
    const cookies = await defaultSession.cookies.get({ url: serverUrl });
    return cookies.length > 0
      ? cookies.map((c) => `${c.name}=${c.value}`).join("; ")
      : undefined;
  };
}

/**
 * Cold-boot fail-closed Air-Gapped bootstrap. Runs synchronously before any
 * Electron session, updater, LocalServer, or child process starts.
 */
export function bootstrapDesktopAirgapColdBoot(
  homeDir: string,
  env: NodeJS.ProcessEnv,
  configAirgap: DesktopConfig["airgap"],
  electronApp: Pick<App, "on">,
): void {
  const initial = resolveInitialDesktopAirgapState(homeDir, env, configAirgap);
  setDesktopAirgapEnabledFlag(initial.enabled);
  installDesktopMainProcessAirgapGuard();
  electronApp.on("session-created", (createdSession) => {
    attachAirgapSessionGuard(createdSession);
  });
}

export function createDesktopAirgapControllers(options: {
  readonly homeDir: string;
  readonly env: NodeJS.ProcessEnv;
  readonly resolveSessionCookie: (
    serverUrl: string,
  ) => Promise<string | undefined>;
  readonly dialogApi: Pick<Dialog, "showMessageBox">;
  readonly getTranslator: () => Translate;
  readonly onStopHostDriver: () => void;
  readonly resolveUnifiedGateway?: () => AirgapSuspendableModule | undefined;
  readonly resolveArtifactPreviews?: () => AirgapSuspendableModule | undefined;
}): {
  readonly airgapController: AirgapController;
  readonly coreModulesController: CoreModulesController;
} {
  const resolveAuthToken = (): string | undefined =>
    resolveTeamHubLocalControlToken(options.homeDir, options.env);
  const airgapController = new AirgapController({
    homeDir: options.homeDir,
    resolveAuthToken,
    resolveSessionCookie: options.resolveSessionCookie,
    ...(options.resolveUnifiedGateway
      ? { resolveUnifiedGateway: options.resolveUnifiedGateway }
      : {}),
    ...(options.resolveArtifactPreviews
      ? { resolveArtifactPreviews: options.resolveArtifactPreviews }
      : {}),
    confirmDisable: createAirgapDisableConfirmer(
      options.dialogApi,
      options.getTranslator,
    ),
  });
  const coreModulesController = new CoreModulesController({
    resolveAuthToken,
    resolveSessionCookie: options.resolveSessionCookie,
    onComputerAutomationToggle: (enabled) => {
      if (!enabled) options.onStopHostDriver();
    },
  });
  return { airgapController, coreModulesController };
}
