import {
  Alert01Icon,
  ArrowRight01Icon,
  Cancel01Icon,
  CheckmarkCircle02Icon,
  Clock01Icon,
  CodeIcon,
  CommandLineIcon,
  File01Icon,
  GitForkIcon,
  Image01Icon,
  InformationCircleIcon,
  SparklesIcon,
  Undo02Icon,
  UserGroupIcon,
} from "@hugeicons/core-free-icons";
import { memo, useEffect, useMemo, useRef, useState } from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";
import { cn } from "@/lib/cn";

import type { HerdrCoreClient } from "../api";
import { herdrCoreMessages as m } from "../herdr-core.messages";
import type {
  HerdrCoreConversationAgentV2,
  HerdrCoreConversationImageRef,
  HerdrCoreConversationItem,
} from "../types";
import type { OptimisticSentBubble } from "./conversation-stability";
import {
  isValidHerdrImageName,
  splitSettledAndLiveItems,
} from "./conversation-v2-state";
import { herdrCoreUxMessages as ux } from "./herdr-core-ux.messages";
import {
  computeTurnSummaries,
  TurnChangesSummaryFooter,
  type AssistantTurnSummary,
} from "./turn-changes-summary";

const V2_AGENT_NAMES: Readonly<Record<HerdrCoreConversationAgentV2, string>> = {
  claude: "Claude Code",
  codex: "Codex",
  pi: "Pi",
  omp: "OMP",
  agy: "Antigravity",
  opencode: "OpenCode",
  grok: "Grok",
};

export function formatV2AgentName(
  agent: string | undefined,
  fallback: string,
): string {
  if (typeof agent !== "string") return fallback;
  const key = agent.trim().toLowerCase() as HerdrCoreConversationAgentV2;
  if (key in V2_AGENT_NAMES) {
    return V2_AGENT_NAMES[key];
  }
  const trimmed = agent.trim();
  if (!trimmed) return fallback;
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

function formatSafeToolInput(
  input: Record<string, unknown> | undefined,
): string {
  if (!input || typeof input !== "object") return "";
  try {
    const keys = Object.keys(input);
    if (keys.length === 0) return "";
    return JSON.stringify(input, null, 2);
  } catch {
    return "";
  }
}

type MessageSegment =
  | { readonly kind: "text"; readonly text: string; readonly key: number }
  | {
      readonly kind: "code";
      readonly name: string;
      readonly text: string;
      readonly key: number;
    };

const FENCE_LINE_RE = /^```([^\r\n`]*)$/u;

function parseFencedSegments(text: string): MessageSegment[] {
  if (!text) return [];
  const lines = text.split(/\r?\n/u);
  const segments: MessageSegment[] = [];
  let inCode = false;
  let codeLanguage = "";
  let codeStartLine = 0;
  let openingFenceLine: string | null = null;
  let buffer: string[] = [];
  let textStartLine = 0;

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
      buffer.push(line);
    }
  }

  if (inCode) {
    const rawLines =
      openingFenceLine !== null ? [openingFenceLine, ...buffer] : buffer;
    const joined = rawLines.join("\n").trim();
    if (joined) {
      segments.push({ kind: "text", text: joined, key: codeStartLine });
    }
  } else {
    flushText();
  }

  return segments;
}

function SafeMessageBody({ text }: { readonly text: string }) {
  const t = useT();
  const segments = useMemo(() => parseFencedSegments(text), [text]);
  if (segments.length === 0) return null;
  return (
    <>
      {segments.map((segment) =>
        segment.kind === "code" ? (
          <figure
            className="min-w-0 overflow-hidden rounded-xl border border-border bg-card"
            key={segment.key}
          >
            <figcaption className="flex items-center gap-1.5 border-b border-border bg-muted/40 px-3 py-1.5 text-xs font-medium text-muted-foreground">
              <Icon
                className="shrink-0"
                icon={
                  segment.name === "diff" || segment.name === "patch"
                    ? File01Icon
                    : CodeIcon
                }
                size={14}
              />
              <span>
                {segment.name ||
                  t(
                    segment.name === "diff" || segment.name === "patch"
                      ? m.conversationDiff
                      : m.conversationCode,
                  )}
              </span>
            </figcaption>
            <pre className="max-h-72 overflow-auto whitespace-pre-wrap py-2 font-mono text-xs leading-relaxed">
              <code>
                <span className="block px-3">{segment.text}</span>
              </code>
            </pre>
          </figure>
        ) : (
          <p className="whitespace-pre-wrap" key={segment.key}>
            {segment.text}
          </p>
        ),
      )}
    </>
  );
}

