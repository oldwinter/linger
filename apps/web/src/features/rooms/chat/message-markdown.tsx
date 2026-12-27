import { authorizationLink } from "@linger/service-kit";
import { GlanceLink } from "../glance-preview-lingerx";
import {
  Alert02Icon,
  ArrowDown01Icon,
  ArrowUp01Icon,
  Copy01Icon,
  Download01Icon,
  File01Icon,
  FileCodeIcon,
  Tick02Icon,
  TextQuoteIcon,
} from "@hugeicons/core-free-icons";
import {
  createContext,
  isValidElement,
  lazy,
  memo,
  Suspense,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from "react";
import ReactMarkdown, {
  defaultUrlTransform,
  type Components,
} from "react-markdown";

import "./message-markdown.css";

import { usePowerSavingMode } from "@/app/power-saving";
import { Icon } from "@/components/ui/icon";
import type { RoomBlockQuote } from "../room-drafts";
import { sourceBlock } from "./quote-reply";
import { commonMessages } from "@/i18n/common.messages";
import { useT } from "@/i18n/use-translation";
import { writeClipboardText } from "@/lib/clipboard";
import {
  POWER_SAVING_STREAM_INTERVAL_MS,
  useThrottledStreamingValue,
} from "@/lib/use-throttled-streaming-value";
import { ActorAvatar } from "@/features/rooms/members/actor-avatar";

import type {
  TeamHubActorRef,
  TeamHubLocalComputer,
  TeamHubMessage,
  TeamHubMessageDocumentSegment,
  TeamHubMessageSegment,
} from "@/features/teamhub/teamhub-types";
import { findEveryoneMentionMatchesInPlainText } from "@/features/teamhub/everyone-mention";
import {
  formatTeamHubMentionToken,
  teamHubActorMentionTokens,
} from "@/features/teamhub/teamhub-message-content";

import { useAgentMentionStyle } from "./agent-mention-style";
import { chatMessages } from "./chat.messages";
import {
  canPreviewChatUrl,
  hasNonLinkTextSelection,
  resolveChatExternalUrl,
} from "./chat-external-link";
import { ChatLinkContextMenu } from "./chat-link-context-menu";
import {
  codeBlockFilename,
  downloadCodeBlock,
} from "./code-block-download-lingerx";
import { codeDownloadMessages } from "./code-block-download-lingerx.messages";
import type { CodeToken } from "./code-block-highlight";
import { normalizeAgentReplyMarkdown } from "../markdown/normalize-agent-reply-markdown";
import { LazyMathMarkdown } from "./chat-ux-lingerx/math-markdown-lazy";
import { getBaseRemarkParsePlugins } from "./chat-ux-lingerx/math-markdown-parse-plugins";
import { useCodeBlockWrap } from "./code-table-ux-lingerx/code-wrap-preference";
import { CodeWrapToggle } from "./code-table-ux-lingerx/code-wrap-toggle";
import { pickSafeTableCellStyle } from "./code-table-ux-lingerx/table-cell-align";
import { TableCopyToolbar } from "./code-table-ux-lingerx/table-copy-toolbar";

const LazyLocalVaultCitationsCard = lazy(
  () => import("@/features/local-vaults/local-vault-citations-card"),
);

const InlineMermaidBlock = lazy(async () => ({
  default: (await import("./inline-mermaid-block")).InlineMermaidBlock,
}));

const InlineInfographicBlock = lazy(async () => ({
  default: (await import("./infographic-lingerx/inline-infographic-block"))
    .InlineInfographicBlock,
}));

const CODE_COLLAPSE_THRESHOLD = 24;
const CODE_COLLAPSE_PREVIEW_LINES = 16;
const LONG_STREAM_MEDIUM_CHARS = 2_400;
const LONG_STREAM_MEDIUM_INTERVAL_MS = 80;
const LONG_STREAM_HEAVY_CHARS = 12_000;
const LONG_STREAM_HEAVY_INTERVAL_MS = 140;
const VAULT_CITE_PREFIX = "[vault:" + "lvlt_";
const VAULT_CITE_RE = new RegExp(
  "\\[vault:" +
    "lvlt_[\\w-]+\\|([^\\]|#\\r\\n]+)(?:#[^\\]|\\r\\n]+)?(?:\\|(L\\d+(?:-L?\\d+)?))?\\]",
  "g",
);
const HIGHLIGHT_LANGUAGE_PATTERN =
  /^(?:tsx?|jsx?|typescript|javascript|[mc]js|py|python|go|golang|sh|bash|zsh|shell|jsonc?|ya?ml|sql|s?css|html|xml|svg|rs|rust)$/i;

const MCPConnection = lazy(() => import("./mcp-connection"));

const mentionUrlPrefix = "linger-actor:";
const documentUrlPrefix = "linger-document:";
const skillUrlPrefix = "linger-skill:";
const everyoneUrl = "linger-everyone:";

const humanElements = [
  "a",
  "blockquote",
  "br",
  "code",
  "em",
  "li",
  "ol",
  "p",
  "pre",
  "strong",
  "ul",
];

const agentElements = [
  ...humanElements,
  "span",
  "del",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "hr",
  "input",
  "table",
  "tbody",
  "td",
  "th",
  "thead",
  "tr",
];

export interface MessageSkillReference {
  readonly label: string;
  readonly manifestVersion: string;
  readonly skillId: string;
  readonly target?: string;
}

interface MessageMarkdownProps {
  authorizationComputer?: TeamHubLocalComputer;
  streaming?: boolean;
  quoteSourceStart?: number;
  variant?: "activity-thought" | "activity-output";
  readOnlyReferences?: boolean;
  authorKind: "agent" | "human";
  body: string;
  segments?: readonly TeamHubMessageSegment[];
  documentReferences?: readonly TeamHubMessageDocumentSegment[];
  documentTitles?: Readonly<Record<string, string>>;
  mentionEveryone?: boolean;
  mentions?: readonly TeamHubActorRef[];
  mentionTokens?: Readonly<Record<string, string>>;
  onOpenActor?: (actorId: string) => void;
  onOpenDocument?: (document: TeamHubMessageDocumentSegment) => void;
  onOpenSkill?: (skill: MessageSkillReference) => void;
  onOpenUrl?: (url: string) => void;
}

const MessageSkillOpenContext = createContext<
  ((skill: MessageSkillReference) => void) | undefined
>(undefined);

/** Provides a scoped `/skill` chip click handler to descendant MessageMarkdown trees. */
export function MessageSkillOpenProvider({
  children,
  onOpenSkill,
}: {
  readonly children: ReactNode;
  readonly onOpenSkill?: (skill: MessageSkillReference) => void;
}) {
  return (
    <MessageSkillOpenContext.Provider value={onOpenSkill}>
      {children}
    </MessageSkillOpenContext.Provider>
  );
}

const MarkdownActionsContext = createContext<
  Pick<
    MessageMarkdownProps,
    | "authorizationComputer"
    | "documentTitles"
    | "onOpenActor"
    | "onOpenDocument"
    | "onOpenSkill"
    | "onOpenUrl"
    | "readOnlyReferences"
  >
>({});
const EMPTY_DOCUMENT_REFERENCES: TeamHubMessageDocumentSegment[] = [];
const EMPTY_MENTIONS: TeamHubActorRef[] = [];

export function MessageMarkdown({
  documentTitles,
  onOpenActor,
  onOpenDocument,
  onOpenSkill,
  onOpenUrl,
  readOnlyReferences,
  authorizationComputer,
  ...content
}: MessageMarkdownProps) {
  const inheritedOnOpenSkill = useContext(MessageSkillOpenContext);
  const resolvedOnOpenSkill = onOpenSkill ?? inheritedOnOpenSkill;
  const actions = useMemo(
    () => ({
      documentTitles,
      onOpenActor,
      onOpenDocument,
      onOpenSkill: resolvedOnOpenSkill,
      onOpenUrl,
      readOnlyReferences,
      authorizationComputer,
    }),
    [
      documentTitles,
      onOpenActor,
      onOpenDocument,
      resolvedOnOpenSkill,
      onOpenUrl,
      readOnlyReferences,
      authorizationComputer,
    ],
  );
  return (
    <MarkdownActionsContext.Provider value={actions}>
      <MemoizedMarkdownContent {...content} />
    </MarkdownActionsContext.Provider>
  );
}

const MemoizedMarkdownContent = memo(function MarkdownContent({
  streaming,
  quoteSourceStart,
  authorKind,
  body,
  segments,
  documentReferences = EMPTY_DOCUMENT_REFERENCES,
  mentionEveryone = false,
  mentions = EMPTY_MENTIONS,
  mentionTokens,
  variant,
}: Omit<
  MessageMarkdownProps,
  | "authorizationComputer"
  | "documentTitles"
  | "onOpenActor"
  | "onOpenDocument"
  | "onOpenSkill"
  | "onOpenUrl"
  | "readOnlyReferences"
>) {
  const t = useT();
  const powerSaving = usePowerSavingMode();
  const streamIntervalMs = powerSaving
    ? POWER_SAVING_STREAM_INTERVAL_MS
    : body.length >= LONG_STREAM_HEAVY_CHARS
      ? LONG_STREAM_HEAVY_INTERVAL_MS
      : body.length >= LONG_STREAM_MEDIUM_CHARS
        ? LONG_STREAM_MEDIUM_INTERVAL_MS
        : 0;
  const throttledBody = useThrottledStreamingValue(
    body,
    Boolean(streaming) && streamIntervalMs > 0,
    streamIntervalMs || POWER_SAVING_STREAM_INTERVAL_MS,
  );
  const mentionContent = prepareMentionContent(
    throttledBody,
    throttledBody === body ? segments : undefined,
    mentions,
    mentionTokens,
  );
  const markdownBody =
    authorKind === "agent"
      ? normalizeAgentReplyMarkdown(mentionContent.body)
      : mentionContent.body;
  const mentionsByUrl = new Map(
    [...mentionContent.tokens.values()].map((mention) => [
      mentionUrl(mention.actorId),
      mention,
    ]),
  );
  const skillsByUrl = new Map(
    [...mentionContent.skills.values()].map((skill) => [
      skillUrl(skill.key),
      skill,
    ]),
  );
  const documents = mentionContent.documents.size
    ? mentionContent.documents
    : new Map(documentReferences.map((doc) => [doc.content, doc]));
  const documentsByUrl = new Map(
    [...documents.values()].map((document) => [
      documentUrl(document.document_id),
      document,
    ]),
  );
  const inlineLinks = new Map<string, InlineLink>();
  for (const [token, mention] of mentionContent.tokens) {
    inlineLinks.set(token, { ...mention, url: mentionUrl(mention.actorId) });
  }
  for (const [token, skill] of mentionContent.skills) {
    inlineLinks.set(token, { ...skill, url: skillUrl(skill.key) });
  }
  for (const [token, doc] of documents) {
    inlineLinks.set(token, {
      label: doc.content,
      source: doc.content,
      url: documentUrl(doc.document_id),
    });
  }
  // Link targets change with the content; a new value only re-renders links.
  const source = useContext(BlockQuoteSource);

  const cites: string[] = [];
  const renderedMarkdown =
    authorKind === "agent" && markdownBody.includes(VAULT_CITE_PREFIX)
      ? markdownBody.replace(VAULT_CITE_RE, (m, p: string, l?: string) => {
          if (!cites.includes(m)) cites.push(m);
          const f = p.slice(p.lastIndexOf("/") + 1);
          return "`" + (l ? `${f}:${l}` : f) + "`";
        })
      : markdownBody;
  const vaultCites = cites.join("\n");
  const links = {
    authorKind,
    inActivity: Boolean(variant),
    mentionsByUrl,
    documentsByUrl,
    skillsByUrl,
    streaming: Boolean(streaming),
    quote:
      source && authorKind === "agent" && !streaming
        ? mapQuoteLines(source, body, renderedMarkdown, quoteSourceStart)
        : undefined,
  };

  const allowedElements =
    authorKind === "agent" ? agentElements : humanElements;
  const remarkPlugins: NonNullable<
    ComponentProps<typeof ReactMarkdown>["remarkPlugins"]
  > = [
    ...getBaseRemarkParsePlugins(authorKind),
    ...(authorKind === "agent"
      ? [unavailableCitationPlugin(t(chatMessages.sourceLinkUnavailable))]
      : []),
    structuredReferencePlugin(
      inlineLinks,
      Boolean(mentionEveryone && authorKind === "human"),
    ),
  ];
  const urlTransform: ComponentProps<typeof ReactMarkdown>["urlTransform"] = (
    url,
  ) =>
    url === everyoneUrl ||
    mentionsByUrl.has(url) ||
    documentsByUrl.has(url) ||
    skillsByUrl.has(url)
      ? url
      : defaultUrlTransform(url);

  const plainMarkdown = (
    <ReactMarkdown
      allowedElements={allowedElements}
      components={markdownComponents}
      remarkPlugins={remarkPlugins}
      skipHtml
      unwrapDisallowed
      urlTransform={urlTransform}
    >
      {renderedMarkdown}
    </ReactMarkdown>
  );

  return (
    <div
      className="message-markdown min-w-0 max-w-full [overflow-wrap:anywhere]"
      data-variant={variant}
    >
      <MarkdownLinksContext.Provider value={links}>
        <LazyMathMarkdown
          allowedElements={allowedElements}
          authorKind={authorKind}
          components={markdownComponents}
          fallback={plainMarkdown}
          markdown={renderedMarkdown}
          remarkPlugins={remarkPlugins}
          urlTransform={urlTransform}
        />
      </MarkdownLinksContext.Provider>
      {vaultCites ? (
        <div data-lv-cites={vaultCites}>
          <Suspense fallback={null}>
            <LazyLocalVaultCitationsCard markdown={vaultCites} />
          </Suspense>
        </div>
      ) : null}
    </div>
  );
});

interface QuoteSource {
  sourceStart?: number;
  body: string;
  message: TeamHubMessage;
  stage: (quote: RoomBlockQuote) => void;
}

export const BlockQuoteSource = createContext<QuoteSource | null>(null);

const MarkdownLinksContext = createContext<{
  inActivity: boolean;
  quote?: ReturnType<typeof mapQuoteLines>;
  authorKind: "agent" | "human";
  mentionsByUrl: ReadonlyMap<string, MentionToken>;
  documentsByUrl: ReadonlyMap<string, TeamHubMessageDocumentSegment>;
  skillsByUrl: ReadonlyMap<string, SkillToken>;
  streaming?: boolean;
}>({
  authorKind: "human",
  inActivity: false,
  mentionsByUrl: new Map(),
  documentsByUrl: new Map(),
  skillsByUrl: new Map(),
  streaming: false,
});

// Renderer identities must stay stable: ReactMarkdown uses them as element
// types, so a renderer created per render remounts its whole subtree (and
// leaves the replaced DOM to whatever still references it).
const markdownComponents: Components = {
  a({ children, href, title }) {
    return (
      <MarkdownLink href={href} title={title}>
        {children}
      </MarkdownLink>
    );
  },
  blockquote({ children }) {
    return <blockquote>{children}</blockquote>;
  },
  code({ children, className }) {
    return <code className={className}>{children}</code>;
  },
  h1({ children }) {
    return <h1>{children}</h1>;
  },
  h2({ children }) {
    return <h2>{children}</h2>;
  },
  h3({ children }) {
    return <h3>{children}</h3>;
  },
  li({ children }) {
    return <li>{children}</li>;
  },
  ol({ children }) {
    return <ol>{children}</ol>;
  },
  p({ children, node }) {
    return (
      <p
        data-single-link={
          (node?.children.length === 1 &&
            node.children[0]?.type === "element" &&
            node.children[0].tagName === "a") ||
          undefined
        }
      >
        {children}
      </p>
    );
  },
  pre({ children, node }) {
    return (
      <MarkdownCodeBlock position={node?.position}>
        {children}
      </MarkdownCodeBlock>
    );
  },
  table({ children, node }) {
    return <MarkdownTable position={node?.position}>{children}</MarkdownTable>;
  },
  td({ children, style }) {
    return <td style={pickSafeTableCellStyle(style)}>{children}</td>;
  },
  th({ children, style }) {
    return <th style={pickSafeTableCellStyle(style)}>{children}</th>;
  },
  ul({ children }) {
    return <ul>{children}</ul>;
  },
};

interface QuotePosition {
  start: { line: number };
  end: { line: number };
}

// Inline tokens, heading spacing and Vault citations change columns but never
// add lines. Map whole lines to their original offsets before those rewrites.
// Concise cards normalize CRLF and may start partway through a text run.
function mapQuoteLines(
  source: QuoteSource,
  body: string,
  rendered: string,
  relativeStart = 0,
) {
  const base = (source.sourceStart ?? 0) + relativeStart;
  const starts = [base];
  const lines = body.split(/\r\n?|\n/);
  const original = source.body.slice(relativeStart);
  for (const match of original.matchAll(/\r\n?|\n/g)) {
    if (starts.length === lines.length) break;
    starts.push(base + match.index + match[0].length);
  }
  // Structured segments may retain the trailing newline trimmed for display.
  const aligned =
    rendered.trimEnd().split(/\r\n?|\n/).length === lines.length &&
    source.message.raw_message.startsWith(source.body, source.sourceStart ?? 0);
  return {
    stage: source.stage,
    resolve(position: QuotePosition) {
      const index = position.start.line - 1;
      const start = starts[index];
      if (start === undefined) return;
      const block = sourceBlock(source.message, start);
      if (!block) return;
      const exact =
        aligned &&
        position.end.line <= lines.length &&
        lines.slice(index, position.end.line).join("\n").trimEnd() ===
          block.markdown.replace(/\r\n?/g, "\n").trimEnd();
      return { block, exact };
    },
  };
}

function MarkdownTable({
  children,
  position,
}: {
  children?: ReactNode;
  position?: QuotePosition;
}) {
  const tableRef = useRef<HTMLTableElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const [canScrollRight, setCanScrollRight] = useState(false);
  const { quote } = useContext(MarkdownLinksContext);
  const hasQuoteAction = Boolean(
    quote && position && quote.resolve(position)?.block.kind === "table",
  );

  useEffect(() => {
    const viewport = viewportRef.current;
    if (!viewport) return;
    const updateCanScrollRight = () => {
      const el = viewportRef.current;
      if (!el) return;
      const next = el.scrollWidth - el.clientWidth - el.scrollLeft > 2;
      setCanScrollRight((prev) => (prev === next ? prev : next));
    };
    updateCanScrollRight();
    viewport.addEventListener("scroll", updateCanScrollRight, {
      passive: true,
    });
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver === "function") {
      observer = new ResizeObserver(updateCanScrollRight);
      observer.observe(viewport);
      if (tableRef.current) {
        observer.observe(tableRef.current);
      }
    }
    return () => {
      viewport.removeEventListener("scroll", updateCanScrollRight);
      observer?.disconnect();
    };
  }, []);

  return (
    <div className="tiptap-table-scroll-wrapper group/table relative">
      <BlockQuoteButton kind="table" position={position} />
      <TableCopyToolbar hasQuoteAction={hasQuoteAction} tableRef={tableRef} />
      <div className={hasQuoteAction ? "relative col-span-full" : "relative"}>
        <div
          ref={viewportRef}
          className={`tiptap-table-scroll-viewport${hasQuoteAction ? " col-span-full" : ""}`}
        >
          <table ref={tableRef}>{children}</table>
        </div>
        {canScrollRight ? (
          <div
            aria-hidden="true"
            className="pointer-events-none absolute inset-y-0 right-0 z-[1] w-7 bg-linear-to-l from-card via-card/75 to-transparent sm:hidden"
            data-testid="markdown-table-scroll-fade"
          />
        ) : null}
      </div>
    </div>
  );
}

