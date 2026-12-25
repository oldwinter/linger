// @vitest-environment jsdom

import { afterEach, describe, expect, it, vi } from "vitest";

import * as clipboard from "@/lib/clipboard";

import {
  normalizeTableCellAlign,
  pickSafeTableCellStyle,
} from "./table-cell-align";
import {
  copyTableElementToClipboard,
  escapeHtml,
  sanitizeTableHref,
  serializeTableElement,
} from "./table-clipboard";

afterEach(() => {
  vi.restoreAllMocks();
});

function buildTable(
  setup: (table: HTMLTableElement) => void,
): HTMLTableElement {
  const table = document.createElement("table");
  setup(table);
  return table;
}

describe("table-cell-align", () => {
  it("forwards only whitelisted textAlign values", () => {
    expect(normalizeTableCellAlign("left")).toBe("left");
    expect(normalizeTableCellAlign(" CENTER ")).toBe("center");
    expect(normalizeTableCellAlign("Right")).toBe("right");
    expect(normalizeTableCellAlign("justify")).toBeUndefined();
    expect(
      normalizeTableCellAlign("left;background:url(https://evil.test)"),
    ).toBeUndefined();
    expect(normalizeTableCellAlign(undefined)).toBeUndefined();

    expect(
      pickSafeTableCellStyle({
        backgroundColor: "red",
        color: "yellow",
        textAlign: "right",
      }),
    ).toEqual({ textAlign: "right" });
    expect(
      pickSafeTableCellStyle({
        textAlign: "justify",
      }),
    ).toBeUndefined();
  });
});

