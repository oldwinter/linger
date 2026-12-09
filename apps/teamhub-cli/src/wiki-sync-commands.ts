import { lstat, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { components } from "@linger/wire-contracts/teamhub-agent-api/types";
import type { CommandDefinition } from "./command-definition.js";
import { assertPositionals, option } from "./command-input.js";
import { displayText } from "./display-text.js";
import { CliError } from "./errors.js";
import { teamHubData } from "./http-client.js";
import { invalidFlag, usageError } from "./input-issues.js";
import {
  buildGardenBundle,
  resolveSafeBundleFilePath,
  scanGardenBundleForSecrets,
  writeGardenFileNoFollow,
  type GardenBundleFormat,
} from "./wiki-garden-bundle.js";
import {
  canonicalizeLocalVaultBody,
  classifyVaultSyncPage,
  discoverLocalMarkdownFiles,
  readVaultManifest,
  renderVaultMarkdown,
  resolveSafeVaultPath,
  scanTextForPotentialSecrets,
  sha256Hex,
  VAULT_MANIFEST_SCHEMA_VERSION,
  validateVaultPageKey,
  writeFileAtomic,
  writeVaultManifest,
  type VaultLinkFormat,
  type VaultManifest,
  type VaultManifestEntry,
} from "./wiki-vault.js";

type Json = Record<string, unknown>;
type SyncExportBody = components["schemas"]["WikiSyncExportRequest"];
type SyncExportPage = components["schemas"]["WikiSyncExportPage"];
type SyncPullEdit = components["schemas"]["WikiSyncPullEdit"];
type GardenExportBody = components["schemas"]["WikiGardenExportRequest"];
type GardenExportResponse = components["schemas"]["WikiGardenExportResponse"];

type SyncMode = "export" | "pull" | "bidirectional";

const VALID_SYNC_MODES = new Set<SyncMode>(["export", "pull", "bidirectional"]);
const VALID_LINK_FORMATS = new Set<VaultLinkFormat>(["markdown", "obsidian"]);
const VALID_GARDEN_BUNDLES = new Set<GardenBundleFormat>([
  "markdown",
  "static-html",
  "quartz",
]);

const hasFlag = (
  args: { readonly options: Record<string, readonly string[] | undefined> },
  name: string,
) => args.options[name] !== undefined;

const line = (value: unknown) =>
  displayText(value ?? "")
    .replace(/\s+/gu, " ")
    .trim();

function sanitizeGardenFilenameSegment(raw: string | undefined): string {
  if (typeof raw !== "string") return "";
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/^-+|-+$/gu, "");
}

function resolveSafeGardenOutputPath(
  outputDir: string,
  filename: string,
): string {
  if (
    !filename ||
    filename === "." ||
    filename === ".." ||
    filename.includes("/") ||
    filename.includes("\\") ||
    filename.includes("\0")
  ) {
    throw new CliError(
      "invalid_input",
      `Refusing unsafe Knowledge Garden output filename: ${filename}.`,
    );
  }
  const resolvedRoot = path.resolve(outputDir);
  const resolvedTarget = path.resolve(resolvedRoot, filename);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  if (
    !rel ||
    rel === "." ||
    rel === ".." ||
    rel.startsWith(`..${path.sep}`) ||
    path.isAbsolute(rel)
  ) {
    throw new CliError(
      "invalid_input",
      `Refusing to write Knowledge Garden output outside destination directory: ${resolvedTarget}.`,
    );
  }
  return resolvedTarget;
}

function allocateGardenFilename(
  slug: string | undefined,
  pageKey: string | undefined,
  collection: string | undefined,
  seenSlugs: Set<string>,
): string {
  const safeSlug = (
    sanitizeGardenFilenameSegment(slug) ||
    sanitizeGardenFilenameSegment(pageKey) ||
    "wiki-page"
  ).slice(0, 160);
  const safeCollection = sanitizeGardenFilenameSegment(collection).slice(0, 64);

  let baseStem = safeSlug;
  let filename = `${baseStem}.md`;
  if (seenSlugs.has(filename.toLowerCase())) {
    if (safeCollection && !baseStem.startsWith(`${safeCollection}-`)) {
      baseStem = `${safeCollection}-${safeSlug}`.slice(0, 180);
      filename = `${baseStem}.md`;
    }
    let suffix = 2;
    while (seenSlugs.has(filename.toLowerCase())) {
      filename = `${baseStem}-${suffix}.md`;
      suffix += 1;
    }
  }
  seenSlugs.add(filename.toLowerCase());
  return filename;
}

