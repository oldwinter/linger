import { PlayIcon } from "@hugeicons/core-free-icons";
import type { ReactNode } from "react";

import { Icon } from "@/components/ui/icon";

import type { ArtifactFileKind } from "./artifact-file-kind";
import {
  resolveFileCardKind,
  resolveFileExtensionBadge,
  type FileCardKind,
} from "./file-card-kind";

const SPREADSHEET_ROWS = [0, 1, 2, 3] as const;
const ZIPPER_TEETH = [0, 1, 2, 3, 4, 5] as const;
const SPROCKET_SLOTS = [0, 1, 2, 3, 4] as const;
const AUDIO_BAR_INDICES = [0, 1, 2, 3, 4, 5, 6] as const;

const stageModifierByKind: Record<FileCardKind, string> = {
  pdf: "mini-pdf",
  word: "mini-word",
  spreadsheet: "mini-sheet",
  presentation: "mini-ppt",
  markdown: "mini-md",
  code: "mini-code",
  html: "mini-html",
  archive: "mini-zip",
  video: "mini-vid",
  image: "mini-img",
  audio: "mini-audio-fb",
  generic: "mini-generic",
};

function PdfMiniature({ badge }: { badge: string }) {
  return (
    <>
      <span className="mini-back mini-doc-back" />
      <span className="mini-front mini-doc-front">
        <span className="mini-pdf-head">
          <span className="mini-badge-text" data-badge={badge} />
          <span className="mini-pdf-dot" />
        </span>
        <span className="mini-pdf-body">
          <span className="mini-bar strong mini-w-82" />
          <span className="mini-bar mini-w-94" />
          <span className="mini-bar mini-w-70" />
          <span className="mini-bar tint" />
          <span className="mini-bar mini-w-62" />
        </span>
      </span>
    </>
  );
}

function WordMiniature({ badge }: { badge: string }) {
  return (
    <>
      <span className="mini-back mini-doc-back" />
      <span className="mini-front mini-doc-front">
        <span className="mini-word-top">
          <span className="mini-word-mark" data-badge="W" />
          <span className="mini-word-lines">
            <span className="mini-bar strong mini-word-bar-strong mini-w-90" />
            <span className="mini-bar mini-word-bar-mid mini-w-66" />
          </span>
        </span>
        <span className="mini-word-callout" />
        <span className="mini-bar mini-word-bar-soft mini-w-92" />
        <span className="mini-bar mini-word-bar-soft mini-w-72" />
        <span className="mini-word-tag mini-badge-text" data-badge={badge} />
      </span>
    </>
  );
}

function SpreadsheetMiniature({ badge }: { badge: string }) {
  return (
    <>
      <span className="mini-back mini-doc-back" />
      <span className="mini-front mini-doc-front">
        <span className="mini-sheet-head">
          <span className="mini-badge-text" data-badge={badge} />
        </span>
        <span className="mini-grid">
          {SPREADSHEET_ROWS.map((row) => (
            <span className="contents" key={row}>
              <span className="mini-cell is-col">
                <span className="mini-cell-bar w50" />
              </span>
              <span className={row === 1 ? "mini-cell is-hi" : "mini-cell"}>
                <span className="mini-cell-bar" />
              </span>
              <span className="mini-cell">
                <span className="mini-cell-bar w50" />
              </span>
            </span>
          ))}
        </span>
      </span>
    </>
  );
}

function PresentationMiniature({ badge }: { badge: string }) {
  return (
    <>
      <span className="mini-back mini-ppt-back" />
      <span className="mini-front mini-ppt-front">
        <span className="mini-ppt-top">
          <span className="mini-ppt-pill mini-badge-text" data-badge={badge} />
          <span className="mini-ppt-hline" />
        </span>
        <span className="mini-ppt-body">
          <span className="mini-ppt-bullets">
            <span className="mini-bar strong mini-ppt-bar-strong mini-w-90" />
            <span className="mini-bar mini-ppt-bar-soft mini-w-76" />
            <span className="mini-bar mini-ppt-bar-soft mini-w-62" />
          </span>
          <span className="mini-ppt-chart">
            <span className="mini-ppt-col is-1" />
            <span className="mini-ppt-col is-2" />
            <span className="mini-ppt-col is-3" />
          </span>
        </span>
      </span>
    </>
  );
}

function MarkdownMiniature({ badge }: { badge: string }) {
  return (
    <>
      <span className="mini-back mini-doc-back" />
      <span className="mini-front mini-doc-front">
        <span className="mini-md-h1">
          <span className="mini-md-hash mini-badge-text" data-badge="#" />
          <span className="mini-bar strong mini-md-bar-strong mini-w-74" />
        </span>
        <span className="mini-bar mini-md-bar-body mini-w-92" />
        <span className="mini-md-quote">
          <span className="mini-bar mini-md-bar-quote-a mini-w-86" />
          <span className="mini-bar mini-md-bar-quote-b mini-w-64" />
        </span>
        <span className="mini-md-tag mini-badge-text" data-badge={badge} />
      </span>
    </>
  );
}

function CodeMiniature({ badge }: { badge: string }) {
  return (
    <>
      <span className="mini-back mini-doc-back" />
      <span className="mini-front mini-doc-front">
        <span className="mini-code-chrome">
          <span className="mini-dots">
            <span />
            <span />
            <span />
          </span>
          <span className="mini-code-ext mini-badge-text" data-badge={badge} />
        </span>
        <span className="mini-code-line">
          <span className="mini-tok is-purple is-w14" />
          <span className="mini-tok is-blue is-w20" />
        </span>
        <span className="mini-code-line is-indent-1">
          <span className="mini-tok is-green is-w10" />
          <span className="mini-tok is-amber is-w22" />
        </span>
        <span className="mini-code-line is-indent-1">
          <span className="mini-tok is-slate is-w18" />
          <span className="mini-tok is-purple is-w10" />
        </span>
        <span className="mini-code-line is-indent-2">
          <span className="mini-tok is-green is-w24" />
        </span>
        <span className="mini-code-line">
          <span className="mini-tok is-muted is-w12" />
        </span>
      </span>
    </>
  );
}