describe("table-clipboard security and serialization", () => {
  it("escapes all HTML special characters in a single pass", () => {
    expect(escapeHtml(`<a href="x">&'test'</a>`)).toBe(
      "&lt;a href=&quot;x&quot;&gt;&amp;&#39;test&#39;&lt;/a&gt;",
    );
  });

  it("allows only https, http, and mailto protocols and rejects dangerous or relative hrefs", () => {
    expect(sanitizeTableHref("https://example.com/a?x=1&y=2")).toBe(
      "https://example.com/a?x=1&y=2",
    );
    expect(sanitizeTableHref("http://example.com/path")).toBe(
      "http://example.com/path",
    );
    expect(sanitizeTableHref("mailto:team@example.com")).toBe(
      "mailto:team@example.com",
    );

    for (const unsafe of [
      "javascript:alert(1)",
      "JAVASCRIPT:alert(1)",
      "java\tscript:alert(1)",
      "java\nscript:alert(1)",
      "  \x00javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "//evil.test/steal",
      "/relative/path",
      "https://",
      "mailto:",
      "mailto:   ",
      "mailto:?subject=test",
      "",
      null,
      undefined,
    ]) {
      expect(
        sanitizeTableHref(unsafe),
        `expected rejection: ${String(unsafe)}`,
      ).toBeNull();
    }
  });

  it("strips disallowed tags and event handlers while preserving whitelisted inline formatting and safe text", () => {
    const table = buildTable((t) => {
      const thead = document.createElement("thead");
      const headRow = document.createElement("tr");
      const th = document.createElement("th");
      th.style.textAlign = "center";
      th.setAttribute("onclick", "alert(1)");
      th.textContent = "Metric";
      headRow.append(th);
      thead.append(headRow);

      const tbody = document.createElement("tbody");
      const row = document.createElement("tr");
      const td = document.createElement("td");
      td.style.textAlign = "right";
      td.setAttribute("onmouseover", "evil()");

      const strong = document.createElement("strong");
      strong.setAttribute("onclick", "steal()");
      strong.textContent = "A & B < C";

      const script = document.createElement("script");
      script.textContent = "window.pwned = true;";

      const style = document.createElement("style");
      style.textContent = "body { display: none; }";

      const iframe = document.createElement("iframe");
      iframe.setAttribute("src", "https://evil.test");
      iframe.textContent = "iframe fallback";

      const img = document.createElement("img");
      img.setAttribute("src", "x");
      img.setAttribute("onerror", "alert(1)");

      const wrapper = document.createElement("span");
      wrapper.setAttribute("data-custom", "drop");
      const code = document.createElement("code");
      code.textContent = "x < 10";
      wrapper.append(" ", code);

      const br = document.createElement("br");
      const em = document.createElement("em");
      em.textContent = "ok";
      const del = document.createElement("del");
      del.textContent = "old";

      td.append(strong, script, style, iframe, img, wrapper, br, em, " ", del);
      row.append(td);
      tbody.append(row);
      t.append(thead, tbody);
    });

    const { html, tsv } = serializeTableElement(table);

    expect(html).not.toMatch(
      /<script|<style|<iframe|<img|onclick|onerror|onmouseover|window\.pwned|display:\s*none|iframe fallback/i,
    );
    expect(html).toContain(
      '<table style="border-collapse:collapse;color:#1f2328;background-color:#ffffff;">',
    );
    expect(html).toContain(
      '<th style="background-color:#f6f8fa;font-weight:600;border:1px solid #d0d7de;padding:6px 10px;text-align:center;">Metric</th>',
    );
    expect(html).toContain(
      '<td style="border:1px solid #d0d7de;padding:6px 10px;text-align:right;">',
    );
    expect(html).toContain("<strong>A &amp; B &lt; C</strong>");
    expect(html).toContain(">x &lt; 10</code>");
    expect(html).toContain("<br><em>ok</em> <del>old</del>");
    expect(tsv).toBe("Metric\nA & B < C x < 10 ok old");
  });

  it("degrades unsafe anchor protocols to plain escaped text and preserves safe links with escaped attributes", () => {
    const table = buildTable((t) => {
      const tbody = document.createElement("tbody");
      const row = document.createElement("tr");

      const safeTd = document.createElement("td");
      const safeA = document.createElement("a");
      safeA.setAttribute("href", "https://example.com/docs?a=1&b=2");
      safeA.setAttribute("onclick", "alert(1)");
      safeA.textContent = "Safe & Docs";
      safeTd.append(safeA);

      const mailTd = document.createElement("td");
      const mailA = document.createElement("a");
      mailA.setAttribute("href", "mailto:ops@example.com");
      mailA.textContent = "Email";
      mailTd.append(mailA);

      const evilTd = document.createElement("td");
      const evilA = document.createElement("a");
      evilA.setAttribute("href", "java\tscript:alert('xss')");
      evilA.textContent = "<click me>";
      evilTd.append(evilA);

      const protoRelTd = document.createElement("td");
      const protoRelA = document.createElement("a");
      protoRelA.setAttribute("href", "//evil.test/phish");
      protoRelA.textContent = "Evil";
      protoRelTd.append(protoRelA);

      row.append(safeTd, mailTd, evilTd, protoRelTd);
      tbody.append(row);
      t.append(tbody);
    });

    const { html, tsv } = serializeTableElement(table);
    expect(html).toContain(
      '<a href="https://example.com/docs?a=1&amp;b=2" style="color:#0969da;text-decoration:underline;">Safe &amp; Docs</a>',
    );
    expect(html).toContain(
      '<a href="mailto:ops@example.com" style="color:#0969da;text-decoration:underline;">Email</a>',
    );
    expect(html).toContain("&lt;click me&gt;");
    expect(html).not.toContain("javascript:");
    expect(html).not.toContain("//evil.test");
    expect(html).not.toContain("onclick");
    expect(tsv).toBe("Safe & Docs\tEmail\t<click me>\tEvil");
  });

  it("drops invalid cell alignment styles and normalizes newlines and tabs in TSV", () => {
    const table = buildTable((t) => {
      const tbody = document.createElement("tbody");
      const row = document.createElement("tr");
      const td1 = document.createElement("td");
      td1.setAttribute("align", "justify");
      td1.textContent = "Line 1\nLine\t2\r\nLine 3";
      const td2 = document.createElement("td");
      td2.style.textAlign = "left";
      td2.textContent = "  Clean  ";
      row.append(td1, td2);
      tbody.append(row);
      t.append(tbody);
    });

    const { html, tsv } = serializeTableElement(table);
    expect(html).not.toContain("justify");
    expect(html).toContain("text-align:left;");
    expect(tsv).toBe("Line 1 Line 2 Line 3\tClean");
  });

  it("writes rich text/html + text/plain via ClipboardItem when available", async () => {
    const originalClipboard = Object.getOwnPropertyDescriptor(
      navigator,
      "clipboard",
    );
    const originalClipboardItem = Object.getOwnPropertyDescriptor(
      globalThis,
      "ClipboardItem",
    );
    const writtenItems: unknown[] = [];

    class FakeClipboardItem {
      readonly payloads: Record<string, Blob>;
      constructor(payloads: Record<string, Blob>) {
        this.payloads = payloads;
      }
    }

    try {
      Object.defineProperty(globalThis, "ClipboardItem", {
        configurable: true,
        value: FakeClipboardItem,
        writable: true,
      });
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          write: vi.fn(async (items: unknown[]) => {
            writtenItems.push(...items);
          }),
        },
        writable: true,
      });

      const table = buildTable((t) => {
        const tbody = document.createElement("tbody");
        const tr = document.createElement("tr");
        const td = document.createElement("td");
        td.textContent = "Alpha";
        tr.append(td);
        tbody.append(tr);
        t.append(tbody);
      });

      const result = await copyTableElementToClipboard(table);
      expect(result.mode).toBe("rich");
      expect(writtenItems).toHaveLength(1);
      const item = writtenItems[0] as FakeClipboardItem;
      expect(Object.keys(item.payloads).sort()).toEqual([
        "text/html",
        "text/plain",
      ]);
      expect(item.payloads["text/html"]?.type).toBe("text/html");
      expect(item.payloads["text/plain"]?.type).toBe("text/plain");
    } finally {
      if (originalClipboard) {
        Object.defineProperty(navigator, "clipboard", originalClipboard);
      } else {
        delete (navigator as { clipboard?: unknown }).clipboard;
      }
      if (originalClipboardItem) {
        Object.defineProperty(
          globalThis,
          "ClipboardItem",
          originalClipboardItem,
        );
      } else {
        delete (globalThis as { ClipboardItem?: unknown }).ClipboardItem;
      }
    }
  });

  it("falls back to writeClipboardText(tsv) when ClipboardItem is absent or clipboard.write throws", async () => {
    const originalClipboard = Object.getOwnPropertyDescriptor(
      navigator,
      "clipboard",
    );
    const originalClipboardItem = Object.getOwnPropertyDescriptor(
      globalThis,
      "ClipboardItem",
    );
    const fallbackSpy = vi
      .spyOn(clipboard, "writeClipboardText")
      .mockResolvedValue();

    const table = buildTable((t) => {
      const tbody = document.createElement("tbody");
      const tr = document.createElement("tr");
      const td1 = document.createElement("td");
      td1.textContent = "One";
      const td2 = document.createElement("td");
      td2.textContent = "Two";
      tr.append(td1, td2);
      tbody.append(tr);
      t.append(tbody);
    });

    try {
      // Case 1: ClipboardItem missing
      Object.defineProperty(globalThis, "ClipboardItem", {
        configurable: true,
        value: undefined,
        writable: true,
      });
      const missingResult = await copyTableElementToClipboard(table);
      expect(missingResult.mode).toBe("plain");
      expect(fallbackSpy).toHaveBeenCalledWith("One\tTwo");

      // Case 2: navigator.clipboard.write throws
      fallbackSpy.mockClear();
      class FakeClipboardItem {
        constructor(public readonly payloads: Record<string, Blob>) {}
      }
      Object.defineProperty(globalThis, "ClipboardItem", {
        configurable: true,
        value: FakeClipboardItem,
        writable: true,
      });
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
          write: vi.fn(async () => {
            throw new DOMException("Not allowed", "NotAllowedError");
          }),
        },
        writable: true,
      });
      const throwResult = await copyTableElementToClipboard(table);
      expect(throwResult.mode).toBe("plain");
      expect(fallbackSpy).toHaveBeenCalledWith("One\tTwo");
    } finally {
      if (originalClipboard) {
        Object.defineProperty(navigator, "clipboard", originalClipboard);
      } else {
        delete (navigator as { clipboard?: unknown }).clipboard;
      }
      if (originalClipboardItem) {
        Object.defineProperty(
          globalThis,
          "ClipboardItem",
          originalClipboardItem,
        );
      } else {
        delete (globalThis as { ClipboardItem?: unknown }).ClipboardItem;
      }
    }
  });
});
