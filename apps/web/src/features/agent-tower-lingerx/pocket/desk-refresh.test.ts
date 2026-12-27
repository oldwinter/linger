// @vitest-environment jsdom
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { expect, it, vi } from "vitest";
import { deskRefresh } from "./desk-refresh";

const queryKey = ["teamhub", "north", "inbox"] as const;
function deferred() {
  let finish!: (value: string) => void;
  const promise = new Promise<string>((resolve) => {
    finish = resolve;
  });
  return { finish, promise };
}
it.each([false, true])(
  "starts a new read even with a poll in flight (has cache: %s)",
  async (warm) => {
    const client = new QueryClient();
    const poll = deferred();
    const load = vi
      .fn()
      .mockReturnValueOnce(poll.promise)
      .mockResolvedValue("resolved");
    if (warm) client.setQueryData(queryKey, "pending");
    const observer = new QueryObserver(client, {
      queryKey,
      queryFn: load,
      retry: false,
    });
    const stop = observer.subscribe(() => {});
    try {
      expect(load).toHaveBeenCalledOnce();
      const read = deskRefresh(client, [queryKey]);
      const result = read.refresh();
      poll.finish("pending");
      expect(await result).toBe(true);
      expect(load).toHaveBeenCalledTimes(2);
      expect(client.getQueryData(queryKey)).toBe("resolved");
      expect(read.current()).toBe(true);
    } finally {
      stop();
      client.clear();
    }
  },
);

it("requires all active reads to finish successfully even if the cached value has the same timestamp", async () => {
  vi.useFakeTimers();
  const client = new QueryClient();
  const rooms = ["teamhub", "north", "rooms"] as const;
  const pending = deferred();
  const stops = [queryKey, rooms].map((key) => {
    client.setQueryData(key, "unchanged");
    return new QueryObserver(client, {
      queryKey: key,
      staleTime: Infinity,
      retry: false,
      queryFn: () =>
        key === rooms ? pending.promise : Promise.resolve("unchanged"),
    }).subscribe(() => {});
  });
  try {
    const read = deskRefresh(client, [queryKey, rooms]);
    const result = read.refresh();
    await vi.advanceTimersByTimeAsync(4001);
    expect(await result).toBe(false);
    expect(read.current()).toBe(false);
    pending.finish("unchanged");
    await vi.advanceTimersByTimeAsync(10);
    expect(read.current()).toBe(true);
  } finally {
    stops.forEach((stop) => stop());
    client.clear();
    vi.useRealTimers();
  }
});

it("blocks a cached approval when rechecking the directory fails", async () => {
  const client = new QueryClient();
  client.setQueryData(queryKey, "pending");
  const observer = new QueryObserver(client, {
    queryKey,
    staleTime: Infinity,
    retry: false,
    queryFn: async () => {
      throw new Error("denied");
    },
  });
  const stop = observer.subscribe(() => {});
  try {
    const read = deskRefresh(client, [queryKey]);
    expect(await read.refresh()).toBe(false);
    expect(read.current()).toBe(false);
  } finally {
    stop();
    client.clear();
  }
});
