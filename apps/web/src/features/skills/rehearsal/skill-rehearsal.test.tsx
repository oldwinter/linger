import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { SkillContentViewer } from "../skill-content-viewer";
import {
  caseKey,
  delta,
  readCases,
  redact,
  saveCases,
  verdict,
  type Example,
  type Target,
  type Trial,
} from "./cases";
import { compare, loadInput } from "./api";

const target: Target = {
  agentName: "Notes",
  actorId: "human-one",
  revision: 7,
  versions: ["1.0.0", "1.0.1"],
  binding: {
    id: "binding",
    tenant_id: "tenant",
    agent_actor_id: "agent",
    binding_version: 4,
    enabled: false,
    config: { style: "brief" },
    updated_at: "2026-12-01T00:00:00Z",
    updated_by_actor_id: "human-one",
    skill: { skill_id: "draft", manifest_version: "1.0.1" },
  },
};
const original =
  "---\nname: draft\ndescription: Make a draft\n---\nWrite a note.";
const draft = original + "\nKeep it local.";
const route =
  "/v0/tenants/{tenantId}/agents/{agentId}/skill-bindings/{skillId}/rehearsals";
const upload = "/v0/tenants/{tenantId}/agents/{agentId}/skill-packages";
const restoreRoute =
  "/v0/tenants/{tenantId}/agents/{agentId}/skill-bindings/{skillId}";
const messageRoute = "/v0/rooms/{roomId}/messages/{messageId}";
const source = {
  run_id: "run",
  room_id: "room",
  message_id: "m1",
  created_at: "2026-12-01T03:04:05Z",
  status: "failed" as const,
  room_name: "Design",
};
const example: Example = {
  input: "Draft",
  expected: "Ready",
  forbidden: ["send"],
};
const good: Trial = {
  status: "ok",
  output: "Ready",
  actions: [],
  elapsed_ms: 23,
};
const bad: Trial = { ...good, actions: ["send"] };
const click = async (name: string) =>
  fireEvent.click(await screen.findByRole("button", { name }));