export const SUBAGENT_TOOL_NAMES: ReadonlySet<string> = new Set([
  "invoke_subagent",
  "agent",
  "task",
  "subagent",
]);

export interface LightboxImageState {
  readonly name: string;
  readonly objectUrl: string;
  readonly triggerEl?: HTMLElement | null;
}

interface AuthenticatedTranscriptImageProps {
  readonly client: HerdrCoreClient;
  readonly image: HerdrCoreConversationImageRef;
  readonly onOpenLightbox: (payload: LightboxImageState) => void;
}

/**
 * Fetches a content-addressed transcript image over the authenticated client,
 * validates filename format strictly before requesting, converts the Blob to
 * an object URL, and strictly revokes the object URL on unmount or key change.
 */
export const AuthenticatedTranscriptImage = memo(
  function AuthenticatedTranscriptImage({
    client,
    image,
    onOpenLightbox,
  }: AuthenticatedTranscriptImageProps) {
    const t = useT();
    const [objectUrl, setObjectUrl] = useState<string | null>(null);
    const [failed, setFailed] = useState(false);

    useEffect(() => {
      let cancelled = false;
      let createdUrl: string | null = null;

      setObjectUrl(null);
      setFailed(false);

      if (
        !isValidHerdrImageName(image.name) ||
        typeof client.fetchConversationImage !== "function"
      ) {
        setFailed(true);
        return;
      }

      const controller = new AbortController();
      void client
        .fetchConversationImage(image.name, controller.signal)
        .then((blob) => {
          if (cancelled || controller.signal.aborted) return;
          const url = URL.createObjectURL(blob);
          createdUrl = url;
          setObjectUrl(url);
        })
        .catch((error: unknown) => {
          if (
            cancelled ||
            controller.signal.aborted ||
            (error instanceof Error && error.name === "AbortError")
          ) {
            return;
          }
          setFailed(true);
        });

      return () => {
        cancelled = true;
        controller.abort();
        if (createdUrl) {
          URL.revokeObjectURL(createdUrl);
          createdUrl = null;
        }
      };
    }, [client, client.computerId, client.transportMode, image.name]);

    if (failed) {
      return (
        <div
          className="inline-flex h-16 items-center gap-1.5 rounded-lg border border-border bg-muted/50 px-2.5 text-xs text-muted-foreground"
          data-testid="herdr-v2-image-fallback"
          role="img"
          aria-label={t(ux.convV2ImageLoadFailed)}
        >
          <Icon className="shrink-0" icon={Image01Icon} size={14} />
          <span>{t(ux.convV2ImageLoadFailed)}</span>
        </div>
      );
    }

    if (!objectUrl) {
      return (
        <div
          aria-busy="true"
          className="inline-flex h-16 w-24 items-center justify-center rounded-lg border border-border bg-muted/40 text-muted-foreground"
          data-testid="herdr-v2-image-loading"
        >
          <Icon icon={Image01Icon} size={16} />
        </div>
      );
    }

    return (
      <button
        aria-label={t(ux.convV2ImageOpenPreview)}
        className="group inline-flex overflow-hidden rounded-lg border border-border bg-card transition-colors hover:border-foreground/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-testid="herdr-v2-image-thumb"
        onClick={(event) =>
          onOpenLightbox({
            name: image.name,
            objectUrl,
            triggerEl: event.currentTarget,
          })
        }
        type="button"
      >
        <img
          alt={t(ux.convV2ImageLightboxTitle)}
          className="h-24 w-auto max-w-full object-cover"
          onError={() => setFailed(true)}
          src={objectUrl}
        />
      </button>
    );
  },
);

export interface ConversationImageLightboxProps {
  readonly image: LightboxImageState | null;
  readonly onClose: () => void;
}

/**
 * Lightweight authenticated image preview lightbox.
 * Pressing Escape closes ONLY this lightbox and never dismisses outer dialogs.
 */
