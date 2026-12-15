import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

import {
  addPane,
  emptyLayout,
  paneFor,
  panes,
  restoreLayout,
  type Layout,
} from "./terminal-layout";
import { createMockClient, sampleTerminal } from "./terminal-test-fixtures";
import {
  recoverKept,
  sharedLayout,
  useWorkbenchLayout,
} from "./workbench-layout";
import { HerdrCoreApiError, type HerdrCoreClient } from "./api";

const term = sampleTerminal({ address: "t1", keep: true, pid: 45 });
const first = paneFor("core", term, true);
const second = paneFor(
  "core",
  sampleTerminal({ address: "t2", pid: 32 }),
  true,
);
const local = addPane(emptyLayout, first);

function mount(client: HerdrCoreClient, initial = local) {
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
  return renderHook(
    ({ dragging, open }) => {
      const [layout, setLayout] = useState<Layout>(initial);
      useWorkbenchLayout(
        client,
        "account.tenant.pc",
        "core",
        layout,
        setLayout,
        open,
        dragging,
      );
      return { layout, setLayout };
    },
    {
      initialProps: { dragging: false, open: true },
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={cache}>{children}</QueryClientProvider>
      ),
    },
  );
}

describe("linger-workbench document", () => {
  it("migrates once, scopes the CAS and never publishes input grants", async () => {
    const client = createMockClient({
      getDoc: vi.fn().mockResolvedValue({ version: 0, value: null }),
      putDoc: vi.fn().mockResolvedValue({ version: 1 }),
    });
    const view = mount(client);
    await waitFor(() => expect(client.putDoc).toHaveBeenCalledTimes(1));
    expect(client.putDoc).toHaveBeenCalledWith(
      "linger-workbench",
      { schema: 1, layouts: { "account.tenant.pc": sharedLayout(local) } },
      { version: 0 },
    );
    expect(first.owned).toBe(true);
    expect(
      JSON.stringify(sharedLayout(restoreLayout(JSON.stringify(local)))),
    ).toBe(JSON.stringify(sharedLayout(local)));
    expect(sharedLayout(local).projects[0]!.tabs[0]!.tree).toMatchObject({
      owned: false,
    });
    view.rerender({ dragging: true, open: true });
    act(() =>
      view.result.current.setLayout(addPane(local, second, "horizontal")),
    );
    expect(client.putDoc).toHaveBeenCalledTimes(1);
    view.rerender({ dragging: false, open: true });
    await waitFor(() => expect(client.putDoc).toHaveBeenCalledTimes(2));
    expect(client.putDoc).toHaveBeenLastCalledWith(
      "linger-workbench",
      expect.anything(),
      { version: 1 },
    );
  });

  it("hydrates another viewer's splits read-only and retains matching local receipts", async () => {
    const remote = addPane(local, second, "vertical");
    const client = createMockClient({
      getDoc: vi.fn().mockResolvedValue({
        version: 3,
        value: { schema: 1, layouts: { "account.tenant.pc": remote } },
      }),
    });
    const view = mount(client);
    await waitFor(() =>
      expect(
        view.result.current.layout.projects[0]!.tabs[0]!.tree,
      ).toMatchObject({ axis: "vertical" }),
    );
    expect(
      panes(view.result.current.layout.projects[0]!.tabs[0]!.tree).map(
        (p) => p.owned,
      ),
    ).toEqual([true, false]);
    expect(client.putDoc).not.toHaveBeenCalled();
  });

  it("does not restore a local grant for the same ID at a different address", async () => {
    const remote = addPane(emptyLayout, { ...first, address: "other" });
    const client = createMockClient({
      getDoc: vi.fn().mockResolvedValue({
        version: 3,
        value: { schema: 1, layouts: { "account.tenant.pc": remote } },
      }),
    });
    const view = mount(client);
    await waitFor(() =>
      expect(view.result.current.layout).toEqual(sharedLayout(remote)),
    );
    expect(client.putDoc).not.toHaveBeenCalled();
  });

  it("does not publish local changes while the workspace is closed", async () => {
    const client = createMockClient({
      getDoc: vi.fn().mockResolvedValue({ version: 0, value: null }),
      putDoc: vi.fn().mockResolvedValue({ version: 1 }),
    });
    const view = mount(client);
    await waitFor(() => expect(client.putDoc).toHaveBeenCalledOnce());
    view.rerender({ dragging: false, open: false });
    act(() => view.result.current.setLayout(addPane(local, second)));
    expect(client.putDoc).toHaveBeenCalledOnce();
  });

  it("stops polling unsupported docs and retries on reopen", async () => {
    vi.useFakeTimers();
    const client = createMockClient({
      getDoc: vi.fn().mockRejectedValue(
        new HerdrCoreApiError({
          status: 501,
          kind: "not_implemented",
          message: "No document service",
        }),
      ),
    });
    const view = mount(client);
    try {
      await act(() => vi.advanceTimersByTimeAsync(31_000));
      expect(client.getDoc).toHaveBeenCalledOnce();
      view.rerender({ dragging: false, open: false });
      view.rerender({ dragging: false, open: true });
      await act(() => vi.advanceTimersByTimeAsync(1));
      expect(client.getDoc).toHaveBeenCalledTimes(2);
    } finally {
      view.unmount();
      vi.useRealTimers();
    }
  });

  it("refetches after a CAS conflict and preserves unrelated scopes and new local tabs", async () => {
    const getDoc = vi
      .fn()
      .mockResolvedValueOnce({
        version: 1,
        value: {
          schema: 1,
          layouts: { "account.tenant.pc": sharedLayout(local) },
        },
      })
      .mockResolvedValue({
        version: 2,
        value: {
          schema: 1,
          layouts: { other: local, "account.tenant.pc": emptyLayout },
        },
      });
    const client = createMockClient({
      getDoc,
      putDoc: vi
        .fn()
        .mockRejectedValueOnce({ status: 409 })
        .mockResolvedValue({ version: 3 }),
    });
    const view = mount(client);
    await waitFor(() => expect(getDoc).toHaveBeenCalled());
    act(() => view.result.current.setLayout(addPane(local, second)));
    await waitFor(() => expect(client.putDoc).toHaveBeenCalledTimes(2));
    expect(client.putDoc).toHaveBeenLastCalledWith(
      "linger-workbench",
      {
        schema: 1,
        layouts: {
          other: local,
          "account.tenant.pc": sharedLayout(addPane(emptyLayout, second)),
        },
      },
      { version: 2 },
    );
  });

  it("keeps the local fallback when docs are unavailable or unrecognized", async () => {
    for (const getDoc of [
      vi.fn().mockRejectedValue({ status: 404 }),
      vi.fn().mockResolvedValue({ version: 2, value: { schema: 9 } }),
    ]) {
      const client = createMockClient({ getDoc });
      const view = mount(client);
      await waitFor(() => expect(getDoc).toHaveBeenCalledOnce());
      expect(view.result.current.layout).toEqual(local);
      expect(client.putDoc).not.toHaveBeenCalled();
      view.unmount();
    }
  });

  it("reattaches a kept session after a PID change without inheriting its grant", () => {
    const restarted = { ...term, pid: 91 };
    const result = recoverKept(local, "core", [restarted]);
    const next = paneFor("core", restarted);
    expect(result.projects[0]!.tabs[0]).toMatchObject({
      active: next.id,
      tree: { id: next.id, owned: false },
    });
    expect(
      recoverKept(local, "core", [{ ...restarted, created_ms: 500 }]),
    ).toBe(local);
    expect(recoverKept(local, "other", [restarted])).toBe(local);
    expect(recoverKept(local, "core", [{ ...restarted, keep: false }])).toBe(
      local,
    );
  });
});
