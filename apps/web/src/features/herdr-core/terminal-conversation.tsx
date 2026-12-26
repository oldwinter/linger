import {
  ArrowRight01Icon,
  CodeIcon,
  CommandLineIcon,
  File01Icon,
  SparklesIcon,
} from "@hugeicons/core-free-icons";
import { memo, useMemo } from "react";

import { Icon } from "@/components/ui/icon";
import { resolveLayoutPolicyFromContext } from "@/features/rooms/interface-mode/layout-policy";
import { useInterfaceMode } from "@/features/rooms/interface-mode/workspace-context";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { OptimisticSentBubble } from "./alma-ux-lingerx/conversation-stability";
import { herdrCoreUxMessages as ux } from "./alma-ux-lingerx/herdr-core-ux.messages";
import {
  computeTurnSummaries,
  TurnChangesSummaryFooter,
} from "./alma-ux-lingerx/turn-changes-summary";
import { herdrCoreMessages as m } from "./herdr-core.messages";
import type { HerdrCoreConversation } from "./types";

type HerdrCoreConversationEntry = HerdrCoreConversation["entries"][number];

const agentNames: Readonly<Record<string, string>> = {
  claude: "Claude Code",
  codex: "Codex",
  pi: "Pi",
};

function isConversationEntry(
  entry: unknown,
): entry is HerdrCoreConversationEntry {
  return Boolean(entry) && typeof entry === "object" && !Array.isArray(entry);
}

