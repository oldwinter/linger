/**
 * Structured interactive prompt parser for terminal screens.
 *
 * Clean-room TypeScript adaptation informed by Alma (yetone/alma, MIT License,
 * commit e5e84ba580b0196df01ff47992bf2cacbb267dd1, shared/lib/herdr/prompt.ts).
 */

export type PendingPromptKind =
  | "single_select"
  | "multi_select"
  | "trust"
  | "omp_approval"
  | "agy_approval";

export interface PromptOption {
  readonly number: string;
  readonly label: string;
  readonly selected: boolean;
  /** Checked state for multi-select checkboxes (`[x]` / `[ ]`); null for single-select. */
  readonly checked: boolean | null;
  /** Explicit key sequence overriding cursor/number navigation (e.g. strict OMP or Agy approval). */
  readonly keys?: readonly (readonly string[])[];
}

export interface PromptContext {
  readonly title: string;
  readonly detail: readonly string[];
  readonly command: string | null;
  readonly notes: readonly string[];
  readonly clipped?: boolean;
  readonly raw?: string | null;
}

export interface PendingPrompt {
  readonly kind: PendingPromptKind;
  readonly question: string | null;
  readonly options: readonly PromptOption[];
  readonly context: PromptContext | null;
  readonly submit: { readonly label: string; readonly row: number } | null;
  readonly cursor: number | null;
  readonly hints?: string | null;
}

const ANSI_ESCAPE_RE =
  // eslint-disable-next-line no-control-regex
  /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/gu;
const FRAME_TRIM_RE = /^[│┃║\s]+|[│┃║\s]+$/gu;
const OPTION_LINE_RE = /^([❯›>]\s*)?(\d{1,2})[.)](?:\s+(.+))?$/u;
const CLOSING_ROW_RE = /^([❯›>]\s*)?(Submit|Next)(\s{3,}.*)?$/u;
const CHECKBOX_PREFIX_RE = /^\[([ xX✓✔☒])\]\s+/u;
const HC_OPEN_TAG_RE = /<hc(\s[^>]*)?>/u;
const RULE_LINE_RE = /^[─━═]{3,}$/u;
const BOX_EDGE_RE = /^[╭╰][─━]+[╮╯]$/u;
const PROMPT_INPUT_ROW_RE = /^[>❯›](\s|$)/u;
const QUESTION_HEADER_RE = /^Question \d+\/\d+\b/u;
const AGY_TASK_ROW_RE = /^[●○◉◌•]\s*\[\d{1,2}:\d{2}(:\d{2})?\]\s/u;
const AGY_APPROVAL_KEYS_RE = /^ctrl\+k approve\b.*\balt\+j manage\b/iu;
const AGY_FOOTER_RE = /^(\? for shortcuts|Press up to edit queued messages)\b/u;
const HINT_LINE_RE =
  /(\b(enter|return)\b|⏎|↵)\s*(to\s+)?(select|confirm|continue|submit|choose|toggle)\b|\besc(ape)?\b\s*(to\s+)?(cancel|go back|back|close|dismiss|exit|skip)\b/iu;
const TRUST_OPTION_RE = /^([❯›>]\s*)?((?:Yes|No)\b.*)$/u;

const OMP_TOP_UNI_RE = /^[╭┌]─\s*(.*?)\s*─+[╮┐]$/u;
const OMP_TOP_ASCII_RE = /^\+-\s*(.*?)\s*-+\+$/u;
const OMP_HINTS_RE =
  /(?:\bchoose\b.*\bselect\b|\bdeny and send\b|\bapprove\b.*\bdeny\b|\bapprove\s*·)/iu;
const OMP_SELECT_RE = /\b(?:choose|select|deny and send)\b/iu;
const OMP_DRAFTING_RE = /\bdeny and send\b/iu;
const OMP_CURSOR_RE = /^([❯›→▶➤>]|\uf054)\s+(\S.*)$/u;
const OMP_REMEMBER_RE =
  /^(?:(☐|\[ \]|\uf096)|(☑|▣|\[[xX]\]|\uf14a))\s+(Rem\S*.*)$/u;
const OMP_APPROVE_RE = /^(?:Always\s+)?Approve(?:\b|…|\.\.\.|$)/u;
const OMP_DENY_RE = /^Deny(?:\b|…|\.\.\.|$)/u;

const VERTICAL_BARS = new Set(["│", "┃", "║"]);

function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "");
}

function splitGraphemes(text: string): string[] {
  if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
    const segmenter = new Intl.Segmenter(undefined, {
      granularity: "grapheme",
    });
    return Array.from(segmenter.segment(text), (item) => item.segment);
  }
  return Array.from(text);
}

function isWideCodePoint(code: number): boolean {
  return (
    code >= 0x1100 &&
    (code <= 0x115f ||
      code === 0x2329 ||
      code === 0x232a ||
      (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe19) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      (code >= 0x1f300 && code <= 0x1fbff) ||
      (code >= 0x20000 && code <= 0x3fffd))
  );
}

function graphemeCellWidth(grapheme: string): number {
  if (!grapheme) return 0;
  const code = grapheme.codePointAt(0) ?? 0;
  if (code === 0 || (code < 0x20 && code !== 0x09) || code === 0x7f) return 0;
  return isWideCodePoint(code) ? 2 : 1;
}

function displayTextWidth(text: string): number {
  let width = 0;
  for (const g of splitGraphemes(text)) {
    width += graphemeCellWidth(g);
  }
  return width;
}

