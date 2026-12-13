import type { Language } from "../../i18n/language.js";
import { localizePage, resolvePageMessages } from "../../i18n/page.js";
import type { PointChatLocalePayload } from "../../shared/point-chat.js";
import messagesHtml from "../../shell/messages.html";
import cardHtml from "../../shell/point-chat-card.html";
import overlayHtml from "../../shell/point-chat-overlay.html";
import { pointChatMessages } from "../../shell/point-chat.messages.js";

export function resolvePointChatLocalePayload(
  language: Language,
): PointChatLocalePayload {
  return resolvePageMessages(pointChatMessages, language);
}

export function getOverlayHtml(language: Language): string {
  return localizePage(overlayHtml, messagesHtml, pointChatMessages, language);
}

export function getCardHtml(language: Language): string {
  return localizePage(cardHtml, messagesHtml, pointChatMessages, language);
}
