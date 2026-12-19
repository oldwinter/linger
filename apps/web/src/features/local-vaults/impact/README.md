# Track changes to a cited local note

Use LingerX Desktop with a Local Computer enrolled to your current account. In **Settings → Knowledge Vaults & Deep Links**, mount a Markdown folder or Obsidian vault and wait for indexing. Read-only access is enough. A mount without an owner or belonging to a different account or tenant is unavailable here.

1. Open a published Wiki page or a daily or weekly report. Choose **Track sources → Link a source** below the reader.
2. Select a conclusion. Open a recognized vault citation in that paragraph or choose a mounted vault and search for text in the note. Check the proposed source paragraph, choose another if needed and select **Save citation**. This records the version you inspected. It cannot infer what a note said before tracking began.
3. After editing the note outside LingerX, reopen **Track sources** or choose **Check again**. For all linked pages and reports, open **Settings → Knowledge Vaults & Deep Links → Check source updates**. Follow a title to open the publication. Line numbers refer to its Markdown.
4. Compare the cited and current excerpts. For a direct quote, the suggestion replaces just that quote where possible. For a paraphrase, it offers the new source passage to edit. Check the wording before choosing **Save local revision**. The reader shows this revision under **Track sources**. Sharing or downloading still uses the published original.
5. **Review later** sets aside this change. **Resume review** returns it to the queue. A different replacement reopens the review. **Undo last revision** restores the previous local text and source baseline. **Stop tracking** removes the link and its local revision after confirmation.

## Safety and recovery

- Only explicitly linked conclusions are checked. No background crawler, model, message, external search or file write runs. The search uses the local index. Comparison uses the actual mounted note through the daemon's private control socket. The device must still be enrolled to the same owner and tenant.
- Source versions are SHA-256 digests of the daemon's normalized text. Storage retains the selected passages, identifiers, coordinates, adjacent paragraph digests and one undo step in IndexedDB, scoped to the account, tenant and actor on this device. Signing out deletes that account's local tracking history. No vault text is sent to TeamHub. TeamHub authorizes and serves the existing publication and curation reads.
- An intact, uniquely identifiable paragraph can move without triggering a revision. When the passage changes, the comparison ranks character pairs and neighboring paragraphs. Similar or missing candidates require manual review. A missing file can be restored at its original path. If the source was renamed or the target was edited, inspect and link the new pair, then remove the obsolete link.
- **Lock conclusion** covers every link to the same conclusion in that version. A Wiki page with a human pin, correction or exclusion remains protected. Review is possible, but a new local revision or undo requires clearing the relevant lock. Hidden or archived pages and revoked sources have no excerpt preview.
- The daemon limits a complete read to 16,000 characters. Truncated notes and Wiki pages over 1 MiB are rejected. Close the panel to cancel a check. On a storage, permission or version error, resolve the cause and check again. A stale window cannot overwrite a later local decision.

## Isolated check

Mount a temporary folder containing only `Rates.md` with a sample rate on line 3. Link that paragraph from two publications. Insert a paragraph above it and change an unrelated line. Both citations should move without a revision. Change the rate, defer one result, save the other, reload, undo, then remove the test file and unmount the folder. Verify that missing-file and access errors are distinct and that no local excerpt is displayed after unmount.