function resolvePathArg(cwd: string, flag: string, raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw invalidFlag(flag, "missing", "must be a non-empty path.");
  }
  return path.isAbsolute(trimmed) ? trimmed : path.resolve(cwd, trimmed);
}

function renderWikiSyncResult(result: Json): string {
  const mode = line(result.mode);
  const dir = line(result.dir);
  const format = line(result.link_format);
  const dryRun = result.dry_run === true;
  const exported = Array.isArray(result.exported) ? result.exported : [];
  const pulled = Array.isArray(result.pulled) ? result.pulled : [];
  const conflicts = Array.isArray(result.conflicts) ? result.conflicts : [];
  const unchangedCount = Number(result.unchanged_count ?? 0);

  const rows = [
    `${dryRun ? "Dry-run " : ""}Wiki vault sync (${mode}, ${format}): ${dir}`,
    `Exported: ${exported.length}  Pulled: ${pulled.length}  Unchanged: ${unchangedCount}  Conflicts: ${conflicts.length}`,
  ];
  if (exported.length > 0) {
    rows.push("Exported pages:");
    for (const key of exported) rows.push(`  + ${line(key)}`);
  }
  if (pulled.length > 0) {
    rows.push("Pulled corrections:");
    for (const item of pulled as Json[]) {
      const docPart = item.correction_document_id
        ? ` -> ${line(item.correction_document_id)}`
        : "";
      rows.push(`  ^ ${line(item.page_key)} [${line(item.status)}]${docPart}`);
    }
  }
  if (conflicts.length > 0) {
    rows.push("Conflicts (not overwritten):");
    for (const item of conflicts as Json[]) {
      rows.push(`  ! ${line(item.page_key)}: ${line(item.reason)}`);
    }
  }
  return rows.join("\n");
}

function renderGardenExportResult(result: Json): string {
  const dryRun = result.dry_run === true;
  const output = line(result.output);
  const format = line(result.link_format);
  const bundle = line(result.bundle ?? "markdown");
  const pages = Array.isArray(result.pages) ? (result.pages as Json[]) : [];
  const rows = [
    `${dryRun ? "Dry-run " : ""}Public Garden export (${bundle}, ${format}): ${pages.length} sanitized page(s) -> ${output}`,
  ];
  for (const page of pages) {
    const redactions = Array.isArray(page.redactions)
      ? (page.redactions as Json[])
      : [];
    const totalRedactions = redactions.reduce(
      (sum, r) => sum + Number(r.count ?? 0),
      0,
    );
    const dest = page.output_path ? ` -> ${line(page.output_path)}` : "";
    rows.push(
      `  - ${line(page.page_key)} (${line(page.slug)}, ${totalRedactions} redaction(s))${dest}`,
    );
  }
  return rows.join("\n");
}

