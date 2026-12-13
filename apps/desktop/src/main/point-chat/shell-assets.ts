// Isolated Point & Chat shell HTML asset loader. Track 2B ships minimal
// zero-conflict fallback templates so esbuild bundles cleanly before Track 2C's
// `src/shell/point-chat-*.html` and `src/shell/point-chat.messages.ts` land in
// Wave 3 (at which point Wave 3 swaps the two template strings below for static
// imports of Track 2C's shell files).
import type { Message } from "@linger/service-kit/messages";

import type { Language } from "../../i18n/language.js";
import { localizePage, resolvePageMessages } from "../../i18n/page.js";
import type { PointChatLocalePayload } from "../../shared/point-chat.js";
import messagesHtml from "../../shell/messages.html";

const EMPTY_MESSAGES: Readonly<Record<string, Message>> = {};

const FALLBACK_OVERLAY_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; font-src 'self'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'none'" />
    <title>LingerX Point &amp; Chat Overlay</title>
    <style>html,body{margin:0;padding:0;width:100%;height:100%;background:transparent;overflow:hidden;}</style>
  </head>
  <body>
    <script>window.addEventListener("keydown",(e)=>{if(e.key==="Escape")window.lingerPointChatOverlay?.cancel();});</script>
  </body>
</html>`;

const FALLBACK_CARD_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; font-src 'self'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'none'" />
    <title>LingerX Point &amp; Chat</title>
    <style>html,body{margin:0;padding:0;width:100%;height:100%;background:transparent;overflow:hidden;font-family:-apple-system,BlinkMacSystemFont,sans-serif;}</style>
  </head>
  <body>
    <script>window.addEventListener("keydown",(e)=>{if(e.key==="Escape")window.lingerPointChatCard?.close();});</script>
  </body>
</html>`;

export function resolvePointChatLocalePayload(
  language: Language,
): PointChatLocalePayload {
  return resolvePageMessages(EMPTY_MESSAGES, language);
}

export function getOverlayHtml(language: Language): string {
  return localizePage(
    FALLBACK_OVERLAY_HTML,
    messagesHtml,
    EMPTY_MESSAGES,
    language,
  );
}

export function getCardHtml(language: Language): string {
  return localizePage(FALLBACK_CARD_HTML, messagesHtml, EMPTY_MESSAGES, language);
}