function allCharsIn(text: string, chars: string): boolean {
  if (!text) return false;
  for (const ch of text) {
    if (!chars.includes(ch)) return false;
  }
  return true;
}

function trimFrame(line: string): string {
  return line.replace(FRAME_TRIM_RE, "");
}

function isRuleLine(text: string): boolean {
  return Array.from(text).length >= 3 && RULE_LINE_RE.test(text);
}

function isBoxEdgeLine(text: string): boolean {
  return isRuleLine(text) || BOX_EDGE_RE.test(text);
}

/**
 * Masks `<hc>...</hc>` internal notification blocks from screen lines so quoted
 * output from another terminal never triggers a false-positive prompt card.
 */
export function blankHcNoteLines(lines: readonly string[]): string[] {
  let out: string[] | null = null;
  let inside = false;

  lines.forEach((line, index) => {
    let shouldBlank = false;
    if (inside) {
      if (RULE_LINE_RE.test(trimFrame(line))) {
        inside = false;
      } else {
        shouldBlank = true;
        inside = !line.includes("</hc>");
      }
    } else {
      const match = HC_OPEN_TAG_RE.exec(line);
      if (match) {
        shouldBlank = true;
        inside = !line.slice(match.index + match[0].length).includes("</hc>");
      }
    }

    if (shouldBlank) {
      out ??= [...lines];
      out[index] = "";
    }
  });

  return out ?? [...lines];
}

/**
 * Masks `<hc>...</hc>` internal notes in raw screen text.
 */
export function blankHcNotes(text: string): string {
  const normalized = stripAnsi(text).replace(/\r\n/gu, "\n");
  return blankHcNoteLines(normalized.split("\n")).join("\n");
}

export function rowOfOption(
  prompt: PendingPrompt,
  optionIndex: number,
): number {
  return prompt.submit && optionIndex >= prompt.submit.row
    ? optionIndex + 1
    : optionIndex;
}

export function isFreeTextOption(
  prompt: PendingPrompt,
  optionIndex: number,
): boolean {
  const option = prompt.options[optionIndex];
  if (!option) return false;
  if (/^(?:Type something|Other|Custom)/iu.test(option.label)) return true;
  if (!prompt.submit || option.checked === null) return false;
  let lastCheckedIdx = -1;
  prompt.options.forEach((item, idx) => {
    if (item.checked !== null) lastCheckedIdx = idx;
  });
  return optionIndex === lastCheckedIdx && /other|type/iu.test(option.label);
}

/**
 * Computes relative cursor movement key sequences (`up` / `down` + optional
 * `enter`) to activate `targetIndex` (or the closing `submit` row).
 */
export function moveKeys(
  prompt: PendingPrompt,
  targetIndex: number,
  options?: {
    readonly confirm?: boolean;
    readonly targetSubmit?: boolean;
  },
): string[] {
  const confirm = options?.confirm ?? true;
  const targetSubmit = Boolean(options?.targetSubmit);

  if (!targetSubmit) {
    const option = prompt.options[targetIndex];
    if (!option) return [];
    if (option.keys && option.keys.length > 0) {
      return option.keys.flat();
    }
    if (prompt.cursor === null) {
      return confirm ? [option.number] : [];
    }
    const targetRow = rowOfOption(prompt, targetIndex);
    const delta = targetRow - prompt.cursor;
    const moves = Array.from({ length: Math.abs(delta) }, () =>
      delta < 0 ? "up" : "down",
    );
    return confirm ? [...moves, "enter"] : moves;
  }

  if (!prompt.submit) return [];
  if (prompt.cursor === null) {
    return confirm ? ["enter"] : [];
  }
  const delta = prompt.submit.row - prompt.cursor;
  const moves = Array.from({ length: Math.abs(delta) }, () =>
    delta < 0 ? "up" : "down",
  );
  return confirm ? [...moves, "enter"] : moves;
}

function serializeOptionIdentity(options: readonly PromptOption[]): string {
  return JSON.stringify(
    options.map((opt) => [
      opt.number,
      opt.label,
      opt.checked === null ? "-" : String(opt.checked),
      opt.keys ?? null,
    ]),
  );
}

function stringArrayEqual(
  a: readonly string[] | null | undefined,
  b: readonly string[] | null | undefined,
): boolean {
  const arrA = a ?? [];
  const arrB = b ?? [];
  if (arrA.length !== arrB.length) return false;
  for (let i = 0; i < arrA.length; i += 1) {
    if (arrA[i] !== arrB[i]) return false;
  }
  return true;
}

/**
 * Structural equivalence check for pre-send double-check verification.
 * Verifies prompt kind, question, full context metadata (title/detail/command/
 * notes/raw), closing submit row, and every option label/checked state.
 */
export function isSameAsk(
  prev: PendingPrompt | null,
  latest: PendingPrompt | null,
): boolean {
  if (!prev || !latest) return false;
  return (
    prev.kind === latest.kind &&
    prev.question === latest.question &&
    (prev.context?.title ?? "") === (latest.context?.title ?? "") &&
    stringArrayEqual(prev.context?.detail, latest.context?.detail) &&
    (prev.context?.command ?? null) === (latest.context?.command ?? null) &&
    stringArrayEqual(prev.context?.notes, latest.context?.notes) &&
    (prev.context?.raw ?? null) === (latest.context?.raw ?? null) &&
    (prev.submit?.label ?? null) === (latest.submit?.label ?? null) &&
    (prev.submit?.row ?? null) === (latest.submit?.row ?? null) &&
    prev.options.length === latest.options.length &&
    serializeOptionIdentity(prev.options) ===
      serializeOptionIdentity(latest.options)
  );
}

