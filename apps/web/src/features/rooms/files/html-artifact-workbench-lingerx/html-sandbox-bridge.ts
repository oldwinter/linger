export const HTML_WORKBENCH_MAX_SOURCE_BYTES = 2 * 1024 * 1024;
export const HTML_WORKBENCH_MAX_ERRORS = 50;
export const HTML_WORKBENCH_MAX_PINS = 30;
export const HTML_WORKBENCH_BRIDGE_CHANNEL = "lingerx-html-workbench-v1";

function isSafeLocalPreviewOrigin(parsed: URL): boolean {
  if (parsed.protocol !== "http:") return false;
  const host = parsed.hostname.toLowerCase();
  if (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "[::1]" ||
    host === "::1"
  ) {
    return true;
  }
  if (
    typeof window !== "undefined" &&
    window.location?.protocol === "http:" &&
    window.location.origin === parsed.origin
  ) {
    return true;
  }
  return false;
}

const PREVIEW_SESSION_PREFIX_START_RE = /^\/v0\/document-previews(?:\/|$)/iu;
const PREVIEW_SESSION_PATH_RE =
  /^\/v0\/document-previews\/([A-Za-z0-9._~%-]+)\//u;

interface ValidatedBaseContext {
  readonly baseUrl: URL;
  readonly cspSourcePrefix: string;
  readonly allowedRewritePrefix: string;
}

function hasUnsafeBaseHrefChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      code <= 0x20 ||
      code === 0x7f ||
      code === 0x3b || // ;
      code === 0x2c || // ,
      code === 0x5c // \
    ) {
      return true;
    }
  }
  return /\s/u.test(value);
}

function hasEncodedTraversalOrBackslash(value: string): boolean {
  const lower = value.toLowerCase();
  if (lower.includes("%5c")) return true;
  if (
    lower.includes("%2e%2e") ||
    lower.includes("..%2f") ||
    lower.includes("%2f..")
  ) {
    return true;
  }
  return /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/u.test(lower);
}

function sanitizeCspOriginToken(origin: string): string | null {
  if (!origin || origin === "null") return null;
  if (!/^https?:\/\/[^;\s,]+$/u.test(origin)) return null;
  return origin;
}

function resolvePreviewSessionCspPrefix(
  parsed: URL,
  safeOrigin: string,
): string | null {
  const match = PREVIEW_SESSION_PATH_RE.exec(parsed.pathname);
  if (!match?.[1]) return null;
  const token = match[1];
  const lowerToken = token.toLowerCase();
  if (
    token === "." ||
    token === ".." ||
    lowerToken.includes("%2e") ||
    lowerToken.includes("%2f") ||
    lowerToken.includes("%5c")
  ) {
    return null;
  }
  const candidate = `${safeOrigin}/v0/document-previews/${token}/`;
  if (!/^https?:\/\/[^;\s,]+$/u.test(candidate)) return null;
  return candidate;
}

function resolveDirectoryRewritePrefix(
  parsed: URL,
  safeOrigin: string,
): string | null {
  const lastSlash = parsed.pathname.lastIndexOf("/");
  const dirPath =
    lastSlash >= 0 ? parsed.pathname.slice(0, lastSlash + 1) : "/";
  if (
    hasUnsafeBaseHrefChars(dirPath) ||
    hasEncodedTraversalOrBackslash(dirPath)
  ) {
    return null;
  }
  return `${safeOrigin}${dirPath}`;
}

function parseValidatedBaseContext(
  rawHref: string | undefined,
): ValidatedBaseContext | null {
  if (!rawHref) return null;
  const trimmed = rawHref.trim();
  if (
    !trimmed ||
    hasUnsafeBaseHrefChars(trimmed) ||
    hasEncodedTraversalOrBackslash(trimmed)
  ) {
    return null;
  }

  let parsed: URL;
  try {
    if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
      if (
        typeof window === "undefined" ||
        typeof window.location?.href !== "string"
      ) {
        return null;
      }
      parsed = new URL(trimmed, window.location.href);
    } else {
      parsed = new URL(trimmed);
    }
  } catch {
    return null;
  }

  if (parsed.username || parsed.password) return null;
  if (!(parsed.protocol === "https:" || isSafeLocalPreviewOrigin(parsed))) {
    return null;
  }

  const safeOrigin = sanitizeCspOriginToken(parsed.origin);
  if (!safeOrigin) return null;
  if (
    hasUnsafeBaseHrefChars(parsed.pathname) ||
    hasEncodedTraversalOrBackslash(parsed.pathname)
  ) {
    return null;
  }

  // Fail closed for any /v0/document-previews/ path whose session token is invalid.
  if (PREVIEW_SESSION_PREFIX_START_RE.test(parsed.pathname)) {
    const sessionPrefix = resolvePreviewSessionCspPrefix(parsed, safeOrigin);
    if (!sessionPrefix) return null;
    return {
      allowedRewritePrefix: sessionPrefix,
      baseUrl: parsed,
      cspSourcePrefix: sessionPrefix,
    };
  }

  const directoryPrefix = resolveDirectoryRewritePrefix(parsed, safeOrigin);
  if (!directoryPrefix) return null;
  return {
    allowedRewritePrefix: directoryPrefix,
    baseUrl: parsed,
    cspSourcePrefix: safeOrigin,
  };
}

/**
 * Builds the sandboxed HTML preview CSP aligned with TeamHub's document preview
 * policy while strictly preserving zero-egress `connect-src 'none'`,
 * `frame-src 'none'`, `object-src 'none'`, and `form-action 'none'` and
 * disallowing wildcard plaintext `http:`.
 *
 * When `baseHref` targets a TeamHub `/v0/document-previews/<token>/` session,
 * local HTTP subresource sources and `base-uri` are narrowed strictly to that
 * validated preview-session directory prefix (and malformed preview-session
 * URLs fail closed to `'none'`).
 */
export function buildWorkbenchSandboxCsp(baseHref?: string): string {
  const ctx = parseValidatedBaseContext(baseHref);
  const localHttpPrefix =
    ctx && ctx.baseUrl.protocol === "http:" ? `${ctx.cspSourcePrefix} ` : "";
  const baseUriValue = ctx ? ctx.cspSourcePrefix : "'none'";
  return `${[
    "default-src 'none'",
    `script-src 'unsafe-inline' ${localHttpPrefix}https: data: blob:`,
    `style-src 'unsafe-inline' ${localHttpPrefix}https: data: blob:`,
    `img-src ${localHttpPrefix}data: blob: https:`,
    `font-src ${localHttpPrefix}data: blob: https:`,
    `media-src ${localHttpPrefix}data: blob: https:`,
    "connect-src 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    `base-uri ${baseUriValue}`,
    "form-action 'none'",
  ].join("; ")};`;
}

export const HTML_WORKBENCH_SANDBOX_CSP = buildWorkbenchSandboxCsp();

export type WorkbenchInteractionMode = "view" | "annotate";

export interface SandboxRuntimeErrorPayload {
  readonly kind: "error" | "unhandledrejection";
  readonly message: string;
  readonly source?: string;
  readonly line?: number;
  readonly column?: number;
  readonly stack?: string;
}

