# Connector Scan Rules (366-Day Read-Only Window)

All commands in this guide are read-only (`readOnly: true`) and trigger zero write-approval cards. Never request bank cards, online banking logins, or payment passwords.

## 1. Check delegated connectors first

```bash
teamhub apps list --json
```

Map returned `connections[].name` to the scan commands below:

| App key (`apps list` / `apps connect`) | CLI domain | Role |
| --- | --- | --- |
| `gmail` | `teamhub gmail` | Annual Spend (Mail) |
| `outlook` | `teamhub outlook` | Annual Spend (Mail) |
| `feishu_mail` | `teamhub feishu-mail` | Annual Spend (Mail) |
| `google_calendar` | `teamhub gcal` | Recurring Meetings (Calendar) |
| `outlook_calendar` | `teamhub outlook-calendar` | Recurring Meetings (Calendar) |

If no Mail or Calendar connection is present, stop scanning, explain that Burden Scale requires no bank binding, and offer `teamhub apps connect <app-key>`.

## 2. Mail scan (Annual Spend pan)

### Window and pagination caps

- Scope: rolling **366 days** ending today (`[now - 366d, now]`).
- List budget: at most **3 search queries per mailbox**, up to **2 pages per query** (`--limit 100` for Gmail/Outlook; `--limit 20` for Feishu Mail), stopping early once messages are older than 366 days.
- Read budget: deduplicate by sender domain + normalized subject first; call `read` on at most **40 unique candidate messages** per mailbox (newest receipt plus one older receipt per merchant to confirm recurrence).

### Provider-specific queries and caveats

- **Gmail (`teamhub gmail`):** Accepts native Gmail query syntax including `newer_than:366d`.
  ```bash
  teamhub gmail list --account <id> --folder all --query 'newer_than:366d (invoice OR receipt OR subscription OR renewal OR trial OR autopay)' --limit 100 --json
  teamhub gmail read <message-id> --account <id> --json
  ```
  When the mailbox uses another language (such as Simplified Chinese), run one additional parallel query using that language's native terms for renewal, subscription, bill, auto-debit, and membership with `newer_than:366d`.

- **Outlook (`teamhub outlook`):**
  - **Caveat:** Never combine `--query` and `--unread` (the CLI rejects this combination).
  ```bash
  teamhub outlook list --account <id> --folder all --query 'invoice OR receipt OR subscription OR renewal OR trial' --limit 100 --json
  teamhub outlook read <message-id> --account <id> --json
  ```
  Filter timestamps client-side to the 366-day window and stop paginating once dates fall outside 366 days. Run a separate short native-language query if the mailbox is non-English.

- **Feishu Mail (`teamhub feishu-mail`):**
  - **Caveat 1:** `--query` is capped at **50 characters**. Split search terms into short separate queries instead of one long boolean expression.
  - **Caveat 2:** `--folder all` **requires `--query`**. To list without a query, pass `--folder inbox` or `--folder sent`.
  - **Caveat 3:** Page size caps at **20** (`--limit 20`).
  ```bash
  teamhub feishu-mail list --account <id> --folder all --query 'invoice' --limit 20 --json
  teamhub feishu-mail list --account <id> --folder all --query 'subscription' --limit 20 --json
  teamhub feishu-mail list --account <id> --folder all --query 'renewal' --limit 20 --json
  teamhub feishu-mail read <message-id> --account <id> --json
  ```
  For a Simplified Chinese mailbox, run short separate queries (`<= 50` chars each) for the native words meaning renewal, subscription, billing statement, and recurring charge.

### Recurrence and annualization rules

Include an item in the **Annual Spend** pan only when evidence supports a recurring subscription, membership, retainer, or auto-renewing trial:

- Multiple receipts from the same merchant at a regular cadence (monthly, quarterly, annual, weekly), OR
- A single recent receipt or trial confirmation explicitly stating a recurring billing cycle or upcoming auto-renewal date (`validThru`).
- Exclude one-off retail purchases, travel bookings, refunds, and already-cancelled subscriptions (verify whether a newer cancellation confirmation exists in the same mailbox before counting an item as active).

