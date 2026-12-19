import type { Translate } from "@/i18n/language";

import { tableMessages as m } from "./document-table.messages";
import {
  fieldLabel,
  selectedValue,
  type Field,
  type SourceLine,
} from "./extraction";
import type { Row } from "./use-batch";

export function location(t: Translate, { page, line }: SourceLine) {
  return page ? t(m.pageLine, { page, line }) : t(m.location, { line });
}

// Quoting defends column boundaries, but spreadsheets still evaluate quoted
// formulas. Check the normalized prefix including invisible format characters.
function csvCell(value: string) {
  const dangerous = /^[\s\p{Cc}\p{Cf}]*[=+@-]|^[\t\r\n]/u.test(
    value.normalize("NFKC"),
  );
  return '"' + (dangerous ? "'" : "") + value.replaceAll('"', '""') + '"';
}

export function tableCsv(t: Translate, fields: Field[], rows: Row[]) {
  const header = [
    t(m.row),
    t(m.file),
    t(m.status),
    ...fields.flatMap((column) => {
      const field = fieldLabel(column);
      return [field, t(m.csvState, { field }), t(m.csvSource, { field })];
    }),
  ];
  const body = rows.map(({ file, result, error }, index) => [
    String(index + 1),
    file.name,
    error
      ? t(result ? m.retryFailed : m[error])
      : t(result ? m.ready : m.queued),
    ...fields.flatMap((_, column) => {
      const cell = result?.cells[column];
      if (!cell) return ["", "", ""];
      const picked = selectedValue(cell);
      const sources = picked ? [picked] : cell.matches;
      return [
        picked?.value ?? "",
        t(cell.correction ? m.corrected : m[cell.state]),
        sources.map(({ source }) => location(t, source)).join(" / "),
      ];
    }),
  ]);
  return (
    "\ufeff" +
    [header, ...body].map((row) => row.map(csvCell).join(",")).join("\r\n") +
    "\r\n"
  );
}
