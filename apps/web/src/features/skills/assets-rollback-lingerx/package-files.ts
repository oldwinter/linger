import type { QueryClient } from "@tanstack/react-query";

import { teamHubData } from "@/features/teamhub/teamhub-api";
import type { TeamHubClient } from "@/features/teamhub/teamhub-client";
import type { TeamHubSkillManifestContent } from "@/features/teamhub/teamhub-types";

export type Files = ReadonlyMap<string, Uint8Array<ArrayBuffer>>;
export const textAsset = /\.(txt|md|csv|tsv|json|ya?ml|toml|xml)$/i;
const binaryAsset = /\.(png|jpe?g|webp|gif|pdf)$/i;
export const maxArchiveBytes = 16 * 1024 * 1024;
export class SkillArchiveTooLargeError extends Error {}

// Keep the package boundary aligned with TeamHub's internal/skill/asset_path.go.
// Reference titles like auth-and-config.md are ordinary documentation.
const credentialName =
  /^(id_(rsa|ed25519|ecdsa|dsa)|credentials?|secrets?|passwords?|tokens?|private[-_ ]?key|api[-_ ]?key|client[-_ ]?secret|netrc|npmrc)(\.|$)/i;
const keyExtension = /\.(key|pem|p12|pfx|jks|keystore|kdbx|ppk)(\.|$)/i;

function safePath(path: string) {
  if (
    path.length > 1024 ||
    !/^[ -~]+$/.test(path) ||
    path.includes("\\") ||
    path.includes("..")
  )
    return false;
  const parts = path.split("/");
  const base = parts[parts.length - 1]!;
  return (
    !credentialName.test(base) &&
    !keyExtension.test(base) &&
    parts.every(
      (part, index) =>
        part.length > 0 &&
        !part.startsWith(".") &&
        !part.endsWith(".") &&
        part.trim() === part &&
        (!part.includes(":") ||
          (index < parts.length - 1 && /^[0-9]+:$/.test(part))),
    )
  );
}

export function validAsset(path: string, existing: Iterable<string>) {
  if (
    !path.startsWith("assets/") ||
    !safePath(path) ||
    !(textAsset.test(path) || binaryAsset.test(path)) ||
    !/^[a-zA-Z0-9_ .\-/]+$/.test(path)
  )
    return false;
  const name = path.toLowerCase();
  for (const item of existing) {
    const other = item.toLowerCase();
    if (
      name === other ||
      name.startsWith(other + "/") ||
      other.startsWith(name + "/")
    )
      return false;
  }
  return true;
}

export function textPreview(path: string, bytes: Uint8Array) {
  if (!textAsset.test(path) || bytes.length > 256 * 1024 || bytes.includes(0))
    return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    return null;
  }
}

export function packageFiles(
  client: TeamHubClient,
  tenantId: string,
  content: TeamHubSkillManifestContent,
) {
  const { skill_id: skillId, manifest_version: manifestVersion } = content;
  return {
    queryKey: ["teamhub", tenantId, "skill-files", skillId, manifestVersion],
    queryFn: async () => {
      const files = new Map<string, Uint8Array<ArrayBuffer>>();
      if (
        content.file_count !== content.files.length ||
        !content.files.some((file) => file?.path === "SKILL.md")
      )
        throw new Error("Incomplete Skill index");
      // Bound concurrent downloads and keep the original bytes of non-text files.
      const pending = content.files.filter((file) => file?.path !== "SKILL.md");
      for (let i = 0; i < pending.length; i += 4) {
        await Promise.all(
          pending.slice(i, i + 4).map(async (file) => {
            if (!file || !safePath(file.path))
              throw new Error("Invalid Skill path");
            const data = await teamHubData(
              client.api.GET(
                "/v0/tenants/{tenantId}/skill-manifests/{skillId}/versions/{manifestVersion}/file",
                {
                  params: {
                    path: { tenantId, skillId, manifestVersion },
                    query: { path: file.path },
                  },
                },
              ),
            );
            const bytes = Uint8Array.from(atob(data.content_base64), (c) =>
              c.charCodeAt(0),
            );
            if (bytes.length !== file.size_bytes)
              throw new Error("Incomplete Skill file");
            files.set(file.path, bytes);
          }),
        );
      }
      return files;
    },
    staleTime: Infinity,
    retry: false,
  };
}

export async function packSkill(markdown: string, files: Files) {
  const { default: JSZip } = await import("jszip");
  const zip = new JSZip();
  zip.file("SKILL.md", markdown);
  for (const [path, bytes] of files) {
    if (!safePath(path) || path.toLowerCase() === "skill.md")
      throw new Error("Invalid Skill file");
    // JSZip uses instanceof to detect typed arrays from the current window.
    zip.file(
      path,
      bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes),
      { createFolders: false },
    );
  }
  const bytes = await zip.generateAsync({
    type: "arraybuffer",
    compression: "STORE",
  });
  // The archive limit includes ZIP headers, filenames and the central directory.
  if (bytes.byteLength > maxArchiveBytes) throw new SkillArchiveTooLargeError();
  return new File([bytes], "skill.zip", { type: "application/zip" });
}

export interface Snapshot {
  version: string;
  savedAt: number;
  markdown: string;
  files: Files;
}
export function snapshotsKey(tenantId: string, skillId: string) {
  return ["teamhub", tenantId, "skill-local-copies", skillId] as const;
}

// Keep a bounded, session-only recovery buffer in this account's QueryClient.
// The snapshots disappear with the cache and never sync to other devices.
export function rememberVersion(
  cache: QueryClient,
  tenantId: string,
  content: TeamHubSkillManifestContent,
  files: Files,
) {
  if (content.access_scope !== "owner" || content.size_bytes > 2 * 1024 * 1024)
    return;
  const version = content.manifest_version;
  cache.setQueryData<Snapshot[]>(
    snapshotsKey(tenantId, content.skill_id),
    (old) =>
      [
        { version, savedAt: Date.now(), markdown: content.skill_md, files },
        ...(old ?? []).filter((item) => item.version !== version),
      ].slice(0, 3),
  );
}
