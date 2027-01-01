import { describe, expect, it } from "vitest";

import { translate } from "@/i18n/language";

import {
  artifactFileKind,
  artifactFileTypeLabel,
  resolveWorkspaceFileIconKind,
} from "./artifact-file-kind";
import {
  resolveFileCardKind,
  resolveFileExtensionBadge,
} from "./file-card-kind";

describe("artifactFileKind", () => {
  it("uses a concrete media type before words in an extensionless title", () => {
    expect(artifactFileKind("PDF roadmap", "text/markdown")).toBe("markdown");
    expect(artifactFileKind("Go meeting", "audio/mpeg")).toBe("audio");
  });
  it.each([
    ["AGENTS.md", "markdown"],
    ["Quick Start.html", "html"],
    ["room-agent-flow.mmd", "code"],
    ["customers.csv", "spreadsheet"],
    ["launch.workflow", "workflow"],
    ["screenshot.png", "image"],
    ["recording.mp4", "video"],
    ["interview.mp3", "audio"],
    ["assets.zip", "archive"],
    ["brief.pdf", "pdf"],
    ["notes.docx", "document"],
    ["model.xlsx", "spreadsheet"],
    ["Untitled document", "document"],
    ["PDF sample", "pdf"],
    ["DOCX sample", "document"],
    ["TXT sample", "document"],
    ["MP4 sample", "video"],
    ["MP3 sample", "audio"],
    ["HTML sample", "html"],
    ["Excel XLSX sample", "spreadsheet"],
  ] as const)("classifies %s as %s", (filename, expected) => {
    expect(artifactFileKind(filename)).toBe(expected);
  });

  it("classifies by media type when the filename has no extension", () => {
    expect(artifactFileKind("quarterly brief", "application/pdf")).toBe("pdf");
  });

  it.each([
    ["brief.pdf", "PDF"],
    ["notes.docx", "Word"],
    ["deck.pptx", "PowerPoint"],
    ["model.xlsx", "Excel"],
    ["customers.csv", "CSV"],
    ["interview.mp3", "MP3"],
    ["memo.m4a", "M4A"],
    ["recording.mp4", "MP4"],
    ["capture.mkv", "MKV"],
    ["diagram.svg", "SVG"],
    ["message-file-item.tsx", "TSX"],
    ["release-assets.zip", "ZIP"],
    ["backup.tar.gz", "TAR"],
    ["reset-local-cache.command", "Script"],
    ["document.plain_text", "Text"],
    ["document.binary", "Document"],
    ["page.html", "HTML"],
    ["notes.md", "Markdown"],
    ["readme.txt", "Text"],
    ["PDF sample", "PDF"],
    ["DOCX sample", "Word"],
    ["TXT sample", "Text"],
    ["MP4 sample", "Video"],
    ["MP3 sample", "Audio"],
    ["Excel XLSX sample", "Excel"],
  ] as const)("labels %s as %s", (filename, expected) => {
    expect(artifactFileTypeLabel(filename, undefined, translate)).toBe(
      expected,
    );
  });

  it.each([
    ["architecture-spec.pdf", "application/pdf", "pdf", "PDF"],
    [
      "proposal.docx",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "word",
      "DOCX",
    ],
    [
      "budget.xlsx",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "spreadsheet",
      "XLSX",
    ],
    ["budget.csv", "text/csv", "spreadsheet", "CSV"],
    [
      "deck.pptx",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      "presentation",
      "PPTX",
    ],
    ["launch.key", "application/vnd.apple.keynote", "presentation", "KEY"],
    ["guide.md", "text/markdown", "markdown", "MD"],
    ["notes.txt", "text/plain", "markdown", "TXT"],
    ["document.plain_text", undefined, "markdown", "TXT"],
    ["document.binary", undefined, "generic", "FILE"],
    ["scrubber.tsx", "text/plain", "code", "TSX"],
    ["dashboard.html", "text/html", "html", "HTML"],
    ["tokens.zip", "application/zip", "archive", "ZIP"],
    ["bundle.tar.gz", "application/gzip", "archive", "TAR"],
    ["capture.mkv", "video/x-matroska", "video", "MKV"],
    ["diagram.svg", "image/svg+xml", "image", "SVG"],
    ["memo.mp3", "audio/mpeg", "audio", "MP3"],
    ["reset-local-cache.command", "application/octet-stream", "generic", "CMD"],
    ["installer.dmg", "application/octet-stream", "generic", "DMG"],
    ["key", "application/octet-stream", "generic", "FILE"],
    ["md", "application/octet-stream", "generic", "FILE"],
    [
      "quarterly-deck",
      "application/vnd.openxmlformats-officedocument.presentationml.presentation",
      "presentation",
      "PPTX",
    ],
    [
      "quarterly-brief",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "word",
      "DOCX",
    ],
    ["report", "application/vnd.ms-excel", "spreadsheet", "XLS"],
    ["Release 2.0", "application/pdf", "pdf", "PDF"],
    ["Q3.2026", "application/pdf", "pdf", "PDF"],
    ["Dr. Smith", "application/pdf", "pdf", "PDF"],
    ["archive.7z", "application/x-7z-compressed", "archive", "7Z"],
    ["clip.3gp", "video/3gpp", "video", "3GP"],
  ] as const)(
    "resolves 12-kind card visual and badge for %s",
    (filename, mediaType, expectedKind, expectedBadge) => {
      const kind = resolveFileCardKind(filename, mediaType);
      expect(kind).toBe(expectedKind);
      expect(resolveFileExtensionBadge(filename, kind, mediaType)).toBe(
        expectedBadge,
      );
    },
  );

  it("keeps common English words generic unless used as a real dot extension", () => {
    for (const bareName of [
      "key",
      "API key",
      "Work less",
      "Q3 numbers",
      "Swift guide",
      "team pages",
      "conf notes",
      "mermaid chart",
    ]) {
      expect(artifactFileKind(bareName)).toBe("document");
      expect(artifactFileTypeLabel(bareName, undefined, translate)).toBe(
        "Document",
      );
      expect(resolveWorkspaceFileIconKind(bareName)).toBe("document");
      expect(resolveFileCardKind(bareName)).toBe("generic");
      expect(resolveFileExtensionBadge(bareName, "generic")).toBe("FILE");
    }

    // Real dot extensions still classify accurately even with octet-stream MIME.
    expect(artifactFileKind("launch.key", "application/octet-stream")).toBe(
      "presentation",
    );
    expect(
      artifactFileTypeLabel(
        "launch.key",
        "application/octet-stream",
        translate,
      ),
    ).toBe("PowerPoint");
    expect(artifactFileKind("budget.numbers", "application/octet-stream")).toBe(
      "spreadsheet",
    );
    expect(artifactFileKind("App.swift", "application/octet-stream")).toBe(
      "code",
    );
    expect(artifactFileKind("flow.mermaid", "application/octet-stream")).toBe(
      "code",
    );
    expect(artifactFileKind("styles.less", "text/plain")).toBe("code");
    expect(artifactFileTypeLabel("styles.less", "text/plain", translate)).toBe(
      "LESS",
    );
    expect(artifactFileKind("Work less", "text/plain")).toBe("document");
    expect(artifactFileTypeLabel("Work less", "text/plain", translate)).toBe(
      "Document",
    );
  });

  it("skips bare-word guessing for extensionless application/octet-stream files", () => {
    for (const name of ["key", "md", "PDF sample"]) {
      expect(artifactFileKind(name, "application/octet-stream")).toBe(
        "document",
      );
      expect(
        artifactFileTypeLabel(name, "application/octet-stream", translate),
      ).toBe("Document");
      expect(
        resolveWorkspaceFileIconKind(name, "application/octet-stream"),
      ).toBe("document");
      expect(
        resolveFileCardKind(name, "application/octet-stream", "document"),
      ).toBe("generic");
      expect(
        resolveFileExtensionBadge(name, "generic", "application/octet-stream"),
      ).toBe("FILE");
    }
  });
});
