import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it } from "vitest";

it("measures a managed Pi model transfer without retaining the prompt, query or unrelated traffic", async () => {
  const { registerNetworkObservation } = await import(
    new URL("../tools/pi-network-activity.mjs", import.meta.url).href
  );
  const hooks = new Map<string, (event: unknown, ctx: unknown) => void>();
  registerNetworkObservation({
    on: (name: string, handler: (event: unknown, ctx: unknown) => void) =>
      hooks.set(name, handler),
  });
  const server = createServer((req, res) => {
    req.resume();
    res.write("hello");
    res.end(" world");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const frames: Array<{ sent: number; received: number; state: string }> = [];
  const ctx = {
    model: { baseUrl },
    ui: {
      setStatus: (key: string, message: string) => {
        if (key === "linger.network") frames.push(JSON.parse(message));
      },
    },
  };
  try {
    hooks.get("before_provider_request")?.({}, ctx);
    const post = async (path: string) =>
      (
        await fetch(baseUrl + path, { method: "POST", body: "private request" })
      ).text();
    await post("/other");
    expect(frames).toHaveLength(0);
    expect(await post("/v1/chat/completions?key=canary")).toBe("hello world");
    expect(frames.reduce((n, e) => n + e.sent, 0)).toBe(15);
    expect(frames.reduce((n, e) => n + e.received, 0)).toBe(11);
    expect(frames.at(-1)?.state).toBe("complete");
    expect(JSON.stringify(frames)).not.toMatch(
      /canary|hello|private|chat|completions/,
    );
    hooks.get("agent_end")?.({}, ctx);
    const count = frames.length;
    await post("/v1/chat/completions");
    expect(frames.length).toBe(count);
  } finally {
    hooks.get("agent_end")?.({}, ctx);
    server.close();
  }
});
