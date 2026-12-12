import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const VERSION_RE =
  /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z][0-9A-Za-z.-]*))?$/;

export function desktopTagPrefix(repo) {
  return repo === "simplexai-labs/linger" ? "desktop-v" : "v";
}

export function parseReleaseTag(tag, repo) {
  if (typeof tag !== "string") return null;
  const kind = tag.startsWith("app-v") ? "app" : "desktop";
  const prefix = kind === "app" ? "app-v" : desktopTagPrefix(repo);
  if (!tag.startsWith(prefix)) return null;
  const version = tag.slice(prefix.length);
  if (!VERSION_RE.test(version)) return null;
  return { kind, tag, version, prerelease: version.includes("-") };
}

export function listReleases(repo) {
  const output = execFileSync(
    "gh",
    [
      "release",
      "list",
      "--repo",
      repo,
      "--limit",
      "50",
      "--json",
      "tagName,isDraft,isPrerelease,isLatest",
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  return JSON.parse(output);
}

export function latestShellTag(repo, releases) {
  const latest = releases.find(
    (release) => release.isLatest && !release.isDraft && !release.isPrerelease,
  );
  const parsed = parseReleaseTag(latest?.tagName, repo);
  return parsed?.kind === "desktop" && !parsed.prerelease ? parsed.tag : null;
}

export function resolveMinShellVersion({
  repo,
  explicit = "auto",
  previous,
  latestTag,
}) {
  const version =
    explicit === "auto" ? previous?.compat?.minShellVersion : explicit;
  if (version != null) {
    if (typeof version !== "string" || !VERSION_RE.test(version)) {
      throw new Error("Invalid min_shell_version");
    }
    return version;
  }
  const release = parseReleaseTag(latestTag, repo);
  if (release?.kind !== "desktop" || release.prerelease) {
    throw new Error(
      "No stable Desktop Shell baseline. Set min_shell_version explicitly.",
    );
  }
  return release.version;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [repo, explicit, manifestPath] = process.argv.slice(2);
  const previous = manifestPath
    ? JSON.parse(readFileSync(manifestPath, "utf8"))
    : null;
  let latestTag;
  if (explicit === "auto" && previous?.compat?.minShellVersion == null) {
    latestTag = latestShellTag(repo, listReleases(repo));
  }
  process.stdout.write(
    resolveMinShellVersion({ repo, explicit, previous, latestTag }) + "\n",
  );
}
