import { connect, type AddressInfo, type Server } from "node:net";

function canConnectTcp(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const finish = (ok: boolean) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve(ok);
    };
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

/**
 * Listens on `[::1]` when IPv6 loopback connections succeed on this host, or
 * falls back to `127.0.0.1` addressed via the bracketed IPv6 literal
 * `[::ffff:127.0.0.1]` when host firewall/TUN policy blocks `::1` with EACCES.
 */
export async function listenIpv6OrMappedLoopback(
  server: Server,
): Promise<{ readonly hostLiteral: string; readonly port: number }> {
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "::1", () => {
        server.off("error", reject);
        resolve();
      });
    });
    const { port } = server.address() as AddressInfo;
    if (await canConnectTcp("::1", port)) {
      return { hostLiteral: "[::1]", port };
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  } catch {
    // Fall back to IPv4 loopback addressed as a bracketed IPv4-mapped IPv6 literal.
  }
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  return { hostLiteral: "[::ffff:127.0.0.1]", port };
}
