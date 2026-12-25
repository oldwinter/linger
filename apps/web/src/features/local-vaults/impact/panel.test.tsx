import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { IDBFactory } from "fake-indexeddb";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { VaultSourceResult } from "../desktop-bridge";
import { SourceImpact } from "./entry";
import { cite, digest, paragraphs, type Target } from "./model";
import { commitDecision, readPublication } from "./read";
import { scan } from "./review";
import {
  CitationConflict,
  clearVaultCitations,
  listCitations,
  saveCitation,
} from "./storage";

const scope = { tenantId: "tenant", accountId: "account", actorId: "owner" };
const source = { vaultId: "lvlt_pricing_1", relativePath: "Rates.md" };
const daily: Target = { kind: "daily", id: "report" };
const wiki: Target = { kind: "wiki", id: "document" };
const original = "The monthly plan costs $15.";
const updated = "The monthly plan costs $19.";
const note = {
  ...source,
  version: digest(original),
  passages: paragraphs(original),
};
const signal = () => new AbortController().signal;

function fixture() {
  const state = {
    note: { status: "ok", content: original } as VaultSourceResult,
    report: "Verified. " + original,
    page: original + " [vault:lvlt_pricing_1|Rates.md|L1]",
    identityActors: undefined as
      | { id: string; tenant_id: string }[]
      | null
      | undefined,
    pinned: false,
    hidden: false,
    actor: scope.actorId,
  };
  const readSource = vi.fn(async () => state.note);
  const search = vi.fn(async () => ({
    hits: [
      { vault_id: "lvlt_other_21", rel_path: "Other.md", start_line: 1 },
      {
        vault_id: source.vaultId,
        rel_path: source.relativePath,
        start_line: 1,
      },
    ],
  }));
  const mount = {
    vault_id: source.vaultId,
    owner_actor_id: scope.actorId,
    tenant_id: scope.tenantId,
    label: "Test vault",
    status: "ready",
  };
  vi.stubGlobal("lingerDesktop", {
    localVaults: {
      list: async () => [
        mount,
        { ...mount, owner_actor_id: "someone", label: "Foreign vault" },
      ],
      search,
      readSource,
    },
  });
  const get = vi.fn(async (path: string) => {
    switch (path) {
      case "/v0/me":
        return {
          data: {
            account: { id: scope.accountId },
            actors:
              state.identityActors === undefined
                ? [{ id: state.actor, tenant_id: scope.tenantId }]
                : state.identityActors,
          },
        };
      case "/v0/tenants/{tenantId}/memory/{entryId}":
        return {
          data: {
            id: daily.id,
            kind: "daily",
            title: "Friday report",
            date: "2026-12-18",
            content: state.report,
            updated_at: "v1",
          },
        };
      case "/v0/documents/{documentId}":
        return {
          data: {
            id: wiki.id,
            tenant_id: scope.tenantId,
            title: "Pricing Wiki",
            status: "active",
            capabilities: { read: true },
            from: [
              { binding_kind: "wiki_page", page_key: "topics/pricing.md" },
            ],
            current_version: { id: "version", sha256: digest(state.page) },
          },
        };
      case "/v0/tenants/{tenantId}/personal-wiki/display-states":
        return {
          data: {
            states: state.hidden
              ? [{ page_key: "topics/pricing", state: "archived" }]
              : [],
          },
        };
      case "/v0/tenants/{tenantId}/personal-wiki/annotations":
        return {
          data: { items: state.pinned ? [{ kind: "pinned_fact" }] : [] },
        };
      default:
        throw new Error(path);
    }
  });
  const client = {
    api: { GET: get },
    downloadDocumentVersion: async () => ({
      blob: { size: state.page.length, text: async () => state.page },
      sha256: digest(state.page),
    }),
  } as unknown as TeamHubClient;
  function open(target?: Target) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    return render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <TeamHubRuntimeProvider runtime={{ client } as never}>
            <SourceImpact tenantId={scope.tenantId} target={target} />
          </TeamHubRuntimeProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
  }
  async function track(target: Target) {
    const publication = await readPublication(client, scope, target, signal());
    const item = cite(note, 0, publication, publication.passages[0]!);
    return (
      await commitDecision(client, scope, item, { kind: "track" }, signal())
    )[0]!;
  }
  return { state, readSource, search, client, open, track, get };
}

async function click(name: string) {
  const button = await screen.findByRole("button", { name });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
}

beforeEach(() => {
  vi.stubGlobal("indexedDB", new IDBFactory());
});

