import { dateTimeFormat } from "@/lib/date-format";

export function capitalize(value: string) {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/** Date-only label for Work Item cards and metadata, formatted in the viewer's local timezone. */
export function formatWorkItemDate(
  value: string | null | undefined,
  locale?: string,
  timeZone?: string,
) {
  if (typeof value !== "string" || !value.trim()) return "—";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "—";
  return dateTimeFormat(
    {
      day: "numeric",
      month: "short",
      ...(timeZone ? { timeZone } : undefined),
      year: "numeric",
    },
    locale,
  ).format(date);
}

/** Comment timestamp formatted in the viewer's local timezone. */
export function formatWorkItemCommentTime(
  value: string | null | undefined,
  locale: string,
) {
  if (typeof value !== "string" || !value.trim()) return "—";
  const date = new Date(value);
  if (!Number.isFinite(date.getTime())) return "—";
  return dateTimeFormat(
    {
      day: "numeric",
      hour: "numeric",
      minute: "2-digit",
      month: "short",
    },
    locale,
  ).format(date);
}