const wikiSyncCommand: CommandDefinition = {
  command: ["wiki", "sync"],
  toolName: "sync_wiki_vault",
  operationId: false,
  readOnly: false,
  description:
    "Synchronize your bound Sponsor's Personal Wiki with a local Git or Obsidian Markdown vault using YAML frontmatter and 3-way conflict protection.",
  usage: [
    "teamhub wiki sync --dir <vault-path> [--mode export|pull|bidirectional] [--obsidian] [--collection <name>] [--dry-run] [--force]",
  ],
  options: {
    "--dir": {
      description: "Target local Git or Obsidian vault directory path.",
    },
    "-d": {
      description: "Alias for --dir.",
    },
    "--mode": {
      description:
        "Sync direction: export, pull, or bidirectional (default: bidirectional).",
    },
    "--obsidian": {
      description:
        "Emit and reconcile Obsidian [[WikiLink]] syntax instead of relative Markdown links.",
      boolean: true,
    },
    "--collection": {
      description:
        "Optional Wiki collection folder filter (for example topics or projects).",
    },
    "--summary": {
      description:
        "Optional note recorded with pulled human vault corrections.",
    },
    "--dry-run": {
      description:
        "Preview export, pull, and conflict counts without writing local files or server corrections.",
      boolean: true,
    },
    "--force": {
      description:
        "Overwrite locally modified files when running --mode export.",
      boolean: true,
    },
  },
  inputSchema: {
    type: "object",
    properties: {
      dir: { type: "string", minLength: 1 },
      mode: { type: "string", enum: ["export", "pull", "bidirectional"] },
      obsidian: { type: "boolean" },
      collection: { type: "string", minLength: 1, maxLength: 64 },
      summary: { type: "string", minLength: 1, maxLength: 500 },
      dry_run: { type: "boolean" },
      force: { type: "boolean" },
    },
    required: ["dir"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      dir: { type: "string" },
      mode: { type: "string", enum: ["export", "pull", "bidirectional"] },
      link_format: { type: "string", enum: ["markdown", "obsidian"] },
      dry_run: { type: "boolean" },
      wiki_revision_id: { type: "string" },
      exported: { type: "array", items: { type: "string" } },
      pulled: { type: "array" },
      conflicts: { type: "array" },
      unchanged_count: { type: "integer", minimum: 0 },
    },
    required: [
      "dir",
      "mode",
      "link_format",
      "dry_run",
      "wiki_revision_id",
      "exported",
      "pulled",
      "conflicts",
      "unchanged_count",
    ],
  },
  normalize: async (args) => {
    assertPositionals(args, 0);
    const dirLong = option(args, "--dir");
    const dirShort = option(args, "-d");
    if (dirLong !== undefined && dirShort !== undefined) {
      throw usageError("Pass either --dir or -d, not both.");
    }
    const dir = (dirLong ?? dirShort ?? "").trim();
    if (!dir) {
      throw invalidFlag(
        "--dir",
        "missing",
        "is required to locate the local Git or Obsidian vault directory.",
      );
    }
    const rawMode = (
      option(args, "--mode") ?? "bidirectional"
    ).trim() as SyncMode;
    if (!VALID_SYNC_MODES.has(rawMode)) {
      throw invalidFlag(
        "--mode",
        "invalid_value",
        'must be "export", "pull", or "bidirectional".',
      );
    }
    const force = hasFlag(args, "--force");
    if (force && rawMode !== "export") {
      throw usageError(
        "--force is only valid with --mode export so unmerged pull conflicts are never silently overwritten.",
      );
    }
    const input: Json = {
      dir,
      mode: rawMode,
      obsidian: hasFlag(args, "--obsidian"),
      dry_run: hasFlag(args, "--dry-run"),
      force,
    };
    const collection = option(args, "--collection")?.trim();
    if (collection) input.collection = collection;
    const summary = option(args, "--summary")?.trim();
    if (summary) input.summary = summary;
    return { input };
  },
  execute: async (input, context) => {
    const vaultDir = resolvePathArg(context.cwd, "--dir", String(input.dir));
    const mode = (input.mode as SyncMode | undefined) ?? "bidirectional";
    const dryRun = input.dry_run === true;
    const force = input.force === true;
    const collectionFilter =
      typeof input.collection === "string"
        ? input.collection.toLowerCase().replace(/^\/+|\/+$/gu, "")
        : undefined;
    const summary =
      typeof input.summary === "string" ? input.summary : undefined;

    const existingManifest = await readVaultManifest(vaultDir);
    const linkFormat: VaultLinkFormat =
      input.obsidian === true
        ? "obsidian"
        : (existingManifest?.link_format ?? "markdown");
    const useObsidian = linkFormat === "obsidian";

    const exportBody: SyncExportBody = {};
    if (collectionFilter) {
      exportBody.collection = collectionFilter;
    }
    const remoteResp = await teamHubData(
      context.client.api.POST("/api/agent/v1/wiki/pages/export", {
        body: exportBody,
      }),
    );

    const remotePagesByKey = new Map<string, SyncExportPage>();
    for (const page of remoteResp.pages) {
      const safeKey = validateVaultPageKey(page.page_key);
      remotePagesByKey.set(safeKey, page);
    }

    const localKeys = await discoverLocalMarkdownFiles(vaultDir);
    const localByKey = new Map<
      string,
      ReturnType<typeof canonicalizeLocalVaultBody>
    >();
    for (const key of localKeys) {
      if (collectionFilter && !key.startsWith(`${collectionFilter}/`)) {
        continue;
      }
      const absPath = resolveSafeVaultPath(vaultDir, key);
      const raw = await readFile(absPath, "utf8");
      localByKey.set(key, canonicalizeLocalVaultBody(raw, key, true));
    }

    const allKeys = new Set<string>([
      ...remotePagesByKey.keys(),
      ...localByKey.keys(),
      ...Object.keys(existingManifest?.pages ?? {}).filter(
        (key) => !collectionFilter || key.startsWith(`${collectionFilter}/`),
      ),
    ]);

    const nextPages: Record<string, VaultManifestEntry> = {
      ...(existingManifest?.pages ?? {}),
    };
    const exported: string[] = [];
    const conflicts: { page_key: string; reason: string }[] = [];
    const editsToPull: SyncPullEdit[] = [];
    let unchangedCount = 0;
    const nowIso = new Date().toISOString();

    for (const pageKey of [...allKeys].sort()) {
      const manifestEntry = existingManifest?.pages[pageKey];
      const remotePage = remotePagesByKey.get(pageKey);
      const localPage = localByKey.get(pageKey);
      const status = classifyVaultSyncPage({
        manifest: manifestEntry,
        remote: remotePage
          ? { version_id: remotePage.version_id, sha256: remotePage.sha256 }
          : undefined,
        local: localPage
          ? {
              fileSha256: localPage.fileSha256,
              canonicalSha256: localPage.canonicalSha256,
            }
          : undefined,
      });

      const writeRemote = async (page: SyncExportPage) => {
        const rendered = renderVaultMarkdown(
          {
            title: page.title,
            collection: page.collection,
            page_key: pageKey,
            document_id: page.document_id,
            version_id: page.version_id,
            sha256: page.sha256,
            updated_at: page.updated_at,
          },
          page.markdown,
          useObsidian,
        );
        if (!dryRun) {
          const target = resolveSafeVaultPath(vaultDir, pageKey);
          await writeFileAtomic(target, rendered);
        }
        exported.push(pageKey);
        nextPages[pageKey] = {
          document_id: page.document_id,
          page_key: pageKey,
          title: page.title,
          collection: page.collection,
          remote_version_id: page.version_id,
          remote_sha256: page.sha256,
          local_file_sha256: sha256Hex(rendered),
          link_format: linkFormat,
          synced_at: nowIso,
        };
      };

      const queuePull = () => {
        if (!localPage) return;
        const edit: SyncPullEdit = {
          page_key: pageKey,
          local_sha256: localPage.canonicalSha256,
          markdown: localPage.canonicalMarkdown,
        };
        const docId =
          manifestEntry?.document_id ??
          localPage.meta.document_id ??
          remotePage?.document_id;
        if (docId) edit.document_id = docId;
        const baseVersionId =
          manifestEntry?.remote_version_id ?? localPage.meta.version_id;
        if (baseVersionId) edit.base_version_id = baseVersionId;
        const baseSha = manifestEntry?.remote_sha256 ?? localPage.meta.sha256;
        if (baseSha && /^[a-f0-9]{64}$/u.test(baseSha)) {
          edit.base_sha256 = baseSha;
        }
        if (localPage.meta.title) edit.title = localPage.meta.title;
        if (summary) edit.summary = summary;
        editsToPull.push(edit);
      };

      switch (status) {
        case "unchanged":
          unchangedCount += 1;
          if (remotePage && localPage && !manifestEntry) {
            nextPages[pageKey] = {
              document_id: remotePage.document_id,
              page_key: pageKey,
              title: remotePage.title,
              collection: remotePage.collection,
              remote_version_id: remotePage.version_id,
              remote_sha256: remotePage.sha256,
              local_file_sha256: localPage.fileSha256,
              link_format: linkFormat,
              synced_at: nowIso,
            };
          }
          break;
        case "export_new":
        case "export_update":
          if ((mode === "export" || mode === "bidirectional") && remotePage) {
            await writeRemote(remotePage);
          } else {
            unchangedCount += 1;
          }
          break;
        case "pull_update":
        case "pull_new":
          if (mode === "pull" || mode === "bidirectional") {
            queuePull();
          } else if (force && remotePage) {
            await writeRemote(remotePage);
          } else {
            conflicts.push({
              page_key: pageKey,
              reason:
                "Local file has unpushed edits; run --mode pull/bidirectional or pass --force with --mode export.",
            });
          }
          break;
        case "local_deleted":
          if (mode === "export" && remotePage) {
            await writeRemote(remotePage);
          } else {
            conflicts.push({
              page_key: pageKey,
              reason:
                "Local file was deleted while remote page still exists; re-export with --mode export or resolve manually.",
            });
          }
          break;
        case "remote_deleted":
          conflicts.push({
            page_key: pageKey,
            reason:
              "Remote Wiki page was retired or deleted; keeping local file intact.",
          });
          break;
        case "conflict":
          if (mode === "export" && force && remotePage) {
            await writeRemote(remotePage);
          } else {
            conflicts.push({
              page_key: pageKey,
              reason:
                "Both local file and remote Wiki page changed since last sync (or untracked local file differs from remote); refusing to overwrite.",
            });
          }
          break;
      }
    }

    let pulled: Json[] = [];
    if (editsToPull.length > 0) {
      const pullResp = await teamHubData(
        context.client.api.POST("/api/agent/v1/wiki/pages/pull-corrections", {
          body: {
            dry_run: dryRun,
            edits: editsToPull,
          },
        }),
      );
      pulled = pullResp.results.map((item) => ({ ...item }));
      for (const item of pullResp.results) {
        if (item.status === "conflict") {
          conflicts.push({
            page_key: item.page_key,
            reason: item.message,
          });
        }
      }
    }

    if (!dryRun && (mode === "export" || mode === "bidirectional")) {
      await mkdir(vaultDir, { recursive: true });
      const manifest: VaultManifest = {
        schema_version: VAULT_MANIFEST_SCHEMA_VERSION,
        wiki_revision_id: remoteResp.wiki_revision_id,
        link_format: linkFormat,
        updated_at: nowIso,
        pages: nextPages,
      };
      await writeVaultManifest(vaultDir, manifest);
    }

    return {
      dir: vaultDir,
      mode,
      link_format: linkFormat,
      dry_run: dryRun,
      wiki_revision_id: remoteResp.wiki_revision_id,
      exported,
      pulled,
      conflicts,
      unchanged_count: unchangedCount,
    };
  },
  render: renderWikiSyncResult,
};

