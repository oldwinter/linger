import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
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

const CATALOG_ROUTE = "/v0/tenants/{tenantId}/skill-manifests";
const VERSION_ROUTE =
  "/v0/tenants/{tenantId}/skill-manifests/{skillId}/versions/{manifestVersion}";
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

describe("Skills synchronous useRef submit locks & Idempotency-Key reuse (<StrictMode>)", () => {
  describe("HistoryDrawer restore", () => {
    it("blocks rapid double-click and cross-row clicks synchronously, reuses key on retry, and rotates key on success or version change", async () => {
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
          if (attempt === 1) {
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

      // Rapid synchronous double-click on 1.0.1 + click on 1.0.0 must fire only 1 POST.
      fireEvent.click(buttons[0]!);
      fireEvent.click(buttons[0]!);
      fireEvent.click(buttons[1]!);

      await waitFor(() => expect(keys).toHaveLength(1));
      expect(
        runtime.server.requestsTo("POST", `${VERSION_ROUTE}/restore`),
      ).toHaveLength(1);
      expect(keys[0]).toBeTruthy();

      // Fail attempt 1 so the lock unlocks while preserving the logical key for 1.0.1.
      pendingRestore!.resolve(
        teamHubErrorResponse(503, "UNAVAILABLE", "Try again"),
      );
      await waitFor(() => expect(buttons[0]!).toBeEnabled());

      // Retry the same version (1.0.1): must reuse the exact same Idempotency-Key.
      fireEvent.click(buttons[0]!);
      await waitFor(() => expect(restored).toHaveBeenCalledTimes(1));
      expect(keys).toHaveLength(2);
      expect(keys[1]).toBe(keys[0]);

      // After success, restoring again must rotate to a fresh Idempotency-Key.
      await waitFor(() => expect(buttons[0]!).toBeEnabled());
      fireEvent.click(buttons[0]!);
      await waitFor(() => expect(restored).toHaveBeenCalledTimes(2));
      expect(keys).toHaveLength(3);
      expect(keys[2]).not.toBe(keys[1]);

      // Switching target version (1.0.0) must also use a fresh Idempotency-Key.
      await waitFor(() => expect(buttons[1]!).toBeEnabled());
      fireEvent.click(buttons[1]!);
      await waitFor(() => expect(restored).toHaveBeenCalledTimes(3));
      expect(keys).toHaveLength(4);
      expect(keys[3]).not.toBe(keys[2]);
    });

    it("suppresses stale restored callback when drawer closes or unmounts mid-flight", async () => {
      const runtime = createTestTeamHubRuntime();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const restored = vi.fn();
      const close = vi.fn();
      const pendingRestore = deferred<unknown>();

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
        .on("POST", `${VERSION_ROUTE}/restore`, () => pendingRestore.promise);

      const { unmount } = render(
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <HistoryDrawer
                canEdit
                close={close}
                restored={restored}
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
      fireEvent.click(restoreBtn);
      await waitFor(() =>
        expect(
          runtime.server.requestsTo("POST", `${VERSION_ROUTE}/restore`),
        ).toHaveLength(1),
      );

      unmount();
      pendingRestore.resolve({
        manifest: { ...BASE_MANIFEST, manifest_version: "1.0.3" },
      });
      await new Promise((resolve) => window.setTimeout(resolve, 25));
      expect(restored).not.toHaveBeenCalled();
    });
  });

  describe("SkillContentViewer publish", () => {
    it("blocks rapid double-click synchronously, reuses Idempotency-Key on retry of same draft, and unlocks after validation error", async () => {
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

      // First trigger a validation error (missing frontmatter) to verify lock never wedges.
      fireEvent.change(editor, { target: { value: "# Missing frontmatter" } });
      fireEvent.click(
        screen.getByRole("button", { name: "Publish new version" }),
      );
      expect(await screen.findByRole("alert")).toBeVisible();
      expect(keys).toHaveLength(0);

      // Restore valid frontmatter and rapidly double-click Publish new version.
      const updatedDraft = `${VALID_SKILL_MD}\nExtra check.\n`;
      fireEvent.change(editor, { target: { value: updatedDraft } });
      const publishBtn = screen.getByRole("button", {
        name: "Publish new version",
      });
      fireEvent.click(publishBtn);
      fireEvent.click(publishBtn);

      await waitFor(() => expect(keys).toHaveLength(1));
      expect(runtime.server.requestsTo("POST", CATALOG_ROUTE)).toHaveLength(1);
      expect(keys[0]).toBeTruthy();

      // Fail attempt 1, then retry the exact same draft -> must reuse Idempotency-Key.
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

    it("suppresses stale publish callback when switching skills mid-flight", async () => {
      const runtime = createTestTeamHubRuntime();
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      const onManifestPublished = vi.fn();
      const pendingPublish = deferred<unknown>();

      runtime.server
        .on("GET", `${VERSION_ROUTE}/content`, ({ params }) => ({
          ...BASE_MANIFEST,
          skill_id: params.skillId ?? "skill-qa",
        }))
        .on("POST", CATALOG_ROUTE, () => pendingPublish.promise);

      const view = (skillId: string) => (
        <StrictMode>
          <QueryClientProvider client={queryClient}>
            <TeamHubRuntimeProvider runtime={runtime}>
              <SkillContentViewer
                allowStandalonePublish
                manifestVersion="1.0.2"
                onManifestPublished={onManifestPublished}
                skillId={skillId}
                tenantId="tenant-qa"
              />
            </TeamHubRuntimeProvider>
          </QueryClientProvider>
        </StrictMode>
      );

      const { rerender } = render(view("skill-qa"));
      fireEvent.click(
        await screen.findByRole("button", { name: "Edit SKILL.md" }),
      );
      fireEvent.click(
        screen.getByRole("button", { name: "Publish new version" }),
      );
      await waitFor(() =>
        expect(runtime.server.requestsTo("POST", CATALOG_ROUTE)).toHaveLength(
          1,
        ),
      );

      rerender(view("skill-other"));
      pendingPublish.resolve({ ...BASE_MANIFEST, manifest_version: "1.0.3" });
      await new Promise((resolve) => window.setTimeout(resolve, 25));
      expect(onManifestPublished).not.toHaveBeenCalled();
    });
  });

  describe("SkillUploadDialog create/upload", () => {
    it("blocks rapid double-click synchronously, reuses Idempotency-Key on retry, and releases lock on validation error", async () => {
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

      const submitBtn = screen.getByRole("button", {
        name: "Create Skill",
      });

      // Empty form validation error must unlock immediately.
      fireEvent.click(submitBtn);
      expect(await screen.findByRole("alert")).toBeVisible();
      expect(keys).toHaveLength(0);

      fireEvent.change(screen.getByLabelText("Skill name (slash slug)"), {
        target: { value: "release-check" },
      });
      fireEvent.change(screen.getByLabelText("Description"), {
        target: { value: "Verify release checklist before shipping." },
      });

      // Rapid synchronous double-click fires only 1 POST.
      fireEvent.click(submitBtn);
      fireEvent.click(submitBtn);

      await waitFor(() => expect(keys).toHaveLength(1));
      expect(runtime.server.requestsTo("POST", CATALOG_ROUTE)).toHaveLength(1);
      expect(keys[0]).toBeTruthy();

      // Transient server error unlocks and preserves logical Idempotency-Key for retry.
      pendingCreate!.resolve(
        teamHubErrorResponse(503, "UNAVAILABLE", "Temporary error"),
      );
      expect(await screen.findByRole("alert")).toBeVisible();
      await waitFor(() => expect(submitBtn).toBeEnabled());

      fireEvent.click(submitBtn);
      await waitFor(() => expect(onManifestPublished).toHaveBeenCalledTimes(1));
      expect(keys).toHaveLength(2);
      expect(keys[1]).toBe(keys[0]);
      expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("suppresses stale callbacks when unmounted mid-flight", async () => {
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
      await new Promise((resolve) => window.setTimeout(resolve, 25));
      expect(onManifestPublished).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
    });
  });
});