function BlockQuoteButton({
  kind,
  position,
}: {
  kind: RoomBlockQuote["kind"];
  position?: QuotePosition;
}) {
  const { quote } = useContext(MarkdownLinksContext);
  const t = useT();
  if (!quote || !position) return null;
  const resolved = quote.resolve(position);
  if (!resolved || resolved.block.kind !== kind) return null;
  const { block, exact } = resolved;
  const quoteActionLabel = t(
    kind === "table"
      ? chatMessages.quoteTable
      : kind === "diagram"
        ? chatMessages.quoteDiagram
        : chatMessages.quoteCode,
  );
  const quoteDisabledReason = t(chatMessages.quoteUnmapped);
  return (
    <button
      type="button"
      className="message-code-action-btn message-quote-block"
      data-voice-risk="confirm"
      aria-label={quoteActionLabel}
      aria-disabled={!exact}
      disabled={!exact}
      aria-description={!exact ? quoteDisabledReason : undefined}
      title={exact ? quoteActionLabel : quoteDisabledReason}
      onClick={() => {
        if (exact) quote.stage(block);
      }}
    >
      <Icon icon={TextQuoteIcon} size={15} />
    </button>
  );
}

function MarkdownLink({
  children,
  href,
  title,
}: {
  title?: string;
  children?: ReactNode;
  href?: string;
}) {
  const { authorKind, mentionsByUrl, documentsByUrl, skillsByUrl, inActivity } =
    useContext(MarkdownLinksContext);
  const {
    documentTitles = {},
    onOpenActor,
    onOpenDocument,
    onOpenSkill,
    readOnlyReferences,
    authorizationComputer,
  } = useContext(MarkdownActionsContext);
  const t = useT();

  if (href === everyoneUrl) {
    return (
      <mark className="everyone-mention" data-reference-kind="everyone">
        {children}
      </mark>
    );
  }

  const skill = href ? skillsByUrl.get(href) : undefined;
  if (skill) {
    const interactive = Boolean(onOpenSkill && !readOnlyReferences);
    const Reference = interactive ? "button" : "span";
    return (
      <Reference
        {...(interactive && {
          "aria-label": t(chatMessages.inspectSkill, { name: skill.label }),
          onClick: () =>
            onOpenSkill?.({
              label: skill.label,
              manifestVersion: skill.manifestVersion,
              skillId: skill.skillId,
              target: skill.target,
            }),
          type: "button" as const,
        })}
        className="inline-flex max-w-full items-center gap-1 rounded-md border border-current/20 bg-current/[0.08] px-1.5 py-0.5 align-baseline font-mono text-[0.92em] font-medium text-inherit transition-colors duration-150 motion-reduce:transition-none [&:is(button)]:cursor-pointer [&:is(button):hover]:bg-current/[0.15] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus"
        data-reference-kind="skill"
        data-skill-id={skill.skillId}
        title={
          skill.manifestVersion
            ? `${skill.label} (v${skill.manifestVersion})`
            : skill.label
        }
      >
        <Icon className="shrink-0 opacity-75" icon={FileCodeIcon} size={12} />
        <span className="truncate">{skill.label}</span>
      </Reference>
    );
  }

  const document = href ? documentsByUrl.get(href) : undefined;
  if (document) {
    const title = documentTitles[document.document_id];
    const Reference = readOnlyReferences ? "span" : "button";
    return (
      <Reference
        {...(!readOnlyReferences && {
          "aria-label": t(chatMessages.openFile, {
            name: title ?? document.content.slice(1),
          }),
          onClick: () => onOpenDocument?.(document),
          type: "button" as const,
        })}
        className="inline-flex max-w-full items-center gap-1 rounded-md border border-current/25 px-1.5 text-left align-middle font-medium text-inherit [&:is(button)]:cursor-pointer [&:is(button):hover]:bg-current/10 focus-visible:outline-2 focus-visible:outline-offset-2"
        data-reference-kind="document"
        title={title ?? document.content}
      >
        <Icon className="shrink-0" icon={File01Icon} size={14} />
        <span className="min-w-0 truncate">{title ?? children}</span>
      </Reference>
    );
  }
  const mentionedActor = href ? mentionsByUrl.get(href) : undefined;
  if (mentionedActor?.kind === "agent")
    return (
      <AgentMention
        actorId={mentionedActor.actorId}
        label={mentionedActor.label}
        name={mentionedActor.name}
        onOpen={
          onOpenActor ? () => onOpenActor(mentionedActor.actorId) : undefined
        }
      />
    );
  if (mentionedActor) {
    if (onOpenActor) {
      return (
        <button
          className="actor-profile-inline-trigger inline-block max-w-full overflow-hidden text-ellipsis align-bottom whitespace-nowrap bg-[var(--app-mention-surface)] px-1 font-semibold text-[var(--app-mention-text)] transition-colors hover:bg-[var(--app-mention-hover)] focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus [border-radius:var(--app-control-radius)]"
          onClick={() => onOpenActor(mentionedActor.actorId)}
          type="button"
        >
          {children}
        </button>
      );
    }
    return (
      <mark className="inline-block max-w-full overflow-hidden text-ellipsis align-bottom whitespace-nowrap bg-[var(--app-mention-surface)] px-1 text-[var(--app-mention-text)] [border-radius:var(--app-control-radius)]">
        {children}
      </mark>
    );
  }
  if (!href) {
    return <span>{children}</span>;
  }
  if (readOnlyReferences) {
    try {
      const target = new URL(href, window.location.origin);
      if (
        target.origin === window.location.origin ||
        !["https:", "http:"].includes(target.protocol)
      )
        return <span>{children}</span>;
    } catch {
      return <span>{children}</span>;
    }
  }
  const cliAuthorization =
    authorKind === "agent" &&
    (title === "linger:authorize" || title?.startsWith("linger:authorize/"));
  if (title === "linger:connect" || cliAuthorization) {
    if (
      authorKind !== "agent" ||
      readOnlyReferences ||
      inActivity ||
      authorizationComputer?.status !== "online"
    )
      return <span>{children}</span>;
    if (title === "linger:connect") {
      const target =
        /^\/mcp\/([a-zA-Z0-9_-]{1,128})\/([a-z0-9_-]{1,32})\/([a-z0-9_-]{1,32})\/([a-f0-9]{64})$/u.exec(
          href,
        );
      if (!target || target[1] !== authorizationComputer.computer_id)
        return <span>{children}</span>;
      return (
        <Suspense fallback={<span>{children}</span>}>
          <MCPConnection
            computer={authorizationComputer}
            pluginId={target[2]!}
            connectorId={target[3]!}
            fingerprint={target[4]!}
          />
        </Suspense>
      );
    }
    if (typeof children !== "string" || !children.trim()) {
      return <span>{children}</span>;
    }
    const id = title?.slice("linger:authorize/".length);
    const plugin = authorizationComputer.local_plugins?.find(
      (item) =>
        item.id === id &&
        item.enabled &&
        item.fingerprint &&
        item.skills?.length,
    );
    const target = authorizationLink(href, window.location.hostname);
    if (!target) return <span>{children}</span>;
    if (!plugin?.authorization_origins?.includes(target.origin)) {
      return (
        <MarkdownExternalLink href={href}>{target.host}</MarkdownExternalLink>
      );
    }
    // An allowed origin does not authenticate a particular OAuth request.
    return (
      <a
        className="underline underline-offset-2 [overflow-wrap:anywhere]"
        data-authorization-link=""
        href={target.href}
        target="_blank"
        rel="noopener noreferrer"
      >
        <bdi dir="ltr">{target.href}</bdi>
      </a>
    );
  }
  if (authorKind === "agent" && isLocalFileReference(href)) {
    return (
      <GlanceLink local href={href}>
        {children}
      </GlanceLink>
    );
  }

  return (
    <GlanceLink href={href} local={isLocalFileReference(href)}>
      <MarkdownExternalLink href={href}>{children}</MarkdownExternalLink>
    </GlanceLink>
  );
}

