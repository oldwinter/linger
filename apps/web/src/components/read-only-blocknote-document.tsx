import "@blocknote/mantine/style.css";
import "./read-only-blocknote-document.css";
import "./knowledge-document.css";

import {
  BlockNoteEditor,
  BlockNoteSchema,
  defaultBlockSpecs,
  type Block,
  type PartialBlock,
} from "@blocknote/core";
import { BlockNoteView } from "@blocknote/mantine";
import { useCreateBlockNote } from "@blocknote/react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef } from "react";
import { useKnowledgeTranslation } from "./use-knowledge-translation";
import { useTheme } from "@/app/theme";
import { createKnowledgeReadingExtension } from "./knowledge-reading-extension";
import { documentEditorMessages } from "@/features/rooms/documents/document-editor.messages";
import { roomDocumentCodeBlockSpec } from "@/features/rooms/documents/room-document-mermaid-code-block";
import { isWikiCitationHref } from "@/features/wiki/wiki-citation-links";
import { DocumentBodySkeleton } from "@/features/rooms/documents/document-body-skeleton";
import type { Translate } from "@/i18n/language";
import { useT } from "@/i18n/use-translation";

import {
  extractReadOnlyKnowledgeMetadata,
  isSafeProvenanceHref,
  parseProvenanceLineAnchor,
  prepareReadOnlyMarkdown,
  type ReadOnlyKnowledgeMetadata,
  type ReadOnlyMarkdownPresentation,
  type ReadOnlyWikiLintWarning,
} from "./read-only-markdown-presentation";

const WikiLintStrip = lazy(() =>
  import("./wiki-lint-strip").then((module) => ({
    default: module.WikiLintStrip,
  })),
);

const EMPTY_KNOWLEDGE_METADATA: ReadOnlyKnowledgeMetadata = {
  sources: {},
  lintWarnings: [],
};

const PROVENANCE_HIGHLIGHT_CLASS = "read-only-provenance-target-highlight";

const knowledgeSchema = BlockNoteSchema.create({
  blockSpecs: { ...defaultBlockSpecs, codeBlock: roomDocumentCodeBlockSpec },
});

export interface ReadOnlyBlockNoteDocumentProps {
  ariaLabel: string;
  assetBaseUrl?: string;
  markdown: string;
  presentation?: ReadOnlyMarkdownPresentation;
  documentTitle?: string;
  pageResource?: string;
  hiddenSectionTitles?: readonly string[];
  resolveLink?: (reference: string) => string | null | undefined;
  onRequestLintFix?: (
    warning: ReadOnlyWikiLintWarning,
    correctionPrompt: string,
  ) => void | Promise<void>;
}

export function ReadOnlyBlockNoteDocument(
  props: ReadOnlyBlockNoteDocumentProps,
) {
  const pageT = useKnowledgeTranslation(
    props.presentation === "knowledge" ? props.markdown : "",
  );
  if (!pageT) return <DocumentBodySkeleton />;
  return <ReadOnlyEditor {...props} pageT={pageT} />;
}

