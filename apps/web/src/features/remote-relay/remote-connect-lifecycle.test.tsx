// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { formatPairUri } from "./pair-uri";
import { RelayMuxClient } from "./relay-mux-client";
import * as helpers from "./remote-connect-helpers";
import { RemoteConnectPage } from "./remote-connect-page";

const uri = formatPairUri({
  name: "Test desktop",
  hostKey: "01".repeat(32),
  invite: "test_invite",
  relays: [{ id: "test", url: "wss://relay.invalid", label: "Test relay" }],
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(RelayMuxClient, "connectWithPairUri").mockRejectedValue(
    new Error("Unexpected connection"),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

function startHandshake(pending = false) {
  let accept!: (client: RelayMuxClient) => void;
  let reject!: (error: Error) => void;
  let close: ((error: Error) => void) | undefined;
  let approve!: () => void;
  const approval = new Promise<void>((resolve) => {
    approve = resolve;
  });
  const client = {
    welcome: { name: "Test desktop" },
    routeTier: "relay",
    isClosed: () => false,
    isPending: () => pending,
    getConfirmationCode: () => "123456",
    waitApproved: vi.fn(() => approval),
    requestJson: vi.fn().mockResolvedValue({ items: [] }),
    disconnect: vi.fn(() => close?.(new Error("Disconnected"))),
  };
  vi.mocked(RelayMuxClient.connectWithPairUri).mockImplementationOnce(
    ({ onClose }) => {
      close = onClose;
      return new Promise<RelayMuxClient>((resolve, fail) => {
        accept = resolve;
        reject = fail;
      });
    },
  );
  fireEvent.change(screen.getByLabelText("Pairing URI"), {
    target: { value: uri },
  });
  fireEvent.click(screen.getByRole("button", { name: "Connect Encrypted" }));
  return {
    client,
    succeed: () => accept(client as unknown as RelayMuxClient),
    fail: () => reject(new Error("Not available")),
    approve,
    close: () => close?.(new Error("Connection lost")),
  };
}

it.each([false, true])(
  "releases a late handshake without starting workspace or approval work (pending=%s)",
  async (pending) => {
    const first = render(<RemoteConnectPage />);
    const stale = startHandshake(pending);
    first.unmount();

    const next = render(
      <StrictMode>
        <RemoteConnectPage />
      </StrictMode>,
    );
    const current = startHandshake();
    await act(async () => current.succeed());
    await act(async () => stale.succeed());
    expect(stale.client.disconnect).toHaveBeenCalledTimes(1);
    expect(stale.client.waitApproved).not.toHaveBeenCalled();
    expect(stale.client.requestJson).not.toHaveBeenCalled();
    expect(current.client.disconnect).not.toHaveBeenCalled();
    expect(current.client.requestJson).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("e2ee-lock-badge")).toBeVisible();
    next.unmount();
    expect(current.client.disconnect).toHaveBeenCalledTimes(1);
  },
);

it("ignores an unmounted rejection but reports a live failure and permits retry", async () => {
  const classify = vi.spyOn(helpers, "classifyConnectionError");
  const first = render(<RemoteConnectPage />);
  const stale = startHandshake();
  first.unmount();
  await act(async () => stale.fail());
  expect(classify).not.toHaveBeenCalled();
  expect(stale.client.disconnect).not.toHaveBeenCalled();

  render(<RemoteConnectPage />);
  const failed = startHandshake();
  await act(async () => failed.fail());
  expect(screen.getByRole("alert")).toBeVisible();
  expect(classify).toHaveBeenCalledTimes(1);
  const retry = startHandshake();
  await act(async () => retry.succeed());
  expect(screen.queryByRole("alert")).toBeNull();
  expect(retry.client.requestJson).toHaveBeenCalledTimes(1);
});

it("keeps a new attempt independent of cancellation and late approval", async () => {
  render(<RemoteConnectPage />);
  const previous = startHandshake(true);
  await act(async () => previous.succeed());
  fireEvent.click(screen.getByRole("button", { name: "Cancel & Wipe Keys" }));
  expect(previous.client.disconnect).toHaveBeenCalledTimes(1);
  const current = startHandshake(true);
  await act(async () => {
    previous.approve();
    previous.close();
    current.succeed();
  });
  expect(previous.client.requestJson).not.toHaveBeenCalled();
  expect(current.client.requestJson).not.toHaveBeenCalled();
  expect(screen.getByTestId("pending-confirmation-code")).toBeVisible();
  await act(async () => current.approve());
  expect(current.client.requestJson).toHaveBeenCalledTimes(1);
  expect(current.client.disconnect).not.toHaveBeenCalled();
  fireEvent.click(
    screen.getByRole("button", { name: "Disconnect & Wipe Keys" }),
  );
  expect(current.client.disconnect).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("alert")).toBeNull();
});

it("does not adopt a connection that closed before handoff or disturb its replacement", async () => {
  render(<RemoteConnectPage />);
  const stale = startHandshake();
  act(() => stale.close());
  expect(screen.getByRole("alert")).toBeVisible();
  const next = startHandshake();
  await act(async () => stale.succeed());
  expect(stale.client.requestJson).not.toHaveBeenCalled();
  expect(next.client.disconnect).not.toHaveBeenCalled();
  await act(async () => next.succeed());
  expect(next.client.requestJson).toHaveBeenCalledTimes(1);
  expect(screen.getByTestId("e2ee-lock-badge")).toBeVisible();
});
