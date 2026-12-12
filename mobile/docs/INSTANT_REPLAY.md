# Instant Replay

Use an isolated tenant and a single group Room. Keep other devices from posting during the observation. An unconfirmed attempt can overlap an unrelated message from the same actor.

1. Pair the Android Mobile App with Desktop and enter the Room while connected. Leave a message of your own in that Room for context if delivery fails.
2. Open **Instant Replay** above the timeline and choose **Record in this test Room**. Disable mobile data and Wi-Fi, check the offline indicator, tap Send once and reconnect. For a separate positive control, send online, wait for acknowledgement, then disconnect and reconnect.
3. Reopen **Instant Replay** and choose a window by its relative times. Tap **Replay · Expect one message**. Two taps before reconnect invalidate that window. Check acceptance separately from the post-reconnect row count. Zero rows cannot establish successful delivery. One row means a duplicate was not reproduced.
4. Use **Prepare repair request** and **Save case** in the system document picker. Transfer the local JSON to the test computer. This explicit export survives clearing. Keep it outside the checkout and delete it after use.
5. Under the first observed own message on Desktop, click **Instant Replay** and **Open Android case**. With no receipt, use the previous own message as context. An empty Room has no anchor until a message exists. The reader checks a salted binding to the message, tenant, Room and actor. Close the panel to clear it.

## Local self-evolution intake

Build a trusted candidate in a clean Git checkout with a compatible projection runner. Choose a private exchange directory outside the checkout.

```sh
OUT=$(mktemp -d)
INBOX=$(mktemp -d)
(cd mobile && go build -buildvcs=true -o "$OUT/replay" ./cmd/instant-replay)
```

In a browser supporting writable directory handles, choose **Prepare local repair request**, review the fields and select **Confirm and choose local inbox**. Choose the directory named by `$INBOX`. Only the random case key, relative event times, types, surrogate ordinals and expected count are submitted. Run the following command locally after confirmation.

```sh
node evolution/intake/instant-replay.mjs "$INBOX" "$OUT/replay"
```

The operator command processes pending requests once. It runs the projection, validates a normalized finding with the existing self-evolution intake in offline dry-run mode, stages it under `findings/` and returns a matching result file. It never calls GitHub. A separate operator decision is required for any external submission. A request, finding or issue cannot establish a fix. Keep the panel open to load the result automatically. It checks every two seconds until cancelled, closed or expired after five minutes. Delete exported cases and exchange files when finished.

For offline review without directory access, use the original Android export as `$CASE`. Provide an explicit empty issue list to avoid remote lookups. Choose **Open candidate result** under the same message.

```sh
printf '[]\n' > "$OUT/empty.json"
node evolution/intake/ingest-findings.mjs --input "$CASE" --repo oldwinter/linger --existing-issues "$OUT/empty.json" --dry-run --json
"$OUT/replay" < "$CASE" > "$OUT/candidate.json"
```

Both columns share a frame cursor. Scrub or step to inspect elapsed times and receipt ordinals. Playback compresses long gaps and slows very short ones. Results include the source, Android version or Git revision, execution time, and counts at each frame. Imported files are local evidence from a trusted test operator. The reader validates shape and case identity without cryptographic attestation.

## Boundaries

- Recording defaults off. The current Room owns up to 64 marks for five minutes using elapsed time. Clearing, leaving the Room, losing access, changing identity or host, and process death discard the recording. No background persistence, screen media, text, account fields or transport secrets are recorded.
- The Mobile App observes default network changes, a composer tap, structured send results and visible own conversation rows. A failed connection before sending or explicit host rejection has no queued retry on the ordinary connected-client path. Only the separate no-client path with a cache requests enqueueing. A queue request cannot confirm persistence. Other transport failures leave acceptance unknown.
- The control matches the acknowledged message by alias when the network returns. The row may already be cached. Check fresh Room history and server counts separately to verify persistence. The observer never resends or changes the outbox.
- Both executions use the production mobile `upsertRoomMessageLocked` method against a fresh isolated map. Only surrogate receipt ordinals affect it. Two distinct IDs remain distinct. The transport, agent, live store and outbox do not participate.
- For a controlled regression run `cd mobile && go test -v -run '^TestControlledDuplicate$' ./cmd/instant-replay`. The deliberately faulty append-only fixture exercises repeated delivery of the same alias. It is independent of device observations and has no production switch.