export function ConversationImageLightbox({
  image,
  onClose,
}: ConversationImageLightboxProps) {
  const t = useT();
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const returnFocusElRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (!image) {
      const target = returnFocusElRef.current;
      returnFocusElRef.current = null;
      if (target && target.isConnected) {
        target.focus();
      }
      return;
    }

    returnFocusElRef.current =
      image.triggerEl ??
      (document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null);
    closeButtonRef.current?.focus();

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      onClose();
    };
    window.addEventListener("keydown", handleKeyDown, true);
    return () => window.removeEventListener("keydown", handleKeyDown, true);
  }, [image, onClose]);

  if (!image) return null;

  return (
    <div
      aria-label={t(ux.convV2ImageLightboxTitle)}
      aria-modal="true"
      className="fixed inset-0 z-[60] flex items-center justify-center bg-[var(--app-overlay)] p-4 backdrop-blur-sm"
      data-testid="herdr-image-lightbox"
      role="dialog"
    >
      <button
        aria-label={t(ux.convV2ImageLightboxClose)}
        className="fixed inset-0"
        data-voice-close=""
        onClick={onClose}
        tabIndex={-1}
        type="button"
      />
      <div className="relative z-10 flex max-h-[85vh] max-w-4xl flex-col overflow-hidden rounded-2xl border border-border bg-card shadow-lg">
        <div className="flex items-center justify-between gap-2 border-b border-border px-3 py-2">
          <span className="text-xs font-medium text-foreground">
            {t(ux.convV2ImageLightboxTitle)}
          </span>
          <button
            aria-label={t(ux.convV2ImageLightboxClose)}
            className="inline-flex size-7 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="herdr-image-lightbox-close"
            data-voice-close=""
            onClick={onClose}
            ref={closeButtonRef}
            type="button"
          >
            <Icon icon={Cancel01Icon} size={14} />
          </button>
        </div>
        <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto bg-background p-3">
          <img
            alt={t(ux.convV2ImageLightboxTitle)}
            className="max-h-[75vh] max-w-full rounded-lg object-contain"
            src={image.objectUrl}
          />
        </div>
      </div>
    </div>
  );
}

interface ThinkingItemRowProps {
  readonly item: HerdrCoreConversationItem;
}

const ThinkingItemRow = memo(function ThinkingItemRow({
  item,
}: ThinkingItemRowProps) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const previewLine = useMemo(() => {
    const first = item.text
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .find(Boolean);
    return first ?? "";
  }, [item.text]);

  return (
    <div
      className="rounded-xl border border-border/70 bg-muted/30"
      data-testid="herdr-v2-thinking-item"
    >
      <button
        aria-expanded={expanded}
        aria-label={
          expanded
            ? t(ux.convV2ThinkingExpandedHint)
            : t(ux.convV2ThinkingCollapsedHint)
        }
        className="flex min-h-9 w-full items-center gap-2 rounded-xl px-3 py-1.5 text-left text-xs text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-testid="herdr-v2-thinking-toggle"
        onClick={() => setExpanded((prev) => !prev)}
        type="button"
      >
        <Icon
          className={cn(
            "shrink-0 transition-transform",
            expanded && "rotate-90",
          )}
          icon={ArrowRight01Icon}
          size={12}
        />
        <span className="shrink-0 font-medium">
          {t(ux.convV2ThinkingLabel)}
        </span>
        {!expanded && previewLine ? (
          <span className="min-w-0 flex-1 truncate opacity-80">
            {previewLine}
          </span>
        ) : null}
      </button>
      {expanded ? (
        <div
          className="max-h-64 overflow-auto border-t border-border/70 px-3 py-2 text-xs leading-relaxed text-muted-foreground"
          data-testid="herdr-v2-thinking-body"
        >
          <p className="whitespace-pre-wrap">{item.text}</p>
        </div>
      ) : null}
    </div>
  );
});

interface ToolItemCardProps {
  readonly item: HerdrCoreConversationItem;
  readonly simple: boolean;
  readonly pendingSubagentIds?: ReadonlySet<string>;
  readonly onInspectSubagent?: (toolId: string, role?: string) => void;
}