function HtmlMiniature({ badge }: { badge: string }) {
  return (
    <>
      <span className="mini-back mini-html-back" />
      <span className="mini-front mini-html-front">
        <span className="mini-html-bar">
          <span className="mini-dots">
            <span />
            <span />
            <span />
          </span>
          <span className="mini-html-url" />
        </span>
        <span className="mini-html-canvas">
          <span className="mini-html-hero mini-badge-text" data-badge={badge} />
          <span className="mini-html-cols">
            <span className="mini-html-box" />
            <span className="mini-html-box" />
          </span>
        </span>
      </span>
    </>
  );
}

function ArchiveMiniature({ badge }: { badge: string }) {
  return (
    <>
      <span className="mini-back mini-doc-back" />
      <span className="mini-front mini-doc-front">
        <span className="mini-zipper-track">
          {ZIPPER_TEETH.map((index) => (
            <span className="mini-zip-tooth" key={index} />
          ))}
          <span className="mini-zip-pull" />
        </span>
        <span className="mini-zip-tag mini-badge-text" data-badge={badge} />
      </span>
    </>
  );
}

function VideoMiniature({ badge }: { badge: string }) {
  return (
    <>
      <span className="mini-back mini-vid-back" />
      <span className="mini-front mini-vid-front">
        <span className="mini-sprockets">
          {SPROCKET_SLOTS.map((index) => (
            <span key={index} />
          ))}
        </span>
        <span className="mini-vid-center">
          <span className="mini-play-tri">
            <Icon className="mini-play-icon" icon={PlayIcon} size={9} />
          </span>
        </span>
        <span className="mini-sprockets">
          {SPROCKET_SLOTS.map((index) => (
            <span key={index} />
          ))}
        </span>
        <span className="mini-vid-ext mini-badge-text" data-badge={badge} />
      </span>
    </>
  );
}

function ImageMiniature({ badge }: { badge: string }) {
  return (
    <>
      <span className="mini-back mini-doc-back" />
      <span className="mini-front mini-doc-front">
        <span className="mini-img-frame">
          <span className="mini-img-sun" />
          <span className="mini-img-mtn" />
        </span>
        <span className="mini-img-tag mini-badge-text" data-badge={badge} />
      </span>
    </>
  );
}

function AudioMiniature({ badge }: { badge: string }) {
  return (
    <>
      <span className="mini-back mini-doc-back" />
      <span className="mini-front mini-doc-front">
        <span className="mini-audio-bars">
          {AUDIO_BAR_INDICES.map((index) => (
            <span key={index} />
          ))}
        </span>
        <span className="mini-audio-tag mini-badge-text" data-badge={badge} />
      </span>
    </>
  );
}

function GenericMiniature({ badge }: { badge: string }) {
  return (
    <>
      <span className="mini-back mini-doc-back" />
      <span className="mini-front mini-doc-front">
        <span
          className="mini-generic-pill mini-badge-text"
          data-badge={badge}
        />
        <span className="mini-generic-lines">
          <span className="mini-bar strong mini-generic-bar-strong mini-w-86" />
          <span className="mini-bar mini-generic-bar-soft mini-w-94" />
          <span className="mini-bar mini-generic-bar-soft mini-w-68" />
        </span>
      </span>
    </>
  );
}

const miniatureRenderers: Record<FileCardKind, (badge: string) => ReactNode> = {
  pdf: (badge) => <PdfMiniature badge={badge} />,
  word: (badge) => <WordMiniature badge={badge} />,
  spreadsheet: (badge) => <SpreadsheetMiniature badge={badge} />,
  presentation: (badge) => <PresentationMiniature badge={badge} />,
  markdown: (badge) => <MarkdownMiniature badge={badge} />,
  code: (badge) => <CodeMiniature badge={badge} />,
  html: (badge) => <HtmlMiniature badge={badge} />,
  archive: (badge) => <ArchiveMiniature badge={badge} />,
  video: (badge) => <VideoMiniature badge={badge} />,
  image: (badge) => <ImageMiniature badge={badge} />,
  audio: (badge) => <AudioMiniature badge={badge} />,
  generic: (badge) => <GenericMiniature badge={badge} />,
};

/**
 * 12 crafted miniature carrier silhouettes with uppercase extension badges,
 * matching the PC x Mobile file card redesign 1:1 (no repeated truncated title).
 * Decorative labels render via CSS `attr()` so screen readers, copy-paste, and
 * text queries never collide with the card's real title/subtitle text nodes.
 */
export function FileCoverArt({
  cardKind,
  explicitKind,
  mediaType,
  name,
  sourceFilename = name,
}: {
  cardKind?: FileCardKind;
  explicitKind?: ArtifactFileKind;
  mediaType?: string;
  name: string;
  sourceFilename?: string;
}) {
  const kind =
    cardKind ?? resolveFileCardKind(sourceFilename, mediaType, explicitKind);
  const badge = resolveFileExtensionBadge(sourceFilename, kind, mediaType);

  return (
    <span
      aria-hidden="true"
      className={`card-file-cover-stage ${stageModifierByKind[kind]}`}
      data-ext={badge}
      data-kind={kind}
    >
      {miniatureRenderers[kind](badge)}
    </span>
  );
}
