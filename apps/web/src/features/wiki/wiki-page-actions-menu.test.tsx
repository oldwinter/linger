// @vitest-environment jsdom
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  TeamHubRuntimeProvider,
  type TeamHubRuntime,
} from "@/features/teamhub/teamhub-runtime";
import type { TeamHubArtifactContent } from "@/features/teamhub/teamhub-types";
import { createDocumentTestRuntime, respond } from "@/test/document-scenarios";

import { WikiPageActionsMenu } from "./wiki-page-actions-menu";
import { libraryMessages } from "@/features/library/library.messages";
import { workItemsMessages } from "@/features/work-items/work-items.messages";
import { commonMessages } from "@/i18n/common.messages";
import { translate } from "@/i18n/language";
import { wikiMessages as m } from "./wiki.messages";
import { profileReviewCardsMessages } from "../review-cards/profile-review-cards.messages";
import { reviewSelectionStorageKey } from "../review-cards/profile-review-cards";

const markdown = "# Casey example\n\nA paragraph.\n";

function content(text: string): TeamHubArtifactContent {
  return {
    blob: new Blob([text]),
    mediaType: "text/markdown",
    sha256: "0".repeat(64),
  };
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

function stubClipboard(write: () => Promise<void>) {
  if (!hasSavedClipboardDescriptor) {
    originalClipboardDescriptor = Object.getOwnPropertyDescriptor(
      navigator,
      "clipboard",
    );
    hasSavedClipboardDescriptor = true;
  }
  const writeText = vi.fn(write);
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText },
    writable: true,
  });
  return writeText;
}

function renderMenu(
  runtime: TeamHubRuntime,
  onExport = vi.fn(),
  exportPending = false,
) {
  return render(
    <MemoryRouter>
      <TeamHubRuntimeProvider runtime={runtime}>
        <WikiPageActionsMenu
          documentId="document-wiki"
          exportPending={exportPending}
          onExport={onExport}
        />
      </TeamHubRuntimeProvider>
    </MemoryRouter>,
  );
}

function openMenu() {
  fireEvent.click(
    screen.getByRole("button", { name: translate(m.moreWikiPageActions) }),
  );
}

afterEach(() => {
  restoreClipboard();
  Reflect.deleteProperty(document, "execCommand");
  vi.restoreAllMocks();
});

describe("WikiPageActionsMenu", () => {
  it("copies the page's Markdown from the download path, only when chosen", async () => {
    const runtime = createDocumentTestRuntime();
    const download = vi.spyOn(runtime.client, "downloadLatestDocument");
    respond(download, content(markdown));
    const writeText = stubClipboard(() => Promise.resolve());
    renderMenu(runtime);

    openMenu();
    expect(download).not.toHaveBeenCalled();
    expect(writeText).not.toHaveBeenCalled();

    fireEvent.click(
      screen.getByRole("menuitem", {
        name: translate(workItemsMessages.copyAsMarkdown),
      }),
    );

    await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
    expect(writeText).toHaveBeenCalledWith(markdown);
    expect(download).toHaveBeenCalledWith("document-wiki");
    expect(await screen.findByRole("status")).toHaveTextContent(
      translate(commonMessages.copied),
    );
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("blocks a second copy while the page is being obtained", async () => {
    const runtime = createDocumentTestRuntime();
    let release: (value: TeamHubArtifactContent) => void = () => undefined;
    const download = vi
      .spyOn(runtime.client, "downloadLatestDocument")
      .mockImplementationOnce(
        () =>
          new Promise<TeamHubArtifactContent>((resolve) => {
            release = resolve;
          }),
      );
    const writeText = stubClipboard(() => Promise.resolve());
    renderMenu(runtime);

    openMenu();
    fireEvent.click(
      screen.getByRole("menuitem", {
        name: translate(workItemsMessages.copyAsMarkdown),
      }),
    );

    openMenu();
    expect(
      screen.getByRole("menuitem", {
        name: translate(workItemsMessages.copyAsMarkdown),
      }),
    ).toBeDisabled();
    fireEvent.click(
      screen.getByRole("menuitem", {
        name: translate(workItemsMessages.copyAsMarkdown),
      }),
    );
    expect(download).toHaveBeenCalledOnce();
    expect(writeText).not.toHaveBeenCalled();

    await act(async () => release(content(markdown)));

    await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
  });

  it("reports a refused clipboard write instead of claiming success", async () => {
    const runtime = createDocumentTestRuntime();
    const download = vi.spyOn(runtime.client, "downloadLatestDocument");
    respond(download, content(markdown));
    stubClipboard(() => Promise.reject(new Error("Clipboard is denied")));
    Object.defineProperty(document, "execCommand", {
      configurable: true,
      value: vi.fn(() => false),
    });
    renderMenu(runtime);

    openMenu();
    fireEvent.click(
      screen.getByRole("menuitem", {
        name: translate(workItemsMessages.copyAsMarkdown),
      }),
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      translate(workItemsMessages.copyFailed),
    );
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("reports a page whose Markdown cannot be obtained", async () => {
    const runtime = createDocumentTestRuntime();
    vi.spyOn(runtime.client, "downloadLatestDocument").mockRejectedValueOnce(
      new Error("The page could not be read."),
    );
    const writeText = stubClipboard(() => Promise.resolve());
    renderMenu(runtime);

    openMenu();
    fireEvent.click(
      screen.getByRole("menuitem", {
        name: translate(workItemsMessages.copyAsMarkdown),
      }),
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      translate(workItemsMessages.copyFailed),
    );
    expect(writeText).not.toHaveBeenCalled();
  });

  it("downloads through the menu", () => {
    const onExport = vi.fn();
    renderMenu(createDocumentTestRuntime(), onExport);

    openMenu();
    fireEvent.click(
      screen.getByRole("menuitem", {
        name: translate(libraryMessages.download),
      }),
    );

    expect(onExport).toHaveBeenCalledOnce();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("waits while a download is in flight", () => {
    const onExport = vi.fn();
    renderMenu(createDocumentTestRuntime(), onExport, true);

    openMenu();
    expect(
      screen.getByRole("menuitem", {
        name: translate(libraryMessages.download),
      }),
    ).toBeDisabled();
    fireEvent.click(
      screen.getByRole("menuitem", {
        name: translate(libraryMessages.download),
      }),
    );

    expect(onExport).not.toHaveBeenCalled();
  });

  it("stores a selected Wiki passage before opening review cards", () => {
    const runtime = createDocumentTestRuntime();
    vi.spyOn(window, "getSelection").mockReturnValue({
      toString: () => "selected passage",
    } as Selection);
    render(
      <MemoryRouter>
        <TeamHubRuntimeProvider runtime={runtime}>
          <WikiPageActionsMenu
            documentId="document-wiki"
            exportPending={false}
            onExport={vi.fn()}
            sourceRevision="revision-7"
            tenantId="tenant-northstar"
            title="Casey Wiki"
          />
        </TeamHubRuntimeProvider>
      </MemoryRouter>,
    );
    openMenu();
    fireEvent.click(
      screen.getByRole("menuitem", {
        name: translate(profileReviewCardsMessages.createFromSelection),
      }),
    );

    expect(
      JSON.parse(
        window.sessionStorage.getItem(
          reviewSelectionStorageKey("tenant-northstar"),
        ) ?? "null",
      ),
    ).toEqual({
      documentId: "document-wiki",
      excerpt: "selected passage",
      revision: "revision-7",
      title: "Casey Wiki",
    });
    expect(screen.queryByRole("menu")).toBeNull();
  });
});