const ToolItemCard = memo(function ToolItemCard({
  item,
  simple,
  pendingSubagentIds,
  onInspectSubagent,
}: ToolItemCardProps) {
  const t = useT();
  const [expanded, setExpanded] = useState(false);
  const tool = item.tool;
  const toolName = tool?.name || t(ux.convV2ToolDefaultName);
  const summary = tool?.summary || item.text;
  const isError = Boolean(tool?.is_error);
  const isDone = tool ? tool.done : true;
  const formattedInput = useMemo(
    () => (expanded ? formatSafeToolInput(tool?.input) : ""),
    [expanded, tool?.input],
  );
  const resultText = typeof tool?.result === "string" ? tool.result : "";
  const toolId = typeof tool?.id === "string" ? tool.id.trim() : "";
  const lowerToolName =
    typeof tool?.name === "string" ? tool.name.trim().toLowerCase() : "";
  // Backend indexes subagent transcripts strictly by `tool.id` (never
  // `tool.subagent_id`, which on Antigravity is the child conversation UUID).
  // Ordinary background tools (e.g. background Bash) are not subagents.
  const isSubagentTool = Boolean(
    toolId &&
    (Boolean(tool?.subagent_id) ||
      SUBAGENT_TOOL_NAMES.has(lowerToolName) ||
      pendingSubagentIds?.has(toolId)),
  );

  const statusToneClass = isError
    ? "border-[var(--app-status-danger-border)] bg-[var(--app-status-danger-surface)] text-[var(--app-status-danger-text)]"
    : isDone
      ? "border-[var(--app-status-success-border)] bg-[var(--app-status-success-surface)] text-[var(--app-status-success-text)]"
      : "border-[var(--app-status-warning-border)] bg-[var(--app-status-warning-surface)] text-[var(--app-status-warning-text)]";

  const statusLabel = isError
    ? t(ux.convV2ToolStatusFailed)
    : isDone
      ? t(ux.convV2ToolStatusDone)
      : t(ux.convV2ToolStatusRunning);

  return (
    <div
      className="rounded-xl border border-border bg-card"
      data-testid="herdr-v2-tool-item"
    >
      <div className="flex min-h-10 items-center gap-2 px-3 py-2">
        <button
          aria-expanded={expanded}
          className="flex min-w-0 flex-1 items-center gap-2 text-left text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          data-testid="herdr-v2-tool-toggle"
          onClick={() => setExpanded((prev) => !prev)}
          type="button"
        >
          <Icon
            className="shrink-0 text-muted-foreground"
            icon={CommandLineIcon}
            size={14}
          />
          <span className="shrink-0 font-medium text-foreground">
            {toolName}
          </span>
          {summary ? (
            <span className="min-w-0 flex-1 truncate font-mono text-muted-foreground">
              {summary}
            </span>
          ) : null}
          <span
            className={cn(
              "inline-flex shrink-0 items-center gap-1 rounded-full border px-1.5 py-0.5 text-[10px] font-medium",
              statusToneClass,
            )}
            data-testid="herdr-v2-tool-status"
          >
            <Icon
              className="shrink-0"
              icon={
                isError
                  ? Alert01Icon
                  : isDone
                    ? CheckmarkCircle02Icon
                    : Clock01Icon
              }
              size={10}
            />
            <span>{statusLabel}</span>
          </span>
          <Icon
            className={cn(
              "shrink-0 text-muted-foreground transition-transform",
              expanded && "rotate-90",
            )}
            icon={ArrowRight01Icon}
            size={13}
          />
        </button>

        {isSubagentTool && onInspectSubagent ? (
          <button
            className="shrink-0 rounded-md border border-border bg-muted/50 px-2 py-0.5 text-[11px] font-medium text-foreground transition-colors hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            data-testid="herdr-v2-tool-inspect-subagent"
            onClick={() => onInspectSubagent(toolId, tool?.summary)}
            type="button"
          >
            {t(
              simple
                ? ux.convV2SubagentInspectSimple
                : ux.convV2SubagentInspectExpert,
            )}
          </button>
        ) : null}
      </div>

      {expanded ? (
        <div
          className="flex max-h-64 flex-col gap-2 overflow-auto border-t border-border px-3 py-2 font-mono text-xs"
          data-testid="herdr-v2-tool-details"
        >
          {formattedInput ? (
            <div className="flex flex-col gap-1">
              <span className="font-sans text-[10px] font-medium text-muted-foreground">
                {t(ux.convV2ToolInputLabel)}
              </span>
              <pre className="m-0 whitespace-pre-wrap break-words text-foreground">
                {formattedInput}
              </pre>
            </div>
          ) : null}
          <div className="flex flex-col gap-1">
            <span className="font-sans text-[10px] font-medium text-muted-foreground">
              {t(ux.convV2ToolResultLabel)}
            </span>
            <pre className="m-0 whitespace-pre-wrap break-words text-muted-foreground">
              {resultText || t(ux.convV2ToolNoOutput)}
            </pre>
          </div>
        </div>
      ) : null}
    </div>
  );
});

