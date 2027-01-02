// Incomplete-response guard and bounded max_output_tokens self-healing retry
// module for the managed Pi extension (staged alongside extensions/pi-mcp.mjs).

import {
  isPlainRecord,
  nonNegativeSafeInt,
  positiveInt,
} from "./pi-ui-obs-meta.mjs";

export const INCOMPLETE_RESPONSE_ERROR =
  "Incomplete response returned, reason: max_output_tokens";

export const INCOMPLETE_OVERFLOW_RESPONSE_ERROR = JSON.stringify({
  error: {
    code: "context_length_exceeded",
    message: "Incomplete response returned, reason: context_length_exceeded",
  },
});

export const INCOMPLETE_RESPONSE_RETRY_CUSTOM_TYPE =
  "linger.incomplete_response_retry";

export const INCOMPLETE_RESPONSE_RETRY_STATUS_KEY =
  "linger.incomplete_response_retry";

export const INCOMPLETE_RESPONSE_RETRY_BUDGET_DIALOG =
  "linger.incomplete_response_retry_budget";

export const DEFAULT_INCOMPLETE_RESPONSE_MAX_RETRIES = 2;
export const DEFAULT_INCOMPLETE_RESPONSE_MAX_RUN_RETRIES = 6;

const CONTROL_TAG_NAMES = [
  "think",
  "thinking",
  "scratchpad",
  "thought",
  "analysis",
  "reasoning",
  "tool_call",
  "tool_response",
  "function_call",
  "invoke",
];

// Any XML tool tag ever opened fails closed for max_tokens preservation
// (mirrors Go sawToolTag), case-insensitive.
const TOOL_TAG_PATTERN =
  /<\/?(?:tool_call|tool_response|function_call|invoke)(?:\b|[\s>/]|$)/i;

const STRICT_CONTROL_KEYS = new Set([
  "action",
  "no_reply",
  "tool_call",
  "tool_calls",
  "tool_name",
  "function_call",
]);

// Direct harmony-style special tokens that open a private channel payload
// without a preceding <|channel|> header.
const PRIVATE_DIRECT_TOKENS = new Set([
  "analysis",
  "commentary",
  "thought",
  "thinking",
  "reasoning",
  "scratchpad",
  "internal",
  "tool_call",
  "function_call",
]);

const CONTROL_ENVELOPE_FIRST_KEYS = [
  "action",
  "no_reply",
  "tool_call",
  "tool_calls",
  "tool",
  "tool_name",
  "function_call",
  "function",
  "name",
  "arguments",
  "args",
  "type",
  "content",
  "input",
  "parameters",
];

function isJSONSpace(c) {
  return (
    c === " " ||
    c === "\t" ||
    c === "\n" ||
    c === "\v" ||
    c === "\f" ||
    c === "\r" ||
    c === ""
  );
}

// Decodes JSON string escapes (\uXXXX including surrogate pairs, \", \\,
// \/, \b, \f, \n, \r, \t) in raw string content. dangling reports an
// incomplete escape at EOF, whose decoded prefix could still complete a
// control key.
function decodeJSONStringContent(content) {
  let decoded = "";
  let dangling = false;
  for (let i = 0; i < content.length; ) {
    const c = content[i];
    if (c !== "\\") {
      decoded += c;
      i += 1;
      continue;
    }
    if (i + 1 >= content.length) {
      dangling = true;
      break;
    }
    const e = content[i + 1];
    switch (e) {
      case '"':
      case "\\":
      case "/":
        decoded += e;
        i += 2;
        break;
      case "b":
        decoded += "\b";
        i += 2;
        break;
      case "f":
        decoded += "\f";
        i += 2;
        break;
      case "n":
        decoded += "\n";
        i += 2;
        break;
      case "r":
        decoded += "\r";
        i += 2;
        break;
      case "t":
        decoded += "\t";
        i += 2;
        break;
      case "u": {
        if (i + 6 > content.length) {
          dangling = true;
          i = content.length;
          break;
        }
        const hex = content.slice(i + 2, i + 6);
        if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
          decoded += "�";
          i += 6;
          break;
        }
        // Appending both code units composes surrogate pairs naturally.
        decoded += String.fromCharCode(parseInt(hex, 16));
        i += 6;
        break;
      }
      default:
        decoded += e;
        i += 2;
        break;
    }
  }
  return { decoded, dangling };
}

function hasControlEnvelope(text) {
  // Complete and truncated (mid-JSON) control/tool envelopes fail closed.
  // Keys are compared after JSON escape decoding, so {"\u0061ction":...}
  // counts as "action"; an unterminated first key whose decoded prefix (or
  // dangling escape) could still complete a control key fails closed too.
  if (text.trim() === "{") {
    return true;
  }
  let firstNonWS = -1;
  for (let i = 0; i < text.length; i += 1) {
    if (!isJSONSpace(text[i])) {
      firstNonWS = i;
      break;
    }
  }
  for (let i = 0; i < text.length; ) {
    if (text[i] !== '"') {
      i += 1;
      continue;
    }
    let prevIdx = -1;
    let prev = "";
    for (let p = i - 1; p >= 0; p -= 1) {
      if (!isJSONSpace(text[p])) {
        prevIdx = p;
        prev = text[p];
        break;
      }
    }
    const isFirstKey = prev === "{";
    const isLeadBrace = isFirstKey && prevIdx === firstNonWS;
    let j = i + 1;
    let escaped = false;
    let closed = false;
    while (j < text.length) {
      const c = text[j];
      if (escaped) {
        escaped = false;
        j += 1;
        continue;
      }
      if (c === "\\") {
        escaped = true;
        j += 1;
        continue;
      }
      if (c === '"') {
        closed = true;
        break;
      }
      j += 1;
    }
    if (!closed) {
      const { decoded, dangling } = decodeJSONStringContent(text.slice(i + 1));
      if (STRICT_CONTROL_KEYS.has(decoded)) {
        return true;
      }
      if (isFirstKey) {
        for (const key of CONTROL_ENVELOPE_FIRST_KEYS) {
          if (
            key.startsWith(decoded) &&
            (decoded !== "" || dangling || isLeadBrace)
          ) {
            return true;
          }
        }
      }
      return false;
    }
    const { decoded } = decodeJSONStringContent(text.slice(i + 1, j));
    let k = j + 1;
    while (k < text.length && isJSONSpace(text[k])) {
      k += 1;
    }
    if (
      k < text.length &&
      text[k] === ":" &&
      STRICT_CONTROL_KEYS.has(decoded)
    ) {
      return true;
    }
    if (isFirstKey && CONTROL_ENVELOPE_FIRST_KEYS.includes(decoded)) {
      return true;
    }
    i = j + 1;
  }
  return false;
}

