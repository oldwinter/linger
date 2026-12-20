# Share a redacted conversation excerpt

1. As a participating group Room owner, open Room settings → **Share** → **Redact & share offline**. Select messages, using **Load earlier messages** if needed. The limit is 32,000 characters per excerpt.
2. Choose **Check locally**. Review the highlights, then **Apply aliases & masks**. The scan uses Room display names and local patterns for contacts, paths, credentials, links and code. It can miss unfamiliar names and unusual formats.
3. Select any remaining private text with a pointer or Shift + arrow keys. **Mask selection** covers that occurrence. **Alias matches** replaces every exact match. **Undo** (also Ctrl/Cmd + Z in the text area) steps back through changes.
4. Open **Recipient preview**, inspect the whole file, confirm and choose **Download .txt**. Close or cancel to discard the draft. Send only the reviewed file.

The client uses authenticated TeamHub reads for Room history and checks current access again before download. It never sends the draft to a model, changes model privacy settings, edits messages or creates a shared snapshot. Only selected conversation text is eligible. Attachments, rich cards and embedded context are omitted. Always check any quotes typed into a message itself.

The recipient can open `conversation.txt` in a text editor without a connection or account. An exported file cannot be recalled. Use the existing online snapshot flow when you need a revocable link to the full conversation.