function formatAgentName(agent: unknown, fallback: string): string {
  if (typeof agent !== "string") return fallback;
  const trimmed = agent.trim();
  if (!trimmed) return fallback;
  const known = agentNames[trimmed.toLowerCase()];
  if (known) return known;
  return trimmed
    .split(/[-_\s]+/u)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function toolLabel(name?: unknown) {
  switch (typeof name === "string" ? name.toLowerCase() : "") {
    case "bash":
    case "exec_command":
      return m.conversationToolRun;
    case "write_stdin":
      return m.conversationToolInput;
    case "read":
    case "read_file":
      return m.conversationToolRead;
    case "edit":
    case "multiedit":
      return m.conversationToolEdit;
    case "write":
    case "write_file":
      return m.conversationToolWrite;
    case "apply_patch":
      return m.conversationToolPatch;
  }
}

export interface TerminalConversationProps {
  readonly conversation: HerdrCoreConversation;
  readonly optimisticBubbles?: readonly OptimisticSentBubble[];
  readonly fallbackTimestampMs?: number | null;
}

function TerminalConversation({
  conversation,
  optimisticBubbles,
  fallbackTimestampMs,
}: TerminalConversationProps) {
  const t = useT();
  const showTurnCodeDiffDrawer =
    resolveLayoutPolicyFromContext(useInterfaceMode()).showTurnCodeDiffDrawer;
  const entries = useMemo(
    () =>
      Array.isArray(conversation?.entries)
        ? conversation.entries.filter(isConversationEntry)
        : [],
    [conversation?.entries],
  );
  const turnSummaries = useMemo(
    () =>
      showTurnCodeDiffDrawer
        ? computeTurnSummaries(entries, fallbackTimestampMs)
        : new Map(),
    [entries, fallbackTimestampMs, showTurnCodeDiffDrawer],
  );
  const assistantLabel = formatAgentName(
    conversation?.agent,
    t(m.conversationAssistant),
  );
  return (
    <ol
      aria-label={t(m.conversationTitle)}
      className="mx-auto flex w-full max-w-3xl flex-col gap-3 text-sm leading-relaxed [overflow-wrap:anywhere]"
    >
      {entries.map((entry, index) => {
        const key =
          typeof entry.id === "string" && entry.id.length > 0
            ? entry.id
            : `entry-${index}`;
        const turnSummary = showTurnCodeDiffDrawer
          ? turnSummaries.get(index)
          : undefined;
        const turnFooter = turnSummary ? (
          <TurnChangesSummaryFooter summary={turnSummary} />
        ) : null;
        const notice = entry.truncated ? (
          <span className="block text-xs text-muted-foreground">
            {t(m.conversationTruncated)}
          </span>
        ) : null;
        switch (entry.kind) {
          case "tool": {
            const label = toolLabel(entry.name);
            const safeName = typeof entry.name === "string" ? entry.name : "";
            const safeText = typeof entry.text === "string" ? entry.text : "";
            const safeResult =
              typeof entry.result === "string" ? entry.result : "";
            return (
              <li key={key}>
                <details className="group rounded-xl border border-border bg-card">
                  <summary className="flex min-h-10 cursor-pointer list-none items-center gap-2 rounded-xl px-3 py-2 text-xs hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
                    <Icon
                      className="shrink-0 text-muted-foreground"
                      icon={CommandLineIcon}
                      size={15}
                    />
                    <span className="font-medium">
                      {label ? t(label) : safeName}
                    </span>
                    <span className="min-w-0 flex-1 truncate font-mono text-muted-foreground">
                      {safeText}
                    </span>
                    <Icon
                      className="shrink-0 text-muted-foreground transition-transform group-open:rotate-90"
                      icon={ArrowRight01Icon}
                      size={14}
                    />
                  </summary>
                  <div className="max-h-64 overflow-auto border-t border-border px-3 py-2 font-mono text-xs">
                    {notice}
                    {safeText ? (
                      <pre className="whitespace-pre-wrap">{safeText}</pre>
                    ) : null}
                    <pre className="whitespace-pre-wrap text-muted-foreground">
                      {safeResult || t(m.conversationNoResult)}
                    </pre>
                  </div>
                </details>
                {turnFooter}
              </li>
            );
          }
          case "code":
          case "diff":
            return (
              <li key={key}>
                {notice}
                <CodeCard
                  diff={entry.kind === "diff"}
                  name={entry.name}
                  text={entry.text}
                />
                {turnFooter}
              </li>
            );
          case "assistant":
          case "user":
            return (
              <li
                className={cn(
                  "flex flex-col gap-1.5",
                  entry.kind === "user" &&
                    "max-w-[92%] self-end rounded-2xl rounded-br-sm bg-muted px-3.5 py-2.5",
                )}
                key={key}
              >
                <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                  {entry.kind === "user" ? (
                    t(m.conversationYou)
                  ) : (
                    <>
                      <Icon icon={SparklesIcon} size={14} />
                      {assistantLabel}
                    </>
                  )}
                </span>
                {notice}
                <MessageBody
                  text={entry.text}
                  truncated={Boolean(entry.truncated)}
                />
                {turnFooter}
              </li>
            );
          default: {
            const unknownEntry = entry as {
              readonly kind?: unknown;
              readonly name?: unknown;
              readonly text?: unknown;
              readonly result?: unknown;
            };
            const safeKind =
              typeof unknownEntry.kind === "string" &&
              unknownEntry.kind.trim().length > 0
                ? unknownEntry.kind.trim()
                : "";
            const safeName =
              typeof unknownEntry.name === "string" &&
              unknownEntry.name.trim().length > 0
                ? unknownEntry.name.trim()
                : "";
            const heading = safeName || safeKind || t(m.conversationTitle);
            const safeText =
              typeof unknownEntry.text === "string" ? unknownEntry.text : "";
            const safeResult =
              typeof unknownEntry.result === "string"
                ? unknownEntry.result
                : "";
            return (
              <li
                className="flex flex-col gap-1 rounded-xl border border-border bg-muted/40 px-3 py-2 text-xs"
                key={key}
              >
                <span className="font-medium text-muted-foreground">
                  {heading}
                </span>
                {notice}
                {safeText ? (
                  <p className="whitespace-pre-wrap text-foreground">
                    {safeText}
                  </p>
                ) : null}
                {safeResult ? (
                  <pre className="max-h-64 overflow-auto whitespace-pre-wrap font-mono text-muted-foreground">
                    {safeResult}
                  </pre>
                ) : null}
                {turnFooter}
              </li>
            );
          }
        }
      })}
      {optimisticBubbles?.map((bubble) => (
        <li
          className="flex max-w-[92%] flex-col gap-1 self-end rounded-2xl rounded-br-sm border border-border/70 bg-muted/80 px-3.5 py-2.5 opacity-90"
          data-testid="herdr-optimistic-bubble"
          key={bubble.id}
        >
          <span className="flex items-center justify-between gap-2 text-xs font-medium text-muted-foreground">
            <span>{t(m.conversationYou)}</span>
            <span className="rounded bg-card px-1.5 py-0.5 text-[10px]">
              {t(ux.optimisticSentBadge)}
            </span>
          </span>
          <p className="whitespace-pre-wrap">{bubble.text}</p>
        </li>
      ))}
    </ol>
  );
}

const MemoizedTerminalConversation = memo(TerminalConversation);
export { MemoizedTerminalConversation as TerminalConversation };

type MessageSegment =
  | { readonly kind: "text"; readonly text: string; readonly key: number }
  | {
      readonly kind: "code";
      readonly name: string;
      readonly text: string;
      readonly key: number;
    };

const FENCE_LINE_RE = /^```([^\r\n`]*)$/u;

