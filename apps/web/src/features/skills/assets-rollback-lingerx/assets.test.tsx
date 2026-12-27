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
import { skillManifestContentQueryKey } from "../skills-queries";
import { packSkill, snapshotsKey, validAsset } from "./package-files";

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
function mount(source = content) {
  const runtime = createTestTeamHubRuntime();
  const cache = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const published = vi.fn();
  runtime.server
    .on("GET", `${version}/content`, () => source)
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
  const viewer = (skillId: string, editableAgentId?: string) => (
    <QueryClientProvider client={cache}>
      <TeamHubRuntimeProvider runtime={runtime}>
        <SkillContentViewer
          editableAgentId={editableAgentId}
          allowStandalonePublish={!editableAgentId}
          manifestVersion={source.manifest_version}
          tenantId="tenant"
          skillId={skillId}
          onManifestPublished={published}
        />
      </TeamHubRuntimeProvider>
    </QueryClientProvider>
  );
  const { rerender } = render(viewer(source.skill_id));
  return {
    runtime,
    cache,
    published,
    switchAgent: (id: string) => rerender(viewer(source.skill_id, id)),
    switchSkill: (id: string) => rerender(viewer(id)),
  };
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
  const file = await packSkill(
    markdown,
    new Map([["assets/notes.md", new TextEncoder().encode("Notes")]]),
  );
  const zip = await JSZip.loadAsync(file);
  expect(await zip.file("assets/notes.md")?.async("string")).toBe("Notes");
});

it("rejects credentials and hidden paths anywhere in the ZIP", async () => {
  for (const path of [
    ".env",
    ".env.local",
    "secrets/.env",
    "config/.keys/info.txt",
    "references/id_rsa",
    "examples/id_ed25519",
    "config/server.pem",
    "config/credentials.json",
    "mycert.pfx",
    "server.key",
    "keys/store.jks",
    "db.kdbx",
    "private.ppk",
    "client.p12",
    "server.keystore",
    "config/cert.PEM.bak",
    "C:/drive.txt",
    "dir/../outside.txt",
  ]) {
    await expect(
      packSkill(markdown, new Map([[path, new Uint8Array()]])),
    ).rejects.toThrow("Invalid Skill file");
  }
  const zip = await JSZip.loadAsync(
    await packSkill(markdown, new Map([["1:/notes.md", new Uint8Array()]])),
  );
  expect(zip.file("1:/notes.md")).not.toBeNull();
});

it("keeps lev8-search references when editing instructions in a personal copy", async () => {
  const skill = markdown.replace("brief", "lev8-search");
  const docs = ["references/auth-and-config.md", "references/token-budget.md"];
  const { runtime, published } = mount({
    ...content,
    skill_id: "simplexai_lev8_search",
    package_name: "lev8-search",
    skill_md: skill,
    access_scope: "platform",
    files: [
      { path: "SKILL.md", size_bytes: skill.length },
      ...docs.map((path) => ({ path, size_bytes: 4 })),
    ],
  });
  runtime.server.on("GET", `${version}/file`, () => ({
    content_base64: btoa("Docs"),
  }));
  const append = vi.spyOn(FormData.prototype, "append");
  fireEvent.click(await screen.findByRole("button", { name: "Edit SKILL.md" }));
  const draft = skill + "\nUpdated";
  fireEvent.change(screen.getByRole("textbox"), { target: { value: draft } });
  fireEvent.click(screen.getByRole("button", { name: "Publish new version" }));
  await waitFor(() => expect(published).toHaveBeenCalled());
  const file = append.mock.calls.find(
    ([key]) => key === "package",
  )?.[1] as File;
  const zip = await JSZip.loadAsync(file);
  expect(await zip.file("SKILL.md")?.async("string")).toBe(draft);
  for (const path of docs)
    expect(await zip.file(path)?.async("string")).toBe("Docs");
});

