# Commitments

Open **Tasks → More → Commitments**. On a narrow screen, open **Filters** first. An empty board shows **Commitments** next to **New issue**.

1. Choose **Find commitments**. Pick a chat or meeting and select messages or timed transcript lines. Use **Choose another source** to include other conversations in the same review. Expand the selection to check what will be analyzed.
2. Choose **Scan locally**, or select one excerpt and use **Add manually** without a model. Cancel a scan to discard all partial results. If a batch fails, retry with the same selection or fewer excerpts.
3. Check the original quotes and links. Correct the action, person, due date and list before confirming. A named meeting speaker may be a recording label. Choose **My commitments** yourself when the speaker is you. An unclear date stays blank for review.
4. Use **Merge into…** for differently worded mentions. The target keeps its details and gains the source quotes. Repeated mentions with the same chat author, list, extracted action and unambiguous due field are grouped automatically. Undated matches must share the same local day. An earlier reply cannot cover a later promise. Identical results from the same source retain earlier corrections and archive decisions.
5. In **My commitments**, choose **Create linked task** to review a separate Work Item draft. Submitting creates an issue assigned to you. Only the action and optional date are prefilled. The link stays on the local record. No Agent is dispatched.
6. In **Waiting for replies**, choose **Link a reply**. Pick a chat and a message later than the recorded mentions. The original sender must match when known. For meeting speakers or corrected owners, verify the sender yourself. Check the attached quote before settling, or unlink it. No reminders are sent.
7. **Archive** holds settled and ignored records. Restore them or delete the local copy. Settling, restoring or forgetting a record leaves linked Work Items and source material unchanged.

## Privacy and limits

The browser keeps the ledger and quoted excerpts in local storage scoped to the account, space and Human Actor. Reloading preserves it. Signing out or clearing browser data removes it. It does not sync between devices. Saved quotes remain local snapshots even if access to the source later changes. Opening a source still requires authorization.

Existing TeamHub session permissions govern chat reads and transcript version downloads. The picker skips archived chats, runtime events and notices. It reads transcript text, never audio. Up to 32 selected excerpts can be scanned sequentially in batches of 8 and 8,000 characters total per batch. Excerpts over 3,000 characters can be added manually.

The preview endpoint is available only to the deployment host owner. It uses the host's loopback inference service (`LINGER_LOCAL_INFERENCE_URL` or the managed local default), with no cloud fallback or tools. The service receives the selected text, speaker labels and source calendar days. Suggestions must refer to the original text. Local model quality varies, especially for negation and ambiguous dates. Review before confirming. Manual entry remains available when local inference is offline, access is denied, or an older TeamHub lacks this endpoint.