// Quote-aware XML tag scanner: single/double quotes inside tag attributes
// are tracked across the header so ">" and "/>" are recognized only outside
// quotes (mirrors Go piTagAttrs attrQuote). Unclosed headers yield nothing.
function* scanXMLTags(text, from = 0, state = null) {
  let i = from;
  while (i < text.length) {
    const lt = text.indexOf("<", i);
    if (lt < 0) {
      return;
    }
    let j = lt + 1;
    let isClose = false;
    if (text[j] === "/") {
      isClose = true;
      j += 1;
    }
    const nameMatch = /^[A-Za-z][A-Za-z0-9_-]*/.exec(text.slice(j));
    if (!nameMatch) {
      i = lt + 1;
      continue;
    }
    const name = nameMatch[0].toLowerCase();
    j += nameMatch[0].length;
    if (!CONTROL_TAG_NAMES.includes(name)) {
      i = j;
      continue;
    }
    let quote = "";
    let lastNonWS = "";
    let k = j;
    let closed = false;
    for (; k < text.length; k += 1) {
      const c = text[k];
      if (quote) {
        if (c === quote) {
          quote = "";
          lastNonWS = c;
        }
        continue;
      }
      if (c === '"' || c === "'") {
        quote = c;
        lastNonWS = c;
        continue;
      }
      if (c === ">") {
        closed = true;
        break;
      }
      if (!/\s/.test(c)) {
        lastNonWS = c;
      }
    }
    if (!closed) {
      // EOF inside a control/private header (even while quoted, with a
      // quoted ">" already seen) is unclosed markup, signaled directly.
      if (state && CONTROL_TAG_NAMES.includes(name)) {
        state.hasUnclosedHeader = true;
      }
      return;
    }
    yield {
      name,
      isClose,
      selfClose: !isClose && lastNonWS === "/",
      start: lt,
      end: k + 1,
    };
    i = k + 1;
  }
}

// Removes closed private spans (XML-like private/tool tags with same-name
// nesting, and private channel payloads up to their public boundary) so
// envelope scanning and visibility only see sanitized public text. Unclosed
// spans are left intact for the unclosed-state detection to fail closed.
function stripClosedPrivateSpans(text) {
  let result = "";
  let copyFrom = 0;
  for (const tag of scanXMLTags(text)) {
    if (tag.start < copyFrom) {
      continue;
    }
    if (tag.isClose || !CONTROL_TAG_NAMES.includes(tag.name) || tag.selfClose) {
      continue;
    }
    let depth = 1;
    let spanEnd = -1;
    for (const inner of scanXMLTags(text, tag.end)) {
      if (inner.name !== tag.name) {
        continue;
      }
      if (inner.isClose) {
        depth -= 1;
        if (depth === 0) {
          spanEnd = inner.end;
          break;
        }
      } else if (!inner.selfClose) {
        depth += 1;
      }
    }
    if (spanEnd < 0) {
      continue;
    }
    result += text.slice(copyFrom, tag.start);
    copyFrom = spanEnd;
  }
  result += text.slice(copyFrom);
  return stripClosedChannelSpans(result);
}

function stripClosedChannelSpans(text) {
  // Channel headers/delimiters are dropped entirely; only public payload
  // text is kept, so visibility/envelope checks see payloads only. Private
  // payloads (non-final channel after <|message|>, or after a direct private
  // token) are suppressed until a public/final boundary token.
  let result = "";
  let i = 0;
  let suppress = false;
  let pendingChannel = null;
  while (i < text.length) {
    const lt = text.indexOf("<|", i);
    if (lt < 0) {
      if (!suppress) {
        result += text.slice(i);
      }
      break;
    }
    if (!suppress) {
      result += text.slice(i, lt);
    }
    const end = text.indexOf("|>", lt + 2);
    if (end < 0) {
      if (!suppress) {
        result += text.slice(lt);
      }
      break;
    }
    const core = text
      .slice(lt + 2, end)
      .trim()
      .toLowerCase();
    i = end + 2;
    if (core === "channel") {
      const nameMatch = /^[\p{White_Space}\p{Cf}]*([A-Za-z0-9_-]+)/u.exec(
        text.slice(i),
      );
      pendingChannel = nameMatch ? nameMatch[1].toLowerCase() : "";
      if (nameMatch) {
        i += nameMatch[0].length;
      }
      suppress = false;
      continue;
    }
    if (core === "message") {
      if (
        pendingChannel !== null &&
        pendingChannel !== "" &&
        pendingChannel !== "final"
      ) {
        suppress = true;
      } else if (pendingChannel === "final") {
        suppress = false;
      }
      pendingChannel = null;
      continue;
    }
    if (core === "end" || core === "return" || core === "final") {
      suppress = false;
      pendingChannel = null;
      continue;
    }
    if (PRIVATE_DIRECT_TOKENS.has(core)) {
      suppress = true;
      pendingChannel = null;
    }
  }
  return result;
}