function parseFencedSegments(
  lines: readonly string[],
  startsInsideFence: boolean,
): {
  readonly segments: MessageSegment[];
  readonly defects: number;
} {
  const segments: MessageSegment[] = [];
  let inCode = startsInsideFence;
  let codeLanguage = "";
  let codeStartLine = 0;
  let openingFenceLine: string | null = null;
  let buffer: string[] = [];
  let textStartLine = 0;
  let defects = 0;

  const flushText = () => {
    const joined = buffer.join("\n").trim();
    if (joined) {
      segments.push({ kind: "text", text: joined, key: textStartLine });
    }
    buffer = [];
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const match = FENCE_LINE_RE.exec(line);
    if (!match) {
      if (!inCode && buffer.length === 0) {
        textStartLine = i;
      }
      buffer.push(line);
      continue;
    }

    const info = match[1]?.trim() ?? "";
    if (!inCode) {
      flushText();
      inCode = true;
      codeLanguage = info;
      codeStartLine = i;
      openingFenceLine = line;
      buffer = [];
    } else if (info.length === 0) {
      const codeText = buffer.join("\n").trimEnd();
      if (codeText || openingFenceLine !== null) {
        segments.push({
          kind: "code",
          name: codeLanguage,
          text: codeText,
          key: codeStartLine,
        });
      }
      inCode = false;
      codeLanguage = "";
      openingFenceLine = null;
      buffer = [];
    } else {
      // A language-tagged opening fence encountered inside an open block means
      // our open/close parity likely drifted (e.g. truncated leading fence).
      defects += 1;
      buffer.push(line);
    }
  }

  if (inCode) {
    defects += 1;
    const rawLines =
      openingFenceLine !== null ? [openingFenceLine, ...buffer] : buffer;
    const joined = rawLines.join("\n").trim();
    if (joined) {
      segments.push({ kind: "text", text: joined, key: codeStartLine });
    }
  } else {
    flushText();
  }

  return { segments, defects };
}

// Interpret fenced code only. Terminal text never creates links, HTML or embeds.
function MessageBody({
  text,
  truncated = false,
}: {
  text: unknown;
  truncated?: boolean;
}) {
  const safeText = typeof text === "string" ? text : "";
  if (!safeText) return null;

  const lines = safeText.split(/\r?\n/u);
  const normal = parseFencedSegments(lines, false);
  let chosen = normal.segments;

  if (truncated) {
    const firstFence = lines.find((line) => FENCE_LINE_RE.test(line));
    const firstFenceInfo = firstFence
      ? (FENCE_LINE_RE.exec(firstFence)?.[1]?.trim() ?? "")
      : null;
    // Truncated entries preserve only the tail, so a leading bare closing fence
    // can belong to an opening fence that was cut off above the window.
    if (firstFenceInfo === "") {
      const resumed = parseFencedSegments(lines, true);
      if (resumed.defects < normal.defects) {
        chosen = resumed.segments;
      }
    }
  }

  return chosen.map((segment) =>
    segment.kind === "code" ? (
      <CodeCard
        key={segment.key}
        diff={segment.name === "diff" || segment.name === "patch"}
        text={segment.text}
        name={segment.name}
      />
    ) : (
      <p className="whitespace-pre-wrap" key={segment.key}>
        {segment.text}
      </p>
    ),
  );
}

function CodeCard({
  diff,
  name,
  text,
}: {
  diff: boolean;
  name?: unknown;
  text: unknown;
}) {
  const t = useT();
  const safeText = typeof text === "string" ? text : "";
  const safeName =
    typeof name === "string" && name.trim().length > 0 ? name : "";
  return (
    <figure className="min-w-0 overflow-hidden rounded-xl border border-border bg-card">
      <figcaption className="flex items-center gap-1.5 border-b border-border bg-muted/40 px-3 py-1.5 text-xs font-medium text-muted-foreground">
        <Icon
          className="shrink-0"
          icon={diff ? File01Icon : CodeIcon}
          size={14}
        />
        {safeName || t(diff ? m.conversationDiff : m.conversationCode)}
      </figcaption>
      <pre className="max-h-72 overflow-auto whitespace-pre-wrap py-2 font-mono text-xs leading-relaxed">
        <code>
          {diff ? (
            safeText.split("\n").map((line, index) => (
              <span
                key={index}
                className={cn(
                  "block min-h-4 px-3",
                  line.startsWith("+") &&
                    !line.startsWith("+++") &&
                    "bg-[var(--app-status-success-surface)] text-[var(--app-status-success-text)]",
                  line.startsWith("-") &&
                    !line.startsWith("---") &&
                    "bg-[var(--app-status-danger-surface)] text-[var(--app-status-danger-text)]",
                )}
              >
                {line}
              </span>
            ))
          ) : (
            <span className="block px-3">{safeText}</span>
          )}
        </code>
      </pre>
    </figure>
  );
}
