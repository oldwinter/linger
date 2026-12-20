# Process a table with an Agent

Open your Agent's details in its Room and choose **Process a table**. This action requires both the Agent's Sponsor and the TeamHub host owner to be the signed-in account.

1. Choose a specific local chat model. If the list is empty, start the trusted local inference service and refresh. TeamHub uses the existing loopback inference endpoint (`LINGER_LOCAL_INFERENCE_URL`) with OpenAI-compatible model discovery and chat completions. Use a local-only engine, never a forwarding proxy.
2. Paste spreadsheet rows or import UTF-8 CSV with a header. Insert columns into the task template using the column buttons. For example, with a column named `Feedback`, try `Classify {{Feedback}} as Positive or Negative. Return just the label.`
3. Check the count and rendered inputs. **Try first 2** processes up to two rows. Review the answers before confirming the remaining rows. Editing inputs starts a new batch after you discard the previous results.
4. **Pause** finishes the current row. **Resume** continues pending work. **Cancel batch** stops the queue and attempts to interrupt generation. Use **Retry failed** only for definite failures. An interrupted request may have run. Its row stays uncertain and cannot be retried in this batch.
5. **Export CSV** saves the original columns, status, result and failure reason. Spreadsheet formula prefixes are escaped. Clear the table when finished.

The browser keeps one started table per account, Space and Agent until you clear it or sign out. Closing the dialog stops processing. Reopen it to review or resume. Browser preferences can also clear saved tables. There is no background worker or cross-device sync.

Limits are 256 KiB, 24 columns, 100 data rows, 4,000 characters per rendered input or result, and three attempts per row. TeamHub sends each rendered input with the Agent's identity and instructions to the explicitly chosen model. It grants no tools, Room history, file access or messaging. There is no cloud fallback. The idempotency record holds a request digest and spent-attempt marker with an empty response body.
