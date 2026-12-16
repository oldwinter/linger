import { echo, invalidFlag } from "./input-issues.js";

export type EventRuleSource =
  | "github"
  | "linear"
  | "webhook"
  | "slack"
  | "gmail"
  | "outlook"
  | "feishu_mail"
  | "calendar";

export interface EventRule {
  readonly source: EventRuleSource;
  readonly event: string;
  readonly in?: readonly string[];
  readonly subject?: string;
  readonly contains?: string;
  readonly from?: readonly string[];
  readonly except?: readonly string[];
  readonly label?: string;
  readonly project?: string;
  readonly on?: "mine";
  readonly webhook_id?: string;
}

export const MAX_EVENT_RULES_PER_ROUTINE = 8;
export const MAX_EVENT_RULE_CONTAINS_CHARS = 512;
const MAX_EVENT_RULE_LIST_ITEMS = 16;

const ALLOWED_EVENTS_BY_SOURCE: Readonly<
  Record<EventRuleSource, ReadonlySet<string>>
> = {
  github: new Set([
    "ci_finished",
    "ci_passed",
    "ci_failed",
    "pr_conflicted",
    "pr_merged",
    "pr_closed",
    "review",
    "review_comment",
    "comment",
    "pr_pushed",
    "issue_opened",
    "issue_closed",
    "pr_opened",
    "pr_ready",
    "labeled",
    "mentioned",
    "review_requested",
    "assigned",
    "deploy_finished",
    "security_alert",
    "workflow_finished",
  ]),
  linear: new Set([
    "assigned",
    "mentioned",
    "issue_created",
    "issue_moved",
    "issue_updated",
    "issue_removed",
    "comment_created",
    "comment_updated",
    "comment_removed",
  ]),
  webhook: new Set(["call"]),
  slack: new Set(["mention", "message", "reaction"]),
  gmail: new Set(["new_mail"]),
  outlook: new Set(["new_mail"]),
  feishu_mail: new Set(["new_mail"]),
  calendar: new Set(["created", "updated", "cancelled"]),
};

const LINEAR_EVENT_ALIASES: Readonly<Record<string, string>> = {
  "issue.create": "issue_created",
  "issue.update": "issue_updated",
  "issue.remove": "issue_removed",
  "comment.create": "comment_created",
  "comment.update": "comment_updated",
  "comment.remove": "comment_removed",
};

const IN_SUPPORTED_SOURCES = new Set<EventRuleSource>([
  "github",
  "linear",
  "slack",
]);

function isEventRuleSource(value: string): value is EventRuleSource {
  return Object.hasOwn(ALLOWED_EVENTS_BY_SOURCE, value);
}

function hasControlOrSpace(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0)!;
    if (code < 32 || code === 127 || /\s/u.test(ch)) return true;
  }
  return false;
}

function hasControl(value: string): boolean {
  for (const ch of value) {
    const code = ch.codePointAt(0)!;
    if (code < 32 || code === 127) return true;
  }
  return false;
}

function tokenizeEventRuleDsl(raw: string): string[] {
  if (raw.includes("\0")) {
    throw invalidFlag("--on", "invalid_format", "must not contain NUL bytes.");
  }
  const tokens: string[] = [];
  let cur = "";
  let inToken = false;
  let quote: '"' | "'" | null = null;
  const chars = Array.from(raw);
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i]!;
    if (quote !== null) {
      if (ch === "\\" && i + 1 < chars.length) {
        const next = chars[i + 1]!;
        if (next === quote || next === "\\") {
          cur += next;
          i += 1;
          continue;
        }
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (inToken) {
        tokens.push(cur);
        cur = "";
        inToken = false;
      }
      continue;
    }
    cur += ch;
    inToken = true;
  }
  if (quote !== null) {
    throw invalidFlag(
      "--on",
      "invalid_format",
      `unclosed ${quote} quote in ${echo(raw)}.`,
    );
  }
  if (inToken) {
    tokens.push(cur);
  }
  return tokens;
}

function splitCsv(value: string, key: string): string[] {
  const parts = value.split(",");
  const out: string[] = [];
  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) {
      throw invalidFlag(
        "--on",
        "invalid_format",
        `filter "${key}" contains an empty list entry.`,
      );
    }
    out.push(trimmed);
  }
  return out;
}