interface ExternalLinkMenuState {
  anchor: HTMLAnchorElement;
  canPreview: boolean;
  portalContainer: Element;
  url: string;
  x: number;
  y: number;
}

function MarkdownExternalLink({
  children,
  href,
}: {
  children: ReactNode;
  href: string;
}) {
  const { onOpenUrl } = useContext(MarkdownActionsContext);
  const [menu, setMenu] = useState<ExternalLinkMenuState | null>(null);

  return (
    <>
      <a
        className="underline underline-offset-2"
        href={href}
        onContextMenu={(event) => {
          const anchor = event.currentTarget;
          if (hasNonLinkTextSelection(anchor)) return;
          const target = resolveChatExternalUrl(href);
          if (!target) return;
          event.preventDefault();
          event.stopPropagation();
          setMenu({
            anchor,
            canPreview: canPreviewChatUrl(target),
            portalContainer: anchor.closest("dialog[open]") ?? document.body,
            url: target.href,
            x: event.clientX,
            y: event.clientY,
          });
        }}
        rel="noopener noreferrer"
        target="_blank"
      >
        {children}
      </a>
      {menu ? (
        <ChatLinkContextMenu
          anchor={menu.anchor}
          canPreview={menu.canPreview}
          onClose={() => setMenu(null)}
          onOpenPreview={onOpenUrl}
          portalContainer={menu.portalContainer}
          url={menu.url}
          x={menu.x}
          y={menu.y}
        />
      ) : null}
    </>
  );
}

