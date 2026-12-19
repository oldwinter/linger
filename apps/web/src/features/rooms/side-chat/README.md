# Compare a conversation branch

1. In a one-to-one chat with an active assistant, hover or focus a message. Open **More message actions → Continue in Side Chat…**. Name the branch and press **Create branch**. Cancel or Escape leaves the chat unchanged before submission.
2. Continue in the named tab. The original stays in **Main chat**. Open either tab again after a reload. You can rename a branch from its tab and restore an archived tab from **Archived**.
3. In the branch, choose **Compare**. Expand **Shared history** to check the branch point, or choose **Open original message** to jump to it. The columns show the most recent 40 messages on each route after the split. Highlights compare messages in order when the author roles match.
4. Choose **Choose excerpt** under a branch message. Highlight the part to keep with the mouse or Shift and the arrow keys. Without a selection the whole message is used. **Add to original draft** appends a quote and a link to the branch message after your existing text. Review, edit or discard it in the original composer. Only **Send** posts it.

## What travels with the branch

A branch starts with an independent session. It stores a reference to a visible message, without copying messages, attachments, approvals, tools or session credentials. Creating the branch does not invoke a model. On a fresh session the assistant can use plain text from up to 20 messages ending at the selected message, clipped to 800 characters each. Cards, non-text segments and text flagged by credential or private-path filters are omitted. Treat the filter as a precaution and keep secrets out of chats and titles.

The context window is read under current access. Later messages in the original chat stay outside that window. The branch is excluded from the Room memory pipeline. If the original message disappears or access is withdrawn, comparison and new history reads become unavailable. This cannot withdraw material already seen by a running session or explicitly saved to a draft.

Comparison checks access again before saving. If access fails, the selection changes or local storage cannot save the draft, return to the comparison and retry. Drafts are local to this browser, account, space and Room. The separate **Recap to main** command in the tab menu still posts a reviewed recap when explicitly confirmed.

This flow uses a standard Side Chat in a top-level Direct Room. Group Rooms, threads and private `/btw` cabins are outside its scope. Earlier Side Chats retain their existing opening quote and session behavior. Use a matching TeamHub version for named branches and comparison.
