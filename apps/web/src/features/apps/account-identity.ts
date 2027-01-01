import { translate, type Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

// References `connectors.signedInAs` declared in `./connectors.messages.ts`
// so Room Chat receipts do not statically bundle the full Connectors catalog.
const signedInAsMessage: Message<"Signed in as {account}"> = {
  id: "connectors.signedInAs",
  source: "Signed in as {account}",
};

/**
 * A connection's identity label as display text, or undefined when it has
 * none. An Outlook label is the Microsoft account's sign-in name, which can
 * belong to another mail provider, so it is never shown as the mailbox.
 */
export function accountIdentityText(
  provider: string,
  label: string | null | undefined,
  t: Translate = translate,
): string | undefined {
  if (typeof label !== "string") return undefined;
  const trimmed = label.trim();
  if (!trimmed) return undefined;
  return provider === "outlook"
    ? t(signedInAsMessage, { account: trimmed })
    : trimmed;
}