const LOCAL_FILE_PATH_PATTERN =
  /\/(?:v0\/)?(?:document|artifact|playground)[-/]/i;

function isLocalFileReference(href: string) {
  if (
    href.startsWith("./") ||
    href.startsWith("../") ||
    href.startsWith("sandbox:") ||
    href.startsWith("file:")
  ) {
    return true;
  }
  if (!/^[a-z][a-z\d+.-]*:/i.test(href)) {
    return /(?:^|\/)[^/?#]+\.[a-z\d]{1,12}(?:[?#].*)?$/i.test(href);
  }
  try {
    const url = new URL(href);
    return (
      ["localhost", "127.0.0.1", "::1"].includes(url.hostname) &&
      LOCAL_FILE_PATH_PATTERN.test(url.pathname)
    );
  } catch {
    return false;
  }
}

interface MarkdownNode {
  children?: MarkdownNode[];
  type: string;
  url?: string;
  value?: string;
  data?: {
    hName: string;
    hProperties: { className: string };
  };
}

// Source IDs have no URL mapping in historical messages. Preserve the raw
// message and code examples; replace only rendered prose citations.
function unavailableCitationPlugin(label: string) {
  return () => (tree: MarkdownNode) => {
    const replace = (parent: MarkdownNode): void => {
      if (
        !parent.children ||
        parent.type === "code" ||
        parent.type === "inlineCode"
      )
        return;
      parent.children = parent.children.flatMap<MarkdownNode>((child) => {
        if (child.type !== "text" || !child.value) {
          replace(child);
          return [child];
        }
        return child.value
          .split(/(\uE200cite\uE202[^\uE200\uE201]*\uE201)/u)
          .map<MarkdownNode>((part, index) =>
            index % 2 === 1
              ? {
                  type: "unavailableCitation",
                  data: {
                    hName: "span",
                    hProperties: { className: "text-app-muted" },
                  },
                  children: [{ type: "text", value: label }],
                }
              : { type: "text", value: part },
          );
      });
    };
    replace(tree);
  };
}

interface MentionToken {
  actorId: string;
  /** Known from the message's mentions; unknown Actors keep the plain chip. */
  kind?: "agent" | "human";
  label: string;
  name: string;
  source: string;
}

interface SkillToken {
  key: string;
  label: string;
  manifestVersion: string;
  skillId: string;
  source: string;
  target?: string;
}

function prepareMentionContent(
  body: string,
  segments: readonly TeamHubMessageSegment[] | undefined,
  mentions: readonly TeamHubActorRef[],
  mentionTokens?: Readonly<Record<string, string>>,
) {
  const tokens = new Map<string, MentionToken>();
  const skills = new Map<string, SkillToken>();
  const documents = new Map<string, TeamHubMessageDocumentSegment>();
  const safeSegments = Array.isArray(segments) ? segments : undefined;
  const hasStructuredSegments = Boolean(
    safeSegments?.some(
      (segment) =>
        segment.type === "reference" ||
        segment.type === "skill" ||
        segment.type === "document",
    ),
  );
  if (!hasStructuredSegments) {
    for (const actor of mentions) {
      for (const label of teamHubActorMentionTokens(actor, mentionTokens)) {
        tokens.set(label, {
          actorId: actor.id,
          kind: actor.kind,
          label,
          name: actor.display_name,
          source: label,
        });
      }
    }
    return { body, documents, skills, tokens };
  }

  // Preserve each structured segment's position and identity through Markdown parsing.
  const literalTokens = new Set(
    body.match(/LINGER(?:MENTION|SKILL|DOCUMENT)\d+END/g) ?? [],
  );
  let tokenId = 0;
  let skillTokenId = 0;
  let documentTokenId = 0;
  const content = safeSegments!
    .map((segment, index) => {
      if (segment.type === "document") {
        let token = `LINGERDOCUMENT${documentTokenId++}END`;
        while (literalTokens.has(token))
          token = `LINGERDOCUMENT${documentTokenId++}END`;
        documents.set(token, segment);
        return token;
      }
      if (segment.type === "skill") {
        const rawContent = segment.content ?? "";
        let token = `LINGERSKILL${skillTokenId++}END`;
        while (literalTokens.has(token)) {
          token = `LINGERSKILL${skillTokenId++}END`;
        }
        skills.set(token, {
          key: `${segment.skill_id}:${segment.manifest_version}:${skillTokenId}`,
          label: rawContent.trim(),
          manifestVersion: segment.manifest_version,
          skillId: segment.skill_id,
          source: rawContent,
          target: segment.target,
        });
        return token;
      }
      if (segment.type !== "reference") return segment.content;
      // CLI senders drop the whitespace-only text between two mentions.
      const gap = safeSegments![index - 1]?.type === "reference" ? " " : "";
      const label = segment.content.trim();
      // Actor display names are at most 120 Unicode characters. Historical
      // senders could put an entire reply in this field; render that as prose
      // rather than hiding Markdown inside a single unwrappable mention.
      if (
        /[\r\n\u2028\u2029]/u.test(segment.content) ||
        [...label.replace(/^@/, "")].length > 120
      ) {
        return gap + segment.content;
      }
      let token = `LINGERMENTION${tokenId++}END`;
      while (literalTokens.has(token)) token = `LINGERMENTION${tokenId++}END`;
      const actor = mentions.find((item) => item.id === segment.target);
      tokens.set(token, {
        actorId: segment.target,
        kind: actor?.kind,
        label: label.startsWith("@") ? label : `@${label}`,
        name: actor?.display_name ?? label.replace(/^@/, ""),
        source: segment.content,
      });
      return gap + token;
    })
    .join("");
  return { body: content, documents, skills, tokens };
}

interface InlineLink {
  label: string;
  source: string;
  url: string;
}

function structuredReferencePlugin(
  linksByToken: Map<string, InlineLink>,
  highlightEveryone = false,
) {
  const tokens = [...linksByToken.keys()].sort(
    (first, second) => second.length - first.length,
  );
  const tokenPattern = tokens.length
    ? new RegExp(`(${tokens.map(escapeRegularExpression).join("|")})`, "g")
    : null;

  return () => (tree: MarkdownNode) => {
    if (tokenPattern || highlightEveryone) {
      replaceReferenceText(tree, linksByToken, tokenPattern, highlightEveryone);
    }
  };
}

function splitEveryoneTextNodes(text: string): MarkdownNode[] {
  const matches = findEveryoneMentionMatchesInPlainText(text);
  if (matches.length === 0) {
    return [{ type: "text", value: text }];
  }
  const nodes: MarkdownNode[] = [];
  let cursor = 0;
  for (const match of matches) {
    if (match.start > cursor) {
      nodes.push({ type: "text", value: text.slice(cursor, match.start) });
    }
    nodes.push({
      children: [{ type: "text", value: match.token }],
      type: "link",
      url: everyoneUrl,
    });
    cursor = match.end;
  }
  if (cursor < text.length) {
    nodes.push({ type: "text", value: text.slice(cursor) });
  }
  return nodes;
}

function replaceReferenceText(
  parent: MarkdownNode,
  linksByToken: Map<string, InlineLink>,
  tokenPattern: RegExp | null,
  highlightEveryone: boolean,
  inactive = false,
) {
  const literal =
    inactive ||
    parent.type === "code" ||
    parent.type === "inlineCode" ||
    parent.type === "link" ||
    parent.type === "linkReference";
  if (literal && parent.value && tokenPattern) {
    parent.value = parent.value.replace(
      tokenPattern,
      (token) => linksByToken.get(token)?.source ?? token,
    );
  }
  if (parent.url && tokenPattern) {
    parent.url = parent.url.replace(
      tokenPattern,
      (token) => linksByToken.get(token)?.source ?? token,
    );
  }
  if (!parent.children) return;

  parent.children = parent.children.flatMap<MarkdownNode>((child) => {
    if (child.type !== "text" || !child.value) {
      replaceReferenceText(
        child,
        linksByToken,
        tokenPattern,
        highlightEveryone,
        literal,
      );
      return [child];
    }

    if (!tokenPattern) {
      return !literal && highlightEveryone
        ? splitEveryoneTextNodes(child.value)
        : [child];
    }

    return child.value
      .split(tokenPattern)
      .filter(Boolean)
      .flatMap<MarkdownNode>((part) => {
        const link = linksByToken.get(part);
        if (link) {
          return !literal
            ? [
                {
                  children: [{ type: "text", value: link.label }],
                  type: "link",
                  url: link.url,
                },
              ]
            : [{ type: "text", value: link.source }];
        }
        return !literal && highlightEveryone
          ? splitEveryoneTextNodes(part)
          : [{ type: "text", value: part }];
      });
  });
}

function mentionUrl(actorId: string) {
  return `${mentionUrlPrefix}${encodeURIComponent(actorId)}`;
}

function documentUrl(documentId: string) {
  return `${documentUrlPrefix}${encodeURIComponent(documentId)}`;
}

function skillUrl(skillKey: string) {
  return `${skillUrlPrefix}${encodeURIComponent(skillKey)}`;
}

function escapeRegularExpression(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractCodeText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractCodeText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractCodeText(node.props.children);
  }
  return "";
}

