// Managed by LingerX. Standalone ESM worker entrypoint for Native RustXNG TUN Fake-IP proxy.
import { runRustXNGTunProxyWrapper } from "./rustxng-tun-proxy-core-lingerx.mjs";

runRustXNGTunProxyWrapper(process.argv.slice(2)).catch((error) => {
  const message =
    error && typeof error === "object" && "message" in error
      ? String(error.message)
      : String(error);
  process.stderr.write(`${message}\n`);
  process.exit(1);
});