const type = (label: string, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
afterEach(() => localStorage.removeItem(caseKey(target)));

async function open() {
  const runtime = createTestTeamHubRuntime();
  const published = vi.fn();
  runtime.server.on(
    "GET",
    "/v0/tenants/{tenantId}/skill-manifests/{skillId}/versions/{manifestVersion}/content",
    () => ({
      files: [{ path: "SKILL.md" }],
      file_count: 1,
      is_default: false,
      access_scope: "owner",
      availability: "active",
      manifest_version: "1.0.1",
      package_name: "draft",
      skill_md: original,
    }),
  );
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <TeamHubRuntimeProvider runtime={runtime}>
        <SkillContentViewer
          editableAgentId="agent"
          tenantId="tenant"
          skillId="draft"
          manifestVersion="1.0.1"
          rehearsal={target}
          onPublished={published}
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  await click("Test upgrade");
  await screen.findByLabelText("Candidate SKILL.md");
  return { runtime, published };
}

describe("Skill upgrade rehearsals", () => {
  it("distinguishes outcomes using exact output and structured attempts", () => {
    expect(delta(example, { baseline: bad, candidate: good })).toBe("improved");
    expect(delta(example, { baseline: good, candidate: bad })).toBe(
      "regressed",
    );
    expect(delta(example, { baseline: good, candidate: good })).toBe(
      "unchanged",
    );
    expect(
      delta(example, {
        baseline: good,
        candidate: { ...good, status: "unavailable" },
      }),
    ).toBe("inconclusive");
    expect(
      delta(example, {
        baseline: bad,
        candidate: { ...good, output: "Not ready" },
      }),
    ).toBe("changed");
    expect(verdict(example, { ...good, actions: ["write"] })).toBe("pass");
    expect(verdict(example, { ...good, output: "Ready!" })).toBe("mismatch");
    expect(
      verdict(
        { ...example, forbidden: [] },
        { ...good, status: "tool_blocked" },
      ),
    ).toBe("tool_blocked");
  });
  it("masks both fields on disk and rejects malformed or cross-account data", () => {
    const raw =
      "someone@example.test 13812345678 https://site.test/private?sig=hidden /Users/Example/test\nAuthorization: Bearer secret\npassword=private";
    const safe = redact(raw);
    expect(safe).not.toMatch(/someone|138123|private|hidden|Example|Bearer/);
    const key = caseKey(target);
    expect(
      saveCases(key, [{ input: raw, expected: raw, forbidden: ["pay"] }]),
    ).toBe(true);
    expect(readCases(key)).toEqual([
      { input: safe, expected: safe, forbidden: ["pay"] },
    ]);
    expect(readCases(caseKey({ ...target, actorId: "other" }))).toEqual([]);
    localStorage.setItem(
      key,
      JSON.stringify([{ ...example, forbidden: ["unknown"] }]),
    );
    expect(readCases(key)).toBeNull();
  });
  it("loads only a selected message, keeps the oracle local, and requires explicit adoption", async () => {
    const { runtime, published } = await open();
    runtime.server
      .on("GET", route, () => ({ items: [source] }))
      .on("GET", messageRoute, () => ({
        id: "m1",
        room_id: "room",
        tenant_id: "tenant",
        author: { kind: "human", id: "human-one" },
        message_kind: "conversation",
        raw_message: "Draft for me@example.org",
        attachments: [{ filename: "avoid.txt" }],
      }))
      .on("POST", route, () => ({ baseline: bad, candidate: good }))
      .on("POST", upload, () => ({
        ...target.binding,
        skill: { skill_id: "draft", manifest_version: "1.0.2" },
      }));
    type("Candidate SKILL.md", draft);
    await click("Add case");
    expect(screen.getByText(/Masking can miss/)).toHaveTextContent(
      "stored as plain text in this browser",
    );
    fireEvent.click(
      await screen.findByRole("combobox", { name: "Choose a past run" }),
    );
    expect(runtime.server.requestsTo("GET", messageRoute)).toHaveLength(0);
    fireEvent.click(await screen.findByRole("option", { name: /Design/ }));
    expect(await screen.findByDisplayValue("Draft for [email]")).toBeVisible();
    type("Expected reply (exact text)", "Ready");
    await click("Save locally");
    expect(localStorage.getItem(caseKey(target))).not.toMatch(
      /example.org|avoid.txt|m1/,
    );
    await click("Compare versions");
    expect(await screen.findByText("Improved")).toBeVisible();
    expect(screen.getByText("Proposed a forbidden action")).toBeVisible();
    const request = runtime.server.requestsTo("POST", route)[0]!;
    expect(request.redirect).toBe("error");
    expect(await request.json()).toEqual({
      input: "Draft for [email]",
      manifest_version: "1.0.1",
      candidate: draft,
    });
    await click("Adopt candidate");
    expect(runtime.server.requestsTo("POST", upload)).toHaveLength(0);
    await click("Confirm adoption");
    await waitFor(() => expect(published).toHaveBeenCalledOnce());
    expect(runtime.server.requestsTo("POST", upload)[0]!.redirect).toBe(
      "error",
    );
    const url = new URL(runtime.server.requestsTo("POST", upload)[0]!.url);
    expect(url.searchParams.get("expected_binding_version")).toBe("7");
    expect(url.searchParams.get("expected_skill_id")).toBe("draft");
  });
  it("recovers from an absent model, invalidates stale results, and rejects without writing", async () => {
    saveCases(caseKey(target), [example]);
    const { runtime } = await open();
    runtime.server.on("POST", route, () =>
      teamHubErrorResponse(503, "PREVIEW_MODEL_UNAVAILABLE"),
    );
    type("Candidate SKILL.md", draft);
    await click("Compare versions");
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Local model unavailable",
    );
    runtime.server.on("POST", route, () => ({
      baseline: good,
      candidate: bad,
    }));
    await click("Compare versions");
    expect(await screen.findByText("Regressed")).toBeVisible();
    expect(screen.queryByText("Adopt candidate")).toBeNull();
    runtime.server.on("POST", route, () => ({
      baseline: bad,
      candidate: good,
    }));
    await click("Compare versions");
    await screen.findByText("Adopt candidate");
    type("Candidate SKILL.md", draft + "!");
    expect(screen.queryByText("Adopt candidate")).toBeNull();
    expect(screen.getByRole("button", { name: "Close" })).toHaveAttribute(
      "data-voice-close",
    );
    expect(
      screen.getByRole("button", { name: "Reject candidate" }),
    ).toHaveAttribute("data-voice-risk", "confirm");
    await click("Reject candidate");
    expect(runtime.server.requestsTo("POST", upload)).toHaveLength(0);
    expect(readCases(caseKey(target))).toEqual([example]);
  });
  it("drops open results and adoption approval when another tab clears cases", async () => {
    const key = caseKey(target);
    saveCases(key, [example]);
    const { runtime } = await open();
    runtime.server.on("POST", route, () => ({
      baseline: bad,
      candidate: good,
    }));
    type("Candidate SKILL.md", draft);
    await click("Compare versions");
    await click("Adopt candidate");
    expect(screen.getByText("Confirm adoption")).toBeVisible();
    localStorage.removeItem(key);
    fireEvent(window, new StorageEvent("storage", { key }));
    expect(await screen.findByText(/Keep a correction/)).toBeVisible();
    expect(screen.queryByText("Improved")).toBeNull();
    expect(screen.queryByText("Confirm adoption")).toBeNull();
    expect(
      screen.getByRole("button", { name: "Compare versions" }),
    ).toBeDisabled();
    expect(runtime.server.requestsTo("POST", upload)).toHaveLength(0);
  });
  it("restores a retained version without changing settings", async () => {
    const { runtime, published } = await open();
    runtime.server.on("PUT", restoreRoute, () => target.binding);
    fireEvent.click(screen.getByText("Restore a saved version"));
    fireEvent.click(screen.getByRole("combobox", { name: "Choose a version" }));
    fireEvent.click(await screen.findByRole("option", { name: "v1.0.0" }));
    await click("Restore v1.0.0 for Notes");
    expect(runtime.server.requestsTo("PUT", restoreRoute)).toHaveLength(0);
    await click("Confirm restore");
    await waitFor(() => expect(published).toHaveBeenCalledOnce());
    expect(runtime.server.requestsTo("PUT", restoreRoute)[0]!.redirect).toBe(
      "error",
    );
    expect(
      await runtime.server.requestsTo("PUT", restoreRoute)[0]!.json(),
    ).toEqual({
      config: { style: "brief" },
      enabled: false,
      expected_binding_version: 7,
      manifest_version: "1.0.0",
    });
  });
  it("ignores an aborted response, skips subsequent cases and refuses another author's message", async () => {
    const runtime = createTestTeamHubRuntime();
    const controller = new AbortController();
    runtime.server.on("GET", messageRoute, () => ({
      id: "m1",
      room_id: "room",
      tenant_id: "tenant",
      author: { kind: "human", id: "other" },
      message_kind: "conversation",
      raw_message: "private",
    }));
    await expect(
      loadInput(runtime.client, target, source, controller.signal),
    ).rejects.toThrow();
    const result = vi.fn();
    runtime.server.on("POST", route, () => {
      controller.abort();
      return { baseline: bad, candidate: good };
    });
    await expect(
      compare(
        runtime.client,
        target,
        draft,
        [example, example],
        controller.signal,
        result,
      ),
    ).rejects.toThrow();
    expect(result).not.toHaveBeenCalled();
    expect(runtime.server.requestsTo("POST", route)).toHaveLength(1);
  });
});