function inspectCodeBlockChildren(children: ReactNode): {
  codeClassName?: string;
  language?: string;
  rawCode: string;
} {
  if (isValidElement<{ children?: ReactNode; className?: string }>(children)) {
    const codeClassName = children.props.className;
    const languageMatch = /\blanguage-([^\s]+)/i.exec(codeClassName ?? "");
    return {
      codeClassName,
      language: languageMatch?.[1]?.toLowerCase(),
      rawCode: extractCodeText(children.props.children),
    };
  }
  return { rawCode: extractCodeText(children) };
}

function CodeDownloadButton({
  code,
  language,
}: {
  code: string;
  language?: string;
}) {
  const t = useT();
  const [state, setState] =
    useState<keyof typeof codeDownloadMessages>("download");
  useEffect(() => {
    if (state === "download") return;
    const timer = setTimeout(
      () => setState("download"),
      state === "failed" ? 3000 : 1500,
    );
    return () => clearTimeout(timer);
  }, [state]);
  const label = t(codeDownloadMessages[state], {
    filename: codeBlockFilename(language),
  });
  return (
    <>
      {state === "failed" && (
        <span className="sr-only" role="alert">
          {label}
        </span>
      )}
      <button
        aria-label={label}
        className="message-code-action-btn"
        data-copied={state === "downloaded" ? "true" : undefined}
        onClick={() => {
          try {
            downloadCodeBlock(code, language);
            setState("downloaded");
          } catch {
            setState("failed");
          }
        }}
        title={label}
        type="button"
      >
        <Icon
          className={state === "failed" ? "text-app-danger" : undefined}
          icon={
            state === "downloaded"
              ? Tick02Icon
              : state === "failed"
                ? Alert02Icon
                : Download01Icon
          }
          size={14}
        />
      </button>
    </>
  );
}

