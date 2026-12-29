import { connect, type AddressInfo, type Server } from "node:net";

const IPV6_RESTRICTED_CODES = new Set([
  "EACCES",
  "EADDRNOTAVAIL",
  "EAFNOSUPPORT",
  "EPROTONOSUPPORT",
  "ENETUNREACH",
  "EPERM",
]);

const WIN32_EACCES_ERRNO = -4092;

export function isIpv6RestrictedError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as NodeJS.ErrnoException;
  if (typeof err.code === "string" && IPV6_RESTRICTED_CODES.has(err.code)) {
    return true;
  }
  return err.errno === WIN32_EACCES_ERRNO;
}

export interface ListenIpv6Options {
  readonly probe?: (host: string, port: number) => Promise<void>;
}

function probeTcpConnect(host: string, port: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = connect({ host, port });
    const finish = (error?: Error) => {
      socket.removeAllListeners();
      socket.destroy();
      if (error) reject(error);
      else resolve();
    };
    socket.once("connect", () => finish());
    socket.once("error", (error) => finish(error));
  });
}

async function closeServerIfListening(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolve) => {
    try {
      server.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

function listenOnHost(server: Server, host: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      reject(error);
    };
    server.once("error", onError);
    server.listen(0, host, () => {
      server.off("error", onError);
      resolve();
    });
  });
}

/**
 * Listens on `[::1]` when IPv6 loopback connections succeed on this host, or
 * falls back to `127.0.0.1` addressed via the bracketed IPv6 literal
 * `[::ffff:127.0.0.1]` when host firewall/TUN policy rejects `::1` with an
 * allowlisted IPv6 restriction error. Unexpected errors are rethrown after
 * closing any listening `::1` socket.
 */
export async function listenIpv6OrMappedLoopback(
  server: Server,
  options?: ListenIpv6Options,
): Promise<{ readonly hostLiteral: string; readonly port: number }> {
  const probe = options?.probe ?? probeTcpConnect;
  let listeningOnIpv6 = false;
  try {
    await listenOnHost(server, "::1");
    listeningOnIpv6 = true;
    const { port } = server.address() as AddressInfo;
    await probe("::1", port);
    return { hostLiteral: "[::1]", port };
  } catch (error) {
    if (listeningOnIpv6 || server.listening) {
      await closeServerIfListening(server);
    }
    if (!isIpv6RestrictedError(error)) {
      throw error;
    }
  }
  await listenOnHost(server, "127.0.0.1");
  const { port } = server.address() as AddressInfo;
  return { hostLiteral: "[::ffff:127.0.0.1]", port };
}
