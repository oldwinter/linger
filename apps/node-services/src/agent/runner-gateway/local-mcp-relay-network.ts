import type { LookupAllOptions, LookupOneOptions } from "node:dns";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

import {
  AIRGAP_ERROR_CODE,
  AirgapBlockedError,
  isAirgapPermittedUrl,
} from "@linger/service-kit/airgap";
import {
  isPublicIpAddress,
  normalizeHost,
  validatePublicHostSyntax,
} from "@linger/service-kit/netaddr";
import type { Dispatcher } from "undici";

import {
  isNodeAirgapBlockingOutbound,
  recordNodeAirgapBlocked,
} from "../../airgap-runtime.js";

export type LocalMcpRelayDnsLookup = (
  hostname: string,
) => Promise<readonly { readonly address: string; readonly family: 4 | 6 }[]>;

export type RelayLookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | { address: string; family: number }[],
  family?: number,
) => void;

export const defaultRelayDnsLookup: LocalMcpRelayDnsLookup = async (
  hostname,
) => {
  const records = await lookup(hostname, { all: true, verbatim: true });
  return records.map((record) => ({
    address: record.address,
    family: record.family as 4 | 6,
  }));
};

export const isAirgapError = (error: unknown): boolean => {
  if (error instanceof AirgapBlockedError) return true;
  if (error instanceof Error) {
    if (error.cause instanceof AirgapBlockedError) return true;
    if (
      error.cause &&
      typeof error.cause === "object" &&
      "code" in error.cause &&
      (error.cause as { code?: unknown }).code === AIRGAP_ERROR_CODE
    ) {
      return true;
    }
  }
  return false;
};

const resolveDispatcherTargetUrl = (
  options: Dispatcher.DispatchOptions,
): string => {
  const origin =
    typeof options.origin === "string"
      ? options.origin
      : options.origin instanceof URL
        ? options.origin.toString()
        : "";
  const reqPath = typeof options.path === "string" ? options.path : "";
  if (!origin) return reqPath;
  try {
    return new URL(reqPath || "/", origin).toString();
  } catch {
    return `${origin}${reqPath}`;
  }
};

export interface AirgapGuardableDispatcher {
  readonly dispatch?: Dispatcher["dispatch"];
  readonly close?: (...args: never[]) => unknown;
  readonly destroy?: (...args: never[]) => unknown;
  readonly closed?: boolean;
  readonly destroyed?: boolean;
}

/**
 * Wraps an Undici Dispatcher/Agent so every dispatch checks Air-Gapped Mode
 * fail-closed without relying on `Dispatcher.prototype.compose` (omitted by
 * Bun's undici shim).
 */
export function wrapDispatcherWithAirgapGuard<
  T extends AirgapGuardableDispatcher,
>(agent: T): T {
  const guardedDispatch: Dispatcher["dispatch"] = (options, handler) => {
    if (isNodeAirgapBlockingOutbound()) {
      const targetUrl = resolveDispatcherTargetUrl(options);
      if (!isAirgapPermittedUrl(targetUrl)) {
        recordNodeAirgapBlocked("mcp", "mcp", targetUrl);
        throw new AirgapBlockedError(
          "Air-Gapped Mode is active: remote MCP servers are blocked. Only strict loopback MCP servers are permitted.",
        );
      }
    }
    const baseDispatch = agent.dispatch;
    if (typeof baseDispatch !== "function") {
      throw new TypeError(
        "Underlying Undici dispatcher does not implement dispatch()",
      );
    }
    return baseDispatch.call(agent, options, handler);
  };

  return new Proxy(agent, {
    get(target, prop) {
      if (prop === "dispatch") {
        return guardedDispatch;
      }
      const value: unknown = Reflect.get(target, prop, target);
      if (
        (prop === "close" || prop === "destroy") &&
        typeof value === "function"
      ) {
        return value.bind(target);
      }
      return value;
    },
  });
}

const tryStrictLoopbackLookup = (
  hostname: string,
  options: LookupOneOptions | LookupAllOptions,
  callback: RelayLookupCallback,
): boolean => {
  const normalized = hostname.trim().toLowerCase().replace(/\.$/, "");
  if (normalized === "localhost") {
    if (options.all) {
      callback(null, [{ address: "127.0.0.1", family: 4 }]);
    } else {
      callback(null, "127.0.0.1", 4);
    }
    return true;
  }
  if (normalized === "::1" || normalized === "[::1]") {
    if (options.all) {
      callback(null, [{ address: "::1", family: 6 }]);
    } else {
      callback(null, "::1", 6);
    }
    return true;
  }
  if (/^127(?:\.\d{1,3}){3}$/u.test(normalized)) {
    if (options.all) {
      callback(null, [{ address: normalized, family: 4 }]);
    } else {
      callback(null, normalized, 4);
    }
    return true;
  }
  return false;
};

