import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DesktopIMessageCard,
  DesktopIMessageDetail,
  iMessageStatusMeta,
} from "./desktop-imessage-card";
import type {
  DesktopIMessageApi,
  DesktopIMessageSetResult,
  DesktopIMessageStatus,
} from "./desktop-imessage";
import { useDesktopIMessage } from "./desktop-imessage-hook";

const STATUS: DesktopIMessageStatus = {
  enabled: false,
  handles: [],
  runtime: "missing",
  fullDisk: "denied",
  messagesAutomation: "unknown",
  iMessageSignedIn: "unknown",
  ready: false,
  bridge: "stopped",
};

function install(status: Partial<DesktopIMessageStatus> = {}) {
  let push: (next: DesktopIMessageStatus) => void = () => {};
  const current = { ...STATUS, ...status };
  const api = {
    getStatus: vi.fn(async () => current),
    onStatus: vi.fn((callback: (next: DesktopIMessageStatus) => void) => {
      push = callback;
      return () => {};
    }),
    set: vi.fn(
      async (patch: {
        enabled?: boolean;
        handles?: string[];
      }): Promise<DesktopIMessageSetResult> => ({
        ok: true,
        status: { ...current, ...patch },
      }),
    ),
    act: vi.fn(async () => current),
  } satisfies DesktopIMessageApi;
  (window as { lingerDesktop?: unknown }).lingerDesktop = { imessage: api };
  return { api, push: (next: DesktopIMessageStatus) => push(next) };
}

afterEach(() => {
  delete (window as { lingerDesktop?: unknown }).lingerDesktop;
});

