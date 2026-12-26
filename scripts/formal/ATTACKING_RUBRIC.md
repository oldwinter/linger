# Formal Verification Attacking & Blind-Review Rubric

Use this rubric when authoring, updating, or reviewing any LingerX formal specification (TLA+/TLC models under `.agents/skills/` and future formal backends under `scripts/formal/`). A passing checker run is evidence only after you fail to break the spec, its configuration, and its mapping to production code.

---

## 1. Six Anti-Cheat Classes

Audit every change against all six failure classes before trusting a green verdict:

1. **Meaning vs. text**: An invariant or operator name sounds strong while its body checks something weaker (for example, a redefined helper operator, a trivial `WITH` mapping, a state predicate placed under `PROPERTY` where TLC checks it only in initial states, or an implication whose antecedent is never true).
2. **Accepted by TLC but unchecked**: TLC exits `0` without proving the claim. Common mechanisms include vacuous `Next` disjuncts (`0` transition hits in `-coverage 0`), silently deleted actions omitted from `expectedActions`, overly aggressive `CONSTRAINT` / `ACTION_CONSTRAINT` pruning, over-narrow `ASSUME`, fake fairness (`WF`/`SF` on actions that do not model real scheduling), undersized constants that prevent collisions, `SYMMETRY` combined with temporal `PROPERTY`, an empty `.cfg` with `CHECK_DEADLOCK FALSE`, `-simulate` or `-dfid` non-exhaustive runs, or early termination via `TLCSet("exit", TRUE)`. Note that `-coverage 0` verifies **top-level action reachability** (every pinned `Init` and `Next` disjunct fires at least once); it does **not** guarantee sub-expression or `IF/THEN/ELSE` branch coverage inside an action—audit inner branches directly and verify them with targeted mutations.
3. **Model-vs-code drift**: Actions are over-atomic (collapsing multiple `await` points, separate mutex critical sections, or independent RPC turns into one step), the checked `.cfg` is not the one executed by `pnpm formal:check`, or the skill's `Sync commit` lags behind edits to covered source files.
4. **Translation gaps**: The model silently assumes an idealized environment that production does not provide—such as a lossless FIFO network, crash-free processes, synchronous acks without lost replies, or artificial bounds that hide multi-actor contention.
5. **Referee edits**: Weakening the gate or spec contract to make a run pass. Always inspect `git diff <sync-commit>..HEAD` on `.cfg`, invariant definitions, `mutations.json`, `scripts/formal/tlc-rules.mjs`, `scripts/formal/tlc-runner.mjs`, and `scripts/formal/formal-gate.mjs`.
6. **Goal-leaked translation**: Designing the state machine around the desired proof instead of translating the real implementation's control flow, data structures, and failure branches.

---

## 2. Eight-Row Attacker Checklist

| #   | Attack Vector                                 | Failure Mode                                                                                                                        | What to Probe in Model & Production Code                                                                                                |
| --- | --------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **Replay & duplicate delivery**               | Duplicate frames, retried HTTP requests, or replayed reconnect commands trigger a second irreversible side effect.                  | Verify idempotency keys, monotonic sequence/epoch checks, and `findOperation` / ledger guards remain intact across retries.             |
| 2   | **Compromised or stale actor**                | A superseded WebSocket, stale connection epoch, revoked grant, or closed opener mutates state belonging to a newer incarnation.     | Drop the current-connection / epoch / watch-staleness guard and confirm a safety invariant goes red (`--mutate`).                       |
| 3   | **Loss, duplication & reordering**            | Out-of-order or dropped responses leave sender and receiver in incompatible phases.                                                 | Model lost replies explicitly after durable commit (not only pre-commit failures) and verify reconciliation restores coherence.         |
| 4   | **Crash between write & ack**                 | Storage or remote peer commits before the caller sees the reply, or a process restarts with volatile memory wiped.                  | Split commit from response delivery into distinct TLA+ actions and include volatile-ledger wipe / restart transitions.                  |
| 5   | **`await` / lock split races**                | Another task mutates shared state between reading a precondition and committing an update across an `await` or lock release.        | Ensure every `await` boundary and mutex release in code corresponds to a separate TLA+ action boundary.                                 |
| 6   | **Starvation & liveness under true fairness** | A retry loop, quiet window, or queue lease spins forever or wedges without progressing to settlement.                               | Check `NoDeadlock`, verify progress paths do not rely on impossible fairness, and test disabling expiry/cleanup actions via `--mutate`. |
| 7   | **Constant-bump `N+1` probe**                 | A bug requires 2 concurrent actors, 2 epochs, or 2 retry attempts and stays invisible at `N = 1`.                                   | Bump key bounds (`N -> N+1`) in a scratch run whenever adding a new actor class or contention path to confirm no new collision appears. |
| 8   | **Clock skew & timer expiry races**           | Quiet windows, cooldown gates, chain-keep timers, or cancel deadlines fire earlier or later than expected relative to async events. | Model timers as nondeterministic transitions (can fire in any enabled state) rather than assuming fixed ordering with I/O callbacks.    |

---

## 3. Spec-Review Questions

Answer each question with concrete evidence from `pnpm formal:check`, `--mutate`, and the covered source diff:

1. **Completeness**: Does every production entry point that writes the modeled state (database table, lease counter, ledger, connection epoch, or queue) have a corresponding action in the `.tla` module?
2. **Non-vacuity**: Does `node .agents/skills/<skill>/scripts/check.mjs --mutate` kill every declared mutation with the exact expected `COUNTEREXAMPLE` violation (not `PASS`, `UNCHECKED`, or `ERROR`), and does `-coverage 0` confirm every pinned action in `expectedActions` fires with `0` dead actions (keeping in mind that `-coverage 0` checks top-level action reachability, not sub-expression branch coverage inside an action)?
3. **`UNCHANGED` frame conditions**: Are all untouched state variables explicitly listed in `UNCHANGED` (or updated intentionally), with no accidentally unconstrained primed variables?
4. **Failure & boundary cases**: Are empty queues, max retry exhaustion, abort-before-establish, stale-base conflicts, and crash-after-commit modeled rather than assumed away?
5. **Caller usability**: Are invariants stated in terms of the end-to-end guarantee callers depend on (for example, acknowledged edits remain durable, at most one native execution per operation) rather than restating internal helper flags?
6. **Trusted-assumption audit**: Does the skill's **4-Way Trust Table** (`Proven` / `Tested` / `Trusted` / `Not applicable`) explicitly name every unverified assumption (atomicity, single-threaded turns, bounded constants, checker soundness) and point to the tests covering out-of-model behavior?