/**
 * Detects whether an idle/active composer input box appears below `endRow`.
 * Prevents ordinary numbered lists in assistant output from being misclassified
 * as interactive choice prompts.
 */
export function inputBoxBelow(
  lines: readonly string[],
  endRow: number,
): boolean {
  const trimmed = lines.map(trimFrame);
  for (let i = endRow + 1; i < trimmed.length; i += 1) {
    if (!isBoxEdgeLine(trimmed[i] ?? "")) continue;
    let j = i + 1;
    while (j < trimmed.length && !(trimmed[j] ?? "")) j += 1;
    const candidate = trimmed[j] ?? "";
    if (
      j >= trimmed.length ||
      !PROMPT_INPUT_ROW_RE.test(candidate) ||
      OPTION_LINE_RE.test(candidate)
    ) {
      continue;
    }
    for (let k = j + 1; k < trimmed.length && k - i <= 10; k += 1) {
      if (isBoxEdgeLine(trimmed[k] ?? "")) return true;
    }
  }
  return false;
}

/**
 * Detects whether hint row `hintIdx` sits under an agent composer input box
 * (such as `esc to cancel` or `? for shortcuts` below a prompt box).
 */
export function underInputBox(
  lines: readonly string[],
  hintIdx: number,
): boolean {
  let bottom = -1;
  const hintLine = trimFrame(lines[hintIdx] ?? "");
  if (hintLine.startsWith("───")) {
    bottom = hintIdx;
  } else {
    for (let i = hintIdx - 1, seen = 0; i >= 0 && seen < 3; i -= 1) {
      const text = trimFrame(lines[i] ?? "");
      if (!text) continue;
      seen += 1;
      if (isRuleLine(text)) {
        bottom = i;
        break;
      }
    }
  }

  for (let panels = 0; bottom >= 0 && panels < 3; panels += 1) {
    let top = -1;
    for (let i = bottom - 1; i >= 0 && bottom - i <= 10; i -= 1) {
      if (isRuleLine(trimFrame(lines[i] ?? ""))) {
        top = i;
        break;
      }
    }
    if (top < 0) return false;
    let sawTasks = false;
    for (let j = top + 1; j < bottom; j += 1) {
      const text = trimFrame(lines[j] ?? "");
      if (!text) continue;
      if (AGY_TASK_ROW_RE.test(text)) {
        sawTasks = true;
        continue;
      }
      if (sawTasks) return false;
      return (
        text.startsWith(">") || text.startsWith("❯") || text.startsWith("›")
      );
    }
    if (!sawTasks) return false;
    bottom = top;
  }

  return false;
}

function findHintRow(lines: readonly string[]): number {
  let seen = 0;
  for (let i = lines.length - 1; i >= 0 && seen < 6; i -= 1) {
    const text = trimFrame(lines[i] ?? "");
    if (!text) continue;
    seen += 1;
    if (HINT_LINE_RE.test(text.replace(/\([^()]*\)/gu, ""))) {
      return i;
    }
  }
  return -1;
}

/**
 * Detects an Agy subagent approval bar standing directly above the composer
 * rule (`┃ ...` followed by `┃ ctrl+k approve · alt+j manage`).
 */
export function agyApprovalRow(lines: readonly string[]): number {
  for (let i = lines.length - 1; i >= 0 && i >= lines.length - 40; i -= 1) {
    const rawLine = lines[i] ?? "";
    if (
      !rawLine.trimStart().startsWith("┃") ||
      !AGY_APPROVAL_KEYS_RE.test(trimFrame(rawLine))
    ) {
      continue;
    }
    for (let j = i + 1; j < lines.length; j += 1) {
      const text = trimFrame(lines[j] ?? "");
      if (!text) continue;
      return isRuleLine(text) ? i : -1;
    }
    return -1;
  }
  return -1;
}

function parseAgyApproval(lines: readonly string[]): PendingPrompt | null {
  const row = agyApprovalRow(lines);
  if (row < 0) return null;

  const barLines: string[] = [];
  for (let i = row - 1; i >= 0 && row - i <= 12; i -= 1) {
    const rawLine = lines[i] ?? "";
    if (!rawLine.trimStart().startsWith("┃")) break;
    const text = trimFrame(rawLine);
    if (text) barLines.unshift(text);
  }

  const hints = trimFrame(lines[row] ?? "");
  const question = barLines[0] ?? "Subagent approval required";
  const detail = barLines.slice(1);

  return {
    kind: "agy_approval",
    question,
    options: [
      {
        number: "1",
        label: "Approve",
        selected: true,
        checked: null,
        keys: [["ctrl+k"]],
      },
      {
        number: "2",
        label: "Manage",
        selected: false,
        checked: null,
        keys: [["alt+j"]],
      },
    ],
    context:
      detail.length > 0
        ? {
            title: question,
            detail,
            command: null,
            notes: [],
          }
        : null,
    submit: null,
    cursor: null,
    hints,
  };
}

type OmpChoiceKind = "approve" | "remember" | "deny";
interface OmpChoiceRow {
  readonly kind: OmpChoiceKind;
  readonly label: string;
  readonly selected: boolean;
  readonly checked: boolean | null;
}

