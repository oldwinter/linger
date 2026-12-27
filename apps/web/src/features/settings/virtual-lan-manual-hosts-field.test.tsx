import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { expect, it, vi } from "vitest";

import { AirgapProvider } from "@/features/airgap/airgap-context";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { relayNodesQueryKey } from "./phone-queries";
import { AwayFromWifiSection } from "./relay-nodes-section";
import { VirtualLanManualHostsField } from "./virtual-lan-manual-hosts-field";

const input = () =>
  screen.getByRole("textbox", { name: "Manual virtual LAN addresses" });
const button = (name: string) => screen.getByRole("button", { name });
const save = () => button("Save addresses");
const edit = (value: string) =>
  fireEvent.change(input(), { target: { value } });
const snapshot = (...hosts: string[]) => ({
  items: [],
  manual_virtual_net_hosts: hosts,
});

it("keeps a draft across a 10s Relay refresh and cancels to the latest list without writing", async () => {
  vi.useFakeTimers();
  const runtime = createTestTeamHubRuntime();
  const cache = new QueryClient();
  cache.setQueryData(relayNodesQueryKey(), snapshot("alpha.example"));
  const read = vi
    .fn()
    .mockReturnValueOnce(snapshot("beta.example"))
    .mockReturnValue(snapshot("gamma.example"));
  const write = vi.fn();
  runtime.server.on("GET", "/v0/mobile/relays", read);
  runtime.server.on("PATCH", "/v0/mobile/relays", write);
  const view = render(
    <QueryClientProvider client={cache}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <AirgapProvider initialState={{ enabled: false }}>
          <AwayFromWifiSection />
        </AirgapProvider>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  try {
    edit("draft.example");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9_999);
    });
    expect(read).not.toHaveBeenCalled();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5);
    });
    expect(read).toHaveBeenCalledTimes(1);
    expect(cache.getQueryData(relayNodesQueryKey())).toEqual(
      snapshot("beta.example"),
    );
    expect(input()).toHaveValue("draft.example");
    expect(save()).toBeEnabled();
    fireEvent.click(button("Cancel"));
    expect(input()).toHaveValue("beta.example");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });
    expect(input()).toHaveValue("gamma.example");
    expect(save()).toBeDisabled();
    expect(write).not.toHaveBeenCalled();
  } finally {
    view.unmount();
    cache.clear();
    vi.useRealTimers();
  }
});

function editor() {
  const runtime = createTestTeamHubRuntime();
  const cache = new QueryClient();
  const onSaved = vi.fn();
  let finish!: (value: unknown) => void;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  const write = vi.fn(() => pending);
  runtime.server.on("PATCH", "/v0/mobile/relays", write);
  function field(
    host: string,
    idPrefix = "phones-settings",
    owner = runtime,
    queries = cache,
  ) {
    return (
      <QueryClientProvider client={queries}>
        <TeamHubRuntimeProvider runtime={owner}>
          <VirtualLanManualHostsField
            detectedVpnAddresses={[]}
            idPrefix={idPrefix}
            onSaved={onSaved}
            savedManualHosts={[host]}
          />
        </TeamHubRuntimeProvider>
      </QueryClientProvider>
    );
  }
  const view = render(field("alpha.example"));
  return { cache, field, finish, onSaved, runtime, view, write };
}

it("preserves invalid text until Escape and follows refreshes after reverting an edit", () => {
  const { view, field, write } = editor();
  edit("bad.example:123");
  fireEvent.click(save());
  view.rerender(field("beta.example"));
  expect(input()).toHaveValue("bad.example:123");
  expect(screen.getByRole("alert")).toHaveTextContent("bad.example:123");
  fireEvent.keyDown(input(), { key: "Escape" });
  expect(input()).toHaveValue("beta.example");
  expect(screen.queryByRole("alert")).toBeNull();
  edit("draft.example");
  edit("beta.example");
  view.rerender(field("gamma.example"));
  expect(input()).toHaveValue("gamma.example");
  expect(write).not.toHaveBeenCalled();
});

