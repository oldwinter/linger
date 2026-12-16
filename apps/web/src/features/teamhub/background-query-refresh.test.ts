import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { refreshQueriesInBackground } from "./background-query-refresh";
import { TeamHubError } from "./teamhub-error";

afterEach(() => vi.useRealTimers());

it("retries a failed active refresh without another event and stops after unmount", async () => {
  vi.useFakeTimers();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const queryKey = ["retry"];
  client.setQueryData(queryKey, "old");
  const queryFn = vi
    .fn()
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue("new");
  const observer = new QueryObserver(client, {
    queryKey,
    queryFn,
    staleTime: Infinity,
  });
  const stop = observer.subscribe(() => undefined);
  await refreshQueriesInBackground(client, { queryKey });
  await vi.advanceTimersByTimeAsync(0);
  expect(client.getQueryState(queryKey)?.isInvalidated).toBe(true);
  await vi.advanceTimersByTimeAsync(1000);
  expect(client.getQueryData(queryKey)).toBe("new");
  expect(queryFn).toHaveBeenCalledTimes(2);
  queryFn.mockRejectedValue(new Error("offline"));
  await refreshQueriesInBackground(client, { queryKey });
  await vi.advanceTimersByTimeAsync(0);
  stop();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(queryFn).toHaveBeenCalledTimes(3);
  expect(client.getQueryState(queryKey)?.isInvalidated).toBe(true);
  client.clear();
});

it("coalesces dirty hints during an older request and does not resurrect cleared queries", async () => {
  vi.useFakeTimers();
  const client = new QueryClient();
  const queryKey = ["coalesce"];
  client.setQueryData(queryKey, "old");
  let release!: (value: string) => void;
  const queryFn = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<string>((resolve) => {
          release = resolve;
        }),
    )
    .mockResolvedValue("latest");
  const observer = new QueryObserver(client, {
    queryKey,
    queryFn,
    staleTime: Infinity,
  });
  const stop = observer.subscribe(() => undefined);
  const initial = client.refetchQueries({ queryKey });
  await Promise.all(
    Array.from({ length: 20 }, () =>
      refreshQueriesInBackground(client, { queryKey }),
    ),
  );
  expect(queryFn).toHaveBeenCalledOnce();
  release("older request");
  await initial;
  await vi.advanceTimersByTimeAsync(0);
  expect(queryFn).toHaveBeenCalledTimes(2);
  expect(client.getQueryData(queryKey)).toBe("latest");
  queryFn.mockRejectedValue(new Error("offline"));
  await refreshQueriesInBackground(client, { queryKey });
  client.clear();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(client.getQueryCache().findAll()).toHaveLength(0);
  stop();
});

it.each([
  [
    "403 FORBIDDEN",
    new TeamHubError({
      code: "FORBIDDEN",
      message: "forbidden",
      status: 403,
      retryable: false,
    }),
  ],
  [
    "409 ANTIGRAVITY_VAULT_UNSUPPORTED",
    new TeamHubError({
      code: "ANTIGRAVITY_VAULT_UNSUPPORTED",
      message: "unsupported",
      status: 409,
      retryable: false,
    }),
  ],
])(
  "stops background retry loops on permanent %s errors while continuing to retry transient failures",
  async (_label, permanentError) => {
    vi.useFakeTimers();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const queryKey = ["antigravity-accounts", _label];
    const queryFn = vi.fn().mockRejectedValue(permanentError);
    const observer = new QueryObserver(client, {
      queryKey,
      queryFn,
      staleTime: Infinity,
      retry: false,
    });
    const stop = observer.subscribe(() => undefined);
    await vi.advanceTimersByTimeAsync(0);
    expect(queryFn).toHaveBeenCalledTimes(1);

    await refreshQueriesInBackground(client, { queryKey });
    await vi.advanceTimersByTimeAsync(0);
    expect(queryFn).toHaveBeenCalledTimes(2);

    // No backoff retries should fire after a permanent error.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(queryFn).toHaveBeenCalledTimes(2);
    stop();

    // Transient TeamHubError (503 retryable) must still retry on backoff.
    const transientKey = ["antigravity-accounts-transient", _label];
    const transientFn = vi
      .fn()
      .mockRejectedValueOnce(
        new TeamHubError({
          code: "ANTIGRAVITY_VAULT_UNAVAILABLE",
          message: "unavailable",
          status: 503,
          retryable: true,
        }),
      )
      .mockResolvedValue({ ok: true });
    client.setQueryData(transientKey, { ok: false });
    const transientObserver = new QueryObserver(client, {
      queryKey: transientKey,
      queryFn: transientFn,
      staleTime: Infinity,
      retry: false,
    });
    const stopTransient = transientObserver.subscribe(() => undefined);
    await refreshQueriesInBackground(client, { queryKey: transientKey });
    await vi.advanceTimersByTimeAsync(0);
    expect(transientFn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(transientFn).toHaveBeenCalledTimes(2);
    expect(client.getQueryData(transientKey)).toEqual({ ok: true });
    stopTransient();
    client.clear();
  },
);