function isOmpBottomBorder(text: string): { ascii: boolean; ok: boolean } {
  if (Array.from(text).length < 6) return { ascii: false, ok: false };
  if (text.startsWith("╰") && text.endsWith("╯")) {
    return { ascii: false, ok: allCharsIn(text.slice(1, -1), "─") };
  }
  if (text.startsWith("└") && text.endsWith("┘")) {
    return { ascii: false, ok: allCharsIn(text.slice(1, -1), "─") };
  }
  if (text.startsWith("+") && text.endsWith("+")) {
    return { ascii: true, ok: allCharsIn(text.slice(1, -1), "-") };
  }
  return { ascii: false, ok: false };
}

function isOmpDividerRule(text: string, ascii: boolean): boolean {
  if (Array.from(text).length < 6) return false;
  if (ascii) {
    return (
      text.startsWith("+") &&
      text.endsWith("+") &&
      allCharsIn(text.slice(1, -1), "-")
    );
  }
  return (
    text.startsWith("├") &&
    text.endsWith("┤") &&
    allCharsIn(text.slice(1, -1), "─")
  );
}

function extractOmpInner(line: string, ascii: boolean): string | null {
  const trimmed = line.trim();
  const wall = ascii ? "|" : "│";
  if (
    trimmed.length < 2 ||
    !trimmed.startsWith(wall) ||
    !trimmed.endsWith(wall)
  ) {
    return null;
  }
  let inner = trimmed.slice(1, -1);
  if (inner.startsWith(" ")) inner = inner.slice(1);
  if (inner.endsWith(" ")) inner = inner.slice(0, -1);
  return inner;
}

function extractOmpTopTitle(line: string, ascii: boolean): string | null {
  const trimmed = line.trim();
  if (Array.from(trimmed).length < 6) return null;
  if (ascii) {
    const match = OMP_TOP_ASCII_RE.exec(trimmed);
    return match ? match[1]!.trim() : null;
  }
  if (
    !(
      (trimmed.startsWith("╭") && trimmed.endsWith("╮")) ||
      (trimmed.startsWith("┌") && trimmed.endsWith("┐"))
    )
  ) {
    return null;
  }
  const match = OMP_TOP_UNI_RE.exec(trimmed);
  return match ? match[1]!.trim() : null;
}

function parseOmpChoiceRow(inner: string): OmpChoiceRow | null {
  const trimmedRight = inner.replace(/[ \t]+$/u, "");
  let selected = false;
  let rest: string;
  const cursorMatch = OMP_CURSOR_RE.exec(trimmedRight);
  if (cursorMatch) {
    selected = true;
    rest = cursorMatch[2]!.trim();
  } else if (
    trimmedRight.startsWith("  ") &&
    trimmedRight.length > 2 &&
    trimmedRight[2] !== " " &&
    trimmedRight[2] !== "\t"
  ) {
    rest = trimmedRight.slice(2).trim();
  } else {
    return null;
  }

  if (OMP_DENY_RE.test(rest)) {
    return { kind: "deny", label: rest, selected, checked: null };
  }
  if (OMP_APPROVE_RE.test(rest)) {
    return { kind: "approve", label: rest, selected, checked: null };
  }
  const rememberMatch = OMP_REMEMBER_RE.exec(rest);
  if (rememberMatch) {
    return {
      kind: "remember",
      label: rememberMatch[3]!.trim(),
      selected,
      checked: rememberMatch[2] !== undefined,
    };
  }
  return null;
}

function extractOmpChoices(rawInner: readonly string[]): OmpChoiceRow[] | null {
  let k = rawInner.length - 1;
  if (k < 1) return null;
  const deny = parseOmpChoiceRow(rawInner[k] ?? "");
  if (!deny || deny.kind !== "deny") return null;
  const reversed: OmpChoiceRow[] = [deny];
  k -= 1;

  const second = parseOmpChoiceRow(rawInner[k] ?? "");
  if (!second || second.kind !== "approve") return null;
  let once = second;
  if (second.label !== "Approve" && second.label !== "Approve Once") {
    reversed.push(second);
    k -= 1;
    if (k < 0) return null;
    const prev = parseOmpChoiceRow(rawInner[k] ?? "");
    if (
      !prev ||
      prev.kind !== "approve" ||
      (prev.label !== "Approve" && prev.label !== "Approve Once")
    ) {
      return null;
    }
    once = prev;
  }
  reversed.push(once);
  k -= 1;

  if (once.label === "Approve Once") {
    while (k >= 0) {
      const candidate = parseOmpChoiceRow(rawInner[k] ?? "");
      if (!candidate) break;
      if (candidate.kind === "remember") {
        reversed.push(candidate);
        break;
      }
      if (candidate.kind === "approve") {
        reversed.push(candidate);
        k -= 1;
        continue;
      }
      break;
    }
  }

  const choices = reversed.reverse();
  return choices.length >= 2 ? choices : null;
}

function buildOmpContext(details: readonly string[]): PromptContext {
  let command: string | null = null;
  let commandCount = 0;
  const detail: string[] = [];
  const notes: string[] = [];
  let structured = true;

  for (const row of details) {
    if (row.startsWith("Command: ") && row.slice("Command: ".length).trim()) {
      command = row.slice("Command: ".length).trim();
      commandCount += 1;
    } else if (
      row.startsWith("Reason: ") &&
      row.slice("Reason: ".length).trim()
    ) {
      notes.push(row.slice("Reason: ".length).trim());
    } else if (row.startsWith("Origin: ")) {
      detail.push(row);
    } else {
      structured = false;
      break;
    }
  }

  if (structured && commandCount === 1 && command !== null) {
    return { title: "", detail, command, notes };
  }
  return {
    title: "",
    detail: [],
    command: null,
    notes: [],
    raw: details.join("\n"),
  };
}

