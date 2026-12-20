import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { defineGlobalProperty } from "@/test/global-properties";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { translate } from "@/i18n/language";
import { commonMessages } from "@/i18n/common.messages";
import { chatMessages } from "./chat.messages";

import type { TeamHubMessage } from "@/features/teamhub/teamhub-types";

import { MessageTimeline } from "./message-timeline";

const tenantId = "tenant-1";

describe("Copy message text", () => {
  beforeEach(() => {
    stubClipboard(() => Promise.resolve());
  });

  afterEach(() => {
    vi.restoreAllMocks();
    restoreClipboard();
  });

  it("copies the readable body and confirms it", async () => {
    const writeText = stubClipboard(() => Promise.resolve());
    renderTimeline("First line.\n\n- **Second** line.\n\n\n");

    openMenu(translate(chatMessages.copyText));

    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith("First line.\n\nSecond line.\n"),
    );
    await waitFor(() =>
      expect(statusTexts()).toContain(translate(commonMessages.copied)),
    );
    expect(
      screen.queryByRole("menuitem", {
        name: translate(chatMessages.copyText),
      }),
    ).not.toBeInTheDocument();
  });

  it("keeps mention labels and link text as the reader sees them", async () => {
    const writeText = stubClipboard(() => Promise.resolve());
    renderTimeline(
      "Thanks @Casey Example, see [the runbook](https://example.com/runbook).",
    );

    openMenu(translate(chatMessages.copyText));

    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith(
        "Thanks @Casey Example, see the runbook.\n",
      ),
    );
  });

  it("says the copy failed instead of claiming success", async () => {
    stubClipboard(() => Promise.reject(new Error("Clipboard is denied")));
    defineGlobalProperty(document, "execCommand", {
      configurable: true,
      value: vi.fn(() => false),
    });
    renderTimeline("A message worth copying.");

    openMenu(translate(chatMessages.copyText));

    await waitFor(() =>
      expect(statusTexts()).toContain(translate(chatMessages.copyFailed)),
    );
    expect(statusTexts()).not.toContain(translate(commonMessages.copied));
  });

  it("confirms and reports failures for inline Copy message via role=status", async () => {
    const writeText = stubClipboard(() => Promise.resolve());
    renderTimeline("Inline copy body");

    fireEvent.click(
      screen.getByRole("button", { name: translate(chatMessages.copyMessage) }),
    );

    await waitFor(() =>
      expect(writeText).toHaveBeenCalledWith("Inline copy body"),
    );
    await waitFor(() =>
      expect(statusTexts()).toContain(translate(commonMessages.copied)),
    );

    stubClipboard(() => Promise.reject(new Error("Clipboard is denied")));
    defineGlobalProperty(document, "execCommand", {
      configurable: true,
      value: vi.fn(() => false),
    });

    fireEvent.click(
      screen.getByRole("button", { name: translate(chatMessages.copyMessage) }),
    );

    await waitFor(() =>
      expect(statusTexts()).toContain(translate(chatMessages.copyFailed)),
    );
  });
});

function openMenu(name: string) {
  fireEvent.click(screen.getByRole("button", { name: "More message actions" }));
  fireEvent.click(
    screen.getByRole("menuitem", {
      name: translate(chatMessages.copyMoreFormats),
    }),
  );
  fireEvent.click(screen.getByRole("menuitem", { name }));
}

function statusTexts() {
  return screen.getAllByRole("status").map((status) => status.textContent);
}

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

function renderTimeline(rawMessage: string) {
  return render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <MemoryRouter>
        <MessageTimeline
          canLoadOlder={false}
          currentActorId="human-1"
          loadingOlder={false}
          messages={[conversationMessage(rawMessage)]}
          onCancel={vi.fn()}
          onCardDecision={vi.fn()}
          onCloseLinkedSource={vi.fn()}
          onOpenArtifact={vi.fn()}
          onOpenMessageFile={vi.fn()}
          onOpenProfile={vi.fn()}
          onOpenThread={vi.fn()}
          onRetry={vi.fn()}
          pendingMessages={[]}
          presentations={{}}
          tenantId={tenantId}
        />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

function conversationMessage(rawMessage: string): TeamHubMessage {
  return {
    attachments: [],
    author: {
      display_name: "Alice",
      id: "human-1",
      kind: "human",
      tenant_id: tenantId,
    },
    created_at: "2026-11-15T08:00:00Z",
    id: "message-copy-text",
    message_kind: "conversation",
    raw_message: rawMessage,
    room_id: "room-all",
    segments: [{ content: rawMessage, type: "text" }],
    tenant_id: tenantId,
  };
}
