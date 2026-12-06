# TeamHub CLI

## Judgment Calls

- TeamHub owns authorization and transactions; local CLI config only selects identity and defaults.
- Keep `--help` and command schemas offline and explicit that they grant no permission; common write commands should accept stdin in one invocation.
- Stay stateless: never re-fetch fresh Task revisions on finish, and never persist local receipts, frozen inputs, send plans, or locks; rely on TeamHub operation-ID dedup, CAS, and caller retries.
- Hand-authored local errors must never leak internal Inbox addresses, backend prose, credentials, or signed URLs, and unpermitted resources must read identically to nonexistent ones.