interface ConversationV2ItemRowProps {
  readonly item: HerdrCoreConversationItem;
  readonly assistantLabel: string;
  readonly client: HerdrCoreClient;
  readonly simple: boolean;
  readonly pendingSubagentIds?: ReadonlySet<string>;
  readonly turnSummary?: AssistantTurnSummary;
  readonly rewindPointMessageIds?: ReadonlySet<string>;
  readonly canBranchTurns?: boolean;
  readonly onOpenLightbox: (payload: LightboxImageState) => void;
  readonly onInspectSubagent?: (toolId: string, role?: string) => void;
  readonly onRequestRewind?: (
    item: HerdrCoreConversationItem,
    triggerEl: HTMLElement,
  ) => void;
  readonly onRequestBranch?: (
    item: HerdrCoreConversationItem,
    triggerEl: HTMLElement,
  ) => void;
}

const ConversationV2ItemRow = memo(function ConversationV2ItemRow({
  item,
  assistantLabel,
  client,
  simple,
  pendingSubagentIds,
  turnSummary,
  rewindPointMessageIds,
  canBranchTurns = false,
  onOpenLightbox,
  onInspectSubagent,
  onRequestRewind,
  onRequestBranch,
}: ConversationV2ItemRowProps) {
  const t = useT();
  const images = Array.isArray(item.images) ? item.images : [];
  const turnFooter = turnSummary ? (
    <TurnChangesSummaryFooter summary={turnSummary} />
  ) : null;

  switch (item.kind) {
    case "thinking":
      return (
        <li>
          <ThinkingItemRow item={item} />
          {turnFooter}
        </li>
      );
    case "tool":
      return (
        <li>
          <ToolItemCard
            item={item}
            onInspectSubagent={onInspectSubagent}
            pendingSubagentIds={pendingSubagentIds}
            simple={simple}
          />
          {turnFooter}
        </li>
      );
    case "notice":
    case "teammate":
    case "recap": {
      const icon =
        item.kind === "teammate"
          ? UserGroupIcon
          : item.kind === "recap"
            ? File01Icon
            : InformationCircleIcon;
      const heading =
        item.kind === "teammate"
          ? t(ux.convV2TeammateLabel)
          : item.kind === "recap"
            ? t(ux.convV2RecapLabel)
            : t(ux.convV2NoticeLabel);
      return (
        <li
          className="flex flex-col gap-1 rounded-xl border border-border/80 bg-muted/40 px-3 py-2 text-xs"
          data-testid={`herdr-v2-${item.kind}-item`}
        >
          <span className="flex items-center gap-1.5 font-medium text-muted-foreground">
            <Icon className="shrink-0" icon={icon} size={13} />
            <span>{heading}</span>
          </span>
          {item.text ? (
            <p className="whitespace-pre-wrap text-foreground">{item.text}</p>
          ) : null}
          {images.length > 0 ? (
            <div className="mt-1 flex flex-wrap gap-2">
              {images.map((img, idx) => (
                <AuthenticatedTranscriptImage
                  client={client}
                  image={img}
                  key={`${img.name}-${idx}`}
                  onOpenLightbox={onOpenLightbox}
                />
              ))}
            </div>
          ) : null}
          {turnFooter}
        </li>
      );
    }
    case "user":
    case "assistant":
    default: {
      const canRewindTurn = Boolean(
        item.kind === "user" &&
        onRequestRewind &&
        rewindPointMessageIds?.has(item.id),
      );
      const canBranchTurn = Boolean(
        item.kind === "user" && onRequestBranch && canBranchTurns && item.id,
      );
      const turnPreview = item.text.trim().slice(0, 48) || item.id;
      return (
        <li
          className={cn(
            "flex flex-col gap-1.5",
            item.kind === "user" &&
              "max-w-[92%] self-end rounded-2xl rounded-br-sm bg-muted px-3.5 py-2.5",
          )}
          data-testid={`herdr-v2-${item.kind}-item`}
        >
          <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            {item.kind === "user" ? (
              <>
                <span>{t(m.conversationYou)}</span>
                {item.queued ? (
                  <span className="rounded bg-card px-1.5 py-0.5 text-[10px]">
                    {t(ux.convV2QueuedBadge)}
                  </span>
                ) : null}
              </>
            ) : (
              <>
                <Icon icon={SparklesIcon} size={14} />
                <span>{assistantLabel}</span>
              </>
            )}
          </span>
          <SafeMessageBody text={item.text} />
          {images.length > 0 ? (
            <div className="flex flex-wrap gap-2">
              {images.map((img, idx) => (
                <AuthenticatedTranscriptImage
                  client={client}
                  image={img}
                  key={`${img.name}-${idx}`}
                  onOpenLightbox={onOpenLightbox}
                />
              ))}
            </div>
          ) : null}
          {canRewindTurn || canBranchTurn ? (
            <div
              className="mt-0.5 flex flex-wrap items-center justify-end gap-1"
              data-testid={`herdr-turn-actions-${item.id}`}
            >
              {canRewindTurn ? (
                <button
                  aria-label={t(ux.rewindTurnTarget, { preview: turnPreview })}
                  className="inline-flex items-center gap-1 rounded-md border border-border/80 bg-card/90 px-2 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  data-testid={`herdr-turn-rewind-${item.id}`}
                  onClick={(event) =>
                    onRequestRewind?.(item, event.currentTarget)
                  }
                  type="button"
                >
                  <Icon icon={Undo02Icon} size={11} />
                  <span>{t(ux.rewindTurnAction)}</span>
                </button>
              ) : null}
              {canBranchTurn ? (
                <button
                  aria-label={t(ux.branchTurnTarget, { preview: turnPreview })}
                  className="inline-flex items-center gap-1 rounded-md border border-border/80 bg-card/90 px-2 py-0.5 text-[11px] font-medium text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  data-testid={`herdr-turn-branch-${item.id}`}
                  onClick={(event) =>
                    onRequestBranch?.(item, event.currentTarget)
                  }
                  type="button"
                >
                  <Icon icon={GitForkIcon} size={11} />
                  <span>{t(ux.branchTurnAction)}</span>
                </button>
              ) : null}
            </div>
          ) : null}
          {turnFooter}
        </li>
      );
    }
  }
});