const deliverLookupRecords = (
  records: readonly { readonly address: string; readonly family: number }[],
  options: LookupOneOptions | LookupAllOptions,
  callback: RelayLookupCallback,
  emptyError: string,
): void => {
  const requestedFamily =
    typeof options.family === "number" ? options.family : 0;
  const filtered =
    requestedFamily === 4 || requestedFamily === 6
      ? records.filter((r) => r.family === requestedFamily)
      : records;
  if (filtered.length === 0) {
    callback(new Error(emptyError), "");
    return;
  }
  if (options.all) {
    callback(
      null,
      filtered.map((r) => ({ address: r.address, family: r.family })),
    );
  } else {
    callback(null, filtered[0]!.address, filtered[0]!.family);
  }
};

const failAirgapLookup = (
  hostname: string,
  callback: RelayLookupCallback,
  message: string,
): void => {
  recordNodeAirgapBlocked("mcp", "mcp", hostname);
  callback(new AirgapBlockedError(message, AIRGAP_ERROR_CODE), "", 4);
};

/** Connect-time DNS lookup that restricts dials to strict loopback under Airgap. */
export const createAirgapGuardedLookup =
  (dnsLookup: LocalMcpRelayDnsLookup = defaultRelayDnsLookup) =>
  (
    hostname: string,
    options: LookupOneOptions | LookupAllOptions,
    callback: RelayLookupCallback,
  ): void => {
    const airgapMsg =
      "DNS lookup blocked by Air-Gapped Mode (strict loopback only)";
    if (isNodeAirgapBlockingOutbound()) {
      if (tryStrictLoopbackLookup(hostname, options, callback)) return;
      failAirgapLookup(hostname, callback, airgapMsg);
      return;
    }
    const host = normalizeHost(hostname);
    const ipVersion = isIP(host);
    if (ipVersion !== 0) {
      deliverLookupRecords(
        [{ address: host, family: ipVersion }],
        options,
        callback,
        "Local MCP Relay target did not resolve",
      );
      return;
    }
    void dnsLookup(host)
      .then((records) => {
        if (isNodeAirgapBlockingOutbound()) {
          if (tryStrictLoopbackLookup(hostname, options, callback)) return;
          failAirgapLookup(hostname, callback, airgapMsg);
          return;
        }
        deliverLookupRecords(
          records,
          options,
          callback,
          "Local MCP Relay target did not resolve",
        );
      })
      .catch((error: unknown) => {
        callback(error instanceof Error ? error : new Error(String(error)), "");
      });
  };

/** Connect-time DNS lookup enforcing both SSRF public-IP validation and Airgap. */
export const createSsrfGuardedLookup =
  (dnsLookup: LocalMcpRelayDnsLookup = defaultRelayDnsLookup) =>
  (
    hostname: string,
    options: LookupOneOptions | LookupAllOptions,
    callback: RelayLookupCallback,
  ): void => {
    const airgapMsg =
      "Air-Gapped Mode is active: remote MCP servers are blocked. Only strict loopback MCP servers are permitted.";
    if (isNodeAirgapBlockingOutbound()) {
      failAirgapLookup(hostname, callback, airgapMsg);
      return;
    }
    const ssrfErr = validatePublicHostSyntax(hostname);
    if (ssrfErr !== undefined) {
      callback(
        new Error(
          `External MCP Relay target host is blocked by SSRF policy: ${ssrfErr}`,
        ),
        "",
      );
      return;
    }
    const host = normalizeHost(hostname);
    const ipVersion = isIP(host);
    if (ipVersion !== 0) {
      if (!isPublicIpAddress(host)) {
        callback(
          new Error("External MCP Relay target IP is blocked by SSRF policy"),
          "",
        );
        return;
      }
      deliverLookupRecords(
        [{ address: host, family: ipVersion }],
        options,
        callback,
        "External MCP Relay target did not resolve",
      );
      return;
    }
    void dnsLookup(host)
      .then((records) => {
        if (isNodeAirgapBlockingOutbound()) {
          failAirgapLookup(hostname, callback, airgapMsg);
          return;
        }
        if (records.length === 0) {
          callback(new Error("External MCP Relay target did not resolve"), "");
          return;
        }
        for (const record of records) {
          if (!isPublicIpAddress(record.address)) {
            callback(
              new Error(
                "External MCP Relay resolved to a non-public IP address",
              ),
              "",
            );
            return;
          }
        }
        deliverLookupRecords(
          records,
          options,
          callback,
          "External MCP Relay target did not resolve",
        );
      })
      .catch((error: unknown) => {
        callback(error instanceof Error ? error : new Error(String(error)), "");
      });
  };