// Mirrors Go's lead-JSON EOF verdict on sanitized text: when the first
// visible token is "{", quote-aware brace tracking must return to depth 0
// (closed) by EOF or the unfinished object fails closed.
function hasUnclosedLeadingJSON(text) {
  const lead = /^[\p{White_Space}\p{Cf}]*/u.exec(text);
  let i = lead ? lead[0].length : 0;
  if (text[i] !== "{") {
    return false;
  }
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (; i < text.length; i += 1) {
    const c = text[i];
    if (quoted) {
      if (escaped) {
        escaped = false;
      } else if (c === "\\") {
        escaped = true;
      } else if (c === '"') {
        quoted = false;
      }
      continue;
    }
    if (c === '"') {
      quoted = true;
    } else if (c === "{") {
      depth += 1;
    } else if (c === "}") {
      depth -= 1;
      if (depth === 0) {
        return false;
      }
    }
  }
  return depth > 0 || quoted;
}

// Parser-state mirror of the Go streaming filter's EOF verdict: unclosed
// private/tool tags (attributed headers included), an unclosed private
// channel or direct private special token, or a pending non-final channel
// header. Closed private blocks followed by public prose are safe.
function hasUnclosedPrivateMarkup(text) {
  // Unclosed attributed control header at EOF (<tool_call id="1 without ">"),
  // mirroring Go piTagAttrs: full tag name + whitespace/slash delimiter.
  const ltIndex = text.lastIndexOf("<");
  if (ltIndex >= 0) {
    const tail = text.slice(ltIndex);
    if (!tail.includes(">")) {
      const nameMatch = /^<\/?([A-Za-z][A-Za-z0-9_-]*)/.exec(tail);
      if (nameMatch && CONTROL_TAG_NAMES.includes(nameMatch[1].toLowerCase())) {
        const rest = tail.slice(nameMatch[0].length);
        if (rest === "" || /^[\s/]/.test(rest)) {
          return true;
        }
      }
    }
  }
  // Single global tag-name stack (depth cap 32), mirroring Go piPrivateBlock
  // exactly: push on any private/control open tag, pop only on a matching
  // top close; mismatch or overflow sticks fail-closed through EOF.
  const stack = [];
  let stackFailed = false;
  let match;
  const scanState = { hasUnclosedHeader: false };
  for (const tag of scanXMLTags(text, 0, scanState)) {
    if (!CONTROL_TAG_NAMES.includes(tag.name)) {
      continue;
    }
    if (tag.isClose) {
      if (!stackFailed && stack.length > 0) {
        if (stack[stack.length - 1] === tag.name) {
          stack.pop();
        } else {
          stackFailed = true;
        }
      }
    } else if (!tag.selfClose) {
      if (stack.length >= 32) {
        stackFailed = true;
      } else {
        stack.push(tag.name);
      }
    }
  }
  if (scanState.hasUnclosedHeader || stackFailed || stack.length > 0) {
    return true;
  }
  const tokenPattern = /<\|([^|>]*)\|>/g;
  let inPrivate = false;
  let pendingChannel = null;
  while ((match = tokenPattern.exec(text)) !== null) {
    const core = match[1].trim().toLowerCase();
    if (core === "channel") {
      const nameMatch = /^[\p{White_Space}\p{Cf}]*([A-Za-z0-9_-]+)/u.exec(
        text.slice(tokenPattern.lastIndex),
      );
      pendingChannel = nameMatch ? nameMatch[1].toLowerCase() : "";
      inPrivate = false;
      continue;
    }
    if (core === "message") {
      if (
        pendingChannel !== null &&
        pendingChannel !== "" &&
        pendingChannel !== "final"
      ) {
        inPrivate = true;
      } else if (pendingChannel === "final") {
        inPrivate = false;
      }
      pendingChannel = null;
      continue;
    }
    if (core === "end" || core === "return" || core === "final") {
      inPrivate = false;
      pendingChannel = null;
      continue;
    }
    if (PRIVATE_DIRECT_TOKENS.has(core)) {
      inPrivate = true;
      pendingChannel = null;
    }
  }
  if (inPrivate) {
    return true;
  }
  return (
    pendingChannel !== null &&
    pendingChannel !== "" &&
    pendingChannel !== "final"
  );
}

const PI_ALT_QUOTE = '<|"|>';

function isNameChar(c) {
  return (
    (c >= "a" && c <= "z") ||
    (c >= "A" && c <= "Z") ||
    (c >= "0" && c <= "9") ||
    c === "_" ||
    c === "-"
  );
}

function hasTrailingPartialControlTag(raw) {
  const idx = raw.lastIndexOf("<");
  if (idx < 0) {
    return false;
  }
  const tail = raw.slice(idx);
  if (tail.includes(">")) {
    return false;
  }
  if (tail.startsWith("<|")) {
    return true;
  }
  const lower = tail.toLowerCase();
  for (const tag of CONTROL_TAG_NAMES) {
    if (`<${tag}`.startsWith(lower) || `</${tag}`.startsWith(lower)) {
      return true;
    }
  }
  return false;
}