function ReadOnlyEditor({
  pageT,
  ariaLabel,
  assetBaseUrl,
  markdown,
  presentation = "default",
  documentTitle,
  pageResource,
  hiddenSectionTitles,
  resolveLink,
  onRequestLintFix,
}: ReadOnlyBlockNoteDocumentProps & { pageT: Translate }) {
  const t = useT();
  const { resolved: theme } = useTheme();
  const mediaOmitted = t(documentEditorMessages.embeddedMediaOmitted);
  const articleRef = useRef<HTMLElement | null>(null);

  const knowledgeMetadata = useMemo(
    () =>
      presentation === "knowledge"
        ? extractReadOnlyKnowledgeMetadata(markdown)
        : EMPTY_KNOWLEDGE_METADATA,
    [markdown, presentation],
  );
  const effectivePageResource =
    pageResource?.trim() || knowledgeMetadata.pageResource;

  const initialContent = useMemo(
    () =>
      parseSafeMarkdown(
        markdown,
        mediaOmitted,
        assetBaseUrl,
        presentation,
        documentTitle,
        hiddenSectionTitles,
        resolveLink,
        effectivePageResource,
      ),
    [
      assetBaseUrl,
      markdown,
      mediaOmitted,
      presentation,
      documentTitle,
      hiddenSectionTitles,
      resolveLink,
      effectivePageResource,
    ],
  );
  const editor = useCreateBlockNote(
    {
      initialContent,
      ...(presentation === "knowledge"
        ? {
            extensions: [createKnowledgeReadingExtension({ pageT })],
            schema: knowledgeSchema,
          }
        : {}),
    },
    [initialContent, presentation, pageT],
  );

  const jumpToLineRange = useCallback(
    (startLine: number, endLine?: number): boolean => {
      const root = articleRef.current;
      if (!root) return false;
      const blocks = Array.from(
        root.querySelectorAll<HTMLElement>(".bn-editor .bn-block-outer"),
      );
      if (blocks.length === 0) return false;

      const targetBlock = findBlockForMarkdownLine(
        markdown,
        blocks,
        startLine,
        endLine,
      );
      if (!targetBlock) return false;

      for (const block of blocks) {
        block.classList.remove(PROVENANCE_HIGHLIGHT_CLASS);
        block.removeAttribute("data-provenance-highlighted");
      }
      targetBlock.classList.add(PROVENANCE_HIGHLIGHT_CLASS);
      targetBlock.setAttribute("data-provenance-highlighted", "true");
      if (typeof targetBlock.scrollIntoView === "function") {
        const reducedMotion =
          typeof window !== "undefined" &&
          typeof window.matchMedia === "function" &&
          window.matchMedia("(prefers-reduced-motion: reduce)").matches;
        targetBlock.scrollIntoView({
          behavior: reducedMotion ? "auto" : "smooth",
          block: "center",
        });
      }
      return true;
    },
    [markdown],
  );

  useEffect(() => {
    if (presentation !== "knowledge") return;
    const root = articleRef.current;
    if (!root) return;

    const sourceHrefs = new Set<string>();
    for (const source of Object.values(knowledgeMetadata.sources)) {
      sourceHrefs.add(source.href);
      const resolved = resolveLink?.(source.href);
      if (typeof resolved === "string" && resolved.trim()) {
        sourceHrefs.add(resolved.trim());
      }
    }

    const anchors =
      root.querySelectorAll<HTMLAnchorElement>(".bn-editor a[href]");
    for (const anchor of anchors) {
      const href = anchor.getAttribute("href")?.trim() ?? "";
      const text = anchor.textContent?.trim() ?? "";
      if (
        sourceHrefs.has(href) ||
        isWikiCitationHref(href) ||
        href.startsWith("#L") ||
        (isSafeProvenanceHref(href) &&
          parseProvenanceLineAnchor(href) !== null) ||
        /^R\d+$/u.test(text)
      ) {
        anchor.setAttribute("data-provenance-chip", "true");
      }
    }
  }, [initialContent, knowledgeMetadata.sources, presentation, resolveLink]);

  useEffect(() => {
    if (presentation !== "knowledge" || typeof window === "undefined") return;
    const applyHashLineAnchor = () => {
      const hash = window.location.hash;
      if (!hash.startsWith("#L")) return;
      const range = parseProvenanceLineAnchor(hash);
      if (!range) return;
      jumpToLineRange(range.startLine, range.endLine);
    };
    applyHashLineAnchor();
    window.addEventListener("hashchange", applyHashLineAnchor);
    return () => {
      window.removeEventListener("hashchange", applyHashLineAnchor);
    };
  }, [initialContent, jumpToLineRange, presentation]);

  useEffect(() => {
    if (presentation !== "knowledge") return;
    const root = articleRef.current;
    if (!root) return;

    const normalizedEffectiveResource = effectivePageResource
      ?.trim()
      .replace(/^\/+/u, "")
      .toLowerCase();

    const handleArticleClick = (event: globalThis.MouseEvent) => {
      const anchor =
        event.target instanceof Element
          ? event.target.closest("a[href]")
          : null;
      if (!(anchor instanceof HTMLAnchorElement)) return;
      const href = anchor.getAttribute("href")?.trim() ?? "";
      const isSamePageResourceAnchor =
        Boolean(normalizedEffectiveResource) &&
        href.split("#")[0]?.trim().replace(/^\/+/u, "").toLowerCase() ===
          normalizedEffectiveResource &&
        href.includes("#L");
      if (!href.startsWith("#L") && !isSamePageResourceAnchor) return;
      const range = parseProvenanceLineAnchor(href);
      if (!range) return;
      event.preventDefault();
      event.stopPropagation();
      jumpToLineRange(range.startLine, range.endLine);
    };

    root.addEventListener("click", handleArticleClick);
    return () => {
      root.removeEventListener("click", handleArticleClick);
    };
  }, [effectivePageResource, jumpToLineRange, presentation]);

  return (
    <article
      aria-label={ariaLabel}
      className={
        presentation === "knowledge"
          ? "read-only-blocknote-document read-only-blocknote-document--knowledge"
          : "read-only-blocknote-document"
      }
      data-content-renderer="blocknote"
      data-editable="false"
      data-knowledge-presentation={
        presentation === "knowledge" ? "true" : undefined
      }
      ref={articleRef}
    >
      {presentation === "knowledge" &&
      knowledgeMetadata.lintWarnings.length > 0 ? (
        <Suspense fallback={null}>
          <WikiLintStrip
            documentTitle={documentTitle}
            key={effectivePageResource ?? documentTitle}
            onJumpToLine={jumpToLineRange}
            onRequestFix={onRequestLintFix}
            pageResource={effectivePageResource}
            resolveLink={resolveLink}
            sources={knowledgeMetadata.sources}
            warnings={knowledgeMetadata.lintWarnings}
          />
        </Suspense>
      ) : null}
      <BlockNoteView
        className="read-only-blocknote-document__view"
        comments={false}
        editable={false}
        editor={editor}
        emojiPicker={false}
        filePanel={false}
        formattingToolbar={false}
        linkToolbar={false}
        sideMenu={false}
        slashMenu={false}
        tableHandles={false}
        theme={theme}
      />
    </article>
  );
}