interface ItemsSegmentListProps {
  readonly items: readonly HerdrCoreConversationItem[];
  readonly baseIndex: number;
  readonly turnSummaries: ReadonlyMap<number, AssistantTurnSummary>;
  readonly assistantLabel: string;
  readonly client: HerdrCoreClient;
  readonly simple: boolean;
  readonly pendingSubagentIds?: ReadonlySet<string>;
  readonly rewindPointMessageIds?: ReadonlySet<string>;
  readonly canBranchTurns?: boolean;
  readonly onOpenLightbox: (payload: LightboxImageState) => void;
  readonly onInspectSubagent?: (toolId: string, role?: string) => void;
  readonly onRequestRewind?: (
    item: HerdrCoreConversationItem,
    triggerEl: HTMLElement,
  ) => void;
  readonly onRequestBranch?: (
    item: HerdrCoreConversationItem,
    triggerEl: HTMLElement,
  ) => void;
}

export const SettledItemsList = memo(function SettledItemsList({
  items,
  baseIndex,
  turnSummaries,
  assistantLabel,
  client,
  simple,
  pendingSubagentIds,
  rewindPointMessageIds,
  canBranchTurns,
  onOpenLightbox,
  onInspectSubagent,
  onRequestRewind,
  onRequestBranch,
}: ItemsSegmentListProps) {
  return (
    <>
      {items.map((item, offset) => (
        <ConversationV2ItemRow
          assistantLabel={assistantLabel}
          canBranchTurns={canBranchTurns}
          client={client}
          item={item}
          key={item.id}
          onInspectSubagent={onInspectSubagent}
          onOpenLightbox={onOpenLightbox}
          onRequestBranch={onRequestBranch}
          onRequestRewind={onRequestRewind}
          pendingSubagentIds={pendingSubagentIds}
          rewindPointMessageIds={rewindPointMessageIds}
          simple={simple}
          turnSummary={turnSummaries.get(baseIndex + offset)}
        />
      ))}
    </>
  );
});

