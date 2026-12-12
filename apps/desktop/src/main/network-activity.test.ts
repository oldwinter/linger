import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, expect, it } from "vitest";
import {
  NetworkActivityBridge,
  observeDesktop,
  withUpdatePeer,
  desktopActivity,
} from "./network-activity.js";

afterEach(() => {
  desktopActivity(true);
});
it("leaves update redirects and streams intact and keeps only safe metadata", async () => {
  const server = createServer((req, res) => {
    if (req.url === "/redirect") {
      res.writeHead(302, { location: "/private?file=secret" });
      res.end();
      return;
    }
    res.write("update");
    res.end("-manifest");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  try {
    const request = observeDesktop(fetch);
    const redirect = await request(base + "/redirect", { redirect: "manual" });
    expect(redirect.status).toBe(302);
    expect(redirect.url).toBe(base + "/redirect");
    await redirect.body?.cancel();
    const response = await request(base + redirect.headers.get("location"));
    expect(await response.text()).toBe("update-manifest");
    const events = desktopActivity(false);
    expect(events.reduce((n, e) => n + e.received, 0)).toBe(15);
    expect(events.some((e) => e.state === "redirect")).toBe(true);
    expect(JSON.stringify(events)).not.toMatch(/private|secret|manifest/);
    expect(desktopActivity(true)).toEqual([]);
  } finally {
    server.close();
  }
});
it("distinguishes a verified loopback hop from no peer evidence", async () => {
  for (const [peer, expected] of [
    ["127.0.0.1", "proxy"],
    ["::1", "proxy"],
    [undefined, "unknown"],
    ["192.168.0.2", "lan"],
  ] as const) {
    const request = observeDesktop(async () =>
      withUpdatePeer(new Response("body"), peer),
    );
    await (await request("https://github.com/")).text();
    expect(desktopActivity(false).at(-1)?.boundary).toBe(expected);
  }
});

it("never converts a failed update into a success", async () => {
  const failure = new Error("private");
  const request = observeDesktop(async () => {
    throw failure;
  });
  await expect(request("https://private.example/file")).rejects.toBe(failure);
  const events = desktopActivity(false);
  expect(events.at(-1)?.state).toBe("failed");
  expect(JSON.stringify(events)).not.toContain("private");
});

it("keeps daemon observations on the installed window and correlates one reply", async () => {
  const requests: object[] = [];
  const bridge = new NetworkActivityBridge((message) => {
    requests.push(message);
    return true;
  });
  expect(await bridge.read(true, async () => false)).toBeNull();
  expect(await bridge.read("clear", async () => true)).toBeNull();
  expect(requests).toEqual([]);
  const pending = bridge.read(false, async () => true);
  await Promise.resolve();
  const req = requests[0] as { type: string; id: string };
  expect(req.type).toBe("network.snapshot");
  expect(bridge.receive({ type: "status" })).toBe(false);
  bridge.receive({ type: req.type, id: "other", events: [1] });
  bridge.receive({ ...req, events: [2] });
  expect(await pending).toEqual({ updates: [], daemon: [2] });
  const offline = new NetworkActivityBridge(() => false);
  expect(await offline.read(true, async () => true)).toEqual({
    updates: [],
    daemon: null,
  });
});
