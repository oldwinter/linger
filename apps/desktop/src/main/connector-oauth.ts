import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";

const CALLBACK_PREFIX = "/oauth/connector/";
const CALLBACK_TTL = 15 * 60_000;
const MAX_CALLBACKS = 32;
type ReturnHandler = (connectedAccountId?: string) => void;

export class ConnectorOAuth {
  #server?: Server;
  #origin?: Promise<string>;
  #abortStartup?: (error: Error) => void;
  #generation = 0;
  readonly #pending = new Map<
    string,
    { expires: number; onReturn: ReturnHandler }
  >();

  async prepare(onReturn: ReturnHandler): Promise<string> {
    const generation = this.#generation;
    const origin = await (this.#origin ??= this.#listen(generation));
    if (this.#generation !== generation) {
      throw new Error("Connector OAuth callback server was stopped");
    }
    const now = Date.now();
    for (const [key, attempt] of this.#pending) {
      if (attempt.expires <= now) this.#pending.delete(key);
    }
    if (this.#pending.size >= MAX_CALLBACKS) {
      throw new Error("Too many connector authorizations in progress");
    }
    const pathname = CALLBACK_PREFIX + randomBytes(24).toString("hex");
    this.#pending.set(pathname, { expires: now + CALLBACK_TTL, onReturn });
    return origin + pathname;
  }

  #listen(generation: number): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      const server = createServer({ requestTimeout: 10_000 }, (req, res) => {
        const address = server.address();
        const host =
          address && typeof address !== "string"
            ? `127.0.0.1:${address.port}`
            : "";
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("X-Frame-Options", "DENY");
        if (
          !host ||
          req.method !== "GET" ||
          req.headers.host !== host ||
          !req.url?.startsWith(CALLBACK_PREFIX)
        ) {
          res.writeHead(404).end("Authorization callback not found.");
          return;
        }
        let url: URL;
        try {
          url = new URL(req.url, `http://${host}`);
        } catch {
          res.writeHead(404).end("Authorization callback not found.");
          return;
        }
        const attempt = this.#pending.get(url.pathname);
        if (!attempt || attempt.expires <= Date.now()) {
          if (attempt) this.#pending.delete(url.pathname);
          res.writeHead(404).end("Authorization callback not found.");
          return;
        }
        this.#pending.delete(url.pathname);
        const account = url.searchParams.get("connected_account_id");
        res
          .writeHead(200, {
            "Content-Type": "text/html; charset=utf-8",
            "Content-Security-Policy":
              "default-src 'none'; frame-ancestors 'none'",
            "Referrer-Policy": "no-referrer",
          })
          .end(
            "<!doctype html><html lang=en><meta charset=utf-8><title>LingerX authorization</title><h1>Go back to LingerX</h1><p>LingerX received the authorization response. Check the connector status in the app. You can close this tab.</p>",
          );
        attempt.onReturn(
          account && /^[a-zA-Z0-9_-]{1,256}$/.test(account)
            ? account
            : undefined,
        );
      });
      this.#server = server;
      let settled = false;
      const cleanupStartup = (): void => {
        server.off("error", onStartupError);
        server.off("close", onStartupClose);
        if (this.#abortStartup === abortStartup) {
          this.#abortStartup = undefined;
        }
        // Prevent late server errors from crashing the process after startup/abort.
        server.on("error", () => undefined);
      };
      const abortStartup = (error: Error): void => {
        if (settled) return;
        settled = true;
        cleanupStartup();
        reject(error);
      };
      const finishStartup = (origin: string): void => {
        if (settled) return;
        settled = true;
        cleanupStartup();
        resolve(origin);
      };
      const onStartupError = (error: Error): void => {
        abortStartup(error);
      };
      const onStartupClose = (): void => {
        abortStartup(new Error("Connector OAuth callback server was stopped"));
      };
      this.#abortStartup = abortStartup;
      server.once("error", onStartupError);
      server.once("close", onStartupClose);
      server.listen(0, "127.0.0.1", () => {
        server.unref();
        if (settled || this.#generation !== generation) {
          server.close();
          server.closeAllConnections();
          abortStartup(
            new Error("Connector OAuth callback server was stopped"),
          );
          return;
        }
        const address = server.address();
        if (address && typeof address !== "string") {
          finishStartup(`http://127.0.0.1:${address.port}`);
        } else {
          server.close();
          abortStartup(
            new Error("Connector OAuth callback server has no TCP port"),
          );
        }
      });
    }).catch((error: unknown) => {
      if (this.#generation === generation) {
        this.#origin = undefined;
        this.#server = undefined;
      }
      throw error;
    });
  }

  stop(): void {
    this.#generation += 1;
    this.#pending.clear();
    const abortStartup = this.#abortStartup;
    this.#abortStartup = undefined;
    const server = this.#server;
    this.#server = undefined;
    this.#origin = undefined;
    abortStartup?.(new Error("Connector OAuth callback server was stopped"));
    server?.close();
    server?.closeAllConnections();
  }
}