function parseOmpApproval(
  lines: readonly string[],
): { readonly prompt: PendingPrompt; readonly row: number } | null {
  let nonBlank = 0;
  for (
    let bottom = lines.length - 1;
    bottom >= 0 && nonBlank < 16;
    bottom -= 1
  ) {
    const trimmed = (lines[bottom] ?? "").trim();
    if (!trimmed) continue;
    nonBlank += 1;
    const { ascii, ok } = isOmpBottomBorder(trimmed);
    if (!ok || bottom < 5) continue;

    const hintIdx = bottom - 1;
    const hintInner = extractOmpInner(lines[hintIdx] ?? "", ascii);
    if (hintInner === null) continue;
    const hints = hintInner.trim();
    if (!OMP_HINTS_RE.test(hints)) continue;

    const ruleIdx = bottom - 2;
    if (!isOmpDividerRule((lines[ruleIdx] ?? "").trim(), ascii)) continue;

    let top = -1;
    let title = "";
    for (let i = ruleIdx - 1; i >= 0 && ruleIdx - i <= 32; i -= 1) {
      const topTitle = extractOmpTopTitle(lines[i] ?? "", ascii);
      if (topTitle !== null) {
        top = i;
        title = topTitle;
        break;
      }
      if (extractOmpInner(lines[i] ?? "", ascii) === null) break;
    }
    if (top < 0 || ruleIdx - top - 1 < 2) continue;

    const rawInner: string[] = [];
    let valid = true;
    for (let r = top + 1; r < ruleIdx; r += 1) {
      const inner = extractOmpInner(lines[r] ?? "", ascii);
      if (inner === null) {
        valid = false;
        break;
      }
      rawInner.push(inner);
    }
    if (!valid) continue;

    const choices = extractOmpChoices(rawInner);
    if (!choices) continue;
    let cursor = -1;
    let cursorCount = 0;
    choices.forEach((choice, idx) => {
      if (choice.selected) {
        cursor = idx;
        cursorCount += 1;
      }
    });
    if (cursorCount !== 1) continue;

    const choiceStart = rawInner.length - choices.length;
    let detailRaw = rawInner.slice(0, choiceStart);
    if (
      detailRaw.length === 8 &&
      detailRaw.every((d) => d.endsWith("█") || d.endsWith("│")) &&
      detailRaw.some((d) => d.endsWith("█"))
    ) {
      detailRaw = detailRaw.map((d) => d.slice(0, -1));
    }
    const details = detailRaw.map((d) => d.replace(/[ \t]+$/u, ""));
    while (details.length > 0 && !details[0]?.trim()) details.shift();
    while (details.length > 0 && !details[details.length - 1]?.trim()) {
      details.pop();
    }

    const strict = !OMP_SELECT_RE.test(hints);
    const draftingDeny =
      !strict &&
      OMP_DRAFTING_RE.test(hints) &&
      choices[cursor]?.kind === "deny";
    let options: PromptOption[];
    let finalCursor: number | null;
    if (strict || draftingDeny) {
      const onceLabel =
        choices.find((c) => c.label === "Approve" || c.label === "Approve Once")
          ?.label ?? "Approve";
      const denyLabel = choices[choices.length - 1]!.label;
      const denyKey = draftingDeny ? "enter" : "esc";
      options = [
        {
          number: "1",
          label: onceLabel,
          selected: false,
          checked: null,
          keys: [["ctrl+q"]],
        },
        {
          number: "2",
          label: denyLabel,
          selected: false,
          checked: null,
          keys: [[denyKey]],
        },
      ];
      finalCursor = null;
    } else {
      options = choices.map((c, idx) => ({
        number: String(idx + 1),
        label: c.label,
        selected: c.selected,
        checked: c.checked,
      }));
      finalCursor = cursor;
    }

    return {
      prompt: {
        kind: "omp_approval",
        question: title || "Approve this action?",
        options,
        context: details.length > 0 ? buildOmpContext(details) : null,
        submit: null,
        cursor: finalCursor,
        hints,
      },
      row: hintIdx,
    };
  }
  return null;
}

function parseTrustChoice(lines: readonly string[]): PendingPrompt | null {
  let end = lines.length - 1;
  while (end >= 0 && !TRUST_OPTION_RE.test(lines[end] ?? "")) end -= 1;
  let start = end;
  while (start > 0 && TRUST_OPTION_RE.test(lines[start - 1] ?? "")) start -= 1;
  if (end < 0 || end - start < 1) return null;

  const options: PromptOption[] = lines.slice(start, end + 1).map((line, i) => {
    const match = TRUST_OPTION_RE.exec(line)!;
    return {
      number: String(i + 1),
      label: match[2]!,
      selected: match[1] !== undefined,
      checked: null,
    };
  });

  if (
    !options.some((opt) => opt.label.startsWith("Yes")) ||
    !options.some((opt) => opt.label.startsWith("No"))
  ) {
    return null;
  }

  const cursor = options.findIndex((opt) => opt.selected);
  if (cursor < 0) return null;

  const asks = lines
    .slice(0, start)
    .filter(
      (line) =>
        /\btrust\b/iu.test(line) &&
        /\b(folder|files|directory|contents|project|workspace)\b/iu.test(line),
    );
  if (asks.length === 0) return null;

  const question =
    [...asks].reverse().find((line) => line.includes("?")) ??
    asks[asks.length - 1] ??
    null;

  return {
    kind: "trust",
    question,
    options,
    context: null,
    submit: null,
    cursor,
  };
}