/**
 * A fenced code block with language badge, line count, dynamic syntax
 * highlighting, long-block collapse (> 24 lines), and lazy inline Mermaid.
 */
function MarkdownCodeBlock({
  children,
  position,
}: {
  children: ReactNode;
  position?: QuotePosition;
}) {
  const preRef = useRef<HTMLPreElement>(null);
  const mountedRef = useRef(true);
  const { streaming: isStreamingMarkdown } = useContext(MarkdownLinksContext);
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">(
    "idle",
  );
  const [expanded, setExpanded] = useState(false);
  const [tokens, setTokens] = useState<readonly CodeToken[] | null>(null);
  const { isWrapped, toggleWrap } = useCodeBlockWrap();
  const t = useT();
  const copied = copyState === "copied";
  const copyFailed = copyState === "failed";
  const copyLabel = copied
    ? t(commonMessages.copied)
    : copyFailed
      ? t(commonMessages.copyFailed)
      : t(chatMessages.copyCode);

  const { codeClassName, language, rawCode } =
    inspectCodeBlockChildren(children);
  const normalizedCode = rawCode.endsWith("\n")
    ? rawCode.slice(0, -1)
    : rawCode;
  const lines = useMemo(
    () => (normalizedCode.length > 0 ? normalizedCode.split("\n") : []),
    [normalizedCode],
  );
  const lineCount = Math.max(1, lines.length);
  const collapsible = lines.length > CODE_COLLAPSE_THRESHOLD;
  const collapsed = collapsible && !expanded;
  const displayedCode = useMemo(
    () =>
      collapsed
        ? lines.slice(0, CODE_COLLAPSE_PREVIEW_LINES).join("\n")
        : normalizedCode,
    [collapsed, lines, normalizedCode],
  );
  const isMermaid = language === "mermaid";
  const isInfographic = language === "infographic";
  const quoteAction = (
    <BlockQuoteButton
      kind={isMermaid || isInfographic ? "diagram" : "code"}
      position={position}
    />
  );
  const canHighlight = Boolean(
    !isMermaid &&
    !isInfographic &&
    language &&
    HIGHLIGHT_LANGUAGE_PATTERN.test(language),
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (copyState === "idle") return;
    const timer = setTimeout(
      () => setCopyState("idle"),
      copyState === "failed" ? 3000 : 1500,
    );
    return () => clearTimeout(timer);
  }, [copyState]);

  useEffect(() => {
    if (!canHighlight || !language || isStreamingMarkdown) {
      setTokens((prev) => (prev === null ? prev : null));
      return;
    }
    let cancelled = false;
    void import("./code-block-highlight").then(({ tokenizeCode }) => {
      if (!cancelled) {
        setTokens(tokenizeCode(displayedCode, language));
      }
    });
    return () => {
      cancelled = true;
    };
  }, [canHighlight, displayedCode, isStreamingMarkdown, language]);

  const copyCode = () => {
    const text = normalizedCode || (preRef.current?.textContent ?? "");
    void writeClipboardText(text).then(
      () => {
        if (mountedRef.current) setCopyState("copied");
      },
      () => {
        if (mountedRef.current) setCopyState("failed");
      },
    );
  };

  const codeBlockElement = (
    <div
      className={`message-code-block${collapsed ? " is-collapsed" : ""}`}
      data-language={language}
    >
      <div className="message-code-header">
        <div className="message-code-meta overflow-hidden whitespace-nowrap">
          <span className="message-code-lang truncate">
            {language ?? t(chatMessages.codeBlockDefaultLabel)}
          </span>
          <span className="message-code-lines shrink-0">
            {t(chatMessages.codeLineCount, { count: lineCount })}
          </span>
        </div>
        <div className="message-code-actions">
          {quoteAction}
          {collapsible ? (
            <button
              aria-expanded={expanded}
              className="message-code-toggle"
              onClick={() => setExpanded((value) => !value)}
              type="button"
            >
              <Icon
                icon={expanded ? ArrowUp01Icon : ArrowDown01Icon}
                size={13}
              />
              <span>
                {t(
                  expanded
                    ? chatMessages.collapseCode
                    : chatMessages.expandCode,
                )}
              </span>
            </button>
          ) : null}
          {!isMermaid && (
            <CodeWrapToggle
              collapsible={collapsible}
              onToggle={toggleWrap}
              wrapped={isWrapped}
            />
          )}
          {!isMermaid && (
            <CodeDownloadButton code={normalizedCode} language={language} />
          )}
          {copyFailed ? (
            <span className="text-2xs text-app-danger" role="alert">
              {t(commonMessages.copyFailed)}
            </span>
          ) : null}
          <button
            aria-label={copyLabel}
            className="message-code-action-btn"
            data-copied={copied ? "true" : undefined}
            onClick={copyCode}
            title={copyLabel}
            type="button"
          >
            <Icon icon={copied ? Tick02Icon : Copy01Icon} size={14} />
          </button>
        </div>
      </div>
      <div className="message-code-body">
        <pre
          className={
            isWrapped
              ? "whitespace-pre-wrap break-words"
              : "whitespace-pre break-normal overflow-x-auto"
          }
          data-code-wrap={isWrapped ? "true" : "false"}
          ref={preRef}
          style={
            isWrapped
              ? {
                  overflowWrap: "anywhere",
                  whiteSpace: "pre-wrap",
                  wordBreak: "break-word",
                }
              : {
                  overflowWrap: "normal",
                  whiteSpace: "pre",
                  wordBreak: "normal",
                }
          }
        >
          <code
            className={[
              codeClassName,
              isWrapped
                ? "whitespace-pre-wrap break-words"
                : "whitespace-pre break-normal",
            ]
              .filter(Boolean)
              .join(" ")}
            data-code-wrap={isWrapped ? "true" : "false"}
            style={
              isWrapped
                ? {
                    overflowWrap: "anywhere",
                    whiteSpace: "pre-wrap",
                    wordBreak: "break-word",
                  }
                : {
                    overflowWrap: "normal",
                    whiteSpace: "pre",
                    wordBreak: "normal",
                  }
            }
          >
            {tokens
              ? tokens.map((token, index) =>
                  token.kind === "plain" ? (
                    token.value
                  ) : (
                    <span className={`chat-code-tok-${token.kind}`} key={index}>
                      {token.value}
                    </span>
                  ),
                )
              : displayedCode}
          </code>
        </pre>
        {collapsed ? (
          <div aria-hidden="true" className="message-code-fade" />
        ) : null}
      </div>
      {collapsed ? (
        <button
          className="message-code-expand-footer"
          onClick={() => setExpanded(true)}
          type="button"
        >
          {t(chatMessages.showAllLines, { count: lineCount })}
        </button>
      ) : null}
    </div>
  );

  if (isMermaid) {
    return (
      <Suspense fallback={codeBlockElement}>
        <InlineMermaidBlock
          quoteAction={quoteAction}
          code={normalizedCode}
          copied={copied}
          copyLabel={copyLabel}
          lineCount={lineCount}
          onCopy={copyCode}
        />
      </Suspense>
    );
  }

  if (isInfographic) {
    return (
      <Suspense fallback={codeBlockElement}>
        <InlineInfographicBlock
          code={normalizedCode}
          copied={copied}
          copyLabel={copyLabel}
          lineCount={lineCount}
          onCopy={copyCode}
          quoteAction={quoteAction}
          streaming={Boolean(isStreamingMarkdown)}
        />
      </Suspense>
    );
  }

  return codeBlockElement;
}