const wikiExportGardenCommand: CommandDefinition = {
  command: ["wiki", "export-garden"],
  toolName: "export_wiki_garden",
  operationId: false,
  readOnly: true,
  description:
    "Secret-scan and sanitize allowlisted Personal Wiki pages (stripping teamhub:// links, emails, internal IDs, lint warnings, and private contacts) into Markdown, offline static-html, or Quartz v4 Public Garden bundles.",
  usage: [
    "teamhub wiki export-garden --output <file-or-dir> [--bundle markdown|static-html|quartz] [--only-published] [--page <page-key-or-document-id>] [--collection <name>] [--format markdown|obsidian] [--keep-contacts] [--no-frontmatter] [--dry-run] [--force]",
  ],
  options: {
    "--output": {
      description:
        "Destination Markdown file (for single --page markdown export) or directory (for multi-page, static-html, or quartz bundle export).",
    },
    "-o": {
      description: "Alias for --output.",
    },
    "--bundle": {
      description:
        'Output bundle packaging: "markdown" (default), "static-html" (offline zero-CDN site with search-index.json and graph.json), or "quartz" (Quartz v4 content directory).',
    },
    "--only-published": {
      description:
        "Strictly export only pages approved via publish_approved or strict YAML publish: true (enabled by default for fail-closed safety).",
      boolean: true,
    },
    "--page": {
      description:
        "Optional Wiki page key (for example topics/architecture.md) or Document ID (document_...).",
    },
    "--collection": {
      description:
        "Optional Wiki collection filter (for example topics) when exporting multiple pages.",
    },
    "--format": {
      description:
        'Public link format: "markdown" or "obsidian" (default: markdown).',
    },
    "--keep-contacts": {
      description:
        "Keep contact display names as plain text instead of [redacted-contact] (links are still stripped).",
      boolean: true,
    },
    "--no-frontmatter": {
      description: "Omit public YAML frontmatter from exported Markdown.",
      boolean: true,
    },
    "--dry-run": {
      description:
        "Run server and client secret scanning and print redaction summary without writing files.",
      boolean: true,
    },
    "--force": {
      description: "Overwrite existing files in the destination path.",
      boolean: true,
    },
  },
  inputSchema: {
    type: "object",
    properties: {
      output: { type: "string", minLength: 1 },
      bundle: { type: "string", enum: ["markdown", "static-html", "quartz"] },
      only_published: { type: "boolean" },
      document_id: { type: "string", minLength: 1 },
      page_key: { type: "string", minLength: 1 },
      collection: { type: "string", minLength: 1, maxLength: 64 },
      link_format: { type: "string", enum: ["markdown", "obsidian"] },
      include_frontmatter: { type: "boolean" },
      anonymize_contacts: { type: "boolean" },
      dry_run: { type: "boolean" },
      force: { type: "boolean" },
    },
    required: ["output"],
    additionalProperties: false,
  },
  outputSchema: {
    type: "object",
    properties: {
      blocked: { type: "boolean" },
      dry_run: { type: "boolean" },
      output: { type: "string" },
      bundle: { type: "string", enum: ["markdown", "static-html", "quartz"] },
      only_published: { type: "boolean" },
      link_format: { type: "string", enum: ["markdown", "obsidian"] },
      files_written: { type: "array", items: { type: "string" } },
      pages: { type: "array" },
    },
    required: ["blocked", "dry_run", "output", "link_format", "pages"],
  },
  normalize: async (args) => {
    assertPositionals(args, 0);
    const outLong = option(args, "--output");
    const outShort = option(args, "-o");
    if (outLong !== undefined && outShort !== undefined) {
      throw usageError("Pass either --output or -o, not both.");
    }
    const output = (outLong ?? outShort ?? "").trim();
    if (!output) {
      throw invalidFlag(
        "--output",
        "missing",
        "is required for Public Garden export.",
      );
    }
    const rawBundle = (
      option(args, "--bundle") ?? "markdown"
    ).trim() as GardenBundleFormat;
    if (!VALID_GARDEN_BUNDLES.has(rawBundle)) {
      throw invalidFlag(
        "--bundle",
        "invalid_value",
        'must be "markdown", "static-html", or "quartz".',
      );
    }
    const rawFormat = (
      option(args, "--format") ?? "markdown"
    ).trim() as VaultLinkFormat;
    if (!VALID_LINK_FORMATS.has(rawFormat)) {
      throw invalidFlag(
        "--format",
        "invalid_value",
        'must be "markdown" or "obsidian".',
      );
    }
    const input: Json = {
      output,
      bundle: rawBundle,
      // Strict fail-closed allowlist is always active; --only-published makes it explicit.
      only_published: true,
      link_format: rawFormat,
      include_frontmatter: !hasFlag(args, "--no-frontmatter"),
      anonymize_contacts: !hasFlag(args, "--keep-contacts"),
      dry_run: hasFlag(args, "--dry-run"),
      force: hasFlag(args, "--force"),
    };
    const rawPage = option(args, "--page")?.trim();
    if (rawPage) {
      if (
        rawPage.startsWith("document_") &&
        !rawPage.includes("/") &&
        !rawPage.endsWith(".md")
      ) {
        input.document_id = rawPage;
      } else {
        try {
          input.page_key = validateVaultPageKey(rawPage);
        } catch {
          throw invalidFlag(
            "--page",
            "invalid_format",
            "must be a valid relative lowercase .md page key or document_... ID.",
          );
        }
      }
    }
    const collection = option(args, "--collection")?.trim();
    if (collection) input.collection = collection;
    return { input };
  },
  execute: async (input, context) => {
    const outputPath = resolvePathArg(
      context.cwd,
      "--output",
      String(input.output),
    );
    const bundleFormat =
      (input.bundle as GardenBundleFormat | undefined) ?? "markdown";
    const dryRun = input.dry_run === true;
    const force = input.force === true;
    const linkFormat =
      (input.link_format as VaultLinkFormat | undefined) ?? "markdown";

    const body: GardenExportBody = {
      link_format: linkFormat,
      include_frontmatter: input.include_frontmatter !== false,
      anonymize_contacts: input.anonymize_contacts !== false,
      only_published: true,
    };
    if (typeof input.document_id === "string")
      body.document_id = input.document_id;
    if (typeof input.page_key === "string") body.page_key = input.page_key;
    if (typeof input.collection === "string")
      body.collection = input.collection;

    const data: GardenExportResponse = await teamHubData(
      context.client.api.POST("/api/agent/v1/wiki/garden/export", { body }),
    );

    // Secondary client-side secret scan on all pages BEFORE building or touching disk (fail closed).
    const localPageFindings = data.pages.flatMap((page) => [
      ...scanTextForPotentialSecrets(page.page_key, page.title),
      ...scanTextForPotentialSecrets(page.page_key, page.sanitized_markdown),
    ]);
    if (localPageFindings.length > 0) {
      throw new CliError(
        "invalid_request",
        `Export blocked by local safety scanner: detected ${localPageFindings.length} potential secret finding(s). Zero files were written.`,
        {
          blocked: true,
          findings: localPageFindings,
        },
        "local",
      );
    }

    if (bundleFormat === "static-html" || bundleFormat === "quartz") {
      const built = buildGardenBundle(bundleFormat, data.pages);
      const bundleFindings = scanGardenBundleForSecrets(built);
      if (bundleFindings.length > 0) {
        throw new CliError(
          "invalid_request",
          `Export blocked by local safety scanner on generated ${bundleFormat} bundle: detected ${bundleFindings.length} potential secret finding(s). Zero files were written.`,
          {
            blocked: true,
            findings: bundleFindings,
          },
          "local",
        );
      }

      const filesWritten: string[] = [];
      if (!dryRun && built.files.length > 0) {
        try {
          const info = await lstat(outputPath);
          if (info.isSymbolicLink()) {
            throw new CliError(
              "invalid_input",
              `Refusing to write through symbolic link directory: ${outputPath}.`,
            );
          }
          if (info.isFile()) {
            throw new CliError(
              "invalid_input",
              `Destination must be a directory for --bundle ${bundleFormat}: ${outputPath}.`,
            );
          }
        } catch (error) {
          if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
            throw error;
          }
        }
        // Validate every destination path before writing the first file.
        const resolvedWrites = built.files.map((file) => ({
          destPath: resolveSafeBundleFilePath(outputPath, file.relativePath),
          content: file.content,
        }));
        for (const item of resolvedWrites) {
          await writeGardenFileNoFollow(
            outputPath,
            item.destPath,
            item.content,
            force,
          );
          filesWritten.push(item.destPath);
        }
      }

      const emitted: Json[] = data.pages.map((page, index) => ({
        document_id: page.document_id,
        page_key: page.page_key,
        slug: built.pageSlugs[index] ?? page.slug,
        title: page.title,
        collection: page.collection,
        redactions: page.redactions,
      }));

      return {
        blocked: false,
        dry_run: dryRun,
        output: outputPath,
        bundle: bundleFormat,
        only_published: true,
        link_format: linkFormat,
        files_written: filesWritten,
        pages: emitted,
      };
    }

    // Standard "markdown" export (single file or flat directory) with O_NOFOLLOW protection.
    const writeAsSingleFile =
      data.pages.length === 1 && outputPath.toLowerCase().endsWith(".md");
    if (!writeAsSingleFile && data.pages.length > 0 && !dryRun) {
      try {
        const info = await lstat(outputPath);
        if (info.isSymbolicLink()) {
          throw new CliError(
            "invalid_input",
            `Refusing to write through symbolic link directory: ${outputPath}.`,
          );
        }
        if (info.isFile()) {
          throw new CliError(
            "invalid_input",
            `Destination must be a directory when exporting ${data.pages.length} pages: ${outputPath}.`,
          );
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
          throw error;
        }
      }
    }

    const emitted: Json[] = [];
    const filesWritten: string[] = [];
    const seenSlugs = new Set<string>();
    for (const page of data.pages) {
      const filename = allocateGardenFilename(
        page.slug,
        page.page_key,
        page.collection,
        seenSlugs,
      );
      const destPath = writeAsSingleFile
        ? outputPath
        : resolveSafeGardenOutputPath(outputPath, filename);
      const writeRoot = writeAsSingleFile ? path.dirname(destPath) : outputPath;

      if (!dryRun) {
        await writeGardenFileNoFollow(
          writeRoot,
          destPath,
          page.sanitized_markdown,
          force,
        );
        filesWritten.push(destPath);
      }
      emitted.push({
        document_id: page.document_id,
        page_key: page.page_key,
        slug: page.slug,
        title: page.title,
        collection: page.collection,
        redactions: page.redactions,
        output_path: dryRun ? undefined : destPath,
      });
    }

    return {
      blocked: false,
      dry_run: dryRun,
      output: outputPath,
      bundle: bundleFormat,
      only_published: true,
      link_format: linkFormat,
      files_written: filesWritten,
      pages: emitted,
    };
  },
  render: renderGardenExportResult,
};

export const wikiSyncCommandDefinitions: readonly CommandDefinition[] = [
  wikiSyncCommand,
  wikiExportGardenCommand,
];