function isWrappedContinuation(rawLine: string, trimmedLine: string): boolean {
  if (
    !trimmedLine ||
    !rawLine ||
    /^[\s│┃║]/u.test(rawLine) ||
    /[│┃║]\s*$/u.test(rawLine)
  ) {
    return false;
  }
  if (
    OPTION_LINE_RE.test(trimmedLine) ||
    CLOSING_ROW_RE.test(trimmedLine) ||
    allCharsIn(trimmedLine, "─━═╭╮╰╯")
  ) {
    return false;
  }
  return !HINT_LINE_RE.test(trimmedLine.replace(/\([^()]*\)/gu, ""));
}

function joinWrappedLabel(base: string, continuation: string): string {
  if (!base) return continuation;
  const left = splitGraphemes(base);
  const right = splitGraphemes(continuation);
  const leftWide = graphemeCellWidth(left[left.length - 1] ?? "") === 2;
  const rightWide = graphemeCellWidth(right[0] ?? "") === 2;
  return leftWide && rightWide
    ? `${base}${continuation}`
    : `${base} ${continuation}`;
}

function firstWordCells(text: string): number {
  let width = 0;
  for (const g of splitGraphemes(text)) {
    if (g.trim() === "") break;
    width += graphemeCellWidth(g);
  }
  return width;
}

function lastWordCells(text: string): number {
  const gs = splitGraphemes(text);
  let width = 0;
  for (let i = gs.length - 1; i >= 0 && gs[i]?.trim() !== ""; i -= 1) {
    width += graphemeCellWidth(gs[i] ?? "");
  }
  return width;
}

function normalizeScreenRegion(rows: readonly string[]): string {
  let lo = 0;
  let hi = rows.length;
  while (lo < hi && !(rows[lo] ?? "").trim()) lo += 1;
  while (hi > lo && !(rows[hi - 1] ?? "").trim()) hi -= 1;
  if (lo === hi) return "";
  let indent = -1;
  for (const line of rows.slice(lo, hi)) {
    if (!line.trim()) continue;
    const spaces = line.length - line.replace(/^ +/u, "").length;
    if (indent < 0 || spaces < indent) indent = spaces;
  }
  return rows
    .slice(lo, hi)
    .map((line) => line.replace(/ +$/u, "").slice(Math.max(0, indent)))
    .join("\n");
}

