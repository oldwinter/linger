import { DocumentNormalizationError } from "./document-normalizer.js";
import {
  parseMailWithoutBufferingAttachments,
  sanitizeMailHeaderLine,
} from "./document-normalizer-lingerx.js";
import { extractOfficeMarkdown } from "./document-office-extract.js";

const MAX_MAIL_HTML_LENGTH = 32 * 1024 * 1024;

export async function extractMailMarkdown(source: Uint8Array): Promise<string> {
  try {
    const mail = await parseMailWithoutBufferingAttachments(
      source,
      MAX_MAIL_HTML_LENGTH,
    );
    if (!mail.hasHeaders) throw new Error("Missing MIME headers");
    const plainFallback = mail.text ?? "";
    let body = "";
    if (mail.html) {
      try {
        body = await extractOfficeMarkdown(Buffer.from(mail.html), "html");
      } catch (error) {
        if (!plainFallback.trim()) throw error;
      }
    }
    if (!body.trim()) body = plainFallback;
    // Subject/header-only messages are not a substitute for an extractable body.
    if (!body.trim())
      throw new DocumentNormalizationError("DOCUMENT_SOURCE_EMPTY");
    const subject = mail.subject ? sanitizeMailHeaderLine(mail.subject) : "";
    const from = mail.fromText ? sanitizeMailHeaderLine(mail.fromText) : "";
    return [subject ? `# ${subject}` : "", from ? `From: ${from}` : "", body]
      .filter(Boolean)
      .join("\n\n");
  } catch (error) {
    if (error instanceof DocumentNormalizationError) throw error;
    throw new DocumentNormalizationError("DOCUMENT_SOURCE_INVALID");
  }
}