export interface SandboxElementPickPayload {
  readonly tagName: string;
  readonly selector: string;
  readonly textExcerpt: string;
  readonly anchorDocX: number;
  readonly anchorDocY: number;
  readonly scrollX: number;
  readonly scrollY: number;
  readonly docWidth: number;
  readonly docHeight: number;
}

export interface SandboxScrollPayload {
  readonly scrollX: number;
  readonly scrollY: number;
  readonly docWidth: number;
  readonly docHeight: number;
}

export type ParsedBridgeMessage =
  | { readonly type: "ready"; readonly payload: SandboxScrollPayload }
  | {
      readonly type: "runtime-error";
      readonly payload: SandboxRuntimeErrorPayload;
    }
  | {
      readonly type: "element-pick";
      readonly payload: SandboxElementPickPayload;
    }
  | { readonly type: "scroll"; readonly payload: SandboxScrollPayload };

export interface CapturedRuntimeError {
  readonly id: string;
  readonly fingerprint: string;
  readonly kind: "error" | "unhandledrejection";
  readonly message: string;
  readonly source?: string;
  readonly line?: number;
  readonly column?: number;
  readonly stack?: string;
  readonly count: number;
}

export interface HtmlWorkbenchPin {
  readonly id: string;
  readonly comment: string;
  readonly tagName: string;
  readonly selector: string;
  readonly textExcerpt: string;
  readonly anchorDocX: number;
  readonly anchorDocY: number;
  readonly sourceKind: "element" | "surface";
}

const MAX_COORD = 1_000_000;
const MAX_LINE_COL = 1_000_000;
const TAG_NAME_RE = /^[a-z][a-z0-9:-]{0,31}$/u;

function isControlCharCode(code: number): boolean {
  return (
    (code >= 0 && code <= 8) ||
    code === 11 ||
    code === 12 ||
    (code >= 14 && code <= 31) ||
    code === 127
  );
}

function stripControlChars(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    if (!isControlCharCode(value.charCodeAt(i))) {
      out += value[i]!;
    }
  }
  return out;
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (isControlCharCode(value.charCodeAt(i))) return true;
  }
  return false;
}

/** Generates a 128-bit cryptographic hex nonce for host-sandbox message validation. */
export function generateBridgeNonce(): string {
  const bytes = new Uint8Array(16);
  if (
    typeof globalThis.crypto !== "undefined" &&
    typeof globalThis.crypto.getRandomValues === "function"
  ) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

/** Truncates a string by Unicode code points so surrogate pairs are never split. */
export function truncateCodePoints(
  value: string,
  maxCodePoints: number,
): string {
  if (maxCodePoints <= 0) return "";
  const cleaned = stripControlChars(value);
  let count = 0;
  let endIndex = 0;
  for (const char of cleaned) {
    if (count >= maxCodePoints) {
      return `${cleaned.slice(0, endIndex)}…`;
    }
    endIndex += char.length;
    count += 1;
  }
  return cleaned;
}

function escapeInlineScriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</gu, "\\u003c")
    .replace(/>/gu, "\\u003e")
    .replace(/&/gu, "\\u0026")
    .replace(/\u2028/gu, "\\u2028")
    .replace(/\u2029/gu, "\\u2029");
}

function escapeHtmlAttribute(value: string): string {
  return value
    .replace(/&/gu, "&amp;")
    .replace(/"/gu, "&quot;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;");
}

const RAW_TEXT_ELEMENTS = new Set([
  "iframe",
  "noembed",
  "noframes",
  "noscript",
  "plaintext",
  "script",
  "style",
  "textarea",
  "title",
  "xmp",
]);

function isAsciiWhitespace(code: number): boolean {
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0c ||
    code === 0x0d
  );
}