function parseSafeMarkdown(
  markdown: string,
  mediaOmitted: string,
  assetBaseUrl?: string,
  presentation: ReadOnlyMarkdownPresentation = "default",
  documentTitle?: string,
  hiddenSectionTitles?: readonly string[],
  resolveLink?: ReadOnlyBlockNoteDocumentProps["resolveLink"],
  effectivePageResource?: string,
): PartialBlock[] {
  const parser = BlockNoteEditor.create();
  try {
    const blocks = sanitizeEmbeddedContent(
      parser.tryParseMarkdownToBlocks(
        prepareReadOnlyMarkdown(
          markdown,
          presentation,
          documentTitle,
          hiddenSectionTitles,
          presentation === "knowledge" ? { provenanceChips: true } : undefined,
        ),
      ),
      mediaOmitted,
      assetBaseUrl,
      presentation,
      resolveLink,
      effectivePageResource,
    );
    return blocks.length ? blocks : [{ type: "paragraph", content: "" }];
  } finally {
    parser.unmount();
  }
}

function sanitizeEmbeddedContent(
  blocks: Block[],
  /** Shown in place of media the reader cannot load. */
  mediaOmitted: string,
  assetBaseUrl: string | undefined,
  presentation: ReadOnlyMarkdownPresentation,
  resolveLink?: ReadOnlyBlockNoteDocumentProps["resolveLink"],
  effectivePageResource?: string,
): PartialBlock[] {
  return blocks.map((block) => {
    if (block.type === "image") {
      const props = block.props as {
        caption?: string;
        name?: string;
        url?: string;
      };
      const resolvedUrl = resolveEmbeddedImageUrl(props.url, assetBaseUrl);
      if (resolvedUrl) {
        return {
          ...block,
          props: { ...block.props, url: resolvedUrl },
        };
      }
      return {
        content: props.caption || props.name || mediaOmitted,
        type: "paragraph",
      };
    }

    if (
      block.type === "audio" ||
      block.type === "file" ||
      block.type === "video"
    ) {
      const props = block.props as { caption?: string; name?: string };
      return {
        content: props.caption || props.name || mediaOmitted,
        type: "paragraph",
      };
    }

    return {
      ...block,
      children: sanitizeEmbeddedContent(
        block.children,
        mediaOmitted,
        assetBaseUrl,
        presentation,
        resolveLink,
        effectivePageResource,
      ),
      content: sanitizeInlineLinks(
        block.content,
        assetBaseUrl,
        presentation,
        resolveLink,
        effectivePageResource,
      ),
    } as PartialBlock;
  });
}

