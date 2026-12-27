import { createHash } from "node:crypto";
import { mkdir, realpath } from "node:fs/promises";
import path from "node:path";
import { isExcludedPublicationEntry } from "./files/publication-filter.js";
import { createFileBackend } from "./file-backend.js";
import type { TeamHubHttpClient } from "./http-client.js";
import { CliError } from "./errors.js";
import { fileFailure, fileSystemError } from "./input-issues.js";
import type { CliTiming } from "./timing.js";

export async function executeFileCommand(
  command: { route: string; body: Record<string, unknown> },
  client: TeamHubHttpClient,
  emit: (result: Record<string, unknown>) => Promise<void>,
  timing?: CliTiming,
  stateRoot?: string,
): Promise<void> {
  if (
    !["docs/ls", "docs/get", "docs/replace", "skill/publish"].includes(
      command.route,
    )
  )
    throw new CliError(
      "invalid_input",
      `Unsupported file command: ${command.route}`,
    );
  const backend = createFileBackend(client);
  if (command.route === "docs/ls") {
    await emit({
      documents: await backend.list({
        sharedWithMe: command.body.shared_with_me === true,
      }),
    });
    return;
  }
  const commandDependency = <T>(load: () => Promise<T>): Promise<T> =>
    timing ? timing.measure("command_dependencies", load) : load();
  const requestedPath = String(
    command.body.file_path ??
      command.body.target_path ??
      command.body.folder_path,
  );
  assertPublicPath(path.resolve(requestedPath));
  const directory = await realpath(path.dirname(requestedPath));
  assertPublicPath(directory);
  const canonicalTarget = await realpath(requestedPath).catch(
    (error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT")
        return undefined;
      throw error;
    },
  );
  if (canonicalTarget) assertPublicPath(canonicalTarget);
  const targetPath = path.join(directory, path.basename(requestedPath));
  const signal = new AbortController().signal;
  if (command.route === "skill/publish") {
    const { packContextSkillFolder } = await commandDependency(
      () => import("./files/context-skill-folder-packer.js"),
    );
    const packed = await packContextSkillFolder({
      playgroundRootPath: directory,
      folderPath: path.basename(targetPath),
      signal,
    });
    const skillHeaders: Record<string, string> = {
      "content-type": "application/zip",
      "x-package-sha256": packed.archiveSha256,
      "idempotency-key": packed.packageSha256,
      "x-teamhub-operation-id": packed.packageSha256,
    };
    if (
      typeof command.body.action === "string" &&
      (command.body.action === "publish" || command.body.action === "install")
    ) {
      skillHeaders["x-skill-action"] = command.body.action;
    }
    if (
      typeof command.body.source === "string" &&
      command.body.source.trim().length > 0
    ) {
      skillHeaders["x-skill-source"] = command.body.source.trim();
    }
    const response = await client.request("/api/agent/v1/skills/packages", {
      method: "POST",
      headers: skillHeaders,
      body: Uint8Array.from(packed.archive),
    });
    const result = (await response.json()) as Record<string, unknown>;
    if (result.status === "confirmation_pending" || response.status === 202) {
      await emit({
        status: "confirmation_pending",
        ...result,
      });
      return;
    }
    await emit({
      status: result.replayed ? "unchanged" : "published",
      ...result,
    });
    return;
  }
  const [
    { TeamHubWorkingCopies, exportReadOnlyDocument },
    { createHostTeamHubWorkingCopyStateFiles, createHostTeamHubWorkspaceFiles },
  ] = await commandDependency(() =>
    Promise.all([
      import("./files/teamhub-working-copies.js"),
      import("./files/teamhub-workspace-files.js"),
    ]),
  );
  const requestedFormat = command.body.format as
    | "markdown"
    | "blocks"
    | "html"
    | undefined;
  const createWorkspaceFiles = () =>
    createHostTeamHubWorkspaceFiles({
      workspacePath: directory,
      runtimeWorkspacePath: directory,
      readOnlyPaths: [],
      signal,
    });
  const runStatelessExport = async () => {
    let base;
    try {
      base = await exportReadOnlyDocument({
        name: String(command.body.name),
        targetPath,
        format: requestedFormat,
        raw: command.body.raw === true,
        files: createWorkspaceFiles(),
        backend,
      });
    } catch (error) {
      if (fileSystemError(error))
        throw fileFailure(error, "file", requestedPath, true);
      throw error;
    }
    await emit({
      status: "downloaded",
      document_id: base.documentId,
      version_id: base.versionId,
      name: base.name,
      file_path: targetPath,
    });
  };
  // Read-only exports (default / --format markdown / --raw) can never be saved
  // via `docs replace`, so they never touch `.teamhub` working-copy state.
  if (
    command.route === "docs/get" &&
    requestedFormat !== "blocks" &&
    requestedFormat !== "html"
  ) {
    await runStatelessExport();
    return;
  }
  const prepareStateFiles = async () => {
    let stateWorkspace = directory;
    let stateNamespace = client.config.identityKey;
    let legacyWorkspacePath: string | undefined;
    let legacyNamespace: string | undefined;
    if (stateRoot !== undefined) {
      await mkdir(stateRoot, { recursive: true, mode: 0o700 });
      stateWorkspace = await realpath(stateRoot);
      const normalizedDir =
        process.platform === "win32" ? directory.toLowerCase() : directory;
      stateNamespace = createHash("sha256")
        .update(`${client.config.identityKey}\0${normalizedDir}`)
        .digest("hex");
      legacyWorkspacePath = directory;
      legacyNamespace = client.config.identityKey;
    }
    return createHostTeamHubWorkingCopyStateFiles({
      workspacePath: stateWorkspace,
      signal,
      namespace: stateNamespace,
      ...(legacyWorkspacePath ? { legacyWorkspacePath } : {}),
      ...(legacyNamespace ? { legacyNamespace } : {}),
    });
  };
  let stateFiles: ReturnType<typeof createHostTeamHubWorkingCopyStateFiles>;
  try {
    stateFiles = await prepareStateFiles();
  } catch (error) {
    // Even for --format blocks/html, if the state root is read-only/unwritable,
    // allow read-only `docs get` inspection without recording a working-copy
    // receipt (and without emitting `save_command`), while `docs replace` stays
    // strictly fail-closed.
    if (command.route === "docs/get" && isUnwritableStateError(error)) {
      await runStatelessExport();
      return;
    }
    throw error;
  }
  let enteredPinnedState = false;
  try {
    await stateFiles.withPinnedDirectory(async (pinnedStateFiles) => {
      enteredPinnedState = true;
      const files = createWorkspaceFiles();
      // Metadata records the downloaded base only. It never authorizes a TeamHub write.
      const options = {
        files,
        stateFiles: pinnedStateFiles,
        stateBinding: client.config.identityKey,
        integrityKey: client.config.identityKey,
        backend,
      };
      const copies = new TeamHubWorkingCopies(options);
      if (command.route === "docs/get") {
        let receiptRecorded = true;
        let base;
        try {
          base = await copies.get(
            String(command.body.name),
            targetPath,
            requestedFormat,
            command.body.raw === true,
            {
              ignoreReceiptWriteError: (error) => {
                if (!isUnwritableStateError(error)) return false;
                receiptRecorded = false;
                return true;
              },
            },
          );
        } catch (error) {
          if (fileSystemError(error))
            throw fileFailure(error, "file", requestedPath, true);
          throw error;
        }
        const saveArguments = ["docs", "replace", base.documentId, targetPath];
        await emit({
          status: "downloaded",
          document_id: base.documentId,
          version_id: base.versionId,
          name: base.name,
          file_path: targetPath,
          ...(receiptRecorded &&
          base.readOnly &&
          ["blocks", "html"].includes(String(command.body.format))
            ? {
                save_command: saveCommand(
                  saveArguments,
                  process.platform === "win32" ? "powershell" : "sh",
                ),
                ...(process.platform === "win32"
                  ? {
                      save_command_shell: "powershell",
                      save_command_bash: saveCommand(saveArguments, "sh"),
                    }
                  : {}),
              }
            : {}),
        });
        return;
      }
      const result = await copies.replace(
        String(command.body.document_id),
        targetPath,
      );
      await emit({
        status: result.unchanged ? "unchanged" : "replaced",
        document_id: result.documentId,
        revision_id: result.versionId,
        history_entry_id: result.historyEntryId,
        name: result.name,
        unchanged: result.unchanged,
      });
    });
  } catch (error) {
    if (
      command.route === "docs/get" &&
      !enteredPinnedState &&
      isUnwritableStateError(error)
    ) {
      await runStatelessExport();
      return;
    }
    throw error;
  }
}

function isUnwritableStateError(error: unknown): boolean {
  let current: unknown = error;
  for (
    let depth = 0;
    depth < 4 && current && typeof current === "object";
    depth++
  ) {
    const code = (current as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM" || code === "EROFS") return true;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}
function saveCommand(
  args: readonly string[],
  shell: "powershell" | "sh",
): string {
  return `teamhub ${args
    .map((value) => {
      // PowerShell treats smart single quotes as delimiters as well.
      const escaped =
        shell === "powershell"
          ? value.replace(/['\u2018-\u201b]/gu, (quote) => quote + quote)
          : value.replaceAll("'", "'\\''");
      return `'${escaped}'`;
    })
    .join(" ")}`;
}

function assertPublicPath(filename: string): void {
  if (filename.split(path.sep).some(isExcludedPublicationEntry))
    throw new CliError(
      "forbidden",
      "Private configuration, repository metadata and installed dependencies cannot be published or overwritten.",
    );
}
