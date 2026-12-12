# Instant Replay

Use an isolated test tenant and a single group Room. Keep other devices from posting during the observation. A new message from the same actor on a different device is also visible on the Mobile App, so the observation window alone cannot prove causality.

1. Pair the Android Mobile App with Desktop. Open the group Room while connected. Leave a message of your own in that Room for context if delivery fails.
2. Open **Instant Replay** above the timeline and choose **Record in this test Room**. Disable both mobile data and Wi-Fi. Check the offline indicator, tap Send once and reconnect. Allow time for the Room to refresh.
3. Open **Instant Replay** again. Choose a complete window by its relative times and tap **Replay · Expect one message**. A second send before reconnect invalidates that window. Zero receipts leaves delivery unverified. One row means the baseline did not reproduce a duplicate.
4. **Prepare repair request** and **Save case** use the system document picker. Save locally and move the JSON to the test computer. This is an explicit export that survives clearing. Keep it outside the checkout and delete it after use.
5. Under the first newly observed own message on Desktop, click **Instant Replay** and **Open Android case**. With no receipt, use the previous own message as context. An empty Room has no anchor until a message exists. The reader checks the salted message, tenant, Room and actor binding against the open row. Close the panel to clear it.
6. Review the finding using the existing self-evolution intake. An operator must authorize submission separately. A request or an Issue is never a candidate execution.

```sh
node evolution/intake/ingest-findings.mjs --input "$CASE" --repo oldwinter/linger --dry-run --json
```

Build the candidate in a clean Git checkout with a compatible projection runner. Use an isolated output directory outside the tree.

```sh
OUT=$(mktemp -d)
(cd mobile && go build -buildvcs=true -o "$OUT/replay" ./cmd/instant-replay)
"$OUT/replay" < "$CASE" > "$OUT/candidate.json"
```

Choose **Open candidate result** in the same panel. Both columns use one frame cursor. Scrub or step to inspect elapsed times and receipt ordinals. Playback compresses long gaps and slows very short ones. Results include the source, Android version or Git revision, execution time, and counts at each frame. Imported files are local evidence from a trusted test operator. They are validated for shape and matching case, not cryptographically attested.

## Boundaries

- Recording defaults off. The current Room owns up to 64 marks for five minutes using elapsed time. Clearing, leaving the Room, losing access, changing identity or host, and process death discard the recording. No background persistence, screen media, text, account fields, or transport secrets are recorded.
- The recorder observes network availability, a composer send tap and new own conversation rows after reconnect. It makes no inference from message text or errors. It cannot inspect a server retry or recover a lost outbox.
- Both executions use the production mobile `upsertRoomMessageLocked` method against a fresh isolated map. Only surrogate receipt ordinals can affect it. Two distinct IDs remain distinct. The transport, agent, live store, and outbox do not participate.
- For the controlled regression run `cd mobile && go test -v -run '^TestControlledDuplicate$' ./cmd/instant-replay`. The test logs a deliberately faulty append-only fixture with repeated delivery of the same alias. It is independent of device observations and has no production switch.
