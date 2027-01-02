import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { wikiGardenShareMessages } from "@/features/wiki/wiki-share-url.messages";
import * as clipboard from "@/lib/clipboard";

import { ChannelPairingView } from "./channel-pairing-view";
import { QrCodeGraphic } from "./qr-code-graphic";

describe("ChannelPairingView defensive payload and URL sanitization", () => {
  it("ignores null and malformed components in view challenges without crashing", () => {
    render(
      <ChannelPairingView
        busy={false}
        error={undefined}
        name="WeChat"
        onEdit={vi.fn()}
        session={
          {
            pairing_id: "p_null_comp",
            provider: "wechat",
            status: "waiting",
            challenge: {
              type: "view",
              components: [
                null,
                123,
                { type: "notice", label: "Scan ready" },
                {
                  type: "confirm",
                  label: "Pick one",
                  options: [null, { label: "Allow", value: "allow" }],
                },
              ],
            },
          } as never
        }
        submit={vi.fn(async () => true)}
      />,
    );

    expect(screen.getByText("Scan ready")).toBeVisible();
    expect(screen.getByRole("button", { name: "Allow" })).toBeVisible();
  });

  it.each([
    "https:///@evil.example/login",
    "https:evil.example/login",
    "https:/evil.example/login",
    "https:///evil.example/login",
    "https://good.example\\@evil.example/login",
    "https://user:pass@evil.example/login",
    "https://evil.example/login\n",
    "javascript:alert(1)",
    "http://evil.example/login",
    "//evil.example/login",
  ])(
    "blocks unsafe url challenge %s with zero links and a safe notice",
    (maliciousUrl) => {
      const { container } = render(
        <ChannelPairingView
          busy={false}
          error={undefined}
          name="Sample"
          onEdit={vi.fn()}
          session={
            {
              pairing_id: "p_unsafe",
              provider: "sample",
              status: "waiting_browser",
              challenge: { type: "url", value: maliciousUrl },
            } as never
          }
          submit={vi.fn(async () => true)}
        />,
      );

      expect(container.querySelectorAll("a[href]")).toHaveLength(0);
      expect(screen.getByRole("alert")).toHaveTextContent(
        wikiGardenShareMessages.unsafeSharePathNotice.source,
      );
    },
  );

  it("hides QR copy button for unsafe URLs with control characters and copies only canonical sanitized URLs", () => {
    const writeSpy = vi
      .spyOn(clipboard, "writeClipboardText")
      .mockResolvedValue();

    const unsafeView = render(
      <ChannelPairingView
        busy={false}
        error={undefined}
        name="WeChat"
        onEdit={vi.fn()}
        session={
          {
            pairing_id: "p_qr_unsafe",
            provider: "wechat",
            status: "waiting_scan",
            qr_code_url: "https://evil.example/qr\n",
          } as never
        }
        submit={vi.fn(async () => true)}
      />,
    );
    expect(screen.queryByRole("button", { name: "Copy link" })).toBeNull();
    unsafeView.unmount();

    render(
      <ChannelPairingView
        busy={false}
        error={undefined}
        name="WeChat"
        onEdit={vi.fn()}
        session={
          {
            pairing_id: "p_qr_safe",
            provider: "wechat",
            status: "waiting_scan",
            qr_code_url: "  HTTPS://Login.Example.ORG/qr  ",
          } as never
        }
        submit={vi.fn(async () => true)}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Copy link" }));
    expect(writeSpy).toHaveBeenCalledWith("https://login.example.org/qr");
    writeSpy.mockRestore();
  });

  it("drops blank or unlabeled select and confirm options and renders fallback translations cleanly", () => {
    const submit = vi.fn(async () => true);
    const { container, rerender } = render(
      <ChannelPairingView
        busy={false}
        error={undefined}
        name="Sample"
        onEdit={vi.fn()}
        session={
          {
            pairing_id: "p_empty_choices",
            provider: "sample",
            status: "waiting_action",
            challenge: {
              type: "view",
              components: [
                {
                  type: "select",
                  label: "Workspace",
                  options: [{ value: "   ", label: "Blank" }, { value: "id" }],
                },
                {
                  type: "confirm",
                  label: "Approve?",
                  options: [{ value: "   " }, { value: "ok", label: "   " }],
                },
              ],
            },
          } as never
        }
        submit={submit}
      />,
    );

    expect(container.querySelectorAll("button")).toHaveLength(0);
    expect(container.querySelectorAll("form")).toHaveLength(0);

    rerender(
      <ChannelPairingView
        busy={false}
        error={undefined}
        name="Sample"
        onEdit={vi.fn()}
        session={
          {
            pairing_id: "p_mixed_choices",
            provider: "sample",
            status: "waiting_action",
            challenge: {
              type: "view",
              components: [
                {
                  type: "confirm",
                  label: "Approve?",
                  options: [
                    { value: "   ", label: "Ignored" },
                    { value: "unlabeled" },
                    {
                      value: "allow_i18n",
                      translations: { de: "Zustimmen" },
                    },
                  ],
                },
              ],
            },
          } as never
        }
        submit={submit}
      />,
    );

    const buttons = screen.getAllByRole("button");
    expect(buttons).toHaveLength(1);
    expect(buttons[0]).toHaveTextContent("Zustimmen");
    fireEvent.click(buttons[0]!);
    expect(submit).toHaveBeenCalledWith("allow_i18n");
  });

  it("deduplicates duplicate select and confirm option values without React duplicate-key errors even when SelectPopup opens (P3-1)", async () => {
    await import("@/components/ui/select-popup");
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      render(
        <ChannelPairingView
          busy={false}
          error={undefined}
          name="Sample"
          onEdit={vi.fn()}
          session={
            {
              pairing_id: "p_dup_keys",
              provider: "sample",
              status: "waiting_action",
              challenge: {
                type: "view",
                components: [
                  {
                    type: "select",
                    label: "Workspace",
                    options: [
                      { value: "dup" },
                      { value: "dup", label: "Alpha" },
                      { value: "dup", label: "Beta" },
                    ],
                  },
                  {
                    type: "confirm",
                    label: "Choose action",
                    options: [
                      { value: "same", label: "First" },
                      { value: "same", label: "Second" },
                    ],
                  },
                ],
              },
            } as never
          }
          submit={vi.fn(async () => true)}
        />,
      );

      fireEvent.click(screen.getByRole("combobox", { name: "Workspace" }));
      const options = await screen.findAllByRole("option");
      expect(options).toHaveLength(1);
      expect(options[0]).toHaveTextContent("Alpha");
      expect(screen.queryByRole("option", { name: "Beta" })).toBeNull();

      expect(screen.getByRole("button", { name: "First" })).toBeVisible();
      expect(screen.queryByRole("button", { name: "Second" })).toBeNull();
      expect(errorSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
    }
  });

  it("submits padded opaque option values raw across select and confirm while trimming non-secret typed input (P3-2)", async () => {
    await import("@/components/ui/select-popup");
    const submit = vi.fn(async () => true);
    render(
      <ChannelPairingView
        busy={false}
        error={undefined}
        name="Sample"
        onEdit={vi.fn()}
        session={
          {
            pairing_id: "p_opaque_values",
            provider: "sample",
            status: "waiting_action",
            challenge: {
              type: "view",
              components: [
                {
                  type: "select",
                  label: "Workspace",
                  options: [{ value: "  opaque-1  ", label: "Opaque option" }],
                },
                {
                  type: "confirm",
                  label: "Approve?",
                  options: [{ value: "  opaque-1  ", label: "Confirm opaque" }],
                },
                {
                  type: "input",
                  label: "Verification code",
                },
              ],
            },
          } as never
        }
        submit={submit}
      />,
    );

    fireEvent.click(screen.getByRole("combobox", { name: "Workspace" }));
    fireEvent.click(
      await screen.findByRole("option", { name: "Opaque option" }),
    );
    const continueButtons = screen.getAllByRole("button", { name: "Continue" });
    fireEvent.click(continueButtons[0]!);
    expect(submit).toHaveBeenNthCalledWith(1, "  opaque-1  ");

    fireEvent.click(screen.getByRole("button", { name: "Confirm opaque" }));
    expect(submit).toHaveBeenNthCalledWith(2, "  opaque-1  ");

    const input = screen.getByLabelText("Verification code");
    fireEvent.change(input, { target: { value: "  123456  " } });
    fireEvent.click(continueButtons[1]!);
    expect(submit).toHaveBeenNthCalledWith(3, "123456");
  });

  it("matches QrCodeGraphic Version 40-M UTF-8 capacity at 2331 vs 2332 bytes (P2-2)", () => {
    const okView = render(
      <QrCodeGraphic label="Max QR" value={"a".repeat(2331)} />,
    );
    expect(screen.getByRole("img", { name: "Max QR" })).toBeVisible();
    okView.unmount();

    const overflowView = render(
      <QrCodeGraphic label="Overflow QR" value={"a".repeat(2332)} />,
    );
    expect(screen.queryByRole("img", { name: "Overflow QR" })).toBeNull();
    overflowView.unmount();
  });
});