function isAsciiAlpha(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isTagNameTerminator(code: number): boolean {
  return isAsciiWhitespace(code) || code === 0x2f || code === 0x3e;
}

/**
 * Linear-time HTML5 comment scanner starting at `<!--`. Handles abrupt closings
 * (`<!-->`, `<!--->`), `-->`, `--!>`, and unclosed comments to EOF.
 */
function scanHtmlCommentEnd(html: string, index: number): number {
  const len = html.length;
  const bodyStart = index + 4;
  if (bodyStart >= len) return len;
  if (html.charCodeAt(bodyStart) === 0x3e) return bodyStart + 1;
  if (
    bodyStart + 1 < len &&
    html.charCodeAt(bodyStart) === 0x2d &&
    html.charCodeAt(bodyStart + 1) === 0x3e
  ) {
    return bodyStart + 2;
  }
  for (let i = bodyStart; i < len; i += 1) {
    if (
      html.charCodeAt(i) === 0x2d &&
      i + 1 < len &&
      html.charCodeAt(i + 1) === 0x2d
    ) {
      if (i + 2 < len && html.charCodeAt(i + 2) === 0x3e) return i + 3;
      if (
        i + 3 < len &&
        html.charCodeAt(i + 2) === 0x21 &&
        html.charCodeAt(i + 3) === 0x3e
      ) {
        return i + 4;
      }
    }
  }
  return len;
}

/**
 * Linear-time start-tag end scanner respecting single- and double-quoted
 * attribute values so `>` inside quotes never prematurely terminates a tag.
 */
function scanStartTagEnd(html: string, startAfterName: number): number {
  const len = html.length;
  let i = startAfterName;
  // 0: before-attr-name, 1: attr-name, 2: after-attr-name,
  // 3: before-attr-value, 4: unquoted-attr-value
  let state = 0;

  while (i < len) {
    const code = html.charCodeAt(i);
    if (state === 0) {
      if (code === 0x3e) return i + 1;
      if (isAsciiWhitespace(code) || code === 0x2f) {
        i += 1;
        continue;
      }
      state = 1;
      i += 1;
      continue;
    }
    if (state === 1) {
      if (code === 0x3e) return i + 1;
      if (code === 0x3d) {
        state = 3;
      } else if (isAsciiWhitespace(code)) {
        state = 2;
      } else if (code === 0x2f) {
        state = 0;
      }
      i += 1;
      continue;
    }
    if (state === 2) {
      if (code === 0x3e) return i + 1;
      if (isAsciiWhitespace(code)) {
        i += 1;
        continue;
      }
      if (code === 0x3d) {
        state = 3;
        i += 1;
        continue;
      }
      if (code === 0x2f) {
        state = 0;
        i += 1;
        continue;
      }
      state = 1;
      i += 1;
      continue;
    }
    if (state === 3) {
      if (isAsciiWhitespace(code)) {
        i += 1;
        continue;
      }
      if (code === 0x3e) return i + 1;
      if (code === 0x22 || code === 0x27) {
        const closeQuote = html.indexOf(String.fromCharCode(code), i + 1);
        if (closeQuote === -1) return -1;
        i = closeQuote + 1;
        state = 0;
        continue;
      }
      state = 4;
      i += 1;
      continue;
    }
    if (code === 0x3e) return i + 1;
    if (isAsciiWhitespace(code)) {
      state = 0;
    }
    i += 1;
  }
  return -1;
}

/**
 * Linear-time raw-text / RCDATA element body scanner up to the matching end
 * tag (or EOF if unclosed). Tracks HTML5 script escaped / double-escaped state.
 */
function scanRawTextElementRange(
  html: string,
  bodyStart: number,
  lowerTagName: string,
): { readonly bodyEnd: number; readonly closeEnd: number } {
  const len = html.length;
  if (lowerTagName === "plaintext") return { bodyEnd: len, closeEnd: len };

  const tagLen = lowerTagName.length;
  const isScript = lowerTagName === "script";
  let scriptEscaped = false;
  let scriptDoubleEscaped = false;
  let i = bodyStart;

  while (i < len) {
    if (isScript) {
      if (!scriptEscaped && html.startsWith("<!--", i)) {
        scriptEscaped = true;
        i += 4;
        continue;
      }
      if (scriptEscaped && html.startsWith("-->", i)) {
        scriptEscaped = false;
        scriptDoubleEscaped = false;
        i += 3;
        continue;
      }
      if (
        scriptEscaped &&
        !scriptDoubleEscaped &&
        html.charCodeAt(i) === 0x3c &&
        i + 1 + tagLen < len &&
        html.slice(i + 1, i + 1 + tagLen).toLowerCase() === "script" &&
        isTagNameTerminator(html.charCodeAt(i + 1 + tagLen))
      ) {
        scriptDoubleEscaped = true;
        i += 1 + tagLen;
        continue;
      }
    }

    if (
      html.charCodeAt(i) === 0x3c &&
      i + 1 < len &&
      html.charCodeAt(i + 1) === 0x2f &&
      i + 2 + tagLen <= len &&
      html.slice(i + 2, i + 2 + tagLen).toLowerCase() === lowerTagName
    ) {
      const afterName = i + 2 + tagLen;
      if (afterName < len && isTagNameTerminator(html.charCodeAt(afterName))) {
        if (isScript && scriptDoubleEscaped) {
          scriptDoubleEscaped = false;
          i = afterName;
          continue;
        }
        const closeEnd = scanStartTagEnd(html, afterName);
        return { bodyEnd: i, closeEnd: closeEnd === -1 ? len : closeEnd };
      }
    }
    i += 1;
  }
  return { bodyEnd: len, closeEnd: len };
}

function scanRawTextElementEnd(
  html: string,
  bodyStart: number,
  lowerTagName: string,
): number {
  return scanRawTextElementRange(html, bodyStart, lowerTagName).closeEnd;
}

interface HeadInjectionPoint {
  readonly kind: "inside-head" | "after-html" | "after-doctype" | "wrap";
  readonly insertAt: number;
}

/**
 * Locates the earliest safe head injection point outside any HTML comment or
 * raw-text element and strictly before any author markup, text, or `<script>`.
 */
function findHeadInjectionPoint(html: string): HeadInjectionPoint {
  const len = html.length;
  let i = len > 0 && html.charCodeAt(0) === 0xfeff ? 1 : 0;
  let doctypeEnd = -1;
  let htmlTagEnd = -1;

  while (i < len) {
    const code = html.charCodeAt(i);
    if (isAsciiWhitespace(code)) {
      i += 1;
      continue;
    }

    if (code !== 0x3c) {
      break;
    }

    if (html.startsWith("<!--", i)) {
      i = scanHtmlCommentEnd(html, i);
      continue;
    }

    if (
      i + 1 < len &&
      (html.charCodeAt(i + 1) === 0x21 || html.charCodeAt(i + 1) === 0x3f)
    ) {
      const closeGt = html.indexOf(">", i + 2);
      const declEnd = closeGt === -1 ? len : closeGt + 1;
      if (
        doctypeEnd === -1 &&
        htmlTagEnd === -1 &&
        closeGt !== -1 &&
        i + 9 <= len &&
        html.slice(i, i + 9).toLowerCase() === "<!doctype" &&
        (i + 9 === closeGt || isAsciiWhitespace(html.charCodeAt(i + 9)))
      ) {
        doctypeEnd = declEnd;
      }
      i = declEnd;
      continue;
    }

    if (i + 1 < len && html.charCodeAt(i + 1) === 0x2f) {
      break;
    }

    if (i + 1 < len && isAsciiAlpha(html.charCodeAt(i + 1))) {
      let nameEnd = i + 2;
      while (nameEnd < len && !isTagNameTerminator(html.charCodeAt(nameEnd))) {
        nameEnd += 1;
      }
      const lowerTagName = html.slice(i + 1, nameEnd).toLowerCase();
      const tagEnd = scanStartTagEnd(html, nameEnd);
      if (tagEnd === -1) {
        break;
      }

      if (lowerTagName === "head") {
        return { insertAt: tagEnd, kind: "inside-head" };
      }
      if (lowerTagName === "html" && htmlTagEnd === -1) {
        htmlTagEnd = tagEnd;
        i = tagEnd;
        continue;
      }
      break;
    }

    break;
  }

  if (htmlTagEnd !== -1) {
    return { insertAt: htmlTagEnd, kind: "after-html" };
  }
  if (doctypeEnd !== -1) {
    return { insertAt: doctypeEnd, kind: "after-doctype" };
  }
  return { insertAt: 0, kind: "wrap" };
}

function hasExistingBaseTag(html: string): boolean {
  const len = html.length;
  let i = 0;
  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt === -1) return false;
    i = lt;

    if (html.startsWith("<!--", i)) {
      i = scanHtmlCommentEnd(html, i);
      continue;
    }
    if (
      i + 1 < len &&
      (html.charCodeAt(i + 1) === 0x21 || html.charCodeAt(i + 1) === 0x3f)
    ) {
      const closeGt = html.indexOf(">", i + 2);
      i = closeGt === -1 ? len : closeGt + 1;
      continue;
    }
    if (i + 1 < len && isAsciiAlpha(html.charCodeAt(i + 1))) {
      let nameEnd = i + 2;
      while (nameEnd < len && !isTagNameTerminator(html.charCodeAt(nameEnd))) {
        nameEnd += 1;
      }
      const lowerTagName = html.slice(i + 1, nameEnd).toLowerCase();
      const tagEnd = scanStartTagEnd(html, nameEnd);
      if (tagEnd === -1) return false;
      if (lowerTagName === "base") return true;
      if (RAW_TEXT_ELEMENTS.has(lowerTagName)) {
        i = scanRawTextElementEnd(html, tagEnd, lowerTagName);
        continue;
      }
      i = tagEnd;
      continue;
    }
    i += 1;
  }
  return false;
}

