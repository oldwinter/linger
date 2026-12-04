import { expect, it, vi } from "vitest";

import { ConnectorOAuth } from "./connector-oauth.js";

it("accepts only the assigned browser callback and consumes it once", async () => {
  const oauth = new ConnectorOAuth();
  const returned = vi.fn();
  try {
    const callback = new URL(await oauth.prepare(returned));
    expect(callback.hostname).toBe("127.0.0.1");
    const wrong = new URL("wrong", callback);
    expect((await fetch(wrong)).status).toBe(404);
    expect((await fetch(callback, { method: "POST" })).status).toBe(404);
    expect(returned).not.toHaveBeenCalled();

    callback.searchParams.set("connected_account_id", "ca_returned");
    const response = await fetch(callback);
    expect(response.status).toBe(200);
    expect(response.headers.get("content-security-policy")).toContain(
      "frame-ancestors 'none'",
    );
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    expect(response.headers.get("x-frame-options")).toBe("DENY");
    expect(await response.text()).toContain("back to Linger");
    expect(returned).toHaveBeenCalledExactlyOnceWith("ca_returned");
    expect((await fetch(callback)).status).toBe(404);
  } finally {
    oauth.stop();
  }
});

it("resets cleanly on stop() so subsequent prepare() starts a fresh loopback listener", async () => {
  const oauth = new ConnectorOAuth();
  const firstCallback = new URL(await oauth.prepare(vi.fn()));
  oauth.stop();

  const secondReturned = vi.fn();
  try {
    const secondCallback = new URL(await oauth.prepare(secondReturned));
    expect(secondCallback.pathname).not.toBe(firstCallback.pathname);
    secondCallback.searchParams.set("connected_account_id", "ca_second");
    const res = await fetch(secondCallback);
    expect(res.status).toBe(200);
    expect(secondReturned).toHaveBeenCalledExactlyOnceWith("ca_second");
  } finally {
    oauth.stop();
  }
});