Annualization math (record the exact equation in `formula`):

| Cadence | Formula | Example `formula` string |
| --- | --- | --- |
| Monthly | `unitAmount * 12` | `$20/mo x 12 = $240/yr` |
| Bi-monthly | `unitAmount * 6` | `$18/2mo x 6 = $108/yr` |
| Quarterly | `unitAmount * 4` | `$45/qtr x 4 = $180/yr` |
| Semi-annual | `unitAmount * 2` | `$60/6mo x 2 = $120/yr` |
| Annual | `unitAmount * 1` | `$119/yr x 1 = $119/yr` |
| Weekly | `unitAmount * 52` | `$7/wk x 52 = $364/yr` |

Currency normalization:

- Use the dominant currency found across receipts as `currency` (for example `USD`, `CNY`, `EUR`, `GBP`, `JPY`) with its matching `currencySymbol`.
- If a receipt uses another currency, convert it into the primary currency using a clear approximate rate, state the original amount and conversion in `formula`, and record the rate in `currencyNote`.

## 3. Calendar scan (Recurring Meetings pan)

### Window and pagination caps

- Both `teamhub gcal list` and `teamhub outlook-calendar list` accept a window of up to **366 days** via `--from <RFC3339> --to <RFC3339>`.
- Run a bounded window covering recent history plus near-term active recurrences (for example `[now - 335d, now + 30d]` = 365 days, strictly `<= 366` days).
- Paginate with `--cursor` up to **6 pages** (`--limit 100`, max 600 events per primary calendar). Inspect only the primary calendar by default unless the Human asks to include secondary calendars.

```bash
teamhub gcal list --account <id> --from '2025-12-10T00:00:00Z' --to '2026-12-09T23:59:59Z' --limit 100 --json
teamhub outlook-calendar list --account <id> --from '2025-12-10T00:00:00Z' --to '2026-12-09T23:59:59Z' --limit 100 --json
```

### Zombie recurring meeting detection

Group instances by series ID or normalized title + weekday/time slot. Exclude all-day holidays, personal blocks marked private/focus, and single one-off events. Surface recurring series that carry significant annual time burden (`>= 6` hours/year) and show zombie or low-leverage signals:

- Repeatedly left unaccepted (`needsAction`) or tentative (`tentative`), OR
- Large recurring broadcast or sync (`>= 6` attendees) where the Human is not the organizer and has no agenda ownership, OR
- High-frequency recurring sync (weekly or bi-weekly, `>= 12` occurrences/year) whose title or pattern suggests routine status reporting worth auditing.

Annualization math:

- Compute duration per occurrence in hours (for example `0.5` h, `1.0` h) multiplied by active annual cadence (`weekly x 52`, `bi-weekly x 26`, `monthly x 12`, or observed yearly occurrences capped at 52 for weekly meetings).
- Record the exact equation in `formula` (for example `1.0 h/wk x 52 = 52 h/yr`) and set `validThru` to the next scheduled occurrence date (`YYYY-MM-DD`) when upcoming instances exist.

## 4. Sanitization before hydrating `<script id="scale-data">`

Before writing the JSON payload into [Scale card template](references/scale-card-template.html):

1. Strip all email addresses, account IDs, customer IDs, invoice/order numbers, card last-4 digits, billing tokens, and meeting attendee names/emails from item `name`, `cadence`, and `formula` fields.
2. Keep item `name` concise (merchant or meeting series title only, `<= 48` characters) with zero exclamation marks and no raw URLs.
3. Never include `List-Unsubscribe` URLs or raw tracking links anywhere in the JSON payload or chat card.
4. Sort `spend.items` and `meetings.items` strictly descending by `annualizedValue`.
5. Serialize with standard `JSON.stringify`, then apply valid RFC 8259 JSON Unicode escapes before placing the JSON into `<script id="scale-data" type="application/json">`: replace `<` with `\u003c`, `>` with `\u003e`, `&` with `\u0026`, and `'` with `\u0027` (never introduce invalid backslash escapes like escaping `!`, which break `JSON.parse`).