it("reports the 16 MiB package limit for large selections and for ZIP overhead before upload", async () => {
  const { cache, runtime } = mount();
  const maxFileBytes = 8 * 1024 * 1024;
  cache.setQueryData(
    ["teamhub", "tenant", "skill-files", "brief", "1.0.1"],
    new Map([
      ["assets/a.pdf", new Uint8Array(maxFileBytes)],
      ["assets/b.pdf", new Uint8Array(maxFileBytes - 256)],
      ["assets/report.txt", new TextEncoder().encode("Plan")],
    ]),
  );
  fireEvent.click(await screen.findByText("Manage files"));
  const input = document.querySelector<HTMLInputElement>('input[type="file"]')!;
  fireEvent.change(input, {
    target: { files: [new File(["x".repeat(512)], "notes.txt")] },
  });
  expect(await screen.findByRole("alert")).toHaveTextContent("16 MiB");
  fireEvent.click(screen.getByText("report.txt"));
  fireEvent.change(screen.getByDisplayValue("Plan"), {
    target: { value: "Edited" },
  });
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(screen.getByText("Save files"));
  expect(await screen.findByRole("alert")).toHaveTextContent("16 MiB");
  expect(runtime.server.requestsTo("POST", catalog)).toHaveLength(0);
});

it("breaks timestamp ties by numeric version and only offers restoration for older entries", async () => {
  const latest = { ...content, manifest_version: "1.0.10" };
  const { runtime } = mount(latest);
  runtime.server.on("GET", catalog, () => ({
    items: [
      { ...latest, manifest_version: "1.0.9" },
      latest,
      {
        ...latest,
        created_at: "2026-12-22T10:00:00Z",
        manifest_version: "2.0.0",
      },
    ],
    page: { has_more: false },
  }));
  fireEvent.click(await screen.findByText("Version history"));
  const dialog = within(await screen.findByRole("dialog"));
  await dialog.findByText("Version 1.0.10");
  const rows = dialog.getAllByRole("listitem");
  expect(rows[0]).toHaveTextContent("Version 1.0.10");
  expect(rows[0]).not.toHaveTextContent("Restore this version");
  expect(rows[1]).toHaveTextContent("Version 1.0.9");
  expect(rows[1]).toHaveTextContent("Restore this version");
  expect(rows[2]).toHaveTextContent("Version 2.0.0");
});

it("shows a neutral empty state for a read-only skill", async () => {
  mount({
    ...content,
    access_scope: "workspace",
    file_count: 1,
    files: content.files.slice(0, 1),
  });
  expect(
    await screen.findByText("This skill has no additional files."),
  ).toBeVisible();
  expect(screen.queryByText("Manage files")).toBeNull();
  expect(screen.queryByText(/Add templates/)).toBeNull();
});

it("closes history when switching between cached skills with the same version", async () => {
  const { cache, switchSkill } = mount();
  fireEvent.click(await screen.findByText("Version history"));
  expect(await screen.findByRole("dialog")).toBeVisible();
  cache.setQueryData(skillManifestContentQueryKey("tenant", "other", "1.0.1"), {
    ...content,
    skill_id: "other",
  });
  switchSkill("other");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByText("Version history")).toBeVisible();
});

it("resets unsaved assets when a different assistant uses the same skill version", async () => {
  const { runtime, switchAgent } = mount();
  switchAgent("alpha");
  fireEvent.click(await screen.findByText("Manage files"));
  fireEvent.change(await screen.findByDisplayValue("Plan"), {
    target: { value: "Alpha's outline" },
  });
  switchAgent("beta");
  expect(screen.queryByDisplayValue("Alpha's outline")).toBeNull();
  fireEvent.click(await screen.findByText("Manage files"));
  expect(await screen.findByDisplayValue("Plan")).toBeVisible();
  expect(runtime.server.requestsTo("POST", catalog)).toHaveLength(0);
});

it("closes version recovery when switching the target assistant", async () => {
  const { runtime, switchAgent } = mount();
  switchAgent("alpha");
  fireEvent.click(await screen.findByText("Version history"));
  await screen.findByText("Version 1.0.0");
  switchAgent("beta");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(runtime.server.requestsTo("POST", `${version}/restore`)).toHaveLength(
    0,
  );
});