function buildProbeScriptTag(nonce: string): string {
  const channelLiteral = escapeInlineScriptJson(HTML_WORKBENCH_BRIDGE_CHANNEL);
  const nonceLiteral = escapeInlineScriptJson(nonce);
  const maxErrorsLiteral = String(HTML_WORKBENCH_MAX_ERRORS);

  const probeSource = `(function(){
"use strict";
try{if(document.currentScript)document.currentScript.remove();}catch(_e){}
var NativeMessageChannel=typeof MessageChannel==="function"?MessageChannel:null;
var nativePortProto=typeof MessagePort==="function"?MessagePort.prototype:null;
var nativePortPost=nativePortProto&&typeof nativePortProto.postMessage==="function"?nativePortProto.postMessage:null;
var nativePortStart=nativePortProto&&typeof nativePortProto.start==="function"?nativePortProto.start:null;
var nativeParent=window.parent;
var nativeParentPost=nativeParent&&typeof nativeParent.postMessage==="function"?nativeParent.postMessage:null;
var nativeAddEventListener=typeof EventTarget==="function"&&EventTarget.prototype&&typeof EventTarget.prototype.addEventListener==="function"?EventTarget.prototype.addEventListener:null;
var CHANNEL=${channelLiteral};
var NONCE=${nonceLiteral};
var MAX_ERRORS=${maxErrorsLiteral};
var errorCount=0;
var mode="view";
var prevCursor="";
var hoverBox=null;
var scrollRaf=0;
var sendPortMessage=null;
function onHostCommand(ev){
  var d=ev&&ev.data;
  if(!d||typeof d!=="object"||d.channel!==CHANNEL)return;
  if(d.type==="set-mode"&&(d.mode==="view"||d.mode==="annotate")){
    mode=d.mode;
    if(document.documentElement){
      if(mode==="annotate"){
        prevCursor=document.documentElement.style.cursor||"";
        document.documentElement.style.cursor="crosshair";
      }else{
        document.documentElement.style.cursor=prevCursor;
        hideHoverBox();
      }
    }
  }
}
if(NativeMessageChannel&&nativeParentPost){
  try{
    var channel=new NativeMessageChannel();
    var port1=channel.port1;
    var port2=channel.port2;
    var postFn=nativePortPost||port1.postMessage;
    if(typeof postFn==="function"){
      sendPortMessage=postFn.bind(port1);
    }
    if(nativeAddEventListener){
      nativeAddEventListener.call(port1,"message",onHostCommand);
      if(nativePortStart){
        try{nativePortStart.call(port1);}catch(_e){}
      }else if(typeof port1.start==="function"){
        try{port1.start();}catch(_e){}
      }
    }else{
      port1.onmessage=onHostCommand;
    }
    nativeParentPost.call(nativeParent,{channel:CHANNEL,nonce:NONCE,type:"bridge-init"},"*",[port2]);
  }catch(_e){
    sendPortMessage=null;
  }
}
function post(type,payload){
  if(!sendPortMessage)return;
  try{sendPortMessage({channel:CHANNEL,nonce:NONCE,type:type,payload:payload});}catch(_e){}
}
function safeStr(v,maxLen){
  if(v==null)return "";
  var s=String(v).replace(/\\s+/g," ").trim();
  return s.length>maxLen?s.slice(0,maxLen):s;
}
function readScroll(){
  var de=document.documentElement;
  var b=document.body;
  return {
    scrollX:Math.max(0,window.scrollX||window.pageXOffset||0),
    scrollY:Math.max(0,window.scrollY||window.pageYOffset||0),
    docWidth:Math.max(de?de.scrollWidth:0,b?b.scrollWidth:0,window.innerWidth||0),
    docHeight:Math.max(de?de.scrollHeight:0,b?b.scrollHeight:0,window.innerHeight||0)
  };
}
function reportError(kind,message,source,line,column,stack){
  if(errorCount>=MAX_ERRORS)return;
  var msg=safeStr(message,360);
  if(!msg)return;
  errorCount+=1;
  post("runtime-error",{
    kind:kind,
    message:msg,
    source:source?safeStr(source,200):undefined,
    line:typeof line==="number"&&isFinite(line)&&line>=0?Math.floor(line):undefined,
    column:typeof column==="number"&&isFinite(column)&&column>=0?Math.floor(column):undefined,
    stack:stack?String(stack).slice(0,700):undefined
  });
}
window.addEventListener("error",function(ev){
  if(!ev)return;
  var msg=ev.message||(ev.error&&ev.error.message)||"";
  if(!msg)return;
  reportError("error",msg,ev.filename||"",ev.lineno,ev.colno,ev.error&&ev.error.stack);
},true);
window.addEventListener("unhandledrejection",function(ev){
  if(!ev)return;
  var r=ev.reason;
  var msg="";
  var stack="";
  if(r instanceof Error){msg=r.message||r.name||"Unhandled rejection";stack=r.stack||"";}
  else if(typeof r==="string"){msg=r;}
  else if(r&&typeof r==="object"&&typeof r.message==="string"){msg=r.message;stack=typeof r.stack==="string"?r.stack:"";}
  else{try{msg=JSON.stringify(r);}catch(_e){msg=String(r);}}
  reportError("unhandledrejection",msg||"Unhandled promise rejection","",undefined,undefined,stack);
});
function ensureHoverBox(){
  if(hoverBox&&hoverBox.isConnected)return hoverBox;
  var root=document.body||document.documentElement;
  if(!root)return null;
  hoverBox=document.createElement("div");
  hoverBox.setAttribute("data-lingerx-probe","1");
  hoverBox.style.cssText="position:fixed;pointer-events:none;z-index:2147483647;border:1.5px dashed #2563eb;background:rgba(37,99,235,0.08);border-radius:4px;box-sizing:border-box;display:none;";
  root.appendChild(hoverBox);
  return hoverBox;
}
function hideHoverBox(){
  if(hoverBox)hoverBox.style.display="none";
}
function compactSelector(el){
  var parts=[];
  var cur=el;
  var depth=0;
  while(cur&&cur.nodeType===1&&depth<3){
    var tag=(cur.tagName||"").toLowerCase();
    if(!tag||tag==="html"||tag==="body")break;
    var seg=tag;
    if(cur.id&&/^[A-Za-z0-9_-]{1,40}$/.test(cur.id)){
      seg+="#"+cur.id;
      parts.unshift(seg);
      break;
    }
    if(typeof cur.className==="string"&&cur.className.trim()){
      var cls=cur.className.trim().split(/\\s+/).filter(function(c){return /^[A-Za-z0-9_-]{1,32}$/.test(c);}).slice(0,2);
      if(cls.length)seg+="."+cls.join(".");
    }
    parts.unshift(seg);
    cur=cur.parentElement;
    depth+=1;
  }
  return parts.join(" > ")||(el&&el.tagName?el.tagName.toLowerCase():"element");
}
function pickTarget(rawTarget){
  var el=rawTarget&&rawTarget.nodeType===1?rawTarget:rawTarget&&rawTarget.parentElement;
  if(!el||el.getAttribute&&el.getAttribute("data-lingerx-probe")==="1")return null;
  return el;
}
function freezeEvent(ev){
  if(mode!=="annotate")return;
  ev.preventDefault();
  ev.stopPropagation();
  if(typeof ev.stopImmediatePropagation==="function")ev.stopImmediatePropagation();
}
["mousedown","mouseup","pointerdown","submit"].forEach(function(name){
  window.addEventListener(name,freezeEvent,true);
});
window.addEventListener("pointermove",function(ev){
  if(mode!=="annotate")return;
  var el=pickTarget(ev.target);
  var box=ensureHoverBox();
  if(!el||!box){hideHoverBox();return;}
  var r=el.getBoundingClientRect();
  if(r.width<=0&&r.height<=0){hideHoverBox();return;}
  box.style.display="block";
  box.style.left=Math.round(r.left)+"px";
  box.style.top=Math.round(r.top)+"px";
  box.style.width=Math.round(r.width)+"px";
  box.style.height=Math.round(r.height)+"px";
},true);
window.addEventListener("pointerleave",function(){if(mode==="annotate")hideHoverBox();},true);
window.addEventListener("click",function(ev){
  if(mode!=="annotate")return;
  freezeEvent(ev);
  var el=pickTarget(ev.target);
  if(!el)return;
  var r=el.getBoundingClientRect();
  var sc=readScroll();
  var text=safeStr(el.innerText||el.textContent||el.getAttribute("aria-label")||el.getAttribute("alt")||"",140);
  post("element-pick",{
    tagName:(el.tagName||"div").toLowerCase(),
    selector:safeStr(compactSelector(el),200),
    textExcerpt:text,
    anchorDocX:Math.max(0,r.right+sc.scrollX),
    anchorDocY:Math.max(0,r.top+sc.scrollY),
    scrollX:sc.scrollX,
    scrollY:sc.scrollY,
    docWidth:sc.docWidth,
    docHeight:sc.docHeight
  });
},true);
function scheduleScrollSync(){
  if(scrollRaf)return;
  scrollRaf=window.requestAnimationFrame(function(){
    scrollRaf=0;
    post("scroll",readScroll());
  });
}
window.addEventListener("scroll",scheduleScrollSync,{passive:true});
window.addEventListener("resize",scheduleScrollSync,{passive:true});
function sendReady(){post("ready",readScroll());}
if(document.readyState==="loading"){
  document.addEventListener("DOMContentLoaded",sendReady,{once:true});
}else{
  sendReady();
}
window.addEventListener("load",sendReady,{once:true});
})();`;

  return `<script data-lingerx-probe="1">${probeSource}</script>`;
}