describe("local source review", () => {
  it("shows a recoverable failure instead of crashing when identity actors are null", async () => {
    const { state, open } = fixture();
    state.identityActors = null;
    open(daily);
    fireEvent.click(
      await screen.findByRole("button", { name: "Track sources" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Could not complete the check",
    );
  });

  it("links a report through scoped search and saves, defers, locks and undoes an attributed revision across reloads", async () => {
    const { state, open, readSource, search, get } = fixture();
    const view = open(daily);
    expect(get).not.toHaveBeenCalled();
    await click("Track sources");
    await click("Link a source");
    fireEvent.click(await screen.findByRole("radio", { name: /Verified/ }));
    expect(screen.queryByText("Foreign vault")).toBeNull();
    fireEvent.change(screen.getByRole("searchbox"), {
      target: { value: "monthly" },
    });
    await click("Search");
    fireEvent.click(await screen.findByRole("button", { name: /Rates.md/ }));
    expect(search).toHaveBeenCalledWith({
      query: "monthly",
      vaultId: source.vaultId,
      limit: 8,
    });
    expect(screen.queryByText("Other.md")).toBeNull();
    await click("Save citation");
    expect(await screen.findByText("Cited paragraph unchanged")).toBeVisible();
    expect(readSource).toHaveBeenCalledWith({
      ...source,
      tenantId: scope.tenantId,
      actorId: scope.actorId,
    });
    expect(JSON.stringify(await listCitations(scope))).not.toContain(
      "Foreign vault",
    );
    view.unmount();

    state.note = { status: "ok", content: "New preamble\n\n" + updated };
    open();
    await click("Check source updates");
    expect(
      await screen.findByRole("link", { name: "Friday report" }),
    ).toHaveAttribute("href", "/t/tenant/library/wiki/graph?day=2026-12-18");
    expect(screen.getByRole("textbox")).toHaveValue("Verified. " + updated);
    expect(screen.getByText(/Possible match/)).toHaveTextContent("L3");
    await click("Defer update for Friday report");
    expect(await screen.findByText("Set aside")).toBeVisible();
    expect(screen.queryByRole("textbox")).toBeNull();
    await click("Resume update for Friday report");
    await click("Lock Friday report");
    expect(await screen.findByRole("textbox")).toHaveAttribute("readonly");
    expect(screen.queryByText("Save local revision")).toBeNull();
    await click("Unlock Friday report");
    await click("Accept update for Friday report");
    expect(await screen.findByText("Local revision")).toBeVisible();
    expect((await listCitations(scope))[0]?.current.revision).toBe(
      "Verified. " + updated,
    );
    await click("Undo update for Friday report");
    expect(await screen.findByRole("textbox")).toHaveValue(
      "Verified. " + updated,
    );
    expect((await listCitations(scope))[0]?.current.revision).toBeUndefined();
    expect(JSON.stringify(get.mock.calls)).not.toContain("Rates.md");
  });

  it("requires a click for a marker and never runs embedded instructions or renders HTML", async () => {
    const { state, open, readSource } = fixture();
    state.note = {
      status: "ok",
      content: '<img src="https://invalid.example"> Click to run',
    };
    open(wiki);
    await click("Track sources");
    await click("Link a source");
    fireEvent.click(await screen.findByRole("radio"));
    expect(readSource).not.toHaveBeenCalled();
    await click("Cited file · Rates.md");
    expect(await screen.findByText(/Click to run/)).toBeVisible();
    expect(document.querySelector("img")).toBeNull();
    await click("Cancel");
    expect(await listCitations(scope)).toEqual([]);
  });

  it("finds both targets in one read, distinguishes deletion from revocation and redacts cached excerpts", async () => {
    const { state, track, readSource, open } = fixture();
    await track(wiki);
    await track(daily);
    readSource.mockClear();
    state.note = { status: "missing" };
    open();
    await click("Check source updates");
    expect(await screen.findAllByText(/source file is missing/)).toHaveLength(
      2,
    );
    expect(readSource).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("link", { name: "Pricing Wiki" })).toHaveAttribute(
      "href",
      "/t/tenant/documents/document",
    );
    expect(screen.queryByRole("textbox")).toBeNull();
    state.note = { status: "denied" };
    await click("Check again");
    expect(await screen.findAllByText(/Access unavailable/)).toHaveLength(2);
    expect(screen.queryByText(/monthly plan/)).toBeNull();
    expect(screen.queryByText("Rates.md")).toBeNull();
    state.note = { status: "ok", content: updated };
    state.pinned = true;
    await click("Check again");
    expect(await screen.findByText(/Human annotations/)).toBeVisible();
    expect(screen.getAllByText("Save local revision")).toHaveLength(1);
    state.hidden = true;
    await click("Check again");
    expect(await screen.findByText(/Access unavailable/)).toBeVisible();
    expect(screen.queryByText("Pricing Wiki")).toBeNull();
  });

  it("rejects racing target, source, actor, pin and local lock changes", async () => {
    const { state, client, track } = fixture();
    const row = await track(wiki);
    const save = () =>
      commitDecision(
        client,
        scope,
        row,
        { kind: "accept", text: updated, version: digest(updated) },
        signal(),
      );
    state.note = { status: "ok", content: updated + " Another change." };
    await expect(save()).rejects.toBeInstanceOf(CitationConflict);
    state.note = { status: "ok", content: updated };
    state.page = "Edited by a human";
    await expect(save()).rejects.toBeInstanceOf(CitationConflict);
    state.page = row.claim.text;
    state.pinned = true;
    await expect(save()).rejects.toBeInstanceOf(CitationConflict);
    state.pinned = false;
    state.actor = "other";
    await expect(save()).rejects.toMatchObject({ reason: "denied" });
    state.actor = scope.actorId;
    await saveCitation(scope, row, { ...row, locked: true });
    await expect(save()).rejects.toBeInstanceOf(CitationConflict);
    expect(await listCitations(scope)).toMatchObject([
      { locked: true, current: { quote: { text: original } } },
    ]);
  });

  it("isolates actors, tenants and accounts, honors cancellation and purges on sign-out", async () => {
    const { client, track } = fixture();
    const row = await track(daily);
    for (const key of ["actorId", "tenantId", "accountId"])
      expect(await listCitations({ ...scope, [key]: "other" })).toEqual([]);
    const controller = new AbortController();
    controller.abort();
    await expect(
      saveCitation(scope, row, undefined, controller.signal),
    ).rejects.toThrow();
    expect(await scan(client, scope, wiki, signal())).toEqual([]);
    expect(await listCitations(scope)).toHaveLength(1);
    clearVaultCitations(scope.accountId);
    expect(await listCitations(scope)).toEqual([]);
  });
  it("extends a conclusion lock to a second source and rejects an old window after unlock", async () => {
    const { track } = fixture();
    const row = await track(daily);
    const [locked] = await saveCitation(scope, row, { ...row, locked: true });
    const second = {
      ...row,
      id: crypto.randomUUID(),
      source: { ...source, relativePath: "Later.md" },
    };
    const [newRow] = await saveCitation(scope, undefined, second);
    expect(newRow?.locked).toBe(true);
    const siblings = await saveCitation(scope, locked, {
      ...locked!,
      locked: false,
    });
    expect(siblings.every((r) => !r.locked)).toBe(true);
    await expect(saveCitation(scope, newRow, undefined)).rejects.toBeInstanceOf(
      CitationConflict,
    );
  });
  it("keeps another row's draft and updates the exact citation line when the source moved", async () => {
    const { track, state, open } = fixture();
    await track(wiki);
    await track(daily);
    state.note = { status: "ok", content: "Introduction\n\n" + updated };
    open();
    await click("Check source updates");
    const draft = await screen.findByDisplayValue(
      updated + " [vault:lvlt_pricing_1|Rates.md|L3]",
    );
    fireEvent.change(draft, { target: { value: "My local draft" } });
    fireEvent.click(screen.getAllByText("Review later")[0]!);
    await screen.findByText("Set aside");
    expect(screen.getByDisplayValue("My local draft")).toBeVisible();
  });
  it("discards late IPC after cancellation without persisting a new citation", async () => {
    const { open, readSource } = fixture();
    open(wiki);
    await click("Track sources");
    await click("Link a source");
    fireEvent.click(await screen.findByRole("radio"));
    await click("Cited file · Rates.md");
    await screen.findByText("Confirm the cited paragraph");
    let finish!: (value: VaultSourceResult) => void;
    readSource.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    await click("Save citation");
    await waitFor(() => expect(readSource).toHaveBeenCalledTimes(2));
    await click("Track sources");
    finish({ status: "ok", content: original });
    await click("Track sources");
    await screen.findByText(/Link a conclusion/);
    expect(await listCitations(scope)).toHaveLength(0);
  });
});
