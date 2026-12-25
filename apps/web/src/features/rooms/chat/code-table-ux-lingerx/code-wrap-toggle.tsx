import { ScrollHorizontalIcon, TextWrapIcon } from "@hugeicons/core-free-icons";

import { Icon } from "@/components/ui/icon";
import { useT } from "@/i18n/use-translation";

import { codeTableUxMessages as m } from "./code-table-ux-lingerx.messages";

/**
 * Compact word-wrap / horizontal-scroll toggle mounted inside
 * `MarkdownCodeBlock`'s `.message-code-actions` bar (skipped for Mermaid).
 */
export function CodeWrapToggle({
  collapsible = false,
  onToggle,
  wrapped,
}: {
  readonly collapsible?: boolean;
  readonly onToggle: () => void;
  readonly wrapped: boolean;
}) {
  const t = useT();
  const label = wrapped ? t(m.scrollCodeHorizontally) : t(m.wrapCodeLines);
  const ariaLabel = wrapped
    ? t(m.scrollCodeHorizontallyAria)
    : t(m.wrapCodeLinesAria);

  return (
    <button
      aria-label={ariaLabel}
      aria-pressed={wrapped}
      className="message-code-toggle cursor-pointer whitespace-nowrap"
      data-code-wrap-toggle="true"
      onClick={onToggle}
      title={ariaLabel}
      type="button"
    >
      <Icon icon={wrapped ? ScrollHorizontalIcon : TextWrapIcon} size={13} />
      <span className={collapsible ? "max-[420px]:sr-only" : undefined}>
        {label}
      </span>
    </button>
  );
}