function hasUnclosedInlineCallObject(raw) {
  // Mirror piMarkupFilter's call:<name>{...} / response:<name>{...} scanner so
  // truncated inline tool JSON fails closed before preservation.
  let state = "plain";
  let prefix = "";
  let held = "";
  let depth = 0;
  let quoted = false;
  let escaped = false;
  let alternate = false;
  let altMatch = 0;

  const objectChar = (c) => {
    if (quoted) {
      if (c === "\\") {
        escaped = true;
      } else if (c === '"') {
        quoted = false;
      }
      return;
    }
    if (alternate) {
      if (c === "|") {
        alternate = false;
      }
      return;
    }
    if (c === '"') {
      quoted = true;
    } else if (c === "{") {
      depth += 1;
    } else if (c === "}") {
      depth -= 1;
    }
  };

  const consume = (c) => {
    if (state === "plain") {
      if (c === "c") {
        prefix = "call:";
        held = c;
        state = "prefix";
      } else if (c === "r") {
        prefix = "response:";
        held = c;
        state = "prefix";
      }
      return;
    }
    if (state === "prefix") {
      if (c === prefix[held.length]) {
        held += c;
        if (held.length === prefix.length) {
          state = "name";
        }
        return;
      }
      held = "";
      state = "plain";
      consume(c);
      return;
    }
    if (state === "name") {
      if (isNameChar(c)) {
        held += c;
        return;
      }
      if (c === "{" && held.length > prefix.length) {
        held += c;
        state = "object";
        depth = 1;
        quoted = false;
        escaped = false;
        alternate = false;
        altMatch = 0;
        return;
      }
      held = "";
      state = "plain";
      consume(c);
      return;
    }
    if (state === "object") {
      if (escaped) {
        escaped = false;
        return;
      }
      if (c === PI_ALT_QUOTE[altMatch]) {
        altMatch += 1;
        if (altMatch === PI_ALT_QUOTE.length) {
          if (!quoted) {
            alternate = !alternate;
          }
          altMatch = 0;
        }
        return;
      }
      for (let i = 0; i < altMatch; i += 1) {
        objectChar(PI_ALT_QUOTE[i]);
      }
      altMatch = 0;
      if (c === PI_ALT_QUOTE[0]) {
        altMatch = 1;
        return;
      }
      objectChar(c);
      if (depth === 0) {
        held = "";
        state = "plain";
      }
    }
  };

  for (let i = 0; i < raw.length; i += 1) {
    consume(raw[i]);
  }
  return state === "object";
}

function hasUnsafeTruncatedControlMarkup(content) {
  if (!Array.isArray(content)) {
    return false;
  }
  let lastSubstantiveType = "";
  let combinedText = "";
  for (const block of content) {
    if (!block || typeof block.type !== "string") {
      continue;
    }
    if (block.type === "text") {
      if (typeof block.text === "string" && block.text.length > 0) {
        lastSubstantiveType = "text";
        combinedText += block.text;
      }
      continue;
    }
    lastSubstantiveType = block.type;
  }
  if (lastSubstantiveType === "thinking") {
    return true;
  }
  if (!combinedText) {
    return false;
  }
  const sanitized = stripClosedPrivateSpans(combinedText);
  return (
    TOOL_TAG_PATTERN.test(combinedText) ||
    hasControlEnvelope(sanitized) ||
    hasUnclosedLeadingJSON(sanitized) ||
    hasUnclosedPrivateMarkup(combinedText) ||
    hasTrailingPartialControlTag(combinedText) ||
    hasUnclosedInlineCallObject(combinedText)
  );
}

function hasVisibleAssistantText(content) {
  if (!Array.isArray(content)) {
    return false;
  }
  // Visibility is evaluated on sanitized public text after removing closed
  // private blocks, so private-only output (e.g. <think>plan</think> alone)
  // is rejected and routed through the error/context-omit path.
  let combined = "";
  for (const block of content) {
    if (block?.type === "text" && typeof block.text === "string") {
      combined += block.text;
    }
  }
  return /[^\p{White_Space}\p{Cf}]/u.test(stripClosedPrivateSpans(combined));
}

function extractTruncatedToolNames(content) {
  if (!Array.isArray(content)) {
    return [];
  }
  const names = [];
  const seen = new Set();
  for (const block of content) {
    if (block?.type !== "toolCall" || typeof block.name !== "string") {
      continue;
    }
    const trimmed = block.name.trim().slice(0, 64);
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    names.push(trimmed);
    if (names.length >= 5) {
      break;
    }
  }
  return names;
}

export function buildIncompleteResponseRetryPrompt({
  attempt,
  maxRetries,
  hadToolCalls = false,
  toolNames = [],
  maxTokens,
} = {}) {
  const limitNote =
    positiveInt(maxTokens) !== undefined
      ? ` (${positiveInt(maxTokens)} tokens)`
      : "";
  const lines = [
    "<system-reminder>",
    `Your previous response hit the single-response max_output_tokens limit${limitNote} and was truncated and discarded (automatic retry ${attempt} of ${maxRetries}).`,
  ];
  if (hadToolCalls) {
    const namedTools =
      Array.isArray(toolNames) && toolNames.length > 0
        ? ` (${toolNames.join(", ")})`
        : "";
    lines.push(
      `No tool calls from that truncated response${namedTools} were executed.`,
    );
    lines.push(
      "Keep your reasoning brief and concise, and split large file writes, edits, or tool payloads into smaller incremental calls instead of emitting everything in one response.",
    );
  } else {
    lines.push(
      "No partial output or tool calls from that truncated response were applied.",
    );
    lines.push(
      "Keep your reasoning brief and concise, give a shorter focused response, or break large file writes/edits into smaller incremental steps.",
    );
  }
  if (
    positiveInt(attempt) !== undefined &&
    positiveInt(maxRetries) !== undefined &&
    attempt >= maxRetries
  ) {
    lines.push(
      "This is the final automatic retry for this step; keep thinking minimal and emit a much smaller tool call or concise answer so it finishes well below the output limit.",
    );
  }
  lines.push("Continue the task from where you left off.");
  lines.push("</system-reminder>");
  return lines.join("\n");
}