const SRC_ATTR_TAGS = new Set([
  "audio",
  "embed",
  "img",
  "input",
  "script",
  "source",
  "track",
  "video",
]);
const SRCSET_ATTR_TAGS = new Set(["img", "source"]);
const EXPLICIT_URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u;

const NAMED_HTML_ENTITIES: Readonly<Record<string, string>> = {
  amp: "&",
  apos: "'",
  gt: ">",
  lt: "<",
  nbsp: "\u00a0",
  quot: '"',
};

function safeUnicodeFromCodePoint(codePoint: number): string {
  if (
    !Number.isFinite(codePoint) ||
    codePoint <= 0 ||
    codePoint > 0x10ffff ||
    (codePoint >= 0xd800 && codePoint <= 0xdfff)
  ) {
    return "\ufffd";
  }
  return String.fromCodePoint(codePoint);
}

/**
 * Single-pass HTML attribute character reference decoder supporting standard
 * named entities plus decimal (`&#32;`) and hexadecimal (`&#x20;`) numeric
 * references without ever re-scanning emitted text.
 */
function decodeBasicHtmlEntities(value: string): string {
  const len = value.length;
  let out = "";
  let i = 0;

  while (i < len) {
    const amp = value.indexOf("&", i);
    if (amp === -1) {
      return i === 0 ? value : out + value.slice(i);
    }
    if (amp > i) {
      out += value.slice(i, amp);
    }

    const maxSemi = Math.min(len, amp + 12);
    let semi = -1;
    for (let p = amp + 1; p < maxSemi; p += 1) {
      const c = value.charCodeAt(p);
      if (c === 0x3b) {
        semi = p;
        break;
      }
      if (c === 0x26 || isAsciiWhitespace(c)) {
        break;
      }
    }

    if (semi > amp + 1) {
      const entity = value.slice(amp + 1, semi);
      let decoded: string | null = null;
      if (entity.charCodeAt(0) === 0x23) {
        const second = entity.charCodeAt(1);
        if (second === 0x78 || second === 0x58) {
          const hex = entity.slice(2);
          if (/^[0-9a-fA-F]{1,6}$/u.test(hex)) {
            decoded = safeUnicodeFromCodePoint(Number.parseInt(hex, 16));
          }
        } else {
          const dec = entity.slice(1);
          if (/^[0-9]{1,7}$/u.test(dec)) {
            decoded = safeUnicodeFromCodePoint(Number.parseInt(dec, 10));
          }
        }
      } else if (
        Object.prototype.hasOwnProperty.call(NAMED_HTML_ENTITIES, entity)
      ) {
        decoded = NAMED_HTML_ENTITIES[entity] ?? null;
      }

      if (decoded !== null) {
        out += decoded;
        i = semi + 1;
        continue;
      }
    }

    out += "&";
    i = amp + 1;
  }

  return out;
}

function isHexDigitCode(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  );
}

/**
 * Single-pass CSS Syntax Level 3 string escape decoder for quoted CSS
 * `url("...")` / `url('...')` values (handles `\<1-6 hex>[ws]`, line
 * continuations `\<newline>`, and literal character escapes).
 */
function decodeCssStringEscapes(raw: string): string {
  const len = raw.length;
  let out = "";
  let i = 0;

  while (i < len) {
    const slash = raw.indexOf("\\", i);
    if (slash === -1) {
      return i === 0 ? raw : out + raw.slice(i);
    }
    if (slash > i) {
      out += raw.slice(i, slash);
    }
    const next = slash + 1;
    if (next >= len) {
      out += "\ufffd";
      break;
    }
    const nextCode = raw.charCodeAt(next);
    if (
      nextCode === 0x0d &&
      next + 1 < len &&
      raw.charCodeAt(next + 1) === 0x0a
    ) {
      i = next + 2;
      continue;
    }
    if (nextCode === 0x0a || nextCode === 0x0d || nextCode === 0x0c) {
      i = next + 1;
      continue;
    }
    if (isHexDigitCode(nextCode)) {
      let hexEnd = next + 1;
      const maxHexEnd = Math.min(len, next + 6);
      while (hexEnd < maxHexEnd && isHexDigitCode(raw.charCodeAt(hexEnd))) {
        hexEnd += 1;
      }
      const codePoint = Number.parseInt(raw.slice(next, hexEnd), 16);
      out += safeUnicodeFromCodePoint(codePoint);
      let after = hexEnd;
      if (after < len) {
        const ws = raw.charCodeAt(after);
        if (
          ws === 0x0d &&
          after + 1 < len &&
          raw.charCodeAt(after + 1) === 0x0a
        ) {
          after += 2;
        } else if (isAsciiWhitespace(ws)) {
          after += 1;
        }
      }
      i = after;
      continue;
    }
    out += raw[next]!;
    i = next + 1;
  }

  return out;
}

function resolveRelativeSubresourceUrl(
  rawRef: string,
  baseUrl: URL,
  allowedPrefix: string,
): string | null {
  const trimmed = rawRef.trim();
  if (!trimmed || hasControlChars(trimmed) || !allowedPrefix) return null;
  if (
    trimmed.startsWith("#") ||
    trimmed.startsWith("//") ||
    EXPLICIT_URL_SCHEME_RE.test(trimmed)
  ) {
    return null;
  }
  let resolved: URL;
  try {
    resolved = new URL(trimmed, baseUrl);
  } catch {
    return null;
  }
  if (resolved.origin !== baseUrl.origin) return null;
  if (hasEncodedTraversalOrBackslash(resolved.pathname)) return null;
  if (!resolved.href.startsWith(allowedPrefix)) return null;
  return resolved.href;
}