function parsePromptContext(
  rawLines: readonly string[],
  questionRow: number,
): PromptContext | null {
  let start = questionRow - 1;
  while (start >= 0) {
    const trimmed = (rawLines[start] ?? "").trim();
    if (trimmed && allCharsIn(trimmed, "─━═╭╮")) break;
    start -= 1;
  }
  const clipped = start < 0;
  const region = rawLines.slice(start + 1, questionRow);
  let boxed = !clipped && (rawLines[start] ?? "").trim().startsWith("╭");
  if (clipped) {
    const nonBlank = region.map((l) => l.trim()).filter(Boolean);
    boxed =
      nonBlank.length > 0 &&
      nonBlank.every(
        (t) =>
          t.startsWith("│") && t.endsWith("│") && Array.from(t).length >= 2,
      );
  }

  let width = 0;
  for (const line of rawLines.slice(Math.max(start, 0), questionRow)) {
    const trimmed = line.trim();
    if (trimmed && allCharsIn(trimmed, "─━═╭╮╌┄┈╍")) {
      width = Math.max(width, displayTextWidth(line.replace(/ +$/u, "")));
    }
  }
  if (width === 0) {
    for (const line of rawLines) {
      width = Math.max(width, displayTextWidth(line.replace(/ +$/u, "")));
    }
  }
  width = Math.max(1, width - 1);

  interface ContextRow {
    readonly text: string;
    readonly cells: number;
  }
  interface ContextBlock {
    readonly quoted: boolean;
    readonly indented: boolean;
    readonly rows: ContextRow[];
  }

  const blocks: ContextBlock[] = [];
  let blockOpen = false;
  for (let line of region) {
    line = line.replace(/ +$/u, "");
    let edge = width;
    let indented = /^ {3}/u.test(line);
    if (boxed) {
      const lead = line.length - line.replace(/^ +/u, "").length;
      line = line.slice(lead);
      if (line.startsWith("│")) line = line.slice(1);
      if (line.endsWith("│")) {
        line = line.slice(0, -1);
        edge = width - 2;
      }
      indented = /^ {3}/u.test(line);
      line = " ".repeat(lead + 1) + line.replace(/ +$/u, "");
    }
    const trimmed = line.trim();
    if (!trimmed || allCharsIn(trimmed, "╌┄┈╍")) {
      blockOpen = false;
      continue;
    }
    const quoted = trimmed.startsWith("│");
    const text = quoted ? trimmed.slice(1).replace(/^ /u, "") : trimmed;
    const row: ContextRow = {
      text,
      cells: displayTextWidth(line) + (width - edge),
    };
    const prevBlock = blocks[blocks.length - 1];
    if (blockOpen && prevBlock && prevBlock.quoted === quoted) {
      prevBlock.rows.push(row);
    } else {
      blocks.push({ quoted, indented, rows: [row] });
      blockOpen = true;
    }
  }

  const unwrapRows = (rows: readonly ContextRow[]): string[] => {
    const out: string[] = [];
    rows.forEach((row, idx) => {
      const prev = rows[idx - 1];
      if (prev && prev.cells + 1 + firstWordCells(row.text) > width) {
        const firstG = splitGraphemes(row.text)[0] ?? "";
        const full = prev.cells + graphemeCellWidth(firstG) > width;
        const sep =
          full &&
          lastWordCells(prev.text) + firstWordCells(row.text) > width - 4
            ? ""
            : " ";
        out[out.length - 1] = `${out[out.length - 1] ?? ""}${sep}${row.text}`;
      } else {
        out.push(row.text);
      }
    });
    return out;
  };

  const blockToLines = (b: ContextBlock) => unwrapRows(b.rows).join("\n");
  const blockToProse = (b: ContextBlock) =>
    b.rows.map((r) => r.text.trim()).join(" ");
  const fallbackRaw = (): PromptContext | null => {
    const rawText = normalizeScreenRegion(region);
    return rawText
      ? {
          title: "",
          detail: [],
          command: null,
          notes: [],
          ...(clipped ? { clipped } : {}),
          raw: rawText,
        }
      : null;
  };

  if (blocks.length === 0) return null;

  let title = "";
  const detail: string[] = [];
  let command: string | null;
  const notes: string[] = [];
  let rest = blocks;

  if (!clipped || (!blocks[0]!.quoted && !(boxed && blocks[0]!.indented))) {
    if (blocks[0]!.quoted) return fallbackRaw();
    const head = unwrapRows(blocks[0]!.rows);
    if (clipped) {
      detail.push(...head);
    } else {
      title = head[0] ?? "";
      detail.push(...head.slice(1));
    }
    rest = blocks.slice(1);
  }

  const quotedIdx = rest.findIndex((b) => b.quoted);
  if (quotedIdx >= 0) {
    command = blockToLines(rest[quotedIdx]!);
    for (const block of rest.slice(0, quotedIdx)) {
      detail.push(blockToProse(block));
    }
    for (const block of rest.slice(quotedIdx + 1)) {
      notes.push(blockToProse(block));
    }
  } else if (boxed && rest[0]?.indented) {
    command = clipped ? blockToLines(rest[0]) : (rest[0].rows[0]?.text ?? null);
    if (!clipped) {
      detail.push(...rest[0].rows.slice(1).map((r) => r.text));
    }
    for (const block of rest.slice(1)) {
      notes.push(blockToProse(block));
    }
  } else {
    return fallbackRaw();
  }

  return {
    title,
    detail,
    command,
    notes,
    ...(clipped ? { clipped } : {}),
  };
}

export function dividerColumn(lines: readonly string[]): number | null {
  const hits = new Map<number, number>();
  const leftTexted = new Map<number, number>();
  const rightTexted = new Map<number, number>();
  let nonEmptyRows = 0;

  for (const line of lines) {
    if (!/\S/u.test(line)) continue;
    nonEmptyRows += 1;
    let col = 0;
    let sawLeftText = false;
    const pendingCols: number[] = [];
    for (const ch of splitGraphemes(line)) {
      if (VERTICAL_BARS.has(ch)) {
        if (col > 0) {
          hits.set(col, (hits.get(col) ?? 0) + 1);
          pendingCols.push(col);
        }
        if (sawLeftText) {
          leftTexted.set(col, (leftTexted.get(col) ?? 0) + 1);
        }
      } else if (/\S/u.test(ch)) {
        sawLeftText = true;
        for (const pendingCol of pendingCols) {
          rightTexted.set(pendingCol, (rightTexted.get(pendingCol) ?? 0) + 1);
        }
        pendingCols.length = 0;
      }
      col += graphemeCellWidth(ch);
    }
  }

  let best: [number, number] | null = null;
  for (const [col, count] of hits) {
    if ((leftTexted.get(col) ?? 0) < 2 || (rightTexted.get(col) ?? 0) < 2) {
      continue;
    }
    if (!best || count > best[1] || (count === best[1] && col < best[0])) {
      best = [col, count];
    }
  }
  if (nonEmptyRows < 4 || !best || best[1] * 2 < nonEmptyRows) return null;
  return best[0];
}

function prefixDisplayColumns(line: string, maxCols: number): string {
  let col = 0;
  let out = "";
  for (const ch of splitGraphemes(line)) {
    col += graphemeCellWidth(ch);
    if (col > maxCols) break;
    out += ch;
  }
  return out;
}

function isInteractiveMenu(
  rawLines: readonly string[],
  trimmedLines: readonly string[],
  candidate: {
    readonly start: number;
    readonly end: number;
    readonly options: readonly PromptOption[];
    readonly submit: unknown;
  },
  question: string | null,
): boolean {
  if (inputBoxBelow(trimmedLines, candidate.end)) return false;
  if (
    candidate.submit ||
    candidate.options.some((opt) => opt.selected || opt.checked !== null)
  ) {
    return true;
  }
  const h = findHintRow(rawLines);
  if (h > candidate.start && !underInputBox(rawLines, h)) return true;
  if (question !== null && QUESTION_HEADER_RE.test(question)) return true;
  return trimmedLines
    .slice(candidate.end + 1)
    .every((line) => !line || isRuleLine(line));
}

