import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import JSZip from "jszip";
import { afterEach, expect, it, vi } from "vitest";

import { TeamHubRuntimeProvider } from "@/features/teamhub/teamhub-runtime";
import { createTestTeamHubRuntime } from "@/test/teamhub-test-runtime";
import { teamHubErrorResponse } from "@/test/teamhub-test-server";

import { SkillContentViewer } from "../skill-content-viewer";
import { snapshotsKey, validAsset } from "./package-files";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
const catalog = "/v0/tenants/{tenantId}/skill-manifests";
const version =
  "/v0/tenants/{tenantId}/skill-manifests/{skillId}/versions/{manifestVersion}";
const markdown = "---\nname: brief\ndescription: Weekly summary\n---\n# Report";
const content = {
  access_scope: "owner",
  availability: "active",
  skill_id: "brief",
  package_name: "brief",
  manifest_version: "1.0.1",
  file_count: 3,
  size_bytes: 122,
  skill_md: markdown,
  files: [
    { path: "SKILL.md", size_bytes: markdown.length },
    { path: "assets/report.txt", size_bytes: 4 },
    { path: "references/image.png", size_bytes: 2 },
  ],
  created_at: "2026-12-24T09:00:00Z",
};
function mount() {
  const runtime = createTestTeamHubRuntime();
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const published = vi.fn();
  runtime.server
    .on("GET", `${version}/content`, () => content)
    .on("GET", `${version}/file`, ({ query }) => ({
      content_base64: btoa(
        query.get("path") === "assets/report.txt" ? "Plan" : "\x00\xff",
      ),
    }))
    .on("GET", catalog, () => ({
      items: [
        {
          ...content,
          manifest_version: "1.0.0",
          created_at: "2026-12-22T10:00:00Z",
        },
        content,
      ],
      page: { has_more: false },
    }))
    .on("POST", catalog, () => ({ ...content, manifest_version: "1.0.2" }))
    .on("POST", `${version}/restore`, () => ({
      manifest: { ...content, manifest_version: "1.0.2" },
    }));
  render(
    <QueryClientProvider client={cache}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <SkillContentViewer
          allowStandalonePublish
          manifestVersion="1.0.1"
          tenantId="tenant"
          skillId="brief"
          onManifestPublished={published}
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>,
  );
  return { runtime, cache, published };
}
it("rejects unsafe or colliding asset names", () => {
  for (const path of [
    "assets/.env",
    "assets/.env.local",
    "assets/../note.md",
    "/assets/foo.md",
    "assets/C:/a.txt",
    "assets/private_key.json",
    "assets/credentials.csv",
    "assets/server.pem",
    "assets/x.js",
    "assets/Report.txt",
    "assets/report.txt/a.md",
    "assets/id_rsa.txt",
    "assets/dir\\bad.txt",
  ]) {
    expect(validAsset(path, ["assets/report.txt"])).toBe(false);
  }
  expect(validAsset("assets/docs/a.md", [])).toBe(true);
});
it("previews, adds, edits and removes files, preserving unrelated binary bytes in the upload", async () => {
  const { runtime, published, cache } = mount();
  fireEvent.click(await screen.findByRole("button", { name: "Manage files" }));
  expect(await screen.findByDisplayValue("Plan")).toBeVisible();
  const name = screen.getByRole("textbox", { name: "File name" });
  fireEvent.change(name, { target: { value: "../note.md" } });
  fireEvent.click(screen.getByText("New text file"));
  expect(screen.getByRole("alert")).toBeVisible();
  fireEvent.change(name, { target: { value: "notes.md" } });
  fireEvent.click(screen.getByText("New text file"));
  fireEvent.change(screen.getByRole("textbox", { name: "Edit notes.md" }), {
    target: { value: "Weekly notes" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Remove report.txt" }));
  // Inspect the actual file before Fetch crosses the jsdom / Node boundary.
  const append = vi.spyOn(FormData.prototype, "append");
  fireEvent.click(screen.getByText("Save files"));
  await waitFor(() => {
    expect(screen.queryByRole("alert")?.textContent).toBeUndefined();
    expect(published).toHaveBeenCalled();
  });
  expect(runtime.server.requestsTo("POST", catalog)).toHaveLength(1);
  const file = append.mock.calls.find(
    ([key]) => key === "package",
  )?.[1] as File;
  expect(file.name).toBe("skill.zip");
  const zip = await JSZip.loadAsync(file);
  expect(await zip.file("SKILL.md")?.async("string")).toBe(markdown);
  expect(await zip.file("assets/notes.md")?.async("string")).toBe(
    "Weekly notes",
  );
  expect(await zip.file("references/image.png")?.async("uint8array")).toEqual(
    new Uint8Array([0, 255]),
  );
  expect(zip.file("assets/report.txt")).toBeNull();
  expect(cache.getQueryData(snapshotsKey("tenant", "brief"))).toHaveLength(1);
});
it("orders history by date, uses plain language and restores the selected earlier version", async () => {
  const { runtime, published } = mount();
  fireEvent.click(await screen.findByText("Version history"));
  const dialog = within(await screen.findByRole("dialog"));
  await dialog.findByText("Version 1.0.0");
  expect(dialog.getAllByRole("listitem")[0]).toHaveTextContent("1.0.1");
  expect(screen.getByRole("dialog")).not.toHaveTextContent(
    /\b(git|commit|sha|branch|checkout|merge|semver)\b/i,
  );
  fireEvent.click(dialog.getByRole("button", { name: "Restore this version" }));
  await waitFor(() =>
    expect(published).toHaveBeenCalledWith(
      expect.objectContaining({ manifest_version: "1.0.2" }),
    ),
  );
  expect(
    runtime.server.requestsTo("POST", `${version}/restore`)[0]!.url,
  ).toContain("/1.0.0/restore");
});
it("offers a local download when history cannot be loaded", async () => {
  const { runtime, cache } = mount();
  runtime.server.on("GET", catalog, () =>
    teamHubErrorResponse(503, "UNAVAILABLE"),
  );
  cache.setQueryData(snapshotsKey("tenant", "brief"), [
    { version: "1.0.0", savedAt: Date.now(), markdown, files: new Map() },
  ]);
  fireEvent.click(await screen.findByText("Version history"));
  expect(await screen.findByRole("alert")).toHaveTextContent("Reconnect");
  expect(screen.getByText("Download copy")).toBeVisible();
  expect(screen.queryByText("Restore this version")).toBeNull();
});

it("round trips a local snapshot as a standard zip", async () => {
  const { packSkill } = await import("./package-files");
  const file = await packSkill(
    markdown,
    new Map([["assets/notes.md", new TextEncoder().encode("Notes")]]),
  );
  const zip = await JSZip.loadAsync(file);
  expect(await zip.file("assets/notes.md")?.async("string")).toBe("Notes");
});