function rewriteSrcsetAttribute(
  decodedSrcset: string,
  baseUrl: URL,
  allowedPrefix: string,
): string | null {
  const len = decodedSrcset.length;
  let i = 0;
  let changed = false;
  const parts: string[] = [];

  while (i < len) {
    while (
      i < len &&
      (isAsciiWhitespace(decodedSrcset.charCodeAt(i)) ||
        decodedSrcset.charCodeAt(i) === 0x2c)
    ) {
      i += 1;
    }
    if (i >= len) break;

    const urlStart = i;
    while (i < len && !isAsciiWhitespace(decodedSrcset.charCodeAt(i))) {
      i += 1;
    }
    let urlToken = decodedSrcset.slice(urlStart, i);
    let descriptor = "";
    if (urlToken.endsWith(",")) {
      let end = urlToken.length;
      while (end > 0 && urlToken.charCodeAt(end - 1) === 0x2c) {
        end -= 1;
      }
      urlToken = urlToken.slice(0, end);
    } else {
      const descStart = i;
      while (i < len && decodedSrcset.charCodeAt(i) !== 0x2c) {
        i += 1;
      }
      descriptor = decodedSrcset.slice(descStart, i).trim();
      if (i < len && decodedSrcset.charCodeAt(i) === 0x2c) i += 1;
    }

    const resolved = resolveRelativeSubresourceUrl(
      urlToken,
      baseUrl,
      allowedPrefix,
    );
    if (resolved) {
      changed = true;
      parts.push(descriptor ? `${resolved} ${descriptor}` : resolved);
    } else {
      parts.push(descriptor ? `${urlToken} ${descriptor}` : urlToken);
    }
  }

  return changed ? parts.join(", ") : null;
}

function isCssIdentChar(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0x30 && code <= 0x39) ||
    code === 0x5f ||
    code === 0x2d ||
    code >= 0x80
  );
}

function isIllegalUnquotedCssUrlChar(code: number): boolean {
  return (
    code <= 0x1f ||
    code === 0x7f ||
    code === 0x22 || // "
    code === 0x27 || // '
    code === 0x28 || // (
    code === 0x5c || // \
    code === 0x3b || // ;
    code === 0x7b || // {
    code === 0x7d // }
  );
}