function isForbiddenLinkProtocol(reference: string): boolean {
  const trimmed = reference.trim();
  // eslint-disable-next-line no-control-regex -- reject control-char protocol obfuscation
  const stripped = trimmed.replace(/[\u0000-\u0020]+/gu, "").toLowerCase();
  return (
    stripped.startsWith("//") ||
    stripped.startsWith("\\") ||
    stripped.startsWith("/\\") ||
    stripped.startsWith("javascript:") ||
    stripped.startsWith("data:") ||
    stripped.startsWith("vbscript:") ||
    stripped.startsWith("file:")
  );
}

function sanitizeInlineLinks(
  content: Block["content"],
  assetBaseUrl: string | undefined,
  presentation: ReadOnlyMarkdownPresentation,
  resolveLink?: ReadOnlyBlockNoteDocumentProps["resolveLink"],
  effectivePageResource?: string,
): Block["content"] {
  if (!Array.isArray(content)) {
    if (content?.type !== "tableContent") return content;
    return {
      ...content,
      rows: content.rows.map((row) => ({
        ...row,
        cells: row.cells.map((cell) =>
          Array.isArray(cell)
            ? sanitizeInlineLinks(
                cell,
                assetBaseUrl,
                presentation,
                resolveLink,
                effectivePageResource,
              )
            : {
                ...cell,
                content: sanitizeInlineLinks(
                  cell.content,
                  assetBaseUrl,
                  presentation,
                  resolveLink,
                  effectivePageResource,
                ),
              },
        ),
      })),
    } as Block["content"];
  }
  const normalizedEffectiveResource = effectivePageResource
    ?.trim()
    .replace(/^\/+/u, "")
    .toLowerCase();
  return content.flatMap((item) => {
    if (item.type !== "link") return item;
    const rawHref = item.href.trim();
    if (isForbiddenLinkProtocol(rawHref)) {
      return item.content;
    }

    // Same-page line anchors (`#L18`, `#L18-27`), same-page resource line
    // anchors, and in-app Room citation links stay clickable even when a
    // page-only `resolveLink` callback returns null.
    const isSamePageLineAnchor =
      rawHref.startsWith("#L") && parseProvenanceLineAnchor(rawHref) !== null;
    const isSamePageResourceLineAnchor =
      Boolean(normalizedEffectiveResource) &&
      rawHref.split("#")[0]?.trim().replace(/^\/+/u, "").toLowerCase() ===
        normalizedEffectiveResource &&
      parseProvenanceLineAnchor(rawHref) !== null;
    const isCitationLink = isWikiCitationHref(rawHref);

    if (isSamePageResourceLineAnchor) {
      return { ...item, href: rawHref };
    }

    const resolved = resolveLink?.(rawHref);
    if (typeof resolved === "string") {
      if (isForbiddenLinkProtocol(resolved)) return item.content;
      return { ...item, href: resolved };
    }
    if (isSamePageLineAnchor || isCitationLink) {
      return { ...item, href: rawHref };
    }
    if (resolved === null) return item.content;
    if (!isRelativeReference(rawHref)) return item;
    if (
      presentation === "knowledge" &&
      isSafeProvenanceHref(rawHref) &&
      (rawHref.includes("#L") || /\.md(?:#|$)/iu.test(rawHref))
    ) {
      return { ...item, href: rawHref };
    }
    const href = resolvePreviewAssetUrl(rawHref, assetBaseUrl);
    if (href) return { ...item, href };
    if (
      presentation === "knowledge" &&
      !assetBaseUrl &&
      isSafeProvenanceHref(rawHref)
    ) {
      return { ...item, href: rawHref };
    }
    return item.content;
  });
}

function normalizeTextForLineMatch(text: string): string {
  return text
    .replace(/^\s{0,3}(?:#{1,6}\s+|[-+*]\s+|\d+[.)]\s+|>\s+)/u, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/gu, "$1")
    .replace(/\^\[[^\]]+\]/gu, "")
    .replace(/[*_`~]/gu, "")
    .replace(/\s+/gu, " ")
    .trim()
    .toLowerCase();
}

function stripFrontmatterLines(lines: readonly string[]): readonly string[] {
  const first = lines.findIndex((line) => line.trim() !== "");
  if (first < 0 || lines[first]?.trim() !== "---") return lines;
  for (let index = first + 1; index < lines.length; index += 1) {
    if (/^(?:---|\.\.\.)\s*$/u.test(lines[index]?.trim() ?? "")) {
      return lines.slice(index + 1);
    }
  }
  return lines;
}

function findBlockForMarkdownLine(
  markdown: string,
  blocks: readonly HTMLElement[],
  startLine: number,
  endLine?: number,
): HTMLElement | null {
  const allLines = markdown.replace(/^\uFEFF/u, "").split(/\r?\n/u);
  const bodyLines = stripFrontmatterLines(allLines);
  const upperLine = Math.max(startLine, endLine ?? startLine);

  const candidateSnippets: string[] = [];
  for (const sourceLines of [bodyLines, allLines]) {
    for (
      let lineNumber = startLine;
      lineNumber <= Math.min(upperLine, sourceLines.length);
      lineNumber += 1
    ) {
      const normalized = normalizeTextForLineMatch(
        sourceLines[lineNumber - 1] ?? "",
      );
      if (normalized.length >= 4) {
        candidateSnippets.push(normalized);
      }
    }
  }

  for (const snippet of candidateSnippets) {
    const matched = blocks.find((block) =>
      normalizeTextForLineMatch(block.textContent ?? "").includes(snippet),
    );
    if (matched) return matched;
  }

  const totalLines = Math.max(1, bodyLines.length);
  const ratio = Math.min(1, Math.max(0, (startLine - 1) / totalLines));
  const fallbackIndex = Math.min(
    blocks.length - 1,
    Math.floor(ratio * blocks.length),
  );
  return blocks[fallbackIndex] ?? null;
}

function isRelativeReference(reference: string) {
  const trimmed = reference.trim();
  return Boolean(
    trimmed &&
    !trimmed.startsWith("/") &&
    !trimmed.startsWith("\\") &&
    !trimmed.startsWith("#") &&
    !/^[a-z][a-z\d+.-]*:/i.test(trimmed),
  );
}

function resolveEmbeddedImageUrl(
  reference: string | undefined,
  assetBaseUrl: string | undefined,
) {
  const trimmed = reference?.trim();
  const header = /^data:image\/(?:png|jpeg|gif|webp);base64,/i.exec(
    trimmed ?? "",
  );
  if (trimmed && header) {
    const payload = trimmed.slice(header[0].length);
    if (
      payload.length > 0 &&
      payload.length % 4 === 0 &&
      /^[A-Za-z0-9+/]*={0,2}$/.test(payload)
    ) {
      return trimmed;
    }
    return undefined;
  }
  return resolvePreviewAssetUrl(reference, assetBaseUrl);
}

function resolvePreviewAssetUrl(
  reference: string | undefined,
  assetBaseUrl: string | undefined,
) {
  if (!reference || !assetBaseUrl) return undefined;
  const trimmed = reference.trim();
  if (!isRelativeReference(trimmed)) {
    return undefined;
  }

  try {
    const base = new URL(assetBaseUrl);
    const candidate = new URL(trimmed, base);
    const marker = "/v0/document-previews/";
    const markerIndex = base.pathname.indexOf(marker);
    const tokenEnd = base.pathname.indexOf("/", markerIndex + marker.length);
    if (markerIndex < 0 || tokenEnd < 0) return undefined;
    const snapshotRoot = base.pathname.slice(0, tokenEnd + 1);
    if (
      candidate.origin !== base.origin ||
      !candidate.pathname.startsWith(snapshotRoot)
    ) {
      return undefined;
    }
    return candidate.toString();
  } catch {
    return undefined;
  }
}