function collectTrailingIncompleteRetryEntryIds(contextEntries, priorEntries) {
  if (!Array.isArray(contextEntries) || contextEntries.length === 0) {
    return [];
  }
  const alreadyOmitted = new Set();
  if (Array.isArray(priorEntries)) {
    for (const draft of priorEntries) {
      if (
        draft?.type === "context_edit" &&
        draft.replacement === null &&
        typeof draft.targetId === "string" &&
        draft.targetId
      ) {
        alreadyOmitted.add(draft.targetId);
      }
    }
  }
  const ids = [];
  for (let i = contextEntries.length - 1; i >= 0; i -= 1) {
    const entry = contextEntries[i];
    if (!Array.isArray(entry?.messages) || entry.messages.length === 0) {
      continue;
    }
    const source = entry.sourceEntry;
    if (
      source?.type === "message" &&
      source.message?.role === "assistant" &&
      (source.message.stopReason === "error" ||
        source.message.stopReason === "aborted" ||
        source.message.stopReason === "length")
    ) {
      continue;
    }
    if (
      source?.type === "custom_message" &&
      source.customType === INCOMPLETE_RESPONSE_RETRY_CUSTOM_TYPE &&
      typeof source.id === "string" &&
      source.id
    ) {
      if (!alreadyOmitted.has(source.id)) {
        ids.push(source.id);
      }
      continue;
    }
    break;
  }
  return ids;
}

function shouldOmitPendingEntry(contextEntries, targetId, priorEntries) {
  if (typeof targetId !== "string" || !targetId) {
    return false;
  }
  if (
    Array.isArray(priorEntries) &&
    priorEntries.some(
      (draft) =>
        draft?.type === "context_edit" &&
        draft.targetId === targetId &&
        draft.replacement === null,
    )
  ) {
    return false;
  }
  if (!Array.isArray(contextEntries)) {
    return true;
  }
  return contextEntries.some(
    (entry) =>
      entry?.sourceEntry?.id === targetId &&
      Array.isArray(entry.messages) &&
      entry.messages.length > 0,
  );
}

function isUnrecoveredAssistantMessage(message) {
  return (
    message?.role === "assistant" &&
    (message.stopReason === "error" ||
      message.stopReason === "aborted" ||
      message.stopReason === "length")
  );
}

function stripOrphanedIncompleteRetryMessages(messages) {
  if (!Array.isArray(messages) || messages.length === 0) {
    return null;
  }
  let changed = false;
  const filtered = [];
  for (let i = 0; i < messages.length; i += 1) {
    const message = messages[i];
    if (
      message?.role === "custom" &&
      message.customType === INCOMPLETE_RESPONSE_RETRY_CUSTOM_TYPE
    ) {
      let nextSubstantive = null;
      for (let j = i + 1; j < messages.length; j += 1) {
        const candidate = messages[j];
        if (isUnrecoveredAssistantMessage(candidate)) {
          continue;
        }
        if (
          candidate?.role === "custom" &&
          candidate.customType === INCOMPLETE_RESPONSE_RETRY_CUSTOM_TYPE
        ) {
          continue;
        }
        nextSubstantive = candidate;
        break;
      }
      // Keep an active tail retry (no later substantive message) and keep
      // retries followed by a clean assistant turn (preserving KV prefix).
      // Drop orphaned retries followed by another user turn (e.g. aborted
      // before turn_end/agent_before_settle could persist a context_edit).
      if (nextSubstantive !== null && nextSubstantive?.role !== "assistant") {
        changed = true;
        continue;
      }
    }
    filtered.push(message);
  }
  return changed ? filtered : null;
}

async function negotiateDaemonRetryBudget(ctx, request, state) {
  if (!(ctx?.hasUI && typeof ctx?.ui?.input === "function")) {
    return {
      allow: !state.daemonBudgetSupported,
      handled: false,
      exhausted: false,
    };
  }
  try {
    const rawVerdict = await ctx.ui.input(
      INCOMPLETE_RESPONSE_RETRY_BUDGET_DIALOG,
      JSON.stringify(request),
      { signal: ctx?.signal, timeout: 1000 },
    );
    if (state.isAborted() || ctx?.signal?.aborted) {
      return { allow: false, handled: false, exhausted: false };
    }
    if (typeof rawVerdict === "string" && rawVerdict.trim()) {
      const parsed = JSON.parse(rawVerdict);
      if (isPlainRecord(parsed) && typeof parsed.allow === "boolean") {
        state.daemonBudgetSupported = true;
        const runAttempt = positiveInt(parsed.runAttempt);
        // Preservation requires the daemon's explicit exhausted:true; never
        // infer exhaustion from runAttempt (an inactive daemon can report
        // runAttempt 6 with exhausted omitted/false).
        const exhausted = !parsed.allow && parsed.exhausted === true;
        return {
          allow: parsed.allow,
          handled: true,
          exhausted,
          runAttempt,
        };
      }
      if (state.daemonBudgetSupported) {
        return { allow: false, handled: false, exhausted: false };
      }
    } else if (state.daemonBudgetSupported) {
      return { allow: false, handled: false, exhausted: false };
    }
  } catch {
    if (
      state.isAborted() ||
      ctx?.signal?.aborted ||
      state.daemonBudgetSupported
    ) {
      return { allow: false, handled: false, exhausted: false };
    }
    // Older Daemons or standalone hosts cancel/ignore unknown dialogs;
    // fall back cleanly to the local per-prompt budget.
  }
  return { allow: true, handled: false, exhausted: false };
}