function rewriteCssRelativeUrls(
  css: string,
  baseUrl: URL,
  allowedPrefix: string,
): string {
  const len = css.length;
  let out = "";
  let lastEmit = 0;
  let i = 0;

  while (i < len) {
    if (css.startsWith("/*", i)) {
      const commentEnd = css.indexOf("*/", i + 2);
      i = commentEnd === -1 ? len : commentEnd + 2;
      continue;
    }
    const ch = css.charCodeAt(i);
    if (ch === 0x22 || ch === 0x27) {
      i += 1;
      while (i < len) {
        const q = css.charCodeAt(i);
        if (q === 0x5c) {
          i += 2;
          continue;
        }
        if (q === ch) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (
      (ch === 0x75 || ch === 0x55) &&
      (i === 0 || !isCssIdentChar(css.charCodeAt(i - 1))) &&
      i + 3 < len &&
      css.slice(i, i + 4).toLowerCase() === "url("
    ) {
      let argStart = i + 4;
      while (argStart < len && isAsciiWhitespace(css.charCodeAt(argStart))) {
        argStart += 1;
      }
      if (argStart >= len) break;

      const quote = css.charCodeAt(argStart);
      if (quote === 0x22 || quote === 0x27) {
        const valueStart = argStart + 1;
        let p = valueStart;
        while (p < len && css.charCodeAt(p) !== quote) {
          if (css.charCodeAt(p) === 0x5c) p += 2;
          else p += 1;
        }
        if (p >= len) break;
        const rawUrl = decodeCssStringEscapes(css.slice(valueStart, p));
        let afterQuote = p + 1;
        while (
          afterQuote < len &&
          isAsciiWhitespace(css.charCodeAt(afterQuote))
        ) {
          afterQuote += 1;
        }
        if (afterQuote < len && css.charCodeAt(afterQuote) === 0x29) {
          const resolved = resolveRelativeSubresourceUrl(
            rawUrl,
            baseUrl,
            allowedPrefix,
          );
          if (resolved && !/["'()\\\s]/u.test(resolved)) {
            out += `${css.slice(lastEmit, i)}url("${resolved}")`;
            lastEmit = afterQuote + 1;
          }
          i = afterQuote + 1;
          continue;
        }
        i = afterQuote;
        continue;
      }

      // Single-pass strict O(n) scan for unquoted CSS url(...).
      let p = argStart;
      let urlEnd = argStart;
      let seenTrailingWhitespace = false;
      let closedAt = -1;
      let abortChar = -1;
      while (p < len) {
        const c = css.charCodeAt(p);
        if (c === 0x29) {
          closedAt = p;
          break;
        }
        if (isAsciiWhitespace(c)) {
          seenTrailingWhitespace = true;
          p += 1;
          continue;
        }
        if (seenTrailingWhitespace || isIllegalUnquotedCssUrlChar(c)) {
          abortChar = c;
          break;
        }
        urlEnd = p + 1;
        p += 1;
      }

      if (closedAt !== -1) {
        const rawUrl = css.slice(argStart, urlEnd);
        if (rawUrl) {
          const resolved = resolveRelativeSubresourceUrl(
            rawUrl,
            baseUrl,
            allowedPrefix,
          );
          if (resolved && !/["'()\\\s]/u.test(resolved)) {
            out += `${css.slice(lastEmit, i)}url("${resolved}")`;
            lastEmit = closedAt + 1;
          }
        }
        i = closedAt + 1;
        continue;
      }

      if (abortChar !== -1) {
        i = abortChar === 0x28 ? Math.max(i + 4, p - 3) : Math.max(i + 4, p);
        continue;
      }

      // Unclosed unquoted url( reaching EOF: never rescan earlier prefixes.
      break;
    }
    i += 1;
  }

  return lastEmit === 0 ? css : out + css.slice(lastEmit);
}

function rewriteStartTagSubresourceAttributes(
  tagText: string,
  lowerTagName: string,
  attrStartOffset: number,
  baseUrl: URL,
  allowedPrefix: string,
): string {
  const len = tagText.length;
  let i = attrStartOffset;
  let out = "";
  let lastEmit = 0;

  while (i < len) {
    while (
      i < len &&
      (isAsciiWhitespace(tagText.charCodeAt(i)) ||
        tagText.charCodeAt(i) === 0x2f)
    ) {
      i += 1;
    }
    if (i >= len || tagText.charCodeAt(i) === 0x3e) break;

    const nameStart = i;
    while (i < len) {
      const c = tagText.charCodeAt(i);
      if (isAsciiWhitespace(c) || c === 0x3d || c === 0x3e || c === 0x2f) break;
      i += 1;
    }
    const attrName = tagText.slice(nameStart, i).toLowerCase();

    while (i < len && isAsciiWhitespace(tagText.charCodeAt(i))) i += 1;
    if (i >= len || tagText.charCodeAt(i) !== 0x3d) continue;
    i += 1; // skip '='
    while (i < len && isAsciiWhitespace(tagText.charCodeAt(i))) i += 1;
    if (i >= len || tagText.charCodeAt(i) === 0x3e) break;

    const valTokenStart = i;
    const first = tagText.charCodeAt(i);
    let rawVal: string;
    let valTokenEnd = i;
    if (first === 0x22 || first === 0x27) {
      const close = tagText.indexOf(String.fromCharCode(first), i + 1);
      if (close === -1) break;
      rawVal = tagText.slice(i + 1, close);
      valTokenEnd = close + 1;
    } else {
      while (
        valTokenEnd < len &&
        !isAsciiWhitespace(tagText.charCodeAt(valTokenEnd)) &&
        tagText.charCodeAt(valTokenEnd) !== 0x3e
      ) {
        valTokenEnd += 1;
      }
      rawVal = tagText.slice(valTokenStart, valTokenEnd);
    }
    i = valTokenEnd;

    let replacement: string | null = null;
    if (
      (attrName === "src" && SRC_ATTR_TAGS.has(lowerTagName)) ||
      (attrName === "poster" && lowerTagName === "video") ||
      (attrName === "href" && lowerTagName === "link")
    ) {
      replacement = resolveRelativeSubresourceUrl(
        decodeBasicHtmlEntities(rawVal),
        baseUrl,
        allowedPrefix,
      );
    } else if (attrName === "srcset" && SRCSET_ATTR_TAGS.has(lowerTagName)) {
      replacement = rewriteSrcsetAttribute(
        decodeBasicHtmlEntities(rawVal),
        baseUrl,
        allowedPrefix,
      );
    } else if (attrName === "style") {
      const decodedStyle = decodeBasicHtmlEntities(rawVal);
      const rewrittenStyle = rewriteCssRelativeUrls(
        decodedStyle,
        baseUrl,
        allowedPrefix,
      );
      if (rewrittenStyle !== decodedStyle) {
        replacement = rewrittenStyle;
      }
    }

    if (replacement !== null) {
      out += `${tagText.slice(lastEmit, valTokenStart)}"${escapeHtmlAttribute(replacement)}"`;
      lastEmit = valTokenEnd;
    }
  }

  return lastEmit === 0 ? tagText : out + tagText.slice(lastEmit);
}

/**
 * Resolves relative subresource URLs (`src`, `srcset`, `poster`, `<link href>`,
 * and CSS `url(...)`) against the validated preview URL in linear time.
 *
 * Necessary because `apps/web/static-host.mjs` serves the parent Web document
 * with `Content-Security-Policy: base-uri 'self'`, which `about:srcdoc` iframes
 * inherit per CSP3 — blocking cross-origin `<base href>` elements when the
 * preview host runs on a separate port or origin.
 */
function rewriteRelativeSubresourceUrls(
  html: string,
  baseUrl: URL,
  allowedPrefix: string,
): string {
  const len = html.length;
  let out = "";
  let lastEmit = 0;
  let i = 0;

  while (i < len) {
    const lt = html.indexOf("<", i);
    if (lt === -1) break;
    i = lt;

    if (html.startsWith("<!--", i)) {
      i = scanHtmlCommentEnd(html, i);
      continue;
    }
    if (
      i + 1 < len &&
      (html.charCodeAt(i + 1) === 0x21 || html.charCodeAt(i + 1) === 0x3f)
    ) {
      const closeGt = html.indexOf(">", i + 2);
      i = closeGt === -1 ? len : closeGt + 1;
      continue;
    }
    if (i + 1 < len && html.charCodeAt(i + 1) === 0x2f) {
      const closeGt = html.indexOf(">", i + 2);
      i = closeGt === -1 ? len : closeGt + 1;
      continue;
    }
    if (i + 1 < len && isAsciiAlpha(html.charCodeAt(i + 1))) {
      let nameEnd = i + 2;
      while (nameEnd < len && !isTagNameTerminator(html.charCodeAt(nameEnd))) {
        nameEnd += 1;
      }
      const lowerTagName = html.slice(i + 1, nameEnd).toLowerCase();
      const tagEnd = scanStartTagEnd(html, nameEnd);
      if (tagEnd === -1) break;

      const rawTag = html.slice(i, tagEnd);
      const rewrittenTag = rewriteStartTagSubresourceAttributes(
        rawTag,
        lowerTagName,
        nameEnd - i,
        baseUrl,
        allowedPrefix,
      );
      if (rewrittenTag !== rawTag) {
        out += html.slice(lastEmit, i) + rewrittenTag;
        lastEmit = tagEnd;
      }

      if (RAW_TEXT_ELEMENTS.has(lowerTagName)) {
        const { bodyEnd, closeEnd } = scanRawTextElementRange(
          html,
          tagEnd,
          lowerTagName,
        );
        if (lowerTagName === "style" && bodyEnd > tagEnd) {
          const rawCss = html.slice(tagEnd, bodyEnd);
          const rewrittenCss = rewriteCssRelativeUrls(
            rawCss,
            baseUrl,
            allowedPrefix,
          );
          if (rewrittenCss !== rawCss) {
            out += html.slice(lastEmit, tagEnd) + rewrittenCss;
            lastEmit = bodyEnd;
          }
        }
        i = closeEnd;
        continue;
      }

      i = tagEnd;
      continue;
    }

    i += 1;
  }

  return lastEmit === 0 ? html : out + html.slice(lastEmit);
}

/**
 * Instruments authored HTML with a zero-egress CSP meta tag, an optional safe
 * `<base>` element (only when the source lacks one), resolved relative
 * subresource URLs confined to the validated preview session, and a read-only
 * head probe script bound to the caller's 128-bit nonce.
 */
export function buildInstrumentedHtmlDocument(
  rawHtml: string,
  options: {
    readonly nonce: string;
    readonly baseHref?: string;
  },
): string {
  const baseCtx = parseValidatedBaseContext(options.baseHref);
  const hasAuthorBase = hasExistingBaseTag(rawHtml);
  const rewrittenHtml =
    baseCtx && !hasAuthorBase
      ? rewriteRelativeSubresourceUrls(
          rawHtml,
          baseCtx.baseUrl,
          baseCtx.allowedRewritePrefix,
        )
      : rawHtml;

  const cspPolicy = buildWorkbenchSandboxCsp(options.baseHref);
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttribute(cspPolicy)}">`;
  const baseTag =
    baseCtx && !hasAuthorBase
      ? `<base href="${escapeHtmlAttribute(baseCtx.baseUrl.href)}">`
      : "";
  const headInjection = `${cspMeta}${baseTag}${buildProbeScriptTag(options.nonce)}`;

  const target = findHeadInjectionPoint(rewrittenHtml);
  if (target.kind === "inside-head") {
    return `${rewrittenHtml.slice(0, target.insertAt)}${headInjection}${rewrittenHtml.slice(target.insertAt)}`;
  }
  if (target.kind === "after-html" || target.kind === "after-doctype") {
    return `${rewrittenHtml.slice(0, target.insertAt)}<head>${headInjection}</head>${rewrittenHtml.slice(target.insertAt)}`;
  }

  return `<!doctype html><html><head><meta charset="utf-8">${headInjection}</head><body>${rewrittenHtml}</body></html>`;
}

function readBoundedNonNegativeNumber(
  value: unknown,
  max: number,
): number | null {
  if (typeof value !== "number" || !Number.isFinite(value)) return null;
  if (value < 0) return 0;
  return Math.min(value, max);
}

function readOptionalLineOrCol(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  const integer = Math.floor(value);
  return integer > 0 ? Math.min(integer, MAX_LINE_COL) : undefined;
}

function parseScrollPayload(raw: unknown): SandboxScrollPayload | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const scrollX = readBoundedNonNegativeNumber(record.scrollX, MAX_COORD);
  const scrollY = readBoundedNonNegativeNumber(record.scrollY, MAX_COORD);
  const docWidth = readBoundedNonNegativeNumber(record.docWidth, MAX_COORD);
  const docHeight = readBoundedNonNegativeNumber(record.docHeight, MAX_COORD);
  if (
    scrollX === null ||
    scrollY === null ||
    docWidth === null ||
    docHeight === null
  ) {
    return null;
  }
  return { scrollX, scrollY, docWidth, docHeight };
}

/**
 * Validates the one-time `bridge-init` handshake over public `window.onmessage`
 * and returns the transferred private `MessagePort` for subsequent bidirectional
 * communication.
 */
export function parseBridgeInitHandshake(
  event: Pick<MessageEvent, "data" | "origin" | "ports" | "source">,
  expectedSource: MessageEventSource | null,
  expectedNonce: string,
): MessagePort | null {
  if (!expectedSource || event.source !== expectedSource) return null;
  if (event.origin !== "null") return null;
  if (!expectedNonce || expectedNonce.length < 16) return null;

  const data: unknown = event.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const envelope = data as Record<string, unknown>;

  if (
    envelope.channel !== HTML_WORKBENCH_BRIDGE_CHANNEL ||
    envelope.type !== "bridge-init" ||
    typeof envelope.nonce !== "string" ||
    envelope.nonce !== expectedNonce
  ) {
    return null;
  }

  const ports = event.ports;
  if (!ports || ports.length !== 1) return null;
  const port = ports[0];
  if (
    !port ||
    typeof port.postMessage !== "function" ||
    typeof port.close !== "function"
  ) {
    return null;
  }

  return port;
}

/**
 * Host validator for operational messages arriving strictly over the bound
 * private `MessagePort` established during the one-time `bridge-init` handshake:
 * 1. Plain-object envelope check.
 * 2. Channel + 128-bit nonce equality check.
 * 3. Strict message type whitelist.
 * 4. Per-field finite number bounds & Unicode code-point truncation.
 */
export function parseBridgeMessage(
  event: Pick<MessageEvent, "data">,
  expectedNonce: string,
): ParsedBridgeMessage | null {
  if (!expectedNonce || expectedNonce.length < 16) return null;

  const data: unknown = event.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const envelope = data as Record<string, unknown>;

  if (
    envelope.channel !== HTML_WORKBENCH_BRIDGE_CHANNEL ||
    typeof envelope.nonce !== "string" ||
    envelope.nonce !== expectedNonce
  ) {
    return null;
  }

  const type = envelope.type;
  if (type === "ready" || type === "scroll") {
    const scroll = parseScrollPayload(envelope.payload);
    if (!scroll) return null;
    return { type, payload: scroll };
  }

  if (type === "runtime-error") {
    const raw = envelope.payload;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const record = raw as Record<string, unknown>;
    const kind =
      record.kind === "error" || record.kind === "unhandledrejection"
        ? record.kind
        : null;
    if (!kind || typeof record.message !== "string") return null;
    const message = truncateCodePoints(record.message.trim(), 300);
    if (!message) return null;
    const source =
      typeof record.source === "string" && record.source.trim()
        ? truncateCodePoints(record.source.trim(), 160)
        : undefined;
    const line = readOptionalLineOrCol(record.line);
    const column = readOptionalLineOrCol(record.column);
    const stack =
      typeof record.stack === "string" && record.stack.trim()
        ? truncateCodePoints(record.stack.trim(), 600)
        : undefined;
    return {
      type: "runtime-error",
      payload: { kind, message, source, line, column, stack },
    };
  }

  if (type === "element-pick") {
    const raw = envelope.payload;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const record = raw as Record<string, unknown>;
    const rawTag =
      typeof record.tagName === "string"
        ? record.tagName.trim().toLowerCase()
        : "";
    const tagName = TAG_NAME_RE.test(rawTag) ? rawTag : "element";
    const rawSelector =
      typeof record.selector === "string" ? record.selector.trim() : "";
    const selector = truncateCodePoints(rawSelector || tagName, 180);
    const textExcerpt =
      typeof record.textExcerpt === "string"
        ? truncateCodePoints(
            record.textExcerpt.replace(/\s+/gu, " ").trim(),
            120,
          )
        : "";
    const anchorDocX = readBoundedNonNegativeNumber(
      record.anchorDocX,
      MAX_COORD,
    );
    const anchorDocY = readBoundedNonNegativeNumber(
      record.anchorDocY,
      MAX_COORD,
    );
    const scroll = parseScrollPayload(record);
    if (anchorDocX === null || anchorDocY === null || !scroll) return null;
    return {
      type: "element-pick",
      payload: {
        tagName,
        selector,
        textExcerpt,
        anchorDocX,
        anchorDocY,
        ...scroll,
      },
    };
  }

  return null;
}

export function runtimeErrorFingerprint(
  payload: SandboxRuntimeErrorPayload,
): string {
  return `${payload.kind}|${payload.message}|${payload.source ?? ""}|${payload.line ?? ""}|${payload.column ?? ""}`;
}

export interface ErrorPromptLabels {
  readonly header: string;
  readonly kindRuntime: string;
  readonly kindRejection: string;
}

export function formatRuntimeErrorsPrompt(options: {
  readonly errors: readonly CapturedRuntimeError[];
  readonly labels: ErrorPromptLabels;
}): string {
  const lines = [options.labels.header];
  for (let index = 0; index < options.errors.length; index += 1) {
    const item = options.errors[index]!;
    const kindLabel =
      item.kind === "unhandledrejection"
        ? options.labels.kindRejection
        : options.labels.kindRuntime;
    const locationParts: string[] = [];
    if (item.line !== undefined) {
      locationParts.push(
        item.column !== undefined
          ? `L${item.line}:${item.column}`
          : `L${item.line}`,
      );
    }
    const countSuffix = item.count > 1 ? ` (×${item.count})` : "";
    const locationSuffix =
      locationParts.length > 0 ? ` [${locationParts.join(" ")}]` : "";
    lines.push(
      `${index + 1}. [${kindLabel}]${locationSuffix} ${item.message}${countSuffix}`,
    );
  }
  return lines.join("\n");
}

export interface AnnotationsPromptLabels {
  readonly header: string;
  readonly targetLabel: string;
  readonly textLabel: string;
  readonly coordsLabel: string;
}

export function formatAnnotationsPrompt(options: {
  readonly pins: readonly HtmlWorkbenchPin[];
  readonly labels: AnnotationsPromptLabels;
}): string {
  const lines = [options.labels.header];
  for (let index = 0; index < options.pins.length; index += 1) {
    const pin = options.pins[index]!;
    const meta: string[] = [];
    if (pin.selector) {
      meta.push(`${options.labels.targetLabel}: \`${pin.selector}\``);
    }
    if (pin.textExcerpt) {
      meta.push(`${options.labels.textLabel}: "${pin.textExcerpt}"`);
    }
    meta.push(
      `${options.labels.coordsLabel}: (${Math.round(pin.anchorDocX)}, ${Math.round(pin.anchorDocY)})`,
    );
    lines.push(`${index + 1}. [#${index + 1}] ${meta.join(" · ")}`);
    lines.push(`   ${pin.comment}`);
  }
  return lines.join("\n");
}