it("retains failed edits for retry and adopts a normalized response before the parent refresh", async () => {
  const { view, field, runtime, write, finish, onSaved, cache } = editor();
  edit("Draft.example");
  fireEvent.click(save());
  await waitFor(() => expect(write).toHaveBeenCalledOnce());
  view.rerender(field("other.example"));
  finish(teamHubErrorResponse(503, "UNAVAILABLE"));
  expect(await screen.findByRole("alert")).toBeVisible();
  expect(input()).toHaveValue("Draft.example");
  expect(save()).toBeEnabled();
  runtime.server.on("PATCH", "/v0/mobile/relays", () =>
    snapshot("draft.example"),
  );
  fireEvent.click(save());
  await waitFor(() => expect(onSaved).toHaveBeenCalledWith(["draft.example"]));
  expect(input()).toHaveValue("draft.example");
  expect(cache.getQueryState(relayNodesQueryKey())).toMatchObject({
    data: snapshot("draft.example"),
    isInvalidated: true,
  });
  expect(save()).toBeDisabled();
  view.rerender(field("draft.example"));
  view.rerender(field("next.example"));
  expect(input()).toHaveValue("next.example");
  expect(screen.queryByRole("status")).toBeNull();
});

it.each(["save", "clear"])(
  "never rolls a newer edit back after a pending %s",
  async (operation) => {
    const { view, field, finish, write, onSaved } = editor();
    edit("first.example");
    fireEvent.click(operation === "save" ? save() : button("Clear"));
    await waitFor(() => expect(write).toHaveBeenCalledOnce());
    expect(input()).toBeEnabled();
    edit("newer.example");
    fireEvent.keyDown(input(), { key: "Enter" });
    view.rerender(field("remote.example"));
    const result = operation === "save" ? ["first.example"] : [];
    finish(snapshot(...result));
    await waitFor(() => expect(onSaved).toHaveBeenCalledWith(result));
    expect(write).toHaveBeenCalledOnce();
    expect(input()).toHaveValue("newer.example");
    expect(screen.queryByRole("status")).toBeNull();
    fireEvent.click(button("Cancel"));
    expect(input()).toHaveValue(result.join(", "));
  },
);

it("follows new snapshots once polling catches up to the local edit", () => {
  const { view, field } = editor();
  edit("other.example");
  view.rerender(field("other.example"));
  expect(save()).toBeDisabled();
  view.rerender(field("latest.example"));
  expect(input()).toHaveValue("latest.example");
});

it.each(["success", "failure"])(
  "preserves a return to the old value during a pending save on %s",
  async (result) => {
    const { view, field, write, finish, cache } = editor();
    edit("first.example");
    fireEvent.click(save());
    edit("alpha.example");
    await waitFor(() => expect(write).toHaveBeenCalledOnce());
    finish(
      result === "success"
        ? snapshot("first.example")
        : teamHubErrorResponse(503, "UNAVAILABLE"),
    );
    await waitFor(() => expect(cache.isMutating()).toBe(0));
    expect(input()).toHaveValue("alpha.example");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    view.rerender(field("next.example"));
    expect(input()).toHaveValue(
      result === "success" ? "alpha.example" : "next.example",
    );
  },
);

it.each(["prefix", "client", "cache"])(
  "isolates drafts and late save side effects on a %s change",
  async (scope) => {
    const { view, field, cache, finish, write, onSaved, runtime } = editor();
    edit("old.example");
    fireEvent.click(save());
    await waitFor(() => expect(write).toHaveBeenCalledOnce());
    view.rerender(
      field(
        "alpha.example",
        scope === "prefix" ? "companion-remote" : "phones-settings",
        scope === "client" ? createTestTeamHubRuntime() : runtime,
        scope === "cache" ? new QueryClient() : cache,
      ),
    );
    expect(input()).toHaveValue("alpha.example");
    expect(input()).toBeEnabled();
    edit("current.example");
    finish(snapshot("old.example"));
    await waitFor(() => expect(cache.isMutating()).toBe(0));
    expect(input()).toHaveValue("current.example");
    expect(cache.getQueryData(relayNodesQueryKey())).toBeUndefined();
    expect(onSaved).not.toHaveBeenCalled();
  },
);