/**
 * Guards against stopReason="length" output-limit truncations and truncated
 * tool calls: rewrites them to stopReason="error" before Pi's tool-call loop
 * can execute or synthesize tool errors, preserves the raw entry in the
 * session transcript as trace evidence and for usage accounting, and omits
 * truncated entries from future model context and compaction via context_edit.
 *
 * For non-overflow max_output_tokens truncations, omits the truncated assistant
 * entry on turn_end and schedules bounded internal self-healing retries on
 * agent_before_settle with concise feedback guiding the model to shorten
 * thinking or split large writes/tool payloads.
 *
 * True context overflows never enter this retry loop: non-tool-call overflows
 * stay stopReason="length" for Pi's overflow compaction, while tool-call
 * overflows rewrite to stopReason="error" with INCOMPLETE_OVERFLOW_RESPONSE_ERROR
 * and defer context_edit(null) to agent_before_settle (unless aborted) so Pi's
 * _checkCompaction retains explicit overflow recovery eligibility and runs its
 * own _omitRecoveryAttempt + _runAutoCompaction("overflow", true) in-place when
 * compaction is enabled, while falling back to agent_before_settle omission and
 * terminal INCOMPLETE_OVERFLOW_RESPONSE_ERROR when compaction is disabled or
 * already exhausted.
 */
