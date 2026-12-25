import {
  Alert02Icon,
  Copy01Icon,
  Tick02Icon,
} from "@hugeicons/core-free-icons";
import { useEffect, useRef, useState, type RefObject } from "react";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import { codeTableUxMessages as m } from "./code-table-ux-lingerx.messages";

type CopyState = "idle" | "copied" | "failed";

/**
 * Compact top-right rich-text table copy bar mounted inside
 * `.tiptap-table-scroll-wrapper` above `.tiptap-table-scroll-viewport` so table
 * column headers are never occluded. Lazy-loads the DOM serializer and
 * clipboard writer only on click so Room Chat static JS closure stays lean.
 */
export function TableCopyToolbar({
  hasQuoteAction = false,
  tableRef,
}: {
  readonly hasQuoteAction?: boolean;
  readonly tableRef: RefObject<HTMLTableElement | null>;
}) {
  const t = useT();
  const mountedRef = useRef(true);
  const [copyState, setCopyState] = useState<CopyState>("idle");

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

  const copied = copyState === "copied";
  const failed = copyState === "failed";
  const visibleLabel = copied
    ? t(m.copiedTable)
    : failed
      ? t(m.copyTableFailed)
      : t(m.copyTable);
  const ariaLabel = copied
    ? t(m.copiedTableAria)
    : failed
      ? t(m.copyTableFailedAria)
      : t(m.copyTableAria);

  const handleCopy = () => {
    const table = tableRef.current;
    if (!table) return;
    void import("./table-clipboard")
      .then(({ copyTableElementToClipboard }) =>
        copyTableElementToClipboard(table),
      )
      .then(
        () => {
          if (mountedRef.current) setCopyState("copied");
        },
        () => {
          if (mountedRef.current) setCopyState("failed");
        },
      );
  };

  return (
    <div
      className={`flex items-center justify-end gap-1 border-b border-app-border bg-app-surface-soft px-2 ${hasQuoteAction ? "col-start-1 row-start-1 text-[12px] leading-[1.4]" : "h-9"}`}
      data-copied={copied ? "true" : undefined}
      data-has-quote-action={hasQuoteAction ? "true" : undefined}
      data-table-copy-toolbar="true"
      style={
        hasQuoteAction
          ? { height: "calc(1lh + 2 * var(--table-header-padding) + 1px)" }
          : undefined
      }
    >
      {failed ? (
        <span className="sr-only" role="alert">
          {ariaLabel}
        </span>
      ) : null}
      <button
        aria-label={ariaLabel}
        className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md px-2 text-[11px] font-medium whitespace-nowrap text-app-muted opacity-65 transition-opacity duration-150 group-hover/table:opacity-100 group-focus-within/table:opacity-100 hover:bg-app-surface hover:text-app-ink focus-visible:opacity-100 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-app-focus max-md:opacity-100 [@media(hover:none)]:opacity-100 data-[copied=true]:text-app-ink data-[copied=true]:opacity-100"
        data-copied={copied ? "true" : undefined}
        data-table-copy-btn="true"
        onClick={handleCopy}
        title={visibleLabel}
        type="button"
      >
        <Icon
          className={failed ? "text-app-danger" : undefined}
          icon={copied ? Tick02Icon : failed ? Alert02Icon : Copy01Icon}
          size={13}
        />
        <span>{visibleLabel}</span>
      </button>
    </div>
  );
}
