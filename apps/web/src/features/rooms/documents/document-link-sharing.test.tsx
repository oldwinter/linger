import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { defineGlobalProperty } from "@/test/global-properties";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { DocumentLinkPolicy } from "@/features/teamhub/teamhub-document-links";
import { translate } from "@/i18n/language";
import { documentShareMessages } from "./document-share.messages";
import { DocumentLinkSharing } from "./document-link-sharing";

it("creates a read link, changes its role, and revokes the current version", async () => {
  let policy: DocumentLinkPolicy | null = null;
  const get = vi.fn(async () => policy);
  const set = vi.fn(async (_id, input) => {
    policy = {
      id: "link-1",
      document_id: "doc-1",
      role: input.role,
      status: "active",
      version: input.expected_version + 1,
    };
    return {
      ...policy,
      ...(input.expected_version === 0
        ? { url: "https://web.test/shared-documents#test" }
        : {}),
    };
  });
  const revoke = vi.fn(async () => {
    policy = { ...policy!, status: "revoked", version: policy!.version + 1 };
  });
  const client = {
    documentLinks: { get, set, revoke },
  } as unknown as TeamHubClient;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <DocumentLinkSharing client={client} documentId="doc-1" />
    </QueryClientProvider>,
  );
  const control = screen.getByRole("combobox", { name: "Link access" });
  await waitFor(() => expect(control).toBeEnabled());
  fireEvent.click(control);
  fireEvent.click(await screen.findByRole("option", { name: "Can view" }));
  expect(
    await screen.findByRole("button", { name: "Copy shared link" }),
  ).toBeEnabled();
  expect(set).toHaveBeenLastCalledWith("doc-1", {
    role: "viewer",
    expected_version: 0,
    reset: false,
  });
  fireEvent.click(control);
  fireEvent.click(await screen.findByRole("option", { name: "Can edit" }));
  await waitFor(() => expect(control).toHaveValue("editor"));
  expect(set).toHaveBeenLastCalledWith("doc-1", {
    role: "editor",
    expected_version: 1,
    reset: false,
  });
  fireEvent.click(control);
  fireEvent.click(await screen.findByRole("option", { name: "Disabled" }));
  await waitFor(() => expect(control).toHaveValue("disabled"));
  expect(revoke).toHaveBeenCalledWith("doc-1", { expected_version: 2 });
  expect(screen.queryByRole("button", { name: "Copy shared link" })).toBeNull();
});

it("explains how to regenerate a copyable URL when an active link has no cached URL and confirms copy", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  defineGlobalProperty(navigator, "clipboard", {
    value: { writeText },
    writable: true,
  });
  let policy: DocumentLinkPolicy = {
    id: "link-1",
    document_id: "doc-1",
    role: "viewer",
    status: "active",
    version: 3,
  };
  const client = {
    documentLinks: {
      get: vi.fn(async () => policy),
      revoke: vi.fn(),
      set: vi.fn(async (_id, input) => {
        policy = {
          ...policy,
          role: input.role,
          version: input.expected_version + 1,
        };
        return {
          ...policy,
          url: "https://web.test/shared-documents#reset",
        };
      }),
    },
  } as unknown as TeamHubClient;

  render(
    <QueryClientProvider client={new QueryClient()}>
      <DocumentLinkSharing client={client} documentId="doc-1" />
    </QueryClientProvider>,
  );

  expect(
    await screen.findByText(
      "For security, this link is shown only when created. Reset the link to generate a new copyable URL.",
    ),
  ).toBeVisible();
  expect(screen.queryByRole("button", { name: "Copy shared link" })).toBeNull();

  fireEvent.click(screen.getByRole("button", { name: "Reset link" }));
  const confirmDialog = screen.getByRole("dialog", {
    name: translate(documentShareMessages.resetSharedLink),
  });
  expect(confirmDialog).toHaveTextContent(
    "Previously shared links will immediately stop working.",
  );
  expect(client.documentLinks.set).not.toHaveBeenCalled();

  fireEvent.click(
    within(confirmDialog).getByRole("button", { name: "Cancel" }),
  );
  expect(
    screen.queryByRole("dialog", {
      name: translate(documentShareMessages.resetSharedLink),
    }),
  ).toBeNull();
  expect(client.documentLinks.set).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Reset link" }));
  const reopenedDialog = screen.getByRole("dialog", {
    name: translate(documentShareMessages.resetSharedLink),
  });
  fireEvent.click(
    within(reopenedDialog).getByRole("button", { name: "Reset link" }),
  );
  fireEvent.click(
    await screen.findByRole("button", { name: "Copy shared link" }),
  );
  await waitFor(() =>
    expect(writeText).toHaveBeenCalledWith(
      "https://web.test/shared-documents#reset",
    ),
  );
  expect(await screen.findByRole("status")).toHaveTextContent("Copied");
});