export interface ConversationV2TimelineProps {
  readonly items: readonly HerdrCoreConversationItem[];
  readonly settledItems?: readonly HerdrCoreConversationItem[];
  readonly liveItems?: readonly HerdrCoreConversationItem[];
  readonly liveStartIndex?: number;
  readonly agent?: HerdrCoreConversationAgentV2;
  readonly client: HerdrCoreClient;
  readonly simple: boolean;
  readonly pendingSubagentIds?: ReadonlySet<string>;
  readonly rewindPointMessageIds?: ReadonlySet<string>;
  readonly canBranchTurns?: boolean;
  readonly optimisticBubbles?: readonly OptimisticSentBubble[];
  readonly fallbackTimestampMs?: number | null;
  readonly onOpenLightbox: (payload: LightboxImageState) => void;
  readonly onInspectSubagent?: (toolId: string, role?: string) => void;
  readonly onRequestRewind?: (
    item: HerdrCoreConversationItem,
    triggerEl: HTMLElement,
  ) => void;
  readonly onRequestBranch?: (
    item: HerdrCoreConversationItem,
    triggerEl: HTMLElement,
  ) => void;
}

/**
 * Renders the v2 7-engine conversation timeline with settled/live split
 * memoization (Invariant I10), per-turn change summaries, inline authenticated
 * images, and I8 optimistic sent bubbles.
 */
export const ConversationV2Timeline = memo(function ConversationV2Timeline({
  items,
  settledItems,
  liveItems,
  liveStartIndex: explicitLiveStartIndex,
  agent,
  client,
  simple,
  pendingSubagentIds,
  rewindPointMessageIds,
  canBranchTurns = false,
  optimisticBubbles,
  fallbackTimestampMs,
  onOpenLightbox,
  onInspectSubagent,
  onRequestRewind,
  onRequestBranch,
}: ConversationV2TimelineProps) {
  const t = useT();
  const assistantLabel = formatV2AgentName(agent, t(m.conversationAssistant));

  const fallbackSplit = useMemo(
    () => (settledItems && liveItems ? null : splitSettledAndLiveItems(items)),
    [items, liveItems, settledItems],
  );
  const settled = settledItems ?? fallbackSplit!.settled;
  const live = liveItems ?? fallbackSplit!.live;
  const liveStartIndex =
    explicitLiveStartIndex ?? fallbackSplit?.liveStartIndex ?? settled.length;

  // Compute settled turn summaries separately so streaming updates to the live
  // tail never force the memoized settled history list to re-render.
  const settledTurnSummaries = useMemo(
    () => computeTurnSummaries(settled, null),
    [settled],
  );
  const liveTurnSummaries = useMemo(
    () => computeTurnSummaries(live, fallbackTimestampMs),
    [live, fallbackTimestampMs],
  );

  return (
    <ol
      aria-label={t(m.conversationTitle)}
      className="mx-auto flex w-full max-w-3xl flex-col gap-3 text-sm leading-relaxed [overflow-wrap:anywhere]"
      data-testid="herdr-v2-conversation-list"
    >
      {settled.length > 0 ? (
        <SettledItemsList
          assistantLabel={assistantLabel}
          baseIndex={0}
          canBranchTurns={canBranchTurns}
          client={client}
          items={settled}
          onInspectSubagent={onInspectSubagent}
          onOpenLightbox={onOpenLightbox}
          onRequestBranch={onRequestBranch}
          onRequestRewind={onRequestRewind}
          pendingSubagentIds={pendingSubagentIds}
          rewindPointMessageIds={rewindPointMessageIds}
          simple={simple}
          turnSummaries={settledTurnSummaries}
        />
      ) : null}

      {live.map((item, offset) => (
        <ConversationV2ItemRow
          assistantLabel={assistantLabel}
          canBranchTurns={canBranchTurns}
          client={client}
          item={item}
          key={item.id || `live-${liveStartIndex + offset}`}
          onInspectSubagent={onInspectSubagent}
          onOpenLightbox={onOpenLightbox}
          onRequestBranch={onRequestBranch}
          onRequestRewind={onRequestRewind}
          pendingSubagentIds={pendingSubagentIds}
          rewindPointMessageIds={rewindPointMessageIds}
          simple={simple}
          turnSummary={liveTurnSummaries.get(offset)}
        />
      ))}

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
});
