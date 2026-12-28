import {
  MutationCache,
  QueryClient,
  QueryClientProvider,
} from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import JSZip from "jszip";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import type { TeamHubTenantAgent } from "@/features/teamhub/teamhub-types";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { HistoryDrawer } from "./assets-rollback-lingerx/history-drawer";
import { SkillContentViewer } from "./skill-content-viewer";
import { SkillUploadDialog } from "./skill-upload-dialog";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

interface Deferred<T> {
  readonly promise: Promise<T>;
  readonly reject: (reason?: unknown) => void;
  readonly resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, reject, resolve };
}

async function flushMutations(queryClient: QueryClient): Promise<void> {
  await waitFor(() => expect(queryClient.isMutating()).toBe(0));
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

const CATALOG_ROUTE = "/v0/tenants/{tenantId}/skill-manifests";
const VERSION_ROUTE =
  "/v0/tenants/{tenantId}/skill-manifests/{skillId}/versions/{manifestVersion}";
const BINDINGS_ROUTE = "/v0/tenants/{tenantId}/agents/{agentId}/skill-bindings";
const BINDING_PUT_ROUTE =
  "/v0/tenants/{tenantId}/agents/{agentId}/skill-bindings/{skillId}";
const AGENT_PACKAGES_ROUTE =
  "/v0/tenants/{tenantId}/agents/{agentId}/skill-packages";

const VALID_SKILL_MD =
  '---\nname: qa-skill\ndescription: "Deterministic QA skill."\n---\n\n# QA Skill\n';

const BASE_MANIFEST = {
  access_scope: "owner" as const,
  availability: "active" as const,
  created_at: "2026-12-24T09:00:00Z",
  file_count: 1,
  files: [{ path: "SKILL.md", size_bytes: VALID_SKILL_MD.length }],
  is_default: false,
  manifest_version: "1.0.2",
  package_name: "qa-skill",
  size_bytes: VALID_SKILL_MD.length,
  skill_id: "skill-qa",
  skill_md: VALID_SKILL_MD,
};

function makeAgent(id: string, displayName: string): TeamHubTenantAgent {
  return {
    actor: {
      display_name: displayName,
      id,
      kind: "agent",
      tenant_id: "tenant-qa",
    },
    runtime: {
      model: "model-1",
      placement: { type: "cloud" },
    },
  } as unknown as TeamHubTenantAgent;
}

describe("Skills synchronous useRef submit locks & Idempotency-Key reuse (<StrictMode>)", () => {
  describe("HistoryDrawer restore", () => {
    it("blocks rapid double-click and cross-row clicks synchronously, reuses key on same-version retry, and rotates key after a failed attempt when switching versions or after success", async () => {
      const runtime = createTestTeamHubRuntime();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const restored = vi.fn();
      const keys: string[] = [];
      let pendingRestore: Deferred<unknown> | null = null;
      let attempt = 0;

      runtime.server
        .on("GET", CATALOG_ROUTE, () => ({
          items: [
            BASE_MANIFEST,
            {
              ...BASE_MANIFEST,
              created_at: "2026-12-23T09:00:00Z",
              manifest_version: "1.0.1",
            },
            {
              ...BASE_MANIFEST,
              created_at: "2026-12-22T09:00:00Z",
              manifest_version: "1.0.0",
            },
          ],
          page: { has_more: false },
        }))
        .on("POST", `${VERSION_ROUTE}/restore`, ({ request }) => {
          attempt += 1;
          keys.push(request.headers.get("Idempotency-Key") ?? "");
          if (attempt <= 2) {
            pendingRestore = deferred();
            return pendingRestore.promise;
          }
          return {
            manifest: {
              ...BASE_MANIFEST,
              manifest_version: `1.0.${attempt + 2}`,
            },
          };
        });

      render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <HistoryDrawer
                canEdit
                close={vi.fn()}
                restored={restored}
                skillId="skill-qa"
                tenantId="tenant-qa"
                version="1.0.2"
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

      const dialog = within(await screen.findByRole("dialog"));
      const buttons = await dialog.findAllByRole("button", {
        name: "Restore this version",
      });
      expect(buttons).toHaveLength(2);

      // Rapid synchronous double-click on 1.0.1 + click on 1.0.0 fires only 1 POST.
      fireEvent.click(buttons[0]!);
      fireEvent.click(buttons[0]!);
      fireEvent.click(buttons[1]!);

      await waitFor(() => expect(keys).toHaveLength(1));
      expect(
        runtime.server.requestsTo("POST", `${VERSION_ROUTE}/restore`),
      ).toHaveLength(1);
      expect(keys[0]).toBeTruthy();

      // Fail attempt 1 (1.0.1): lock unlocks while preserving logical key for 1.0.1.
      pendingRestore!.resolve(
        teamHubErrorResponse(503, "UNAVAILABLE", "Try again"),
      );
      await waitFor(() => expect(buttons[0]!).toBeEnabled());

      // Retry the same version (1.0.1) -> must reuse K1, then fail again.
      fireEvent.click(buttons[0]!);
      await waitFor(() => expect(keys).toHaveLength(2));
      expect(keys[1]).toBe(keys[0]);
      pendingRestore!.resolve(
        teamHubErrorResponse(503, "UNAVAILABLE", "Still failing"),
      );
      await waitFor(() => expect(buttons[1]!).toBeEnabled());

      // Switch to version 1.0.0 directly after failed 1.0.1 -> MUST rotate key immediately.
      fireEvent.click(buttons[1]!);
      await waitFor(() => expect(restored).toHaveBeenCalledTimes(1));
      expect(keys).toHaveLength(3);
      expect(keys[2]).not.toBe(keys[1]);

      // After success, restoring 1.0.0 again must also rotate to a fresh key.
      await waitFor(() => expect(buttons[1]!).toBeEnabled());
      fireEvent.click(buttons[1]!);
      await waitFor(() => expect(restored).toHaveBeenCalledTimes(2));
      expect(keys).toHaveLength(4);
      expect(keys[3]).not.toBe(keys[2]);
    });

    it("snapshots expected_binding_version at lock acquisition and rotates Idempotency-Key when binding revision advances 7 -> 8", async () => {
      const runtime = createTestTeamHubRuntime();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      let bindingRevision = 7;
      const recorded: Array<{ readonly body: unknown; readonly key: string }> =
        [];
      let attempt = 0;

      runtime.server
        .on("GET", CATALOG_ROUTE, () => ({
          items: [
            BASE_MANIFEST,
            {
              ...BASE_MANIFEST,
              created_at: "2026-12-22T09:00:00Z",
              manifest_version: "1.0.0",
            },
          ],
          page: { has_more: false },
        }))
        .on("GET", BINDINGS_ROUTE, () => ({
          binding_version: bindingRevision,
          items: [{ id: "bind-1", skill: BASE_MANIFEST }],
        }))
        .on("POST", `${VERSION_ROUTE}/restore`, ({ body, request }) => {
          attempt += 1;
          recorded.push({
            body,
            key: request.headers.get("Idempotency-Key") ?? "",
          });
          if (attempt === 1) {
            return teamHubErrorResponse(409, "CONFLICT", "Stale revision");
          }
          return {
            manifest: { ...BASE_MANIFEST, manifest_version: "1.0.3" },
          };
        });

      render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <HistoryDrawer
                agentId="agent-1"
                canEdit
                close={vi.fn()}
                restored={vi.fn()}
                skillId="skill-qa"
                tenantId="tenant-qa"
                version="1.0.2"
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

      const restoreBtn = await screen.findByRole("button", {
        name: "Restore this version",
      });
      await waitFor(() => expect(restoreBtn).toBeEnabled());

      // Attempt 1 sends expected_binding_version: 7 and fails with 409.
      fireEvent.click(restoreBtn);
      await waitFor(() => expect(recorded).toHaveLength(1));
      expect(recorded[0]!.body).toEqual({
        agent_id: "agent-1",
        expected_binding_version: 7,
      });

      // Advance server binding revision to 8 and click Refresh in alert to refetch bindings.
      bindingRevision = 8;
      fireEvent.click(await screen.findByRole("button", { name: "Refresh" }));
      await waitFor(() =>
        expect(
          runtime.server.requestsTo("GET", BINDINGS_ROUTE).length,
        ).toBeGreaterThanOrEqual(2),
      );
      await waitFor(() => expect(restoreBtn).toBeEnabled());

      // Retrying same manifestVersion with revision 8 must rotate Idempotency-Key.
      fireEvent.click(restoreBtn);
      await waitFor(() => expect(recorded).toHaveLength(2));
      expect(recorded[1]!.body).toEqual({
        agent_id: "agent-1",
        expected_binding_version: 8,
      });
      expect(recorded[1]!.key).not.toBe(recorded[0]!.key);
    });

    it("suppresses stale restored callback on unmount and keeps overlapping skill-B attempt locked when skill-A settles", async () => {
      const runtime = createTestTeamHubRuntime();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const restored = vi.fn();
      const pendingA = deferred<unknown>();
      const pendingB = deferred<unknown>();

      runtime.server
        .on("GET", CATALOG_ROUTE, () => ({
          items: [
            BASE_MANIFEST,
            {
              ...BASE_MANIFEST,
              created_at: "2026-12-22T09:00:00Z",
              manifest_version: "1.0.0",
            },
            {
              ...BASE_MANIFEST,
              skill_id: "skill-b",
            },
            {
              ...BASE_MANIFEST,
              created_at: "2026-12-22T09:00:00Z",
              manifest_version: "1.0.0",
              skill_id: "skill-b",
            },
          ],
          page: { has_more: false },
        }))
        .on("POST", `${VERSION_ROUTE}/restore`, ({ params }) =>
          params.skillId === "skill-qa" ? pendingA.promise : pendingB.promise,
        );

      const drawer = (skillId: string) => (
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <HistoryDrawer
                canEdit
                close={vi.fn()}
                restored={restored}
                skillId={skillId}
                tenantId="tenant-qa"
                version="1.0.2"
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>
      );

      const { rerender, unmount } = render(drawer("skill-qa"));
      fireEvent.click(
        await screen.findByRole("button", { name: "Restore this version" }),
      );
      await waitFor(() =>
        expect(
          runtime.server.requestsTo("POST", `${VERSION_ROUTE}/restore`),
        ).toHaveLength(1),
      );

      // Switch to skill-b and start attempt B while attempt A is still pending.
      rerender(drawer("skill-b"));
      const btnB = await screen.findByRole("button", {
        name: "Restore this version",
      });
      fireEvent.click(btnB);
      await waitFor(() =>
        expect(
          runtime.server.requestsTo("POST", `${VERSION_ROUTE}/restore`),
        ).toHaveLength(2),
      );

      // Settle old attempt A with an explicit settlement barrier: must NOT invoke restored or unlock active attempt B.
      const settledA = deferred<void>();
      const origUnsub = queryClient.getMutationCache().subscribe((event) => {
        if (
          event.type === "updated" &&
          event.action.type === "success" &&
          event.mutation.state.status === "success"
        ) {
          settledA.resolve();
        }
      });
      pendingA.resolve({
        manifest: { ...BASE_MANIFEST, manifest_version: "1.0.3" },
      });
      await settledA.promise;
      origUnsub();
      await act(async () => {
        await Promise.resolve();
      });
      expect(restored).not.toHaveBeenCalled();

      // Clicking B again while B is still in-flight must remain blocked.
      fireEvent.click(btnB);
      expect(
        runtime.server.requestsTo("POST", `${VERSION_ROUTE}/restore`),
      ).toHaveLength(2);

      // Unmount while B is still pending, then settle B -> no stale callback.
      unmount();
      pendingB.resolve({
        manifest: {
          ...BASE_MANIFEST,
          manifest_version: "1.0.4",
          skill_id: "skill-b",
        },
      });
      await flushMutations(queryClient);
      expect(restored).not.toHaveBeenCalled();
    });
  });

  describe("SkillContentViewer publish", () => {
    it("blocks rapid double-click synchronously, disables editor during publish, reuses Idempotency-Key on retry, and unlocks after validation error", async () => {
      const runtime = createTestTeamHubRuntime();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const onManifestPublished = vi.fn();
      const keys: string[] = [];
      let pendingPublish: Deferred<unknown> | null = null;
      let postCount = 0;

      runtime.server
        .on("GET", `${VERSION_ROUTE}/content`, () => BASE_MANIFEST)
        .on("POST", CATALOG_ROUTE, ({ request }) => {
          postCount += 1;
          keys.push(request.headers.get("Idempotency-Key") ?? "");
          if (postCount === 1) {
            pendingPublish = deferred();
            return pendingPublish.promise;
          }
          return {
            ...BASE_MANIFEST,
            manifest_version: `1.0.${postCount + 2}`,
          };
        });

      render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <SkillContentViewer
                allowStandalonePublish
                manifestVersion="1.0.2"
                onManifestPublished={onManifestPublished}
                skillId="skill-qa"
                tenantId="tenant-qa"
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

      fireEvent.click(
        await screen.findByRole("button", { name: "Edit SKILL.md" }),
      );
      const editor = screen.getByRole("textbox", { name: "SKILL.md" });

      // Validation error unlocks immediately.
      fireEvent.change(editor, { target: { value: "# Missing frontmatter" } });
      fireEvent.click(
        screen.getByRole("button", { name: "Publish new version" }),
      );
      expect(await screen.findByRole("alert")).toBeVisible();
      expect(keys).toHaveLength(0);

      // Valid draft rapid double-click fires only 1 POST and disables textarea while pending.
      const updatedDraft = `${VALID_SKILL_MD}\nExtra check.\n`;
      fireEvent.change(editor, { target: { value: updatedDraft } });
      const publishBtn = screen.getByRole("button", {
        name: "Publish new version",
      });
      fireEvent.click(publishBtn);
      fireEvent.click(publishBtn);

      await waitFor(() => expect(keys).toHaveLength(1));
      expect(editor).toBeDisabled();
      expect(runtime.server.requestsTo("POST", CATALOG_ROUTE)).toHaveLength(1);

      // Fail attempt 1 -> retry exact same draft reuses Idempotency-Key.
      pendingPublish!.resolve(
        teamHubErrorResponse(503, "UNAVAILABLE", "Temporary outage"),
      );
      expect(await screen.findByRole("alert")).toBeVisible();
      await waitFor(() => expect(publishBtn).toBeEnabled());

      fireEvent.click(publishBtn);
      await waitFor(() => expect(onManifestPublished).toHaveBeenCalledTimes(1));
      expect(keys).toHaveLength(2);
      expect(keys[1]).toBe(keys[0]);
    });

    it("resets version-dependent draft and edit state on manifestVersion change and suppresses stale callbacks", async () => {
      const runtime = createTestTeamHubRuntime();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const onManifestPublished = vi.fn();
      const pendingPublish = deferred<unknown>();

      runtime.server
        .on("GET", `${VERSION_ROUTE}/content`, ({ params }) => ({
          ...BASE_MANIFEST,
          manifest_version: params.manifestVersion ?? "1.0.2",
          skill_md:
            params.manifestVersion === "2.0.0"
              ? '---\nname: qa-skill\ndescription: "Version 2."\n---\n\n# Version Two\n'
              : VALID_SKILL_MD,
        }))
        .on("POST", CATALOG_ROUTE, () => pendingPublish.promise);

      const view = (manifestVersion: string) => (
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <SkillContentViewer
                allowStandalonePublish
                manifestVersion={manifestVersion}
                onManifestPublished={onManifestPublished}
                skillId="skill-qa"
                tenantId="tenant-qa"
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>
      );

      const { rerender } = render(view("1.0.2"));
      fireEvent.click(
        await screen.findByRole("button", { name: "Edit SKILL.md" }),
      );
      const editor = screen.getByRole("textbox", { name: "SKILL.md" });
      fireEvent.change(editor, {
        target: { value: `${VALID_SKILL_MD}\nStale v1 draft\n` },
      });
      fireEvent.click(
        screen.getByRole("button", { name: "Publish new version" }),
      );
      await waitFor(() =>
        expect(runtime.server.requestsTo("POST", CATALOG_ROUTE)).toHaveLength(
          1,
        ),
      );

      // Switching manifestVersion must discard v1 edit mode & draft and suppress v1 callback.
      rerender(view("2.0.0"));
      expect(await screen.findByText("Version Two")).toBeVisible();
      expect(screen.queryByRole("textbox", { name: "SKILL.md" })).toBeNull();

      pendingPublish.resolve({ ...BASE_MANIFEST, manifest_version: "1.0.3" });
      await flushMutations(queryClient);
      expect(onManifestPublished).not.toHaveBeenCalled();
    });

    it("rotates Idempotency-Key after asset-editor cancellation and clones Uint8Array asset bytes defensively", async () => {
      const runtime = createTestTeamHubRuntime();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const assetContent = {
        ...BASE_MANIFEST,
        file_count: 2,
        files: [
          { path: "SKILL.md", size_bytes: VALID_SKILL_MD.length },
          { path: "assets/report.txt", size_bytes: 4 },
        ],
      };
      const keys: string[] = [];
      let postCount = 0;

      runtime.server
        .on("GET", `${VERSION_ROUTE}/content`, () => assetContent)
        .on("GET", `${VERSION_ROUTE}/file`, () => ({
          content_base64: btoa("Plan"),
        }))
        .on("POST", CATALOG_ROUTE, ({ request }) => {
          postCount += 1;
          keys.push(request.headers.get("Idempotency-Key") ?? "");
          if (postCount === 1) {
            return teamHubErrorResponse(503, "UNAVAILABLE", "Try again");
          }
          return { ...assetContent, manifest_version: "1.0.3" };
        });

      const appendSpy = vi.spyOn(FormData.prototype, "append");
      const originalEncode = TextEncoder.prototype.encode;
      const capturedAssetBuffers: Uint8Array[] = [];
      vi.spyOn(TextEncoder.prototype, "encode").mockImplementation(function (
        this: TextEncoder,
        input?: string,
      ) {
        const result = originalEncode.call(this, input);
        if (input === "Updated plan") {
          capturedAssetBuffers.push(result);
        }
        return result;
      });

      render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <SkillContentViewer
                allowStandalonePublish
                manifestVersion="1.0.2"
                onManifestPublished={vi.fn()}
                skillId="skill-qa"
                tenantId="tenant-qa"
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

      fireEvent.click(
        await screen.findByRole("button", { name: "Manage files" }),
      );
      expect(await screen.findByDisplayValue("Plan")).toBeVisible();
      fireEvent.change(screen.getByDisplayValue("Plan"), {
        target: { value: "Updated plan" },
      });
      const callerBuffer = capturedAssetBuffers.at(-1);
      expect(callerBuffer).toBeDefined();

      // Click Save files, then IMMEDIATELY mutate the caller's Uint8Array in place
      // before async zip packing runs: the uploaded zip must still contain "Updated plan".
      fireEvent.click(screen.getByRole("button", { name: "Save files" }));
      callerBuffer![0] = callerBuffer![0]! ^ 0xff;
      await waitFor(() => expect(keys).toHaveLength(1));
      expect(await screen.findByRole("alert")).toBeVisible();

      const firstUploadedFile = appendSpy.mock.calls
        .filter(([field]) => field === "package")
        .at(-1)?.[1] as File;
      const firstZip = await JSZip.loadAsync(firstUploadedFile);
      expect(await firstZip.file("assets/report.txt")?.async("string")).toBe(
        "Updated plan",
      );

      // Cancel asset editor, reopen, and save identical edits -> key MUST rotate.
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      fireEvent.click(
        await screen.findByRole("button", { name: "Manage files" }),
      );
      expect(await screen.findByDisplayValue("Plan")).toBeVisible();
      fireEvent.change(screen.getByDisplayValue("Plan"), {
        target: { value: "Updated plan" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Save files" }));
      await waitFor(() => expect(keys).toHaveLength(2));
      expect(keys[1]).not.toBe(keys[0]);

      const uploadedFile = appendSpy.mock.calls
        .filter(([field]) => field === "package")
        .at(-1)?.[1] as File;
      const zip = await JSZip.loadAsync(uploadedFile);
      expect(await zip.file("assets/report.txt")?.async("string")).toBe(
        "Updated plan",
      );
    });
  });

  describe("SkillUploadDialog create/upload", () => {
    it("blocks rapid double-click synchronously, reuses key on retry, rotates key on mode switch or file replacement, and unlocks on validation error or synchronous throw", async () => {
      const runtime = createTestTeamHubRuntime();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const onManifestPublished = vi.fn();
      const onClose = vi.fn();
      const keys: string[] = [];
      let pendingCreate: Deferred<unknown> | null = null;
      let postCount = 0;

      runtime.server.on("POST", CATALOG_ROUTE, ({ request }) => {
        postCount += 1;
        keys.push(request.headers.get("Idempotency-Key") ?? "");
        if (postCount === 1) {
          pendingCreate = deferred();
          return pendingCreate.promise;
        }
        if (postCount === 2 || postCount === 3 || postCount === 4) {
          return teamHubErrorResponse(503, "UNAVAILABLE", "Temporary error");
        }
        return {
          ...BASE_MANIFEST,
          manifest_version: "1.0.0",
          package_name: "release-check",
          skill_id: "skill-release-check",
        };
      });

      render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <SkillUploadDialog
                agents={[]}
                onClose={onClose}
                onManifestPublished={onManifestPublished}
                tenantId="tenant-qa"
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

      const submitBtn = screen.getByRole("button", { name: "Create Skill" });

      // Empty validation error unlocks immediately.
      fireEvent.click(submitBtn);
      expect(await screen.findByRole("alert")).toBeVisible();
      expect(keys).toHaveLength(0);

      fireEvent.change(screen.getByLabelText("Skill name (slash slug)"), {
        target: { value: "release-check" },
      });
      fireEvent.change(screen.getByLabelText("Description"), {
        target: { value: "Verify release checklist before shipping." },
      });

      // Rapid double-click fires only 1 POST and disables inputs while pending.
      fireEvent.click(submitBtn);
      fireEvent.click(submitBtn);

      await waitFor(() => expect(keys).toHaveLength(1));
      expect(screen.getByLabelText("Skill name (slash slug)")).toBeDisabled();
      expect(runtime.server.requestsTo("POST", CATALOG_ROUTE)).toHaveLength(1);

      // Fail attempt 1 -> retry same draft reuses key 0 (attempt 2 also fails).
      pendingCreate!.resolve(
        teamHubErrorResponse(503, "UNAVAILABLE", "Temporary error"),
      );
      expect(await screen.findByRole("alert")).toBeVisible();
      await waitFor(() => expect(submitBtn).toBeEnabled());

      fireEvent.click(submitBtn);
      await waitFor(() => expect(keys).toHaveLength(2));
      expect(keys[1]).toBe(keys[0]);

      // Toggle mode away and back -> MUST rotate Idempotency-Key.
      await waitFor(() => expect(submitBtn).toBeEnabled());
      fireEvent.click(screen.getByRole("tab", { name: "Upload File" }));
      fireEvent.click(screen.getByRole("tab", { name: "Write SKILL.md" }));
      fireEvent.click(submitBtn);
      await waitFor(() => expect(keys).toHaveLength(3));
      expect(keys[2]).not.toBe(keys[1]);

      // Upload mode: fail with fileA, replace with fileB (same filename), key MUST rotate and succeed.
      await waitFor(() => expect(submitBtn).toBeEnabled());
      fireEvent.click(screen.getByRole("tab", { name: "Upload File" }));
      const fileInput =
        document.querySelector<HTMLInputElement>('input[type="file"]')!;
      const uploadBtn = screen.getByRole("button", {
        name: "Upload to Library",
      });
      const fileA = new File([VALID_SKILL_MD], "SKILL.md", {
        lastModified: 1_700_000_000_000,
        type: "text/markdown",
      });
      fireEvent.change(fileInput, { target: { files: [fileA] } });
      fireEvent.click(uploadBtn);
      await waitFor(() => expect(keys).toHaveLength(4));
      expect(keys[3]).not.toBe(keys[2]);

      await waitFor(() => expect(uploadBtn).toBeEnabled());
      const fileB = new File([VALID_SKILL_MD], "SKILL.md", {
        lastModified: 1_700_000_000_000,
        type: "text/markdown",
      });
      fireEvent.change(fileInput, { target: { files: [fileB] } });
      fireEvent.click(uploadBtn);
      await waitFor(() => expect(onManifestPublished).toHaveBeenCalledTimes(1));
      expect(keys).toHaveLength(5);
      expect(keys[4]).not.toBe(keys[3]);
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("resets fixed-agent state when tenantId or fixedAgentId changes so old agent bindings are never sent", async () => {
      const runtime = createTestTeamHubRuntime();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const bindingPuts: string[] = [];

      runtime.server
        .on("POST", CATALOG_ROUTE, () => ({
          ...BASE_MANIFEST,
          manifest_version: "1.0.0",
          skill_id: "skill-tenant-b",
        }))
        .on("PUT", BINDING_PUT_ROUTE, ({ params }) => {
          bindingPuts.push(`${params.tenantId}:${params.agentId}`);
          return { id: "bind-unexpected", skill: BASE_MANIFEST };
        });

      const renderDialog = (props: {
        readonly agents?: readonly TeamHubTenantAgent[];
        readonly fixedAgentId?: string;
        readonly tenantId: string;
      }) => (
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <SkillUploadDialog
                agents={props.agents ?? []}
                fixedAgentId={props.fixedAgentId}
                onClose={vi.fn()}
                onManifestPublished={vi.fn()}
                tenantId={props.tenantId}
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>
      );

      const { rerender } = render(
        renderDialog({
          agents: [makeAgent("agent-a", "Alpha")],
          fixedAgentId: "agent-a",
          tenantId: "tenant-a",
        }),
      );
      fireEvent.change(screen.getByLabelText("Skill name (slash slug)"), {
        target: { value: "old-draft" },
      });
      fireEvent.change(screen.getByLabelText("Description"), {
        target: { value: "Draft for tenant A" },
      });

      // P2-6: if authoritative roster removes fixedAgentId, submit is disabled and fires 0 POSTs.
      rerender(
        renderDialog({
          agents: [],
          fixedAgentId: "agent-a",
          tenantId: "tenant-a",
        }),
      );
      const disabledBtn = screen.getByRole("button", { name: "Create & Bind" });
      expect(disabledBtn).toBeDisabled();
      fireEvent.click(disabledBtn);
      expect(
        runtime.server.requestsTo("POST", AGENT_PACKAGES_ROUTE),
      ).toHaveLength(0);

      // Switch to tenant-b with no fixed agent -> form resets completely.
      rerender(renderDialog({ agents: [], tenantId: "tenant-b" }));
      expect(screen.getByLabelText("Skill name (slash slug)")).toHaveValue("");
      expect(screen.getByLabelText("Description")).toHaveValue("");

      fireEvent.change(screen.getByLabelText("Skill name (slash slug)"), {
        target: { value: "fresh-skill" },
      });
      fireEvent.change(screen.getByLabelText("Description"), {
        target: { value: "Fresh tenant B skill" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Create Skill" }));

      await waitFor(() =>
        expect(runtime.server.requestsTo("POST", CATALOG_ROUTE)).toHaveLength(
          1,
        ),
      );
      await flushMutations(queryClient);
      expect(bindingPuts).toEqual([]);
      expect(
        runtime.server.requestsTo("POST", AGENT_PACKAGES_ROUTE),
      ).toHaveLength(0);
    });

    it("retains published manifest on partial optional agent-binding failure so retry only retries failed bindings without a second manifest POST", async () => {
      const runtime = createTestTeamHubRuntime();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const onManifestPublished = vi.fn();
      const onUploaded = vi.fn();
      const onClose = vi.fn();
      const putAttempts: string[] = [];
      let failAgentB = true;

      runtime.server
        .on("POST", CATALOG_ROUTE, () => ({
          ...BASE_MANIFEST,
          manifest_version: "1.0.0",
          package_name: "release-check",
          skill_id: "skill-release-check",
        }))
        .on("GET", BINDINGS_ROUTE, () => ({
          binding_version: 3,
          items: [],
        }))
        .on("PUT", BINDING_PUT_ROUTE, ({ params }) => {
          putAttempts.push(params.agentId ?? "");
          if (params.agentId === "agent-b" && failAgentB) {
            return teamHubErrorResponse(503, "UNAVAILABLE", "Agent B busy");
          }
          return {
            id: `binding-${params.agentId}`,
            skill: {
              ...BASE_MANIFEST,
              manifest_version: "1.0.0",
              skill_id: "skill-release-check",
            },
          };
        });

      render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <SkillUploadDialog
                agents={[
                  makeAgent("agent-a", "Alpha"),
                  makeAgent("agent-b", "Beta"),
                ]}
                onClose={onClose}
                onManifestPublished={onManifestPublished}
                onUploaded={onUploaded}
                tenantId="tenant-qa"
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

      fireEvent.change(screen.getByLabelText("Skill name (slash slug)"), {
        target: { value: "release-check" },
      });
      fireEvent.change(screen.getByLabelText("Description"), {
        target: { value: "Verify release checklist." },
      });
      fireEvent.click(screen.getByLabelText("Alpha"));
      fireEvent.click(screen.getByLabelText("Beta"));

      const submitBtn = screen.getByRole("button", { name: "Create & Bind" });
      fireEvent.click(submitBtn);

      // Manifest published once, Alpha bound, Beta failed -> dialog stays open with warning.
      expect(await screen.findByRole("status")).toHaveTextContent("Beta");
      expect(runtime.server.requestsTo("POST", CATALOG_ROUTE)).toHaveLength(1);
      expect(putAttempts).toEqual(["agent-a", "agent-b"]);
      expect(onManifestPublished).toHaveBeenCalledTimes(1);
      expect(onClose).not.toHaveBeenCalled();

      // Retry without editing draft -> ZERO second manifest POST, retries ONLY agent-b.
      failAgentB = false;
      fireEvent.click(submitBtn);
      await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
      expect(runtime.server.requestsTo("POST", CATALOG_ROUTE)).toHaveLength(1);
      expect(putAttempts).toEqual(["agent-a", "agent-b", "agent-b"]);
      expect(onManifestPublished).toHaveBeenCalledTimes(1);
      expect(onUploaded).toHaveBeenCalledTimes(2);
    });

    it("never republishes an identical manifest across selection edits or roster refresh after partial binding failure (P2-7) and unlocks after synchronous cache-build throw", async () => {
      // Part 1: Partial binding failure -> roster removes A + user adds C / toggles B -> 0 second manifest POST!
      {
        const runtime = createTestTeamHubRuntime();
        const queryClient = new QueryClient({
          defaultOptions: { queries: { retry: false } },
        });
        const onManifestPublished = vi.fn();
        const onClose = vi.fn();
        const putAttempts: string[] = [];
        let failAgentB = true;

        runtime.server
          .on("POST", CATALOG_ROUTE, () => ({
            ...BASE_MANIFEST,
            manifest_version: "1.0.0",
            package_name: "release-check",
            skill_id: "skill-release-check",
          }))
          .on("GET", BINDINGS_ROUTE, () => ({
            binding_version: 3,
            items: [],
          }))
          .on("PUT", BINDING_PUT_ROUTE, ({ params }) => {
            putAttempts.push(params.agentId ?? "");
            if (params.agentId === "agent-b" && failAgentB) {
              return teamHubErrorResponse(503, "UNAVAILABLE", "Agent B busy");
            }
            return {
              id: `binding-${params.agentId}`,
              skill: {
                ...BASE_MANIFEST,
                manifest_version: "1.0.0",
                skill_id: "skill-release-check",
              },
            };
          });

        const view = (agents: readonly TeamHubTenantAgent[]) => (
          <StrictMode>
            <QueryClientProvider client={queryClient}>
              <TeamHubRuntimeProvider runtime={runtime}>
                <SkillUploadDialog
                  agents={agents}
                  onClose={onClose}
                  onManifestPublished={onManifestPublished}
                  tenantId="tenant-qa"
                />
              </TeamHubRuntimeProvider>
            </QueryClientProvider>
          </StrictMode>
        );

        const agentA = makeAgent("agent-a", "Alpha");
        const agentB = makeAgent("agent-b", "Beta");
        const agentC = makeAgent("agent-c", "Gamma");
        const { rerender } = render(view([agentA, agentB, agentC]));

        fireEvent.change(screen.getByLabelText("Skill name (slash slug)"), {
          target: { value: "release-check" },
        });
        fireEvent.change(screen.getByLabelText("Description"), {
          target: { value: "Verify release checklist." },
        });
        fireEvent.click(screen.getByLabelText("Alpha"));
        fireEvent.click(screen.getByLabelText("Beta"));

        const submitBtn = screen.getByRole("button", { name: "Create & Bind" });
        fireEvent.click(submitBtn);
        expect(await screen.findByRole("status")).toHaveTextContent("Beta");
        expect(runtime.server.requestsTo("POST", CATALOG_ROUTE)).toHaveLength(
          1,
        );

        // Roster refresh removes Alpha, user toggles Beta off/on and selects Gamma.
        rerender(view([agentB, agentC]));
        fireEvent.click(screen.getByLabelText("Beta"));
        fireEvent.click(screen.getByLabelText("Beta"));
        fireEvent.click(screen.getByLabelText("Gamma"));
        failAgentB = false;

        fireEvent.click(screen.getByRole("button", { name: "Create & Bind" }));
        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
        expect(runtime.server.requestsTo("POST", CATALOG_ROUTE)).toHaveLength(
          1,
        );
        expect(putAttempts).toEqual([
          "agent-a",
          "agent-b",
          "agent-b",
          "agent-c",
        ]);
        expect(onManifestPublished).toHaveBeenCalledTimes(1);
        cleanup();
      }

      // Part 1b: Partial binding failure -> user unchecks failed agent B (0 unbound remain) -> closes cleanly with 0 second manifest POST.
      {
        const runtime = createTestTeamHubRuntime();
        const queryClient = new QueryClient({
          defaultOptions: { queries: { retry: false } },
        });
        const onManifestPublished = vi.fn();
        const onClose = vi.fn();
        const putAttempts: string[] = [];

        runtime.server
          .on("POST", CATALOG_ROUTE, () => ({
            ...BASE_MANIFEST,
            manifest_version: "1.0.0",
            package_name: "uncheck-failed",
            skill_id: "skill-uncheck-failed",
          }))
          .on("GET", BINDINGS_ROUTE, () => ({
            binding_version: 3,
            items: [],
          }))
          .on("PUT", BINDING_PUT_ROUTE, ({ params }) => {
            putAttempts.push(params.agentId ?? "");
            if (params.agentId === "agent-b") {
              return teamHubErrorResponse(503, "UNAVAILABLE", "Agent B down");
            }
            return {
              id: `binding-${params.agentId}`,
              skill: {
                ...BASE_MANIFEST,
                manifest_version: "1.0.0",
                skill_id: "skill-uncheck-failed",
              },
            };
          });

        render(
          <StrictMode>
            <QueryClientProvider client={queryClient}>
              <TeamHubRuntimeProvider runtime={runtime}>
                <SkillUploadDialog
                  agents={[
                    makeAgent("agent-a", "Alpha"),
                    makeAgent("agent-b", "Beta"),
                  ]}
                  onClose={onClose}
                  onManifestPublished={onManifestPublished}
                  tenantId="tenant-qa"
                />
              </TeamHubRuntimeProvider>
            </QueryClientProvider>
          </StrictMode>,
        );

        fireEvent.change(screen.getByLabelText("Skill name (slash slug)"), {
          target: { value: "uncheck-failed" },
        });
        fireEvent.change(screen.getByLabelText("Description"), {
          target: { value: "Uncheck failed binding." },
        });
        fireEvent.click(screen.getByLabelText("Alpha"));
        fireEvent.click(screen.getByLabelText("Beta"));
        fireEvent.click(screen.getByRole("button", { name: "Create & Bind" }));
        expect(await screen.findByRole("status")).toHaveTextContent("Beta");
        expect(runtime.server.requestsTo("POST", CATALOG_ROUTE)).toHaveLength(
          1,
        );

        // Uncheck failed Beta -> only already-bound Alpha remains -> 0 extra POSTs, 0 extra PUTs, closes cleanly!
        fireEvent.click(screen.getByLabelText("Beta"));
        fireEvent.click(screen.getByRole("button", { name: "Create & Bind" }));
        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
        expect(runtime.server.requestsTo("POST", CATALOG_ROUTE)).toHaveLength(
          1,
        );
        expect(putAttempts).toEqual(["agent-a", "agent-b"]);
        expect(onManifestPublished).toHaveBeenCalledTimes(1);
        cleanup();
      }

      // Part 1c (P2-3): Canonically identical write-mode edits (case change, trailing whitespace, edit-then-undo)
      // after partial binding failure reuse the published manifest (0 duplicate POSTs), while genuinely
      // different content publishes a new manifest with a fresh key.
      {
        const runtime = createTestTeamHubRuntime();
        const queryClient = new QueryClient({
          defaultOptions: { queries: { retry: false } },
        });
        const onManifestPublished = vi.fn();
        const onClose = vi.fn();
        const putAttempts: string[] = [];
        const postKeys: string[] = [];
        let failAgentB = true;
        let versionSeq = 0;

        runtime.server
          .on("POST", CATALOG_ROUTE, ({ request }) => {
            versionSeq += 1;
            postKeys.push(request.headers.get("Idempotency-Key") ?? "");
            return {
              ...BASE_MANIFEST,
              manifest_version: `1.0.${versionSeq}`,
              package_name: "qa-skill",
              skill_id: `skill-canonical-${versionSeq}`,
            };
          })
          .on("GET", BINDINGS_ROUTE, () => ({
            binding_version: 3,
            items: [],
          }))
          .on("PUT", BINDING_PUT_ROUTE, ({ params }) => {
            putAttempts.push(params.agentId ?? "");
            if (params.agentId === "agent-b" && failAgentB) {
              return teamHubErrorResponse(503, "UNAVAILABLE", "Agent B busy");
            }
            return {
              id: `binding-${params.agentId}`,
              skill: {
                ...BASE_MANIFEST,
                manifest_version: `1.0.${versionSeq}`,
                skill_id: `skill-canonical-${versionSeq}`,
              },
            };
          });

        render(
          <StrictMode>
            <QueryClientProvider client={queryClient}>
              <TeamHubRuntimeProvider runtime={runtime}>
                <SkillUploadDialog
                  agents={[
                    makeAgent("agent-a", "Alpha"),
                    makeAgent("agent-b", "Beta"),
                    makeAgent("agent-c", "Gamma"),
                  ]}
                  onClose={onClose}
                  onManifestPublished={onManifestPublished}
                  tenantId="tenant-qa"
                />
              </TeamHubRuntimeProvider>
            </QueryClientProvider>
          </StrictMode>,
        );

        const nameInput = screen.getByLabelText("Skill name (slash slug)");
        const descInput = screen.getByLabelText("Description");
        fireEvent.change(nameInput, { target: { value: "qa-skill" } });
        fireEvent.change(descInput, {
          target: { value: "Verify release checklist." },
        });
        fireEvent.click(screen.getByLabelText("Alpha"));
        fireEvent.click(screen.getByLabelText("Beta"));
        fireEvent.click(screen.getByRole("button", { name: "Create & Bind" }));

        expect(await screen.findByRole("status")).toHaveTextContent("Beta");
        expect(runtime.server.requestsTo("POST", CATALOG_ROUTE)).toHaveLength(
          1,
        );
        expect(putAttempts).toEqual(["agent-a", "agent-b"]);

        // Normalization-equivalent edits: case change + trailing whitespace + edit-then-undo + adding Gamma.
        fireEvent.change(nameInput, { target: { value: "temporary-other" } });
        fireEvent.change(nameInput, { target: { value: "QA-SKILL" } });
        fireEvent.change(descInput, {
          target: { value: "Verify release checklist.   " },
        });
        fireEvent.click(screen.getByLabelText("Gamma"));
        failAgentB = false;

        fireEvent.click(screen.getByRole("button", { name: "Create & Bind" }));
        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
        expect(runtime.server.requestsTo("POST", CATALOG_ROUTE)).toHaveLength(
          1,
        );
        expect(putAttempts).toEqual([
          "agent-a",
          "agent-b",
          "agent-b",
          "agent-c",
        ]);
        expect(onManifestPublished).toHaveBeenCalledTimes(1);
        cleanup();

        // Genuinely different canonical content publishes a new manifest with a distinct key.
        const onCloseFresh = vi.fn();
        failAgentB = true;
        render(
          <StrictMode>
            <QueryClientProvider client={queryClient}>
              <TeamHubRuntimeProvider runtime={runtime}>
                <SkillUploadDialog
                  agents={[
                    makeAgent("agent-a", "Alpha"),
                    makeAgent("agent-b", "Beta"),
                  ]}
                  onClose={onCloseFresh}
                  onManifestPublished={onManifestPublished}
                  tenantId="tenant-qa"
                />
              </TeamHubRuntimeProvider>
            </QueryClientProvider>
          </StrictMode>,
        );

        fireEvent.change(screen.getByLabelText("Skill name (slash slug)"), {
          target: { value: "qa-skill" },
        });
        fireEvent.change(screen.getByLabelText("Description"), {
          target: { value: "First canonical description." },
        });
        fireEvent.click(screen.getByLabelText("Alpha"));
        fireEvent.click(screen.getByLabelText("Beta"));
        fireEvent.click(screen.getByRole("button", { name: "Create & Bind" }));
        expect(await screen.findByRole("status")).toHaveTextContent("Beta");
        expect(postKeys).toHaveLength(2);

        fireEvent.change(screen.getByLabelText("Description"), {
          target: { value: "Genuinely updated description." },
        });
        failAgentB = false;
        fireEvent.click(screen.getByRole("button", { name: "Create & Bind" }));
        await waitFor(() => expect(onCloseFresh).toHaveBeenCalledTimes(1));
        expect(postKeys).toHaveLength(3);
        expect(postKeys[2]).not.toBe(postKeys[1]);
        cleanup();
      }

      // Part 1d (R4 P2-3): Re-selecting a byte-identical ZIP as a brand-new File instance after partial
      // binding failure reuses the published manifest (0 duplicate POST, 0 duplicate bound PUTs), while a
      // modified ZIP republishes cleanly and failed initial publish rotates Idempotency-Key.
      {
        const makeZipFile = async (
          assetBody: string,
          lastModified: number,
        ): Promise<File> => {
          const zip = new JSZip();
          zip.file("SKILL.md", VALID_SKILL_MD);
          zip.file("assets/a.txt", assetBody);
          const bytes = await zip.generateAsync({ type: "arraybuffer" });
          return new File([bytes], "qa-skill.zip", {
            lastModified,
            type: "application/zip",
          });
        };

        const runtime = createTestTeamHubRuntime();
        const queryClient = new QueryClient({
          defaultOptions: { queries: { retry: false } },
        });
        const onManifestPublished = vi.fn();
        const onClose = vi.fn();
        const putAttempts: string[] = [];
        const postKeys: string[] = [];
        let failFirstPost = true;
        let failAgentB = true;
        let versionSeq = 0;

        runtime.server
          .on("POST", CATALOG_ROUTE, ({ request }) => {
            postKeys.push(request.headers.get("Idempotency-Key") ?? "");
            if (failFirstPost) {
              return teamHubErrorResponse(503, "UNAVAILABLE", "Try again");
            }
            versionSeq += 1;
            return {
              ...BASE_MANIFEST,
              manifest_version: `2.0.${versionSeq}`,
              package_name: "qa-skill",
              skill_id: `skill-zip-${versionSeq}`,
            };
          })
          .on("GET", BINDINGS_ROUTE, () => ({
            binding_version: 3,
            items: [],
          }))
          .on("PUT", BINDING_PUT_ROUTE, ({ params }) => {
            putAttempts.push(params.agentId ?? "");
            if (params.agentId === "agent-b" && failAgentB) {
              return teamHubErrorResponse(503, "UNAVAILABLE", "Agent B busy");
            }
            return {
              id: `binding-${params.agentId}`,
              skill: {
                ...BASE_MANIFEST,
                manifest_version: `2.0.${versionSeq}`,
                skill_id: `skill-zip-${versionSeq}`,
              },
            };
          });

        render(
          <StrictMode>
            <QueryClientProvider client={queryClient}>
              <TeamHubRuntimeProvider runtime={runtime}>
                <SkillUploadDialog
                  agents={[
                    makeAgent("agent-a", "Alpha"),
                    makeAgent("agent-b", "Beta"),
                  ]}
                  initialMode="upload"
                  onClose={onClose}
                  onManifestPublished={onManifestPublished}
                  tenantId="tenant-qa"
                />
              </TeamHubRuntimeProvider>
            </QueryClientProvider>
          </StrictMode>,
        );

        const fileInput = document.body.querySelector(
          'input[type="file"]',
        ) as HTMLInputElement;
        fireEvent.click(screen.getByLabelText("Alpha"));
        fireEvent.click(screen.getByLabelText("Beta"));

        // 1. Initial publish fails (503) -> re-selecting a new File rotates Idempotency-Key.
        const zip1 = await makeZipFile("asset-v1", 1_700_000_000_001);
        fireEvent.change(fileInput, { target: { files: [zip1] } });
        fireEvent.click(screen.getByRole("button", { name: "Upload & Bind" }));
        await waitFor(() => expect(postKeys).toHaveLength(1));
        expect(await screen.findByRole("alert")).toBeVisible();

        failFirstPost = false;
        const zip1CopyBeforePub = await makeZipFile(
          "asset-v1",
          1_700_000_000_002,
        );
        fireEvent.change(fileInput, { target: { files: [zip1CopyBeforePub] } });
        fireEvent.click(screen.getByRole("button", { name: "Upload & Bind" }));
        expect(await screen.findByRole("status")).toHaveTextContent("Beta");
        expect(postKeys).toHaveLength(2);
        expect(postKeys[1]).not.toBe(postKeys[0]);
        expect(putAttempts).toEqual(["agent-a", "agent-b"]);

        // 2. Re-select a byte-identical ZIP as a brand-new File instance -> 0 duplicate Manifest POST, 0 duplicate Alpha PUT!
        const zip1ByteIdentical = await makeZipFile(
          "asset-v1",
          1_700_000_000_999,
        );
        fireEvent.change(fileInput, { target: { files: [zip1ByteIdentical] } });
        failAgentB = false;
        fireEvent.click(screen.getByRole("button", { name: "Upload & Bind" }));
        await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
        expect(postKeys).toHaveLength(2);
        expect(putAttempts).toEqual(["agent-a", "agent-b", "agent-b"]);
        expect(onManifestPublished).toHaveBeenCalledTimes(1);
        cleanup();

        // 3. Re-select a MODIFIED ZIP after partial failure -> publishes a fresh manifest & binds both agents.
        const onCloseModified = vi.fn();
        failAgentB = true;
        render(
          <StrictMode>
            <QueryClientProvider client={queryClient}>
              <TeamHubRuntimeProvider runtime={runtime}>
                <SkillUploadDialog
                  agents={[
                    makeAgent("agent-a", "Alpha"),
                    makeAgent("agent-b", "Beta"),
                  ]}
                  initialMode="upload"
                  onClose={onCloseModified}
                  onManifestPublished={onManifestPublished}
                  tenantId="tenant-qa"
                />
              </TeamHubRuntimeProvider>
            </QueryClientProvider>
          </StrictMode>,
        );
        const fileInputMod = document.body.querySelector(
          'input[type="file"]',
        ) as HTMLInputElement;
        fireEvent.click(screen.getByLabelText("Alpha"));
        fireEvent.click(screen.getByLabelText("Beta"));
        fireEvent.change(fileInputMod, {
          target: { files: [await makeZipFile("asset-v1", 1_700_000_001_000)] },
        });
        fireEvent.click(screen.getByRole("button", { name: "Upload & Bind" }));
        expect(await screen.findByRole("status")).toHaveTextContent("Beta");
        expect(postKeys).toHaveLength(3);

        failAgentB = false;
        fireEvent.change(fileInputMod, {
          target: {
            files: [await makeZipFile("asset-v2-changed", 1_700_000_002_000)],
          },
        });
        fireEvent.click(screen.getByRole("button", { name: "Upload & Bind" }));
        await waitFor(() => expect(onCloseModified).toHaveBeenCalledTimes(1));
        expect(postKeys).toHaveLength(4);
        expect(postKeys[3]).not.toBe(postKeys[2]);
        cleanup();

        // 4. R6 P2-1: ZIP X partial (A succeeds, B fails) -> ZIP Y publish fails 503 -> switch back to
        // byte-identical ZIP X (new File instance) -> reuses ZIP X manifest (0 duplicate POST, 0 duplicate A PUT, 1 B PUT).
        const runtimeP21 = createTestTeamHubRuntime();
        const queryClientP21 = new QueryClient({
          defaultOptions: { queries: { retry: false } },
        });
        const p21Posts: string[] = [];
        const p21Puts: string[] = [];
        const onCloseP21 = vi.fn();
        const onPublishedP21 = vi.fn();
        let p21FailPost = false;
        let p21FailBeta = true;
        runtimeP21.server
          .on("POST", CATALOG_ROUTE, ({ request }) => {
            p21Posts.push(request.headers.get("Idempotency-Key") ?? "");
            if (p21FailPost) {
              return teamHubErrorResponse(503, "UNAVAILABLE", "ZIP Y failed");
            }
            return {
              ...BASE_MANIFEST,
              manifest_version: "3.0.1",
              package_name: "qa-skill",
              skill_id: "skill-zip-x",
            };
          })
          .on("GET", BINDINGS_ROUTE, () => ({
            binding_version: 5,
            items: [],
          }))
          .on("PUT", BINDING_PUT_ROUTE, ({ params }) => {
            p21Puts.push(params.agentId ?? "");
            if (params.agentId === "agent-b" && p21FailBeta) {
              return teamHubErrorResponse(503, "UNAVAILABLE", "Agent B busy");
            }
            return {
              id: `binding-${params.agentId}`,
              skill: {
                ...BASE_MANIFEST,
                manifest_version: "3.0.1",
                skill_id: "skill-zip-x",
              },
            };
          });

        render(
          <StrictMode>
            <QueryClientProvider client={queryClientP21}>
              <TeamHubRuntimeProvider runtime={runtimeP21}>
                <SkillUploadDialog
                  agents={[
                    makeAgent("agent-a", "Alpha"),
                    makeAgent("agent-b", "Beta"),
                  ]}
                  initialMode="upload"
                  onClose={onCloseP21}
                  onManifestPublished={onPublishedP21}
                  tenantId="tenant-qa"
                />
              </TeamHubRuntimeProvider>
            </QueryClientProvider>
          </StrictMode>,
        );
        const fileInputP21 = document.body.querySelector(
          'input[type="file"]',
        ) as HTMLInputElement;
        fireEvent.click(screen.getByLabelText("Alpha"));
        fireEvent.click(screen.getByLabelText("Beta"));

        // Upload ZIP X -> manifest published, Alpha bound, Beta fails.
        fireEvent.change(fileInputP21, {
          target: {
            files: [await makeZipFile("zip-x-body", 1_700_000_010_000)],
          },
        });
        fireEvent.click(screen.getByRole("button", { name: "Upload & Bind" }));
        expect(await screen.findByRole("status")).toHaveTextContent("Beta");
        expect(p21Posts).toHaveLength(1);
        expect(p21Puts).toEqual(["agent-a", "agent-b"]);

        // Switch to ZIP Y whose manifest publish fails with 503.
        p21FailPost = true;
        fireEvent.change(fileInputP21, {
          target: {
            files: [await makeZipFile("zip-y-body", 1_700_000_020_000)],
          },
        });
        fireEvent.click(screen.getByRole("button", { name: "Upload & Bind" }));
        await waitFor(() => expect(p21Posts).toHaveLength(2));
        expect(await screen.findByRole("alert")).toBeVisible();

        // Switch back to byte-identical ZIP X (brand-new File instance) -> 0 extra Manifest POST, 0 duplicate Alpha PUT, only Beta retried!
        p21FailPost = false;
        p21FailBeta = false;
        fireEvent.change(fileInputP21, {
          target: {
            files: [await makeZipFile("zip-x-body", 1_700_000_030_000)],
          },
        });
        fireEvent.click(screen.getByRole("button", { name: "Upload & Bind" }));
        await waitFor(() => expect(onCloseP21).toHaveBeenCalledTimes(1));
        expect(p21Posts).toHaveLength(2);
        expect(p21Puts).toEqual(["agent-a", "agent-b", "agent-b"]);
        expect(onPublishedP21).toHaveBeenCalledTimes(1);
        cleanup();

        // 4b. R7 P3-2: Once replacement ZIP Y truly publishes (2xx) with partial binding failure,
        // superseded ZIP X's retry record MUST be cleared so switching back to X publishes fresh
        // rather than reusing superseded X or skipping rebound agents.
        {
          const runtimeP32 = createTestTeamHubRuntime();
          const queryClientP32 = new QueryClient({
            defaultOptions: { queries: { retry: false } },
          });
          const p32Posts: string[] = [];
          const p32Puts: string[] = [];
          const onCloseP32 = vi.fn();
          let p32FailBeta = true;
          let p32Seq = 0;
          runtimeP32.server
            .on("POST", CATALOG_ROUTE, ({ request }) => {
              p32Seq += 1;
              p32Posts.push(request.headers.get("Idempotency-Key") ?? "");
              return {
                ...BASE_MANIFEST,
                manifest_version: `5.0.${p32Seq}`,
                package_name: "qa-skill",
                skill_id: "skill-shared-id",
              };
            })
            .on("GET", BINDINGS_ROUTE, () => ({
              binding_version: 6,
              items: [],
            }))
            .on("PUT", BINDING_PUT_ROUTE, ({ params }) => {
              p32Puts.push(params.agentId ?? "");
              if (params.agentId === "agent-b" && p32FailBeta) {
                return teamHubErrorResponse(503, "UNAVAILABLE", "Beta busy");
              }
              return {
                id: `binding-${params.agentId}-${p32Seq}`,
                skill: {
                  ...BASE_MANIFEST,
                  manifest_version: `5.0.${p32Seq}`,
                  skill_id: "skill-shared-id",
                },
              };
            });

          render(
            <StrictMode>
              <QueryClientProvider client={queryClientP32}>
                <TeamHubRuntimeProvider runtime={runtimeP32}>
                  <SkillUploadDialog
                    agents={[
                      makeAgent("agent-a", "Alpha"),
                      makeAgent("agent-b", "Beta"),
                    ]}
                    initialMode="upload"
                    onClose={onCloseP32}
                    onManifestPublished={vi.fn()}
                    tenantId="tenant-qa"
                  />
                </TeamHubRuntimeProvider>
              </QueryClientProvider>
            </StrictMode>,
          );
          const inputP32 = document.body.querySelector(
            'input[type="file"]',
          ) as HTMLInputElement;
          fireEvent.click(screen.getByLabelText("Alpha"));
          fireEvent.click(screen.getByLabelText("Beta"));

          // Upload ZIP X -> 2xx manifest, Alpha binds, Beta fails.
          fireEvent.change(inputP32, {
            target: {
              files: [await makeZipFile("zip-x-v1", 1_700_000_050_000)],
            },
          });
          fireEvent.click(
            screen.getByRole("button", { name: "Upload & Bind" }),
          );
          expect(await screen.findByRole("status")).toHaveTextContent("Beta");
          expect(p32Posts).toHaveLength(1);

          // Upload replacement ZIP Y -> 2xx manifest succeeds (Beta still fails) -> supersedes & clears ZIP X!
          fireEvent.change(inputP32, {
            target: {
              files: [await makeZipFile("zip-y-v2", 1_700_000_060_000)],
            },
          });
          fireEvent.click(
            screen.getByRole("button", { name: "Upload & Bind" }),
          );
          await waitFor(() => expect(p32Posts).toHaveLength(2));
          expect(await screen.findByRole("status")).toHaveTextContent("Beta");

          // Switching back to byte-identical ZIP X now publishes fresh (3rd POST) and binds BOTH Alpha & Beta.
          p32FailBeta = false;
          fireEvent.change(inputP32, {
            target: {
              files: [await makeZipFile("zip-x-v1", 1_700_000_070_000)],
            },
          });
          fireEvent.click(
            screen.getByRole("button", { name: "Upload & Bind" }),
          );
          await waitFor(() => expect(onCloseP32).toHaveBeenCalledTimes(1));
          expect(p32Posts).toHaveLength(3);
          expect(p32Puts).toEqual([
            "agent-a",
            "agent-b",
            "agent-a",
            "agent-b",
            "agent-a",
            "agent-b",
          ]);
          cleanup();
        }

        // 5. R6/R7 P1-3 + P3-1: Switching tenant OR unmounting while file.arrayBuffer() fingerprinting is
        // suspended (proven via explicit enteredArrayBuffer signal, with synchronous useLayoutEffect cleanup)
        // MUST abort immediately before ANY Manifest POST or Binding PUT fires against the old tenant.
        for (const abortMode of ["switch-tenant", "unmount"] as const) {
          const runtimeP13 = createTestTeamHubRuntime();
          const queryClientP13 = new QueryClient({
            defaultOptions: { queries: { retry: false } },
          });
          const p13PostTenants: string[] = [];
          const p13PutTenants: string[] = [];
          runtimeP13.server
            .on("POST", CATALOG_ROUTE, ({ params }) => {
              p13PostTenants.push(params.tenantId ?? "");
              return {
                ...BASE_MANIFEST,
                manifest_version: "4.0.1",
                skill_id: "skill-aborted",
              };
            })
            .on("GET", BINDINGS_ROUTE, () => ({
              binding_version: 2,
              items: [],
            }))
            .on("PUT", BINDING_PUT_ROUTE, ({ params }) => {
              p13PutTenants.push(params.tenantId ?? "");
              return { id: "bind-aborted", skill: BASE_MANIFEST };
            });

          const zipBytes = await (
            await makeZipFile("pending-fp", 1_700_000_040_000)
          ).arrayBuffer();
          const enteredArrayBuffer = deferred<void>();
          const pendingBuffer = deferred<ArrayBuffer>();
          const slowFile = new File([zipBytes], "qa-skill.zip", {
            type: "application/zip",
          });
          Object.defineProperty(slowFile, "arrayBuffer", {
            configurable: true,
            value: () => {
              enteredArrayBuffer.resolve();
              return pendingBuffer.promise;
            },
          });

          const renderP13 = (tenantId: string) => (
            <StrictMode>
              <QueryClientProvider client={queryClientP13}>
                <TeamHubRuntimeProvider runtime={runtimeP13}>
                  <SkillUploadDialog
                    agents={[makeAgent("agent-a", "Alpha")]}
                    initialMode="upload"
                    onClose={vi.fn()}
                    onManifestPublished={vi.fn()}
                    tenantId={tenantId}
                  />
                </TeamHubRuntimeProvider>
              </QueryClientProvider>
            </StrictMode>
          );

          const mountedP13 = render(renderP13("tenant-old"));
          const inputP13 = document.body.querySelector(
            'input[type="file"]',
          ) as HTMLInputElement;
          fireEvent.click(screen.getByLabelText("Alpha"));
          fireEvent.change(inputP13, { target: { files: [slowFile] } });
          fireEvent.click(
            screen.getByRole("button", { name: "Upload & Bind" }),
          );
          await enteredArrayBuffer.promise;

          if (abortMode === "switch-tenant") {
            mountedP13.rerender(renderP13("tenant-new"));
          } else {
            mountedP13.unmount();
          }

          pendingBuffer.resolve(zipBytes);
          await flushMutations(queryClientP13);
          expect(p13PostTenants).toEqual([]);
          expect(p13PutTenants).toEqual([]);
          cleanup();
        }
      }

      // Part 2: True synchronous MutationCache.prototype.build throw unlocks SkillUploadDialog for retry.
      {
        const runtime = createTestTeamHubRuntime();
        const queryClient = new QueryClient({
          defaultOptions: { queries: { retry: false } },
        });
        const onManifestPublished = vi.fn();
        runtime.server.on("POST", CATALOG_ROUTE, () => ({
          ...BASE_MANIFEST,
          manifest_version: "1.0.0",
          package_name: "sync-throw-skill",
          skill_id: "skill-sync-throw",
        }));

        render(
          <StrictMode>
            <QueryClientProvider client={queryClient}>
              <TeamHubRuntimeProvider runtime={runtime}>
                <SkillUploadDialog
                  agents={[]}
                  onClose={vi.fn()}
                  onManifestPublished={onManifestPublished}
                  tenantId="tenant-qa"
                />
              </TeamHubRuntimeProvider>
            </QueryClientProvider>
          </StrictMode>,
        );

        fireEvent.change(screen.getByLabelText("Skill name (slash slug)"), {
          target: { value: "sync-throw-skill" },
        });
        fireEvent.change(screen.getByLabelText("Description"), {
          target: { value: "Verify synchronous throw unlock." },
        });

        const originalBuild = MutationCache.prototype.build;
        let threwOnce = false;
        vi.spyOn(MutationCache.prototype, "build").mockImplementation(function (
          this: MutationCache,
          ...args
        ) {
          if (!threwOnce) {
            threwOnce = true;
            throw new Error("Simulated synchronous build failure");
          }
          return originalBuild.apply(this, args);
        });

        const submitBtn = screen.getByRole("button", { name: "Create Skill" });
        const onWindowError = (event: ErrorEvent) => event.preventDefault();
        window.addEventListener("error", onWindowError);
        try {
          fireEvent.click(submitBtn);
        } catch {
          // Expected synchronous throw on first click.
        } finally {
          window.removeEventListener("error", onWindowError);
        }
        expect(threwOnce).toBe(true);
        expect(runtime.server.requestsTo("POST", CATALOG_ROUTE)).toHaveLength(
          0,
        );

        // Lock released -> next click succeeds.
        fireEvent.click(submitBtn);
        await waitFor(() => expect(onManifestPublished).toHaveBeenCalledOnce());
        expect(runtime.server.requestsTo("POST", CATALOG_ROUTE)).toHaveLength(
          1,
        );
      }
    });

    it("suppresses stale callbacks when unmounted mid-flight without fixed timers", async () => {
      const runtime = createTestTeamHubRuntime();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const onManifestPublished = vi.fn();
      const onClose = vi.fn();
      const pendingCreate = deferred<unknown>();

      runtime.server.on("POST", CATALOG_ROUTE, () => pendingCreate.promise);

      const { unmount } = render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <SkillUploadDialog
                agents={[]}
                onClose={onClose}
                onManifestPublished={onManifestPublished}
                tenantId="tenant-qa"
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>,
      );

      fireEvent.change(screen.getByLabelText("Skill name (slash slug)"), {
        target: { value: "release-check" },
      });
      fireEvent.change(screen.getByLabelText("Description"), {
        target: { value: "Verify release checklist before shipping." },
      });
      fireEvent.click(screen.getByRole("button", { name: "Create Skill" }));
      await waitFor(() =>
        expect(runtime.server.requestsTo("POST", CATALOG_ROUTE)).toHaveLength(
          1,
        ),
      );

      unmount();
      pendingCreate.resolve(BASE_MANIFEST);
      await flushMutations(queryClient);
      expect(onManifestPublished).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
    });
  });
});
