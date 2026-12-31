import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { wikiGardenShareMessages } from "@/features/wiki/wiki-share-url.messages";
import * as clipboard from "@/lib/clipboard";

import { ChannelPairingView } from "./channel-pairing-view";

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
});