describe("DesktopIMessageCard", () => {
  it("renders nothing without the desktop iMessage API", () => {
    (window as { lingerDesktop?: unknown }).lingerDesktop = {};
    const { container } = render(<DesktopIMessageCard />);
    expect(container).toBeEmptyDOMElement();
  });

  it("explains the Apple ID before turning iMessage on and hides collapse controls while off", async () => {
    const { api } = install();
    render(<DesktopIMessageCard />);
    const toggle = await screen.findByRole("switch", { name: "Use iMessage" });
    expect(screen.queryAllByRole("button", { name: /iMessage/i })).toEqual([]);
    fireEvent.click(toggle);
    expect(api.set).not.toHaveBeenCalled();
    expect(
      screen.getByRole("dialog", { name: "A second Apple ID is required" }),
    ).toHaveTextContent(
      "LingerX needs a separate Apple ID on this Mac to receive messages from your iPhone.",
    );
    fireEvent.click(screen.getByRole("button", { name: "Messages" }));
    expect(api.act).toHaveBeenCalledWith("open_messages");

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(api.set).not.toHaveBeenCalled();

    fireEvent.click(toggle);
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(api.set).toHaveBeenCalledWith({ enabled: true });
    await vi.waitFor(() => expect(toggle).toBeChecked());
    expect(
      screen.getAllByRole("button", { name: /iMessage/i, expanded: true })
        .length,
    ).toBeGreaterThan(0);
  });

  it("offers only the next setup step", async () => {
    const { api, push } = install({
      enabled: true,
      runtime: "failed",
      runtimeError: "checksum_mismatch",
    });
    render(<DesktopIMessageCard />);
    const steps = await screen.findByRole("list", { name: "Setup" });
    expect(steps).toHaveTextContent("Download damaged. Retry.");
    expect(screen.queryByRole("button", { name: "Open Settings" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(api.act).toHaveBeenCalledWith("retry_install");

    act(() => push({ ...STATUS, enabled: true, runtime: "ready" }));
    fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
    expect(api.act).toHaveBeenCalledWith("open_full_disk_settings");

    act(() =>
      push({
        ...STATUS,
        enabled: true,
        runtime: "ready",
        fullDisk: "granted",
        messagesAutomation: "denied",
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
    expect(api.act).toHaveBeenCalledWith("open_automation_settings");
  });

  it("pairs a phone with a QR code once setup is done", async () => {
    const ready = {
      enabled: true,
      runtime: "ready" as const,
      fullDisk: "granted" as const,
      messagesAutomation: "granted" as const,
      iMessageSignedIn: "yes" as const,
      iMessageAccount: "anotherme@icloud.com",
    };
    const { api, push } = install(ready);
    render(<DesktopIMessageCard />);
    await vi.waitFor(() =>
      expect(api.act).toHaveBeenCalledWith("start_pairing"),
    );
    expect(screen.queryByRole("list", { name: "Setup" })).toBeNull();

    act(() =>
      push({
        ...STATUS,
        ...ready,
        pairing: { code: "4821", expiresAt: "2026-12-02T10:00:00Z" },
      }),
    );
    expect(
      screen.getByRole("img", { name: "QR code to message Another Me" }),
    ).toBeVisible();
    expect(
      screen.getByText(
        "Make sure your iPhone isn't signed in with anotherme@icloud.com.",
      ),
    ).toBeVisible();

    // The code came back from this Mac's own Apple ID.
    act(() =>
      push({
        ...STATUS,
        ...ready,
        pairing: {
          code: "4821",
          expiresAt: "2026-12-02T10:00:00Z",
          sameAppleId: true,
        },
      }),
    );
    expect(
      screen.getByText(/You are sending messages to yourself!/),
    ).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Messages" }));
    expect(api.act).toHaveBeenCalledWith("open_messages");

    // An expired code turns the QR into a refresh button.
    act(() => push({ ...STATUS, ...ready }));
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    expect(api.act).toHaveBeenLastCalledWith("start_pairing");

    act(() =>
      push({
        ...STATUS,
        ...ready,
        handles: ["+14155550100"],
        bridge: "running",
      }),
    );
    expect(screen.getByText("+14155550100")).toBeVisible();
    expect(
      screen.queryByRole("img", { name: "QR code to message Another Me" }),
    ).toBeNull();
  });

  it("does not start a second pairing when the first one opened from the sidebar finishes", async () => {
    const ready = {
      enabled: true,
      runtime: "ready" as const,
      fullDisk: "granted" as const,
      messagesAutomation: "granted" as const,
      iMessageSignedIn: "yes" as const,
      iMessageAccount: "anotherme@icloud.com",
    };
    const { api, push } = install(ready);
    // Settings › iMessage as the sidebar's Connect iMessage opens it.
    function Opened() {
      const imessage = useDesktopIMessage();
      return imessage?.status ? (
        <DesktopIMessageDetail
          defaultAdding
          defaultOpen
          imessage={imessage}
          status={imessage.status}
        />
      ) : null;
    }
    render(<Opened />);
    await vi.waitFor(() =>
      expect(api.act).toHaveBeenCalledExactlyOnceWith("start_pairing"),
    );

    act(() =>
      push({
        ...STATUS,
        ...ready,
        handles: ["+14155550100"],
        bridge: "running",
      }),
    );
    expect(screen.getByText("+14155550100")).toBeVisible();
    expect(api.act).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByRole("img", { name: "QR code to message Another Me" }),
    ).toBeNull();
  });

  it("lists the numbers inline and adds one in a dialog", async () => {
    const { api } = install({
      enabled: true,
      handles: ["me@icloud.com", "other@example.com"],
    });
    api.set.mockResolvedValueOnce({
      ok: false,
      code: "invalid_handle",
      message:
        '"12345" is not a phone number with country code (+...) or an email address.',
    } as never);
    render(<DesktopIMessageCard />);

    expect(await screen.findByText("me@icloud.com")).toBeVisible();
    expect(screen.getByText("other@example.com")).toBeVisible();
    const removeBtn = screen.getByRole("button", {
      name: "Remove me@icloud.com",
    });
    expect(removeBtn).toHaveAttribute("data-voice-risk", "never");

    fireEvent.click(screen.getByRole("button", { name: "Add sender" }));
    fireEvent.change(
      screen.getByRole("textbox", { name: "Phone number or email" }),
      { target: { value: "12345" } },
    );
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(api.set).toHaveBeenCalledWith({
      handles: ["me@icloud.com", "other@example.com", "12345"],
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Enter a phone number with country code",
    );

    fireEvent.click(removeBtn);
    expect(api.set).toHaveBeenCalledWith({ handles: ["other@example.com"] });
  });

  it("adds another sender with a fresh QR code", async () => {
    const connected = {
      enabled: true,
      handles: ["+14155550100"],
      runtime: "ready" as const,
      fullDisk: "granted" as const,
      messagesAutomation: "granted" as const,
      iMessageSignedIn: "yes" as const,
      iMessageAccount: "anotherme@icloud.com",
      ready: true,
      bridge: "running" as const,
    };
    const { api, push } = install(connected);
    render(<DesktopIMessageCard />);
    fireEvent.click(
      (await screen.findAllByRole("button", { expanded: false }))[0]!,
    );
    fireEvent.click(screen.getByRole("button", { name: "Add sender" }));
    await vi.waitFor(() =>
      expect(api.act).toHaveBeenCalledWith("start_pairing"),
    );
    act(() =>
      push({
        ...STATUS,
        ...connected,
        pairing: { code: "4821", expiresAt: "2026-12-02T10:00:00Z" },
      }),
    );
    expect(
      screen.getByRole("img", { name: "QR code to message Another Me" }),
    ).toBeVisible();

    act(() =>
      push({
        ...STATUS,
        ...connected,
        handles: ["+14155550100", "me@icloud.com"],
      }),
    );
    expect(screen.getByText("me@icloud.com")).toBeVisible();
    expect(
      screen.queryByRole("img", { name: "QR code to message Another Me" }),
    ).toBeNull();
    expect(screen.getByRole("button", { name: "Add sender" })).toBeVisible();
  });

  it("is not connected while the bridge only waits for a pairing code", async () => {
    install({
      enabled: true,
      runtime: "ready",
      fullDisk: "granted",
      messagesAutomation: "granted",
      iMessageSignedIn: "yes",
      iMessageAccount: "anotherme@icloud.com",
      bridge: "running",
    });
    render(<DesktopIMessageCard />);
    expect(await screen.findByText("Setup needed")).toBeVisible();
    expect(screen.queryByText("Connected")).toBeNull();
  });

  it("says whether the bridge is connected", async () => {
    const { push } = install({ enabled: true });
    render(<DesktopIMessageCard />);
    expect(await screen.findByText("Setup needed")).toBeVisible();
    act(() => push({ ...STATUS, enabled: true, bridge: "signed_out" }));
    expect(
      screen.getByText("Sign in to LingerX to use iMessage."),
    ).toBeVisible();
    act(() => push({ ...STATUS, enabled: true, bridge: "no_another_me" }));
    expect(
      screen.getByText("Set up Another Me to use iMessage."),
    ).toBeVisible();
    act(() =>
      push({
        ...STATUS,
        enabled: true,
        runtime: "ready",
        fullDisk: "granted",
        messagesAutomation: "granted",
        iMessageSignedIn: "yes",
        handles: ["me@icloud.com"],
        iMessageAccount: "bot@icloud.com",
        ready: true,
        bridge: "running",
      }),
    );
    expect(screen.getByText("Connected")).toBeVisible();
    expect(screen.getByText("bot@icloud.com")).toBeVisible();
    expect(screen.queryByRole("list", { name: "Setup" })).toBeNull();
  });

  it("warns when a handle matches any address in a multi-address iMessage account", async () => {
    install({
      enabled: true,
      runtime: "ready",
      fullDisk: "granted",
      messagesAutomation: "granted",
      iMessageSignedIn: "yes",
      iMessageAccount: "bot@icloud.com · +14155550100",
      handles: ["+14155550100"],
      ready: true,
      bridge: "running",
    });
    render(<DesktopIMessageCard />);
    fireEvent.click(
      (await screen.findAllByRole("button", { expanded: false }))[0]!,
    );
    expect(
      screen.getByText(
        "This is Another Me's own Apple ID. Remove it and add the number you message from.",
      ),
    ).toBeVisible();
  });

  it("checks again when the window regains focus", async () => {
    const { api } = install();
    render(<DesktopIMessageCard />);
    await screen.findByRole("switch", { name: "Use iMessage" });
    expect(api.getStatus).toHaveBeenCalledTimes(1);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    expect(api.getStatus).toHaveBeenCalledTimes(2);
  });

  it("renders failed errors once, falls back to manual add when setup is incomplete, normalizes phone formatting, and clears dialog errors on edit", async () => {
    const { api } = install({
      enabled: true,
      runtime: "ready",
      fullDisk: "denied",
      messagesAutomation: "granted",
      iMessageSignedIn: "yes",
      iMessageAccount: "+1 (415) 555-0100",
      handles: ["+14155550100"],
      ready: false,
      bridge: "stopped",
    });
    api.set.mockRejectedValueOnce(new Error("ipc boom"));
    render(<DesktopIMessageCard />);

    // Normalized phone matching warns even when iMessageAccount includes formatting chars.
    expect(
      await screen.findByText(
        "This is Another Me's own Apple ID. Remove it and add the number you message from.",
      ),
    ).toBeVisible();

    // Removing handle fails -> failed banner appears ONCE (not duplicated inside IMessageSenders).
    fireEvent.click(
      screen.getByRole("button", { name: "Remove +14155550100" }),
    );
    const failedBanners = await screen.findAllByText(
      "Something went wrong. Try again.",
    );
    expect(failedBanners).toHaveLength(1);

    // Because fullDisk is denied, Add sender opens the manual dialog instead of a dead QR pairing flow.
    fireEvent.click(screen.getByRole("button", { name: "Add sender" }));
    expect(api.act).not.toHaveBeenCalledWith("start_pairing");
    api.set.mockResolvedValueOnce({
      ok: false,
      code: "invalid_handle",
      message: "bad handle",
    } as never);
    const input = screen.getByRole("textbox", {
      name: "Phone number or email",
    });
    fireEvent.change(input, { target: { value: "bad" } });
    fireEvent.click(screen.getByRole("button", { name: "Add" }));
    expect(
      await screen.findByText(/Enter a phone number with country code/),
    ).toBeVisible();
    // Editing input clears stale validation error immediately.
    fireEvent.change(input, { target: { value: "me@example.com" } });
    expect(
      screen.queryByText(/Enter a phone number with country code/),
    ).toBeNull();

    // Pressing Enter twice while set() is pending only invokes set() once.
    let resolvePendingSet!: (res: Awaited<ReturnType<typeof api.set>>) => void;
    api.set.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePendingSet = resolve;
        }),
    );
    const callsBefore = api.set.mock.calls.length;
    fireEvent.submit(input.closest("form")!);
    fireEvent.submit(input.closest("form")!);
    expect(api.set.mock.calls.length - callsBefore).toBe(1);
    await act(async () => {
      resolvePendingSet({ ok: true, status: await api.getStatus() });
    });
  });

  it("sends strictly one imessage.set on same-frame double-clicks for remove and add, and unlocks on resolve or error", async () => {
    const current: DesktopIMessageStatus = {
      ...STATUS,
      enabled: true,
      handles: ["me@icloud.com", "other@example.com"],
      runtime: "ready",
      fullDisk: "denied",
      messagesAutomation: "granted",
      iMessageSignedIn: "yes",
      ready: false,
      bridge: "stopped",
    };
    const { api } = install(current);
    render(<DesktopIMessageCard />);

    const removeBtn = await screen.findByRole("button", {
      name: "Remove me@icloud.com",
    });

    let rejectRemove!: (err: Error) => void;
    api.set.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectRemove = reject;
        }),
    );

    // Same-frame double-click on Remove must fire strictly 1x api.set.
    act(() => {
      removeBtn.click();
      removeBtn.click();
    });
    expect(api.set).toHaveBeenCalledTimes(1);

    // Rejecting unlocks cleanly so a follow-up remove works.
    await act(async () => {
      rejectRemove(new Error("transient"));
      await Promise.resolve();
    });

    let resolveRemove!: (
      value: Awaited<ReturnType<DesktopIMessageApi["set"]>>,
    ) => void;
    api.set.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRemove = resolve;
        }),
    );
    act(() => {
      removeBtn.click();
      removeBtn.click();
    });
    expect(api.set).toHaveBeenCalledTimes(2);
    await act(async () => {
      resolveRemove({
        ok: true,
        status: { ...current, handles: ["other@example.com"] },
      });
      await Promise.resolve();
    });

    // Same-frame double-click on Add dialog Submit must fire strictly 1x api.set.
    fireEvent.click(screen.getByRole("button", { name: "Add sender" }));
    const input = screen.getByRole("textbox", {
      name: "Phone number or email",
    });
    fireEvent.change(input, { target: { value: "new@example.com" } });
    const addBtn = screen.getByRole("button", { name: "Add" });

    let resolveAdd!: (
      value: Awaited<ReturnType<DesktopIMessageApi["set"]>>,
    ) => void;
    api.set.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveAdd = resolve;
        }),
    );
    act(() => {
      addBtn.click();
      addBtn.click();
    });
    expect(api.set).toHaveBeenCalledTimes(3);

    await act(async () => {
      resolveAdd({
        ok: false,
        code: "invalid_handle",
        message: "invalid",
      });
      await Promise.resolve();
    });

    // Unlocked after invalid_handle response -> follow-up submit works.
    api.set.mockResolvedValueOnce({
      ok: true,
      status: {
        ...current,
        handles: ["other@example.com", "new@example.com"],
      },
    });
    act(() => {
      addBtn.click();
      addBtn.click();
    });
    expect(api.set).toHaveBeenCalledTimes(4);
  });

  it("survives malformed IPC status payloads across getStatus, onStatus, set, and act", async () => {
    const { api, push } = install();
    api.getStatus.mockResolvedValueOnce({
      enabled: true,
      handles: [null, { bad: true }],
      iMessageAccount: { bad: true },
      bridge: "reconnecting",
      runtime: "failed",
      runtimeError: { bad: true },
      fullDisk: "denied",
      messagesAutomation: "unknown",
      iMessageSignedIn: "unknown",
      ready: false,
    } as never);
    render(<DesktopIMessageCard />);

    expect(await screen.findByText("Setup needed")).toBeVisible();
    expect(
      screen.getByText("Download failed. Check your network and retry."),
    ).toBeVisible();

    // Non-object IPC updates from onStatus must not overwrite valid status or crash.
    act(() => {
      push(null as never);
      push("corrupt" as never);
    });
    expect(screen.getByText("Setup needed")).toBeVisible();

    // handles: null and prototype-key runtimeError from onStatus render safely.
    act(() => {
      push({
        enabled: true,
        handles: null,
        runtime: "failed",
        runtimeError: "toString",
        bridge: "reconnecting",
      } as never);
    });
    expect(
      screen.getByText("Download failed. Check your network and retry."),
    ).toBeVisible();

    // Unknown or non-string error codes from api.act fall back cleanly to failed.
    api.act.mockResolvedValueOnce({
      ok: false,
      code: "rate_limited",
    } as never);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(
      await screen.findByText("Something went wrong. Try again."),
    ).toBeVisible();
  });

  it("handles unknown, prototype-key, and non-string error codes from api.set without crashing", async () => {
    const { api } = install({
      enabled: true,
      handles: ["me@icloud.com"],
      runtime: "ready",
      fullDisk: "denied",
      messagesAutomation: "granted",
      iMessageSignedIn: "yes",
      ready: false,
      bridge: "stopped",
    });
    render(<DesktopIMessageCard />);

    expect(await screen.findByText("me@icloud.com")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Add sender" }));
    const input = screen.getByRole("textbox", {
      name: "Phone number or email",
    });

    for (const badCode of [
      "rate_limited",
      "constructor",
      "toString",
      { bad: true },
    ]) {
      api.set.mockResolvedValueOnce({
        ok: false,
        code: badCode,
        message: "error",
      } as never);
      fireEvent.change(input, { target: { value: "sender@example.com" } });
      fireEvent.click(screen.getByRole("button", { name: "Add" }));
      expect(await screen.findByRole("alert")).toHaveTextContent(
        "Something went wrong. Try again.",
      );
    }
  });

  it("guards direct DesktopIMessageDetail and iMessageStatusMeta calls against malformed status and error props", () => {
    const t = ((msg: { source?: string }) => msg.source ?? "") as Parameters<
      typeof iMessageStatusMeta
    >[1];
    expect(
      iMessageStatusMeta(
        {
          ...STATUS,
          enabled: true,
          handles: null as never,
          bridge: "reconnecting" as never,
        },
        t,
      ),
    ).toEqual({
      label: "Needs attention",
      tone: "warning",
    });

    const malformedStatus = {
      ...STATUS,
      enabled: true,
      handles: [null, { bad: true }, "+14155550100"] as never,
      iMessageAccount: { bad: true } as never,
      runtime: "failed" as const,
      runtimeError: "constructor" as never,
      bridge: "reconnecting" as never,
    };
    render(
      <DesktopIMessageDetail
        defaultOpen
        imessage={{
          status: malformedStatus,
          error: "toString" as never,
          pending: false,
          set: vi.fn(async () => true),
          act: vi.fn(async () => undefined),
          clearError: vi.fn(),
        }}
        status={malformedStatus}
      />,
    );

    expect(screen.getByText("Needs attention")).toBeVisible();
    expect(screen.getByText("+14155550100")).toBeVisible();
    expect(
      screen.getByText("Download failed. Check your network and retry."),
    ).toBeVisible();
    expect(screen.getByText("Something went wrong. Try again.")).toBeVisible();
  });

  it("disables act() action buttons while set() is pending and applies authoritative toggle-off across mid-flight onStatus push", async () => {
    const initial: DesktopIMessageStatus = {
      ...STATUS,
      enabled: true,
      handles: ["+15550100"],
      runtime: "failed",
      runtimeError: "download_failed",
      ready: false,
      bridge: "stopped",
    };
    const { api, push } = install(initial);
    let resolveSet!: (value: DesktopIMessageSetResult) => void;
    api.set.mockImplementationOnce(
      () =>
        new Promise<DesktopIMessageSetResult>((resolve) => {
          resolveSet = resolve;
        }),
    );

    render(<DesktopIMessageCard />);
    const retryBtn = await screen.findByRole("button", { name: "Retry" });
    const removeBtn = screen.getByRole("button", {
      name: "Remove +15550100",
    });
    expect(retryBtn).toBeEnabled();

    fireEvent.click(removeBtn);
    expect(retryBtn).toBeDisabled();

    // Even if a queued onStatus arrives mid-IPC, resolving set() applies cleanly.
    act(() => {
      push({ ...initial, bridge: "starting" });
    });
    await act(async () => {
      resolveSet({
        ok: true,
        status: { ...initial, handles: [] },
      });
      await Promise.resolve();
    });

    expect(screen.queryByText("+15550100")).toBeNull();
    expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
  });

  it("disables OpenMessagesLink inside IMessageIntroDialog while imessage.pending is true", () => {
    const actFn = vi.fn(async () => undefined);
    const baseIMessage = {
      status: STATUS,
      error: undefined,
      pending: false,
      set: vi.fn(async () => true),
      act: actFn,
      clearError: vi.fn(),
    };
    const { rerender } = render(
      <DesktopIMessageDetail imessage={baseIMessage} status={STATUS} />,
    );

    fireEvent.click(screen.getByRole("switch", { name: "Use iMessage" }));
    const messagesBtn = screen.getByRole("button", { name: "Messages" });
    expect(messagesBtn).toBeEnabled();

    rerender(
      <DesktopIMessageDetail
        imessage={{ ...baseIMessage, pending: true }}
        status={STATUS}
      />,
    );
    expect(screen.getByRole("button", { name: "Messages" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Messages" }));
    expect(actFn).not.toHaveBeenCalled();
  });
});
