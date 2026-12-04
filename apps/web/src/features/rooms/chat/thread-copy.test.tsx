import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { defineGlobalProperty } from "@/test/global-properties";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";

import { translate } from "@/i18n/language";
import { chatMessages } from "./chat.messages";
import { ThreadCopyAction, ThreadLinkCopyAction } from "./thread-copy";

const tenantId = "tenant-1";

describe("ThreadCopyAction", () => {
  beforeEach(() => {
    stubClipboard(() => Promise.resolve());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    restoreClipboard();
  });

  it("copies the Thread as Markdown in display order", async () => {
    const writeText = stubClipboard(() => Promise.resolve());
    render(
      <ThreadCopyAction
        actorDisplayNames={{ "human-1": "Ada Lovelace" }}
        messages={[
          message(
            "human-1",
            "Alice",
            "2026-11-14T09:12:00",
            "First line.\n\n- **Second** line.",
          ),
          message(
            "human-2",
            "Casey Example",
            "2026-11-14T09:20:00",
            "A reply.",
          ),
        ]}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Copy thread" }));

    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        [
          "# Thread",
          "**Ada Lovelace, 2026-11-14 09:12**\nFirst line.\n\nSecond line.",
          "**Casey Example, 2026-11-14 09:20**\nA reply.",
        ].join("\n\n"),
      ),
    );
    expect(await screen.findByRole("status")).toHaveTextContent("Copied");
  });

  it("stays disabled while the Thread has no messages", () => {
    const writeText = stubClipboard(() => Promise.resolve());
    render(<ThreadCopyAction actorDisplayNames={{}} messages={[]} />);

    const copy = screen.getByRole("button", { name: "Copy thread" });
    expect(copy).toBeDisabled();
    fireEvent.click(copy);
    expect(writeText).not.toHaveBeenCalled();
  });

  it("says the copy failed instead of claiming success", async () => {
    stubClipboard(() => Promise.reject(new Error("Clipboard is denied")));
    defineGlobalProperty(document, "execCommand", {
      configurable: true,
      value: vi.fn(() => false),
    });
    render(
      <ThreadCopyAction
        actorDisplayNames={{}}
        messages={[
          message("agent-1", "Codex", "2026-11-14T09:12:00", "Handled."),
        ]}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Copy thread" }));

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("Copy failed"),
    );
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });
});

describe("ThreadLinkCopyAction", () => {
  beforeEach(() => {
    stubClipboard(() => Promise.resolve());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    restoreClipboard();
  });

  it("copies the Thread's absolute link", async () => {
    const writeText = stubClipboard(() => Promise.resolve());
    render(<ThreadLinkCopyAction path="/t/tenant-1/rooms/room-thread/chat" />);

    fireEvent.click(
      screen.getByRole("button", { name: translate(chatMessages.copyLink) }),
    );

    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        `${window.location.origin}/t/tenant-1/rooms/room-thread/chat`,
      ),
    );
    expect(await screen.findByRole("status")).toHaveTextContent("Copied");
  });

  it("stays disabled until the Thread Room exists", () => {
    const writeText = stubClipboard(() => Promise.resolve());
    render(<ThreadLinkCopyAction />);

    const copy = screen.getByRole("button", {
      name: translate(chatMessages.copyLink),
    });
    expect(copy).toBeDisabled();
    fireEvent.click(copy);
    expect(writeText).not.toHaveBeenCalled();
  });

  it("says the copy failed instead of claiming success", async () => {
    stubClipboard(() => Promise.reject(new Error("Clipboard is denied")));
    defineGlobalProperty(document, "execCommand", {
      configurable: true,
      value: vi.fn(() => false),
    });
    render(<ThreadLinkCopyAction path="/t/tenant-1/rooms/room-thread/chat" />);

    fireEvent.click(
      screen.getByRole("button", { name: translate(chatMessages.copyLink) }),
    );

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent("Copy failed"),
    );
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });
});

let hasSavedClipboardDescriptor = false;
let originalClipboardDescriptor: PropertyDescriptor | undefined;

function restoreClipboard() {
  if (!hasSavedClipboardDescriptor) return;
  if (originalClipboardDescriptor) {
    Object.defineProperty(navigator, "clipboard", originalClipboardDescriptor);
  } else {
    Reflect.deleteProperty(navigator, "clipboard");
  }
  hasSavedClipboardDescriptor = false;
  originalClipboardDescriptor = undefined;
}

function stubClipboard(writeText: () => Promise<void>) {
  if (!hasSavedClipboardDescriptor) {
    originalClipboardDescriptor = Object.getOwnPropertyDescriptor(
      navigator,
      "clipboard",
    );
    hasSavedClipboardDescriptor = true;
  }
  const write = vi.fn(writeText);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: write },
    writable: true,
  });
  return write;
}

function message(
  authorId: string,
  authorName: string,
  createdAt: string,
  body: string,
): TeamHubMessage {
  return {
    attachments: [],
    author: {
      display_name: authorName,
      id: authorId,
      kind: "human",
      tenant_id: tenantId,
    },
    created_at: createdAt,
    id: `message-${authorId}`,
    message_kind: "conversation",
    raw_message: body,
    room_id: "room-thread",
    segments: [{ content: body, type: "text" }],
    tenant_id: tenantId,
  };
}