function normalizeGitHubSubject(raw: string): string {
  const runUrl =
    /^(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/actions\/runs\/(\d+)(?:[/?#].*)?$/iu.exec(
      raw,
    );
  if (runUrl) {
    return `${runUrl[1]!.toLowerCase()}/${runUrl[2]!.toLowerCase()}#run:${runUrl[3]!}`;
  }
  const prUrl =
    /^(?:https?:\/\/)?(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/(?:pull|issues)\/(\d+)(?:[/?#].*)?$/iu.exec(
      raw,
    );
  if (prUrl) {
    return `${prUrl[1]!.toLowerCase()}/${prUrl[2]!.toLowerCase()}#${prUrl[3]!}`;
  }
  return raw.toLowerCase();
}

function normalizeScopeList(
  source: EventRuleSource,
  raw: readonly string[],
): string[] {
  if (raw.length > MAX_EVENT_RULE_LIST_ITEMS) {
    throw invalidFlag(
      "--on",
      "out_of_range",
      `filter "in" supports at most ${MAX_EVENT_RULE_LIST_ITEMS} entries.`,
    );
  }
  const out: string[] = [];
  for (const entry of raw) {
    let normalized = entry.trim();
    if (source === "slack") {
      normalized = normalized.replace(/^#+/u, "");
    }
    normalized = normalized.trim().toLowerCase();
    if (
      !normalized ||
      Array.from(normalized).length > 200 ||
      hasControlOrSpace(normalized)
    ) {
      throw invalidFlag(
        "--on",
        "invalid_value",
        `invalid "in" scope ${echo(entry)}.`,
      );
    }
    if (source === "github") {
      const parts = normalized.split("/");
      if (parts.length !== 2 || !parts[0] || !parts[1]) {
        throw invalidFlag(
          "--on",
          "invalid_value",
          `github "in" scope must be owner/repo; got ${echo(entry)}.`,
        );
      }
    }
    if (!out.includes(normalized)) {
      out.push(normalized);
    }
  }
  return out;
}

function normalizeActorList(
  raw: readonly string[],
  field: "from" | "except",
): string[] {
  if (raw.length > MAX_EVENT_RULE_LIST_ITEMS) {
    throw invalidFlag(
      "--on",
      "out_of_range",
      `filter "${field}" supports at most ${MAX_EVENT_RULE_LIST_ITEMS} entries.`,
    );
  }
  const out: string[] = [];
  for (const entry of raw) {
    const normalized = entry.trim().replace(/^@+/u, "").trim().toLowerCase();
    if (
      !normalized ||
      Array.from(normalized).length > 128 ||
      hasControlOrSpace(normalized)
    ) {
      throw invalidFlag(
        "--on",
        "invalid_value",
        `invalid "${field}" actor ${echo(entry)}.`,
      );
    }
    if (!out.includes(normalized)) {
      out.push(normalized);
    }
  }
  return out;
}

/**
 * Reports whether `raw` begins with `<source>.<event>` rule syntax (used to
 * distinguish `--on <rule>` from a bare deprecated `--on` toggle written before
 * a sole positional routine ID such as `automation update --on routine_1`).
 */
export function looksLikeEventRuleDsl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  const head = trimmed.split(/\s+/u, 1)[0] ?? "";
  const dotIdx = head.indexOf(".");
  return !head.includes("=") && dotIdx > 0 && dotIdx < head.length - 1;
}

/**
 * Parses one quote-aware `--on` rule string into a canonical `EventRule`:
 * `<source>.<event> [in=...] [subject=...] [contains=...] [from=...] [except=...] [label=...] [project=...] [webhook_id=...]`.
 */
export function parseEventRuleDsl(raw: string): EventRule {
  const tokens = tokenizeEventRuleDsl(raw);
  if (tokens.length === 0) {
    throw invalidFlag("--on", "invalid_format", "must not be empty.");
  }
  const head = tokens[0]!;
  const dotIdx = head.indexOf(".");
  if (head.includes("=") || dotIdx <= 0 || dotIdx === head.length - 1) {
    throw invalidFlag(
      "--on",
      "invalid_format",
      `rule must start with <source>.<event>; got ${echo(head)}.`,
    );
  }
  const rawSource = head.slice(0, dotIdx).trim().toLowerCase();
  const rawEvent = head
    .slice(dotIdx + 1)
    .trim()
    .toLowerCase();
  if (!isEventRuleSource(rawSource)) {
    throw invalidFlag(
      "--on",
      "invalid_value",
      `unsupported event source ${echo(rawSource)}; supported sources: ${Object.keys(ALLOWED_EVENTS_BY_SOURCE).join(", ")}.`,
    );
  }
  const event =
    rawSource === "linear"
      ? (LINEAR_EVENT_ALIASES[rawEvent] ?? rawEvent)
      : rawEvent;
  if (!ALLOWED_EVENTS_BY_SOURCE[rawSource].has(event)) {
    throw invalidFlag(
      "--on",
      "invalid_value",
      `unsupported event ${echo(rawEvent)} for source ${rawSource}; supported events: ${Array.from(ALLOWED_EVENTS_BY_SOURCE[rawSource]).join(", ")}.`,
    );
  }

  const seenKeys = new Set<string>();
  let inList: string[] | undefined;
  let subject: string | undefined;
  let contains: string | undefined;
  let fromList: string[] | undefined;
  let exceptList: string[] | undefined;
  let label: string | undefined;
  let project: string | undefined;
  let on: "mine" | undefined;
  let webhookId: string | undefined;

  for (const token of tokens.slice(1)) {
    const eqIdx = token.indexOf("=");
    if (eqIdx <= 0) {
      throw invalidFlag(
        "--on",
        "invalid_format",
        `expected key=value filter token; got ${echo(token)}.`,
      );
    }
    const key = token.slice(0, eqIdx).trim().toLowerCase();
    const val = token.slice(eqIdx + 1);
    if (seenKeys.has(key)) {
      throw invalidFlag(
        "--on",
        "invalid_format",
        `duplicate filter key "${key}".`,
      );
    }
    seenKeys.add(key);
    if (!val.trim()) {
      throw invalidFlag(
        "--on",
        "invalid_value",
        `empty value for filter "${key}".`,
      );
    }
    switch (key) {
      case "in": {
        if (!IN_SUPPORTED_SOURCES.has(rawSource)) {
          throw invalidFlag(
            "--on",
            "invalid_value",
            `filter "in" is not supported for source ${rawSource}.`,
          );
        }
        inList = normalizeScopeList(rawSource, splitCsv(val, "in"));
        break;
      }
      case "subject": {
        const trimmed = val.trim();
        if (Array.from(trimmed).length > 512 || hasControlOrSpace(trimmed)) {
          throw invalidFlag(
            "--on",
            "invalid_value",
            `invalid "subject" filter ${echo(val)}.`,
          );
        }
        subject =
          rawSource === "github"
            ? normalizeGitHubSubject(trimmed)
            : rawSource === "linear"
              ? trimmed.toLowerCase()
              : trimmed;
        break;
      }
      case "contains": {
        const trimmed = val.trim();
        if (
          /[\r\n\0]/u.test(trimmed) ||
          Array.from(trimmed).length > MAX_EVENT_RULE_CONTAINS_CHARS
        ) {
          throw invalidFlag(
            "--on",
            "invalid_value",
            `filter "contains" must be single-line text up to ${MAX_EVENT_RULE_CONTAINS_CHARS} characters.`,
          );
        }
        contains = trimmed;
        break;
      }
      case "from": {
        if (rawSource === "webhook") {
          throw invalidFlag(
            "--on",
            "invalid_value",
            `filter "from" is not supported for source webhook.`,
          );
        }
        fromList = normalizeActorList(splitCsv(val, "from"), "from");
        if (
          fromList.includes("me") &&
          !(rawSource === "github" && event === "pr_opened")
        ) {
          throw invalidFlag(
            "--on",
            "invalid_value",
            `filter "from=me" is only supported on github.pr_opened.`,
          );
        }
        break;
      }
      case "except": {
        if (rawSource === "webhook") {
          throw invalidFlag(
            "--on",
            "invalid_value",
            `filter "except" is not supported for source webhook.`,
          );
        }
        exceptList = normalizeActorList(splitCsv(val, "except"), "except");
        break;
      }
      case "label": {
        if (
          !(rawSource === "github" && event === "labeled") &&
          rawSource !== "linear"
        ) {
          throw invalidFlag(
            "--on",
            "invalid_value",
            `filter "label" is only supported on github.labeled and linear.* rules.`,
          );
        }
        const trimmed = val.trim();
        if (hasControl(trimmed) || Array.from(trimmed).length > 128) {
          throw invalidFlag(
            "--on",
            "invalid_value",
            `invalid "label" value ${echo(val)}.`,
          );
        }
        label = trimmed;
        break;
      }
      case "project": {
        if (rawSource !== "linear") {
          throw invalidFlag(
            "--on",
            "invalid_value",
            `filter "project" is only supported for source linear.`,
          );
        }
        const trimmed = val.trim();
        if (hasControl(trimmed) || Array.from(trimmed).length > 200) {
          throw invalidFlag(
            "--on",
            "invalid_value",
            `invalid "project" value ${echo(val)}.`,
          );
        }
        project = trimmed;
        break;
      }
      case "on": {
        if (!(rawSource === "slack" && event === "reaction")) {
          throw invalidFlag(
            "--on",
            "invalid_value",
            `filter "on" is only supported on slack.reaction.`,
          );
        }
        const normalized = val.trim().toLowerCase();
        if (normalized !== "mine") {
          throw invalidFlag(
            "--on",
            "invalid_value",
            `filter "on" only supports "mine"; got ${echo(val)}.`,
          );
        }
        on = "mine";
        break;
      }
      case "webhook_id": {
        if (rawSource !== "webhook") {
          throw invalidFlag(
            "--on",
            "invalid_value",
            `filter "webhook_id" is only supported for source webhook.`,
          );
        }
        const trimmed = val.trim();
        if (Array.from(trimmed).length > 128 || hasControlOrSpace(trimmed)) {
          throw invalidFlag(
            "--on",
            "invalid_value",
            `invalid "webhook_id" value ${echo(val)}.`,
          );
        }
        webhookId = trimmed;
        break;
      }
      default:
        throw invalidFlag(
          "--on",
          "invalid_value",
          `unsupported filter key ${echo(key)}.`,
        );
    }
  }

  return {
    source: rawSource,
    event,
    ...(inList ? { in: inList } : {}),
    ...(subject !== undefined ? { subject } : {}),
    ...(contains !== undefined ? { contains } : {}),
    ...(fromList ? { from: fromList } : {}),
    ...(exceptList ? { except: exceptList } : {}),
    ...(label !== undefined ? { label } : {}),
    ...(project !== undefined ? { project } : {}),
    ...(on !== undefined ? { on } : {}),
    ...(webhookId !== undefined ? { webhook_id: webhookId } : {}),
  };
}

export function parseEventRulesDsl(rawRules: readonly string[]): EventRule[] {
  if (rawRules.length < 1 || rawRules.length > MAX_EVENT_RULES_PER_ROUTINE) {
    throw invalidFlag(
      "--on",
      "out_of_range",
      `specify between 1 and ${MAX_EVENT_RULES_PER_ROUTINE} --on rules; got ${rawRules.length}.`,
    );
  }
  return rawRules.map((raw) => parseEventRuleDsl(raw));
}

function quoteIfNeeded(value: string): string {
  if (!/[\s"']/u.test(value)) return value;
  return `"${value.replace(/\\/gu, "\\\\").replace(/"/gu, '\\"')}"`;
}

export function formatEventRuleDsl(rule: Record<string, unknown>): string {
  const parts: string[] = [`${String(rule.source)}.${String(rule.event)}`];
  if (Array.isArray(rule.in) && rule.in.length > 0) {
    parts.push(`in=${quoteIfNeeded(rule.in.map(String).join(","))}`);
  }
  if (typeof rule.subject === "string" && rule.subject) {
    parts.push(`subject=${quoteIfNeeded(rule.subject)}`);
  }
  if (typeof rule.contains === "string" && rule.contains) {
    parts.push(`contains=${quoteIfNeeded(rule.contains)}`);
  }
  if (Array.isArray(rule.from) && rule.from.length > 0) {
    parts.push(`from=${quoteIfNeeded(rule.from.map(String).join(","))}`);
  }
  if (Array.isArray(rule.except) && rule.except.length > 0) {
    parts.push(`except=${quoteIfNeeded(rule.except.map(String).join(","))}`);
  }
  if (typeof rule.label === "string" && rule.label) {
    parts.push(`label=${quoteIfNeeded(rule.label)}`);
  }
  if (typeof rule.project === "string" && rule.project) {
    parts.push(`project=${quoteIfNeeded(rule.project)}`);
  }
  if (typeof rule.on === "string" && rule.on) {
    parts.push(`on=${quoteIfNeeded(rule.on)}`);
  }
  if (typeof rule.webhook_id === "string" && rule.webhook_id) {
    parts.push(`webhook_id=${quoteIfNeeded(rule.webhook_id)}`);
  }
  return parts.join(" ");
}