/**
 * Checks whether the screen ends in an agent's idle/working composer input box
 * with no active approval panel on top.
 */
export function inputBoxShows(screen: string): boolean {
  const lines = blankHcNoteLines(
    stripAnsi(screen).replace(/\r\n/gu, "\n").split("\n"),
  );
  if (agyApprovalRow(lines) >= 0 || parseOmpApproval(lines) !== null) {
    return false;
  }
  let h = findHintRow(lines);
  if (h < 0) {
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const text = trimFrame(lines[i] ?? "");
      if (!text) continue;
      if (AGY_FOOTER_RE.test(text)) h = i;
      break;
    }
  }
  return h >= 0 && underInputBox(lines, h);
}

/**
 * Parses an interactive terminal prompt (numbered single-select, multi-select
 * checkbox + Submit, directory trust prompt, OMP approval box, or Agy approval
 * bar) from plain screen text. Returns `null` when no active prompt is waiting.
 */
export function parsePrompt(screenText: string): PendingPrompt | null {
  if (!screenText || !screenText.trim()) return null;

  let whole = blankHcNoteLines(
    stripAnsi(screenText).replace(/\r\n/gu, "\n").split("\n"),
  );

  const omp = parseOmpApproval(whole);
  if (omp) return omp.prompt;

  const agy = parseAgyApproval(whole);
  if (agy) return agy;

  const offset = Math.max(0, whole.length - 40);
  let raw = whole.slice(offset);
  const divider = dividerColumn(raw);
  if (divider !== null) {
    whole = whole.map((line) => prefixDisplayColumns(line, divider));
    raw = whole.slice(offset);
  }
  const lines = raw.map(trimFrame);

  interface SubmitRow {
    readonly label: string;
    readonly after: number;
    readonly selected: boolean;
  }
  interface CandidateList {
    readonly start: number;
    readonly end: number;
    readonly options: PromptOption[];
    readonly submit: SubmitRow | null;
  }

  let best: CandidateList | null = null;
  let current: PromptOption[] = [];
  let submit: SubmitRow | null = null;
  let start = 0;
  let wrapAt = -1;

  lines.forEach((line, index) => {
    if (
      index === wrapAt + 1 &&
      current.length > 0 &&
      isWrappedContinuation(raw[index] ?? "", line)
    ) {
      const last = current[current.length - 1]!;
      current = [
        ...current.slice(0, -1),
        { ...last, label: joinWrappedLabel(last.label, line) },
      ];
      wrapAt = index;
      if (current.length >= 2) {
        best = { start, end: index, options: current, submit };
      }
      return;
    }

    const closeMatch = CLOSING_ROW_RE.exec(line);
    if (
      closeMatch &&
      current.length > 0 &&
      current.some((opt) => opt.checked !== null)
    ) {
      submit = {
        label: closeMatch[2]!,
        after: current.length,
        selected: closeMatch[1] !== undefined,
      };
      if (current.length >= 2) {
        best = { start, end: index, options: current, submit };
      }
      return;
    }

    const optMatch = OPTION_LINE_RE.exec(line);
    if (!optMatch) return;
    const num = optMatch[2]!;
    if (num === "1") {
      current = [];
      submit = null;
      start = index;
    } else if (num !== String(current.length + 1)) {
      current = [];
      submit = null;
      return;
    }

    let label = optMatch[3] ?? "";
    let checked: boolean | null = null;
    const boxMatch = CHECKBOX_PREFIX_RE.exec(label);
    if (boxMatch) {
      checked = boxMatch[1] !== " ";
      label = label.slice(boxMatch[0].length);
    }

    current = [
      ...current,
      {
        number: num,
        label,
        selected: optMatch[1] !== undefined,
        checked,
      },
    ];
    wrapAt = index;
    if (current.length >= 2) {
      best = { start, end: index, options: current, submit };
    }
  });

  const found = best as CandidateList | null;
  const above = found ? lines.slice(0, found.start) : [];
  const question =
    [...above]
      .reverse()
      .find((line) => line !== "" && !allCharsIn(line, "─━═╭╮╰╯")) ?? null;

  if (!found || !isInteractiveMenu(raw, lines, found, question)) {
    return parseTrustChoice(lines);
  }

  const isMultiSelect =
    found.submit !== null || found.options.some((opt) => opt.checked !== null);
  const questionRow = question === null ? -1 : above.lastIndexOf(question);
  const context =
    questionRow >= 0 ? parsePromptContext(whole, offset + questionRow) : null;
  const h = findHintRow(raw);
  const hints = h > found.start ? trimFrame(raw[h] ?? "") : null;
  const submitInfo = found.submit
    ? { label: found.submit.label, row: found.submit.after }
    : null;

  const basePrompt: PendingPrompt = {
    kind: isMultiSelect ? "multi_select" : "single_select",
    question,
    options: found.options,
    context,
    submit: submitInfo,
    cursor: null,
    ...(hints ? { hints } : {}),
  };

  let cursor: number | null = null;
  if (found.submit?.selected) {
    cursor = found.submit.after;
  } else {
    const selectedIdx = found.options.findIndex((opt) => opt.selected);
    if (selectedIdx >= 0) {
      cursor = rowOfOption(basePrompt, selectedIdx);
    }
  }

  return { ...basePrompt, cursor };
}