// ratchet-ok: upstream Batch 2A pi extension hook registrar preserved intact for future merges
export function registerIncompleteResponseGuard(pi, opts = {}, deps = {}) {
  if (typeof pi?.on !== "function") {
    return false;
  }
  const { extractRequestMaxTokens, lengthIndicatesContextOverflow } = deps;
  const maxConsecutiveRetries =
    nonNegativeSafeInt(opts?.maxConsecutiveRetries) ??
    DEFAULT_INCOMPLETE_RESPONSE_MAX_RETRIES;
  const maxRetriesPerRun =
    nonNegativeSafeInt(opts?.maxRetriesPerRun) ??
    DEFAULT_INCOMPLETE_RESPONSE_MAX_RUN_RETRIES;

  const incompleteMessages = new WeakSet();
  const overflowOmitMessages = new WeakSet();
  const pendingOverflowOmitEntryIds = new Set();
  let lastRequestMeta = {};
  let assistantStreaming = false;
  let pendingRetry = null;
  let abortedDuringRun = false;
  let consecutiveRetries = 0;
  let runRetries = 0;
  // Latches once the host Daemon confirms support for the operation-wide
  // budget dialog so a later timeout/error fails closed instead of bypassing
  // the cap via the per-prompt fallback counter.
  const budgetState = {
    daemonBudgetSupported: false,
    isAborted: () => abortedDuringRun,
  };

  const resetRunState = ({ clearPendingOverflow = false } = {}) => {
    lastRequestMeta = {};
    assistantStreaming = false;
    pendingRetry = null;
    if (clearPendingOverflow) {
      pendingOverflowOmitEntryIds.clear();
    }
    abortedDuringRun = false;
    consecutiveRetries = 0;
    runRetries = 0;
  };

  pi.on("session_start", () => {
    resetRunState({ clearPendingOverflow: true });
    return undefined;
  });

  pi.on("before_agent_start", () => {
    resetRunState();
    return undefined;
  });

  pi.on("agent_start", () => {
    lastRequestMeta = {};
    assistantStreaming = false;
    pendingRetry = null;
    abortedDuringRun = false;
    return undefined;
  });

  pi.on("agent_end", () => {
    lastRequestMeta = {};
    assistantStreaming = false;
    return undefined;
  });

  pi.on("agent_settled", (_event, ctx) => {
    if (
      pendingOverflowOmitEntryIds.size > 0 &&
      typeof ctx?.sessionManager?.appendContextEdit === "function"
    ) {
      const projectionEntries =
        typeof ctx.sessionManager.buildSessionProjection === "function"
          ? ctx.sessionManager.buildSessionProjection()?.entries
          : undefined;
      for (const targetId of [...pendingOverflowOmitEntryIds]) {
        if (shouldOmitPendingEntry(projectionEntries, targetId, [])) {
          try {
            ctx.sessionManager.appendContextEdit(targetId, null);
          } catch {
            // Drop stale IDs if the session branch no longer accepts the edit.
          }
        }
        pendingOverflowOmitEntryIds.delete(targetId);
      }
    }
    resetRunState();
    return undefined;
  });

  pi.on("before_provider_request", (event, ctx) => {
    // Mid-stream background requests such as Pi's CacheWarmer (max_tokens: 1)
    // share onPayload and must not overwrite the active turn's request metadata.
    if (assistantStreaming) {
      return undefined;
    }
    lastRequestMeta = {
      requestMaxTokens: extractRequestMaxTokens(event?.payload),
      modelMaxTokens: positiveInt(ctx?.model?.maxTokens),
      contextWindow: positiveInt(ctx?.model?.contextWindow),
    };
    return undefined;
  });

  pi.on("message_start", (event) => {
    if (event?.message?.role === "assistant") {
      assistantStreaming = true;
    }
    return undefined;
  });

  pi.on("message_end", async (event, ctx) => {
    const message = event?.message;
    if (message?.role !== "assistant") {
      return undefined;
    }
    assistantStreaming = false;
    const requestMeta = lastRequestMeta;
    lastRequestMeta = {};
    if (message.stopReason !== "length") {
      pendingRetry = null;
      if (message.stopReason === "aborted") {
        abortedDuringRun = true;
      } else if (message.stopReason !== "error") {
        consecutiveRetries = 0;
      }
      return undefined;
    }
    const lengthContext = {
      requestMaxTokens: requestMeta.requestMaxTokens,
      modelMaxTokens:
        requestMeta.modelMaxTokens ?? positiveInt(ctx?.model?.maxTokens),
      contextWindow:
        requestMeta.contextWindow ?? positiveInt(ctx?.model?.contextWindow),
    };
    const isOverflow = lengthIndicatesContextOverflow(message, lengthContext);
    const hasToolCalls =
      Array.isArray(message.content) &&
      message.content.some((block) => block?.type === "toolCall");
    if (isOverflow && !hasToolCalls) {
      pendingRetry = null;
      return undefined;
    }
    const hasSafeVisibleText =
      !isOverflow &&
      !hasToolCalls &&
      hasVisibleAssistantText(message.content) &&
      !hasUnsafeTruncatedControlMarkup(message.content);
    const localExhausted =
      consecutiveRetries >= maxConsecutiveRetries ||
      runRetries >= maxRetriesPerRun;
    let preApprovedBudget = null;
    if (hasSafeVisibleText) {
      if (abortedDuringRun || ctx?.signal?.aborted) {
        // Cancellation always wins over local exhaustion: an aborted final
        // retry must fail closed (omitted) instead of preserving prose.
        incompleteMessages.add(message);
        pendingRetry = null;
        return {
          message: {
            ...message,
            stopReason: "error",
            errorMessage: INCOMPLETE_RESPONSE_ERROR,
          },
        };
      }
      if (localExhausted) {
        // Local automatic retries are exhausted on safe visible prose: keep
        // stopReason="length" so the Daemon preserves the partial reply and
        // surfaces one-click Continue.
        pendingRetry = null;
        return undefined;
      }
      if (!abortedDuringRun && !ctx?.signal?.aborted) {
        const budget = await negotiateDaemonRetryBudget(
          ctx,
          {
            attempt: consecutiveRetries + 1,
            maxRetries: maxConsecutiveRetries,
            maxRunRetries: maxRetriesPerRun,
            hadToolCalls: false,
          },
          budgetState,
        );
        if (abortedDuringRun || ctx?.signal?.aborted) {
          incompleteMessages.add(message);
          pendingRetry = null;
          return {
            message: {
              ...message,
              stopReason: "error",
              errorMessage: INCOMPLETE_RESPONSE_ERROR,
            },
          };
        }
        if (budget.allow) {
          preApprovedBudget = budget;
        } else if (budget.exhausted) {
          // Daemon confirmed operation-wide retry budget exhaustion across
          // continuation prompts (e.g. 6/6): preserve safe visible prose rather
          // than discarding it before agent_before_settle stops retrying.
          runRetries = Math.max(
            runRetries,
            budget.runAttempt ?? maxRetriesPerRun,
          );
          pendingRetry = null;
          return undefined;
        } else {
          // Timeout, malformed verdict, or inactive/cancelled turn: fail closed.
          incompleteMessages.add(message);
          pendingRetry = null;
          return {
            message: {
              ...message,
              stopReason: "error",
              errorMessage: INCOMPLETE_RESPONSE_ERROR,
            },
          };
        }
      }
    }
    if (isOverflow) {
      overflowOmitMessages.add(message);
      pendingRetry = null;
    } else {
      incompleteMessages.add(message);
      pendingRetry = {
        message,
        omitted: false,
        hadToolCalls: hasToolCalls,
        toolNames: hasToolCalls
          ? extractTruncatedToolNames(message.content)
          : [],
        maxTokens:
          lengthContext.requestMaxTokens ?? lengthContext.modelMaxTokens,
        preApprovedBudget,
      };
    }
    return {
      message: {
        ...message,
        stopReason: "error",
        errorMessage: isOverflow
          ? INCOMPLETE_OVERFLOW_RESPONSE_ERROR
          : INCOMPLETE_RESPONSE_ERROR,
      },
    };
  });

  pi.on("turn_end", (event) => {
    const priorEntries = Array.isArray(event?.entries) ? event.entries : [];
    const contextEntries = event?.context?.contextEntries;
    const additions = [];
    const isAborted =
      event?.outcome === "aborted" || event?.message?.stopReason === "aborted";

    // Flush any deferred overflow entries from earlier inner turns in case a
    // queued message continued past _handlePostAgentRun without settling.
    for (const targetId of [...pendingOverflowOmitEntryIds]) {
      if (targetId === event?.messageEntryId) {
        continue;
      }
      pendingOverflowOmitEntryIds.delete(targetId);
      if (
        shouldOmitPendingEntry(contextEntries, targetId, [
          ...priorEntries,
          ...additions,
        ])
      ) {
        additions.push({
          type: "context_edit",
          targetId,
          replacement: null,
        });
      }
    }

    if (incompleteMessages.delete(event?.message) && event?.messageEntryId) {
      if (pendingRetry && pendingRetry.message === event?.message) {
        pendingRetry.omitted = true;
      }
      additions.push({
        type: "context_edit",
        targetId: event.messageEntryId,
        replacement: null,
      });
    } else if (overflowOmitMessages.delete(event?.message)) {
      if (event?.messageEntryId) {
        if (isAborted) {
          additions.push({
            type: "context_edit",
            targetId: event.messageEntryId,
            replacement: null,
          });
        } else {
          // Defer omission to agent_before_settle so Pi's _checkCompaction sees
          // assistantRetainedForExplicitRecovery === true and can run
          // _omitRecoveryAttempt + _runAutoCompaction("overflow", true).
          pendingOverflowOmitEntryIds.add(event.messageEntryId);
        }
      }
      // Omit any trailing retry reminder from an earlier max_output_tokens
      // attempt before overflow compaction summarizes the session; targeting
      // the custom_message leaves assistantRetainedForExplicitRecovery intact.
      const staleRetryIds = collectTrailingIncompleteRetryEntryIds(
        contextEntries,
        [...priorEntries, ...additions],
      );
      for (const targetId of staleRetryIds) {
        additions.push({
          type: "context_edit",
          targetId,
          replacement: null,
        });
      }
    } else if (pendingRetry && pendingRetry.message === event?.message) {
      pendingRetry = null;
    }
    // Pi skips agent_before_settle when a run is aborted, so omit any trailing
    // unrecovered retry reminder or deferred overflow entry here on an aborted turn_end.
    if (isAborted) {
      abortedDuringRun = true;
      pendingRetry = null;
      for (const targetId of [...pendingOverflowOmitEntryIds]) {
        pendingOverflowOmitEntryIds.delete(targetId);
        if (
          shouldOmitPendingEntry(contextEntries, targetId, [
            ...priorEntries,
            ...additions,
          ])
        ) {
          additions.push({
            type: "context_edit",
            targetId,
            replacement: null,
          });
        }
      }
      const staleRetryIds = collectTrailingIncompleteRetryEntryIds(
        contextEntries,
        [...priorEntries, ...additions],
      );
      for (const targetId of staleRetryIds) {
        additions.push({
          type: "context_edit",
          targetId,
          replacement: null,
        });
      }
    }
    if (additions.length === 0) {
      return undefined;
    }
    return {
      entries: [...priorEntries, ...additions],
    };
  });

  pi.on("context", (event) => {
    const filtered = stripOrphanedIncompleteRetryMessages(event?.messages);
    if (!filtered) {
      return undefined;
    }
    return { messages: filtered };
  });

  pi.on("agent_before_settle", async (event, ctx) => {
    const retry = pendingRetry;
    pendingRetry = null;
    const priorEntries = Array.isArray(event?.entries) ? event.entries : [];
    const contextEntries = event?.context?.contextEntries;
    const overflowOmitEdits = [];
    for (const targetId of pendingOverflowOmitEntryIds) {
      if (
        shouldOmitPendingEntry(contextEntries, targetId, [
          ...priorEntries,
          ...overflowOmitEdits,
        ])
      ) {
        overflowOmitEdits.push({
          type: "context_edit",
          targetId,
          replacement: null,
        });
      }
    }
    pendingOverflowOmitEntryIds.clear();
    const cleanupEdits = [
      ...overflowOmitEdits,
      ...collectTrailingIncompleteRetryEntryIds(contextEntries, [
        ...priorEntries,
        ...overflowOmitEdits,
      ]).map((targetId) => ({
        type: "context_edit",
        targetId,
        replacement: null,
      })),
    ];
    const cleanupOnly = () =>
      cleanupEdits.length === 0
        ? undefined
        : { entries: [...priorEntries, ...cleanupEdits] };
    const canRetry =
      retry !== null &&
      retry.omitted === true &&
      event?.outcome === "error" &&
      !abortedDuringRun &&
      !ctx?.signal?.aborted &&
      maxConsecutiveRetries > 0 &&
      maxRetriesPerRun > 0 &&
      consecutiveRetries < maxConsecutiveRetries &&
      runRetries < maxRetriesPerRun;
    if (!canRetry) {
      return cleanupOnly();
    }
    const budget =
      retry.preApprovedBudget ??
      (await negotiateDaemonRetryBudget(
        ctx,
        {
          attempt: consecutiveRetries + 1,
          maxRetries: maxConsecutiveRetries,
          maxRunRetries: maxRetriesPerRun,
          hadToolCalls: retry.hadToolCalls,
        },
        budgetState,
      ));
    if (!budget.allow) {
      return cleanupOnly();
    }
    consecutiveRetries += 1;
    runRetries = Math.max(runRetries + 1, budget.runAttempt ?? runRetries + 1);
    if (!budget.handled) {
      ctx?.ui?.setStatus?.(
        INCOMPLETE_RESPONSE_RETRY_STATUS_KEY,
        JSON.stringify({
          attempt: consecutiveRetries,
          maxRetries: maxConsecutiveRetries,
          runAttempt: runRetries,
          maxRunRetries: maxRetriesPerRun,
          hadToolCalls: retry.hadToolCalls,
        }),
      );
    }
    const feedback = buildIncompleteResponseRetryPrompt({
      attempt: consecutiveRetries,
      maxRetries: maxConsecutiveRetries,
      hadToolCalls: retry.hadToolCalls,
      toolNames: retry.toolNames,
      maxTokens: retry.maxTokens,
    });
    return {
      entries: [
        ...priorEntries,
        ...cleanupEdits,
        {
          type: "custom_message",
          customType: INCOMPLETE_RESPONSE_RETRY_CUSTOM_TYPE,
          content: feedback,
          display: false,
          details: {
            attempt: consecutiveRetries,
            maxRetries: maxConsecutiveRetries,
            runAttempt: runRetries,
            hadToolCalls: retry.hadToolCalls,
          },
        },
      ],
      continue: true,
    };
  });

  return true;
}
