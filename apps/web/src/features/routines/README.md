# Backtest an automation

Open **Automations**, edit an automation you own and change its trigger. Expand
**Backtest changes** below the trigger settings. The editor compares the saved
version shown there with the **current unsaved draft**. Choose a past range of
up to 31 days in your device's time zone and select **Compare triggers**.
The start is included and the end is excluded.

For example, change a Slack listener from one channel to another. Filter by
**Missed** to see the events lost from the original channel and **Added** to
review extra interruptions from the new channel. Each row shows the time,
source, event type when available, and the decision for each version. Rule
numbers follow the order in the editor. A match needs every filter in one
rule to pass. A rejection shows a failed condition or a source mismatch.
**Duplicate** points to the first occurrence of the same stable event
under the same authority. Counts exclude duplicates. **Undetermined** means
the retained fields cannot establish a result for at least one version.

Use **Cancel comparison** to stop a read. **Back to draft** keeps your edits.
Changing the trigger or range clears the old results. If the saved revision
changed, copy any edits you want to keep before reopening the editor. Only
**Save** applies changes.

## Interpret the sample

- Continuous listeners and single event waits use retained, completed
  proactive events and metadata from synchronously routed webhook deliveries.
  The comparison uses receipt time. Events grouped in one job share its
  timestamp. A single wait stops after its first match or deadline.
- The sample depends on local retention and current access. Revoked grants,
  disabled endpoints and removed computers are excluded. Missing history
  cannot establish zero matches. Narrow the window when the first 200
  records or projected times reach the limit.
- Time-based triggers use the production scheduler in each rule's time zone.
  Both versions start at the beginning of the window, so interval and RRULE
  counts restart. Compare projected slots with the separate count of actual
  scheduled run records. Pauses, prechecks, folding and delivery outcomes
  are outside the comparison.
- The editor requires a saved baseline of the same trigger family. Composite
  PR watches and hidden event rules are excluded.

TeamHub reads a single database snapshot. The response contains decisions
and timing, with no event bodies, identities, filter values or webhook IDs.
The comparison never runs instructions, calls a provider, modifies an
automation, writes receipts or delivers results.
