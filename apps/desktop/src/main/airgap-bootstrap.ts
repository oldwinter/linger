import type { Dialog, Net, Session } from "electron";

import { checkDesktopSessionUrl, guardDesktopFetch } from "./airgap-guard.js";
import type { Logger } from "./log.js";
import { createProxiedFetch } from "./system-proxy.js";
import { createUpdateTransportFetch } from "./update-fetch.js";

export interface ElectronAirgapFetchHost {
  readonly netFetch: Net["fetch"];
  readonly fromPartition: (
    partition: string,
    options: { cache: boolean },
  ) => Session;
  readonly resolveProxy: (url: string) => Promise<string>;
}

export function createAirgapGuardedFetches(
  loginShell: Promise<Readonly<Record<string, string>> | undefined>,
  log: Logger,
  host: ElectronAirgapFetchHost,
): {
  readonly outboundFetch: typeof fetch;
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
  // BundleUpdater performs hop-by-hop redirect validation and must not use
  // Electron's net.fetch with redirect:"manual" (which rejects/cancels 3xx).
  const bundleUpdateFetch = guardDesktopFetch(
    createUpdateTransportFetch({
      env: process.env,
      loginShellEnv: loginShell,
      resolveProxy: (url) => host.resolveProxy(url),
    }),
    "update",
    "metadata",
  );
  return { outboundFetch, bundleUpdateFetch };
}

export function createAirgapDisableConfirmer(
  dialogApi: Pick<Dialog, "showMessageBox">,
): () => Promise<boolean> {
  return async () => {
    const result = await dialogApi.showMessageBox({
      type: "warning",
      title: "Disable Air-Gapped Mode?",
      message: "An external link requested turning off Air-Gapped Mode.",
      detail:
        "Turning off Air-Gapped Mode allows LingerX to resume outbound network connections (cloud models, updates, web search, and external connectors).",
      buttons: ["Keep Air-Gapped", "Disable Air-Gapped Mode"],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    return result.response === 1;
  };
}
