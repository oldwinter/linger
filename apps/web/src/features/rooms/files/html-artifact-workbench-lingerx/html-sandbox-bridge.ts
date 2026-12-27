export const HTML_WORKBENCH_MAX_SOURCE_BYTES = 2 * 1024 * 1024;
export const HTML_WORKBENCH_MAX_ERRORS = 50;
export const HTML_WORKBENCH_MAX_PINS = 30;
export const HTML_WORKBENCH_BRIDGE_CHANNEL = "lingerx-html-workbench-v1";

export const HTML_WORKBENCH_SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline' blob: data:; style-src 'unsafe-inline' blob: data:; img-src data: blob: https: http:; font-src data: blob:; media-src data: blob:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'self' http: https:; form-action 'none';";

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

function resolveSafeBaseHref(rawHref: string | undefined): string | null {
  if (!rawHref) return null;
  const trimmed = rawHref.trim();
  if (!trimmed || hasControlChars(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

function stripLeadingHtmlComments(input: string): number {
  let index = 0;
  while (index < input.length) {
    while (index < input.length && /\s/u.test(input[index]!)) {
      index += 1;
    }
    if (input.startsWith("<!--", index)) {
      const close = input.indexOf("-->", index + 4);
      if (close === -1) return input.length;
      index = close + 3;
      continue;
    }
    break;
  }
  return index;
}

function hasExistingBaseTag(html: string): boolean {
  const withoutComments = html.replace(/<!--[\s\S]*?-->/gu, "");
  return /<base(?:\s|>|\/)/iu.test(withoutComments);
}

function buildProbeScriptTag(nonce: string): string {
  const channelLiteral = escapeInlineScriptJson(HTML_WORKBENCH_BRIDGE_CHANNEL);
  const nonceLiteral = escapeInlineScriptJson(nonce);
  const maxErrorsLiteral = String(HTML_WORKBENCH_MAX_ERRORS);

  const probeSource = `(function(){
"use strict";
var CHANNEL=${channelLiteral};
var NONCE=${nonceLiteral};
var MAX_ERRORS=${maxErrorsLiteral};
var errorCount=0;
var mode="view";
var prevCursor="";
var hoverBox=null;
var scrollRaf=0;
function post(type,payload){
  try{window.parent.postMessage({channel:CHANNEL,nonce:NONCE,type:type,payload:payload},"*");}catch(_e){}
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
window.addEventListener("message",function(ev){
  if(ev.source!==window.parent)return;
  var d=ev.data;
  if(!d||typeof d!=="object"||d.channel!==CHANNEL||d.nonce!==NONCE)return;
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
});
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

/**
 * Instruments authored HTML with a zero-egress CSP meta tag, an optional safe
 * `<base>` element (only when the source lacks one), and a read-only head probe
 * script bound to the caller's 128-bit nonce.
 */
export function buildInstrumentedHtmlDocument(
  rawHtml: string,
  options: {
    readonly nonce: string;
    readonly baseHref?: string;
  },
): string {
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="${escapeHtmlAttribute(HTML_WORKBENCH_SANDBOX_CSP)}">`;
  const safeBase =
    !hasExistingBaseTag(rawHtml) && options.baseHref
      ? resolveSafeBaseHref(options.baseHref)
      : null;
  const baseTag = safeBase
    ? `<base href="${escapeHtmlAttribute(safeBase)}">`
    : "";
  const headInjection = `${cspMeta}${baseTag}${buildProbeScriptTag(options.nonce)}`;

  const start = stripLeadingHtmlComments(rawHtml);
  const rest = rawHtml.slice(start);

  const headMatch = /<head(?:\s[^>]*)?>/iu.exec(rest);
  if (headMatch) {
    const insertAt = start + headMatch.index + headMatch[0].length;
    return `${rawHtml.slice(0, insertAt)}${headInjection}${rawHtml.slice(insertAt)}`;
  }

  const htmlMatch = /<html(?:\s[^>]*)?>/iu.exec(rest);
  if (htmlMatch) {
    const insertAt = start + htmlMatch.index + htmlMatch[0].length;
    return `${rawHtml.slice(0, insertAt)}<head>${headInjection}</head>${rawHtml.slice(insertAt)}`;
  }

  const doctypeMatch = /^<!doctype\s+[^>]+>/iu.exec(rest);
  if (doctypeMatch) {
    const insertAt = start + doctypeMatch[0].length;
    return `${rawHtml.slice(0, insertAt)}<head>${headInjection}</head>${rawHtml.slice(insertAt)}`;
  }

  return `<!doctype html><html><head><meta charset="utf-8">${headInjection}</head><body>${rawHtml}</body></html>`;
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
 * 5-layer host validator for messages coming from the sandboxed HTML preview:
 * 1. Exact `event.source === expectedSource` window identity check.
 * 2. Plain-object envelope check.
 * 3. Channel + 128-bit nonce equality check.
 * 4. Strict message type whitelist.
 * 5. Per-field finite number bounds & Unicode code-point truncation.
 */
export function parseBridgeMessage(
  event: Pick<MessageEvent, "data" | "source">,
  expectedSource: MessageEventSource | null,
  expectedNonce: string,
): ParsedBridgeMessage | null {
  if (!expectedSource || event.source !== expectedSource) return null;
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