function extractMentionQualifier(
  label: string,
  name: string,
): string | undefined {
  const base = formatTeamHubMentionToken({
    display_name: name,
    id: "",
    kind: "agent",
    tenant_id: "",
  });
  if (!label.startsWith(`${base} (`) || !label.endsWith(")")) return undefined;
  const qualifier = label.slice(base.length + 2, -1).trim();
  return qualifier || undefined;
}

/**
 * An Agent mention reads as the Agent itself: its avatar and name, the name
 * in the avatar's background colour (darkened when too light to read) on a
 * faint tint of it.
 */
function AgentMention({
  actorId,
  label,
  name,
  onOpen,
}: {
  actorId: string;
  /** The written mention, so assistive tech still hears "@Name". */
  label: string;
  name: string;
  onOpen?: () => void;
}) {
  const style = useAgentMentionStyle(actorId, name);
  const qualifier = extractMentionQualifier(label, name);
  const content = (
    <>
      <span aria-hidden="true" className="shrink-0">
        <ActorAvatar
          actorId={actorId}
          kind="agent"
          name={name}
          showTitle={false}
          size="micro"
        />
      </span>
      <span className="min-w-0 truncate">{name}</span>
      {qualifier ? (
        <span
          className="shrink-0 text-[0.85em] font-normal opacity-75"
          data-mention-qualifier={qualifier}
        >
          ({qualifier})
        </span>
      ) : null}
    </>
  );
  return onOpen ? (
    <button
      aria-label={label}
      className="agent-mention max-w-full overflow-hidden"
      data-actor-id={actorId}
      onClick={onOpen}
      style={style}
      type="button"
    >
      {content}
    </button>
  ) : (
    <mark
      aria-label={label}
      className="agent-mention max-w-full overflow-hidden"
      data-actor-id={actorId}
      style={style}
    >
      {content}
    </mark>
  );
}
