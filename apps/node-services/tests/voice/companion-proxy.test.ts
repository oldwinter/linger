import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import type { JsonLogger } from "@linger/service-kit/node";
import { describe, expect, it, vi } from "vitest";

import { proxyVoiceCompanionRequest } from "../../src/voice/companion-proxy.js";

describe("proxyVoiceCompanionRequest", () => {
  it("enforces bearer auth and proxies requests over loopback with the worker token", async () => {
    const workerToken = "companion-worker-token";
    const internalToken = "node-services-internal-token";
    const seen: {
      method?: string;
      url?: string;
      auth?: string;
      body: string;
    }[] = [];

    const upstream = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        seen.push({
          method: req.method,
          url: req.url,
          auth: req.headers.authorization,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, path: req.url }));
      });
    });
    await new Promise<void>((resolve) =>
      upstream.listen(0, "127.0.0.1", () => resolve()),
    );
    const { port } = upstream.address() as AddressInfo;
    const logger = { log: vi.fn() } as unknown as JsonLogger;

    try {
      const unauth = await proxyVoiceCompanionRequest({
        request: new Request("http://127.0.0.1:4319/v1/voice-companion/voices"),
        credential: internalToken,
        target: () => ({ port, token: workerToken }),
        logger,
      });
      expect(unauth.status).toBe(401);
      expect(seen).toHaveLength(0);

      const unavailable = await proxyVoiceCompanionRequest({
        request: new Request(
          "http://127.0.0.1:4319/v1/voice-companion/voices",
          {
            headers: { authorization: `Bearer ${internalToken}` },
          },
        ),
        credential: internalToken,
        target: () => undefined,
        logger,
      });
      expect(unavailable.status).toBe(503);

      const postRes = await proxyVoiceCompanionRequest({
        request: new Request(
          "http://127.0.0.1:4319/v1/voice-companion/briefings/generate?mode=duo",
          {
            method: "POST",
            headers: {
              authorization: `Bearer ${internalToken}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({ style: "duo" }),
          },
        ),
        credential: internalToken,
        target: () => ({ port, token: workerToken }),
        logger,
      });
      expect(postRes.status).toBe(200);
      expect(await postRes.json()).toEqual({
        ok: true,
        path: "/v1/voice-companion/briefings/generate?mode=duo",
      });
      expect(seen).toEqual([
        {
          method: "POST",
          url: "/v1/voice-companion/briefings/generate?mode=duo",
          auth: `Bearer ${workerToken}`,
          body: JSON.stringify({ style: "duo" }),
        },
      ]);
    } finally {
      await new Promise<void>((resolve) => upstream.close(() => resolve()));
    }
  });
});
