import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { defineGlobalProperty } from "@/test/global-properties";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Suspense } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createTestTeamHubRuntime,
  type TestTeamHubRuntime,
} from "@/test/teamhub-test-runtime";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubWorkItem } from "@/features/teamhub/teamhub-types";

import { WorkItemsPage } from "./work-items-page";

import { translate } from "@/i18n/language";
import { workItemsMessages as m } from "./work-items.messages";

const MARKDOWN = [
  "# Fix login failure",
  "Open · High",
  "Email login returns 500.",
  "http://localhost:3000/t/tenant-northstar/dashboard/workitem-login",
].join("\n\n");

describe("Copy Work Item as Markdown", () => {
  it("copies the Item as Markdown from the card menu", async () => {
    const writeText = stubClipboard(() => Promise.resolve());
    const runtime = await testRuntime();
    seedWorkItems(runtime, [workItem(runtime, { title: "Fix login failure" })]);

    renderPage(runtime);

    fireEvent.click(
      await screen.findByRole("button", {
        name: translate(m.actionsFor, { title: "Fix login failure" }),
      }),
    );
    fireEvent.click(
      screen.getByRole("menuitem", { name: translate(m.copyAsMarkdown) }),
    );

    await waitFor(() => expect(writeText).toHaveBeenCalledWith(MARKDOWN));
    expect(await screen.findByRole("status")).toHaveTextContent(
      translate(m.markdownCopied),
    );
  });

  it("copies the same Markdown from the peek header", async () => {
    const writeText = stubClipboard(() => Promise.resolve());
    const runtime = await testRuntime();
    seedWorkItems(runtime, [workItem(runtime, { title: "Fix login failure" })]);

    renderPage(runtime);

    fireEvent.click(
      await screen.findByRole("link", { name: /Fix login failure/ }),
    );
    const dialog = await screen.findByRole("dialog", {
      name: "Fix login failure",
    });
    fireEvent.click(
      screen.getByRole("button", { name: translate(m.copyAsMarkdown) }),
    );

    await waitFor(() => expect(writeText).toHaveBeenCalledWith(MARKDOWN));
    expect(await screen.findByRole("status")).toHaveTextContent(
      translate(m.markdownCopied),
    );
    expect(dialog).toBeVisible();
  });

  it("says the Markdown copy failed instead of claiming success", async () => {
    stubClipboard(() => Promise.reject(new Error("Clipboard is denied")));
    defineGlobalProperty(document, "execCommand", {
      configurable: true,
      value: vi.fn(() => false),
    });
    const runtime = await testRuntime();
    seedWorkItems(runtime, [workItem(runtime, { title: "Fix login failure" })]);

    renderPage(runtime);

    fireEvent.click(
      await screen.findByRole("button", {
        name: translate(m.actionsFor, { title: "Fix login failure" }),
      }),
    );
    fireEvent.click(
      screen.getByRole("menuitem", { name: translate(m.copyAsMarkdown) }),
    );

    expect(await screen.findByRole("alert")).toHaveTextContent(
      translate(m.copyFailed),
    );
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

afterEach(() => {
  restoreClipboard();
});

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

async function testRuntime() {
  return createTestTeamHubRuntime();
}

function renderPage(runtime: TestTeamHubRuntime) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <MemoryRouter initialEntries={["/t/tenant-northstar/dashboard"]}>
          <Suspense fallback={<p>Loading...</p>}>
            <Routes>
              <Route
                element={<WorkItemsPage />}
                path="/t/:tenantId/dashboard"
              />
            </Routes>
          </Suspense>
        </MemoryRouter>
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
}

function workItem(
  runtime: TestTeamHubRuntime,
  override: Partial<TeamHubWorkItem> = {},
): TeamHubWorkItem {
  const actor = runtime.seed.identity.actors[0]!;
  return {
    assignees: [],
    created_at: "2026-07-30T00:00:00Z",
    created_by: actor,
    description: "Email login returns 500.",
    explicit_access_grants: [],
    id: "workitem-login",
    kind: "issue",
    number: 42,
    priority: "high",
    referenced_actors: [],
    state: "open",
    tenant_id: "tenant-northstar",
    title: "Fix login failure",
    updated_at: "2026-07-30T00:00:00Z",
    updated_by: actor,
    version: 1,
    ...override,
  };
}

function seedWorkItems(runtime: TestTeamHubRuntime, items: TeamHubWorkItem[]) {
  runtime.seed.workItems = items;
}
