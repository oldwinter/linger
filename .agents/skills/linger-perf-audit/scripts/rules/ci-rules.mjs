import { isIgnored, makeFinding } from "../lib/walk.mjs";

export const CI_RULES = [
  {
    id: "ci-gocache-flag-drift",
    domain: "ci",
    severity: "warn",
    description:
      "Flag go test/run/build commands in cached CI jobs that omit -trimpath.",
  },
  {
    id: "ci-pr-cache-write-leak",
    domain: "ci",
    severity: "warn",
    description:
      "Flag combined actions/cache@ steps that write caches from pull_request runs.",
  },
];

const BY_ID = Object.fromEntries(CI_RULES.map((rule) => [rule.id, rule]));
const GO_CACHE_KEY_RE = /\bgo-(?:teamhub|computer-go)-/;
const GO_CMD_RE = /(?:^|[;&|(\s])go\s+(?:test|run|build)\b/;
const CACHE_COMBINED_RE = /\buses:\s*actions\/cache@v\d+/;
const PUSH_GUARD_RE =
  /github\.event_name\s*==\s*['"]push['"]|refs\/heads\/main/;

function splitWorkflowJobs(lines) {
  const jobs = [];
  let inJobs = false;
  let current = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^jobs:\s*$/.test(line)) {
      inJobs = true;
      continue;
    }
    if (!inJobs) continue;
    if (/^[a-zA-Z0-9_-]+:/.test(line)) {
      inJobs = false;
      continue;
    }
    const jobMatch = /^ {2}([a-zA-Z0-9_-]+):\s*$/.exec(line);
    if (jobMatch) {
      if (current) jobs.push(current);
      current = { name: jobMatch[1], start: i, end: lines.length };
    } else if (current) {
      current.end = i + 1;
    }
  }
  if (current) jobs.push(current);
  return jobs;
}

function scanGoCacheFlagDrift(file, lines, findings) {
  if (file !== ".github/workflows/ci.yml") return;
  for (const job of splitWorkflowJobs(lines)) {
    const body = lines.slice(job.start, job.end).join("\n");
    if (!GO_CACHE_KEY_RE.test(body)) continue;
    for (let i = job.start; i < job.end; i += 1) {
      const trimmed = lines[i].trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      if (!GO_CMD_RE.test(trimmed)) continue;

      let combined = trimmed;
      let nextIdx = i;
      while (combined.endsWith("\\") && nextIdx + 1 < job.end) {
        nextIdx += 1;
        combined = `${combined.slice(0, -1)} ${lines[nextIdx].trim()}`;
      }
      if (/-trimpath\b/.test(combined)) continue;
      if (isIgnored(lines, i + 1, "ci-gocache-flag-drift")) continue;
      findings.push(
        makeFinding(
          BY_ID["ci-gocache-flag-drift"],
          file,
          i + 1,
          `Job "${job.name}" restores Go build cache but invokes Go without -trimpath.`,
          "Add -trimpath (and match CGO_ENABLED) so restored GOCACHE entries hit cleanly.",
        ),
      );
    }
  }
}

function currentStepSlice(lines, index) {
  let start = index;
  while (start > 0 && index - start < 5 && !/^\s*-\s/.test(lines[start])) {
    start -= 1;
  }
  let end = index + 1;
  while (end < lines.length && end - index < 6 && !/^\s*-\s/.test(lines[end])) {
    end += 1;
  }
  return lines.slice(start, end).join("\n");
}

function scanPrCacheWriteLeak(file, lines, findings) {
  const isAction = file.startsWith(".github/actions/") && file.endsWith(".yml");
  const isCiWorkflow = file === ".github/workflows/ci.yml";
  if (!isAction && !isCiWorkflow) return;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (trimmed.startsWith("#") || !CACHE_COMBINED_RE.test(trimmed)) continue;
    if (isIgnored(lines, i + 1, "ci-pr-cache-write-leak")) continue;
    if (PUSH_GUARD_RE.test(currentStepSlice(lines, i))) continue;
    findings.push(
      makeFinding(
        BY_ID["ci-pr-cache-write-leak"],
        file,
        i + 1,
        "Combined actions/cache@v* step writes caches on pull requests and erodes the 10 GiB limit.",
        "Split into actions/cache/restore@v6 and a main-push-only actions/cache/save@v6 step.",
      ),
    );
  }
}

export function runCiRules(file, source, enabledRules) {
  if (!file.endsWith(".yml") && !file.endsWith(".yaml")) return [];
  const enabled = new Set(enabledRules);
  const lines = source.split("\n");
  const findings = [];

  if (enabled.has("ci-gocache-flag-drift")) {
    scanGoCacheFlagDrift(file, lines, findings);
  }
  if (enabled.has("ci-pr-cache-write-leak")) {
    scanPrCacheWriteLeak(file, lines, findings);
  }
  return findings;
}
