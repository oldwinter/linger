# Shared Task budgets

Open a managed Task from the Room's task sidebar or the Work Items dashboard.
Expand **Usage budget**, choose **Tokens** or **Seconds**, enter the total,
then select **Set budget**. This control is available to the Sponsor who
still owns the Task's Work Room. Without a budget, dispatch stays unlimited.

- The total includes previous runs. The server includes managed subtasks
  owned by the same Sponsor, both explicit child Tasks and Tasks delegated
  from a parent's Work Room. New descendants join automatically. At setup,
  select additional active delegations from the same Room if they belong
  to this job. Selection is optional. Membership persists across moves and
  one Task can belong to only one budget.
- The breakdown shows the main Task and each subtask by Work Item number.
  The limit counts input, cache reads, cache writes and output reported by
  the provider. Output already includes reasoning. Each Run is counted once,
  even if several steered inputs refer to it. In-flight input estimates and
  missing reports are separate. Use seconds when the provider does not
  report tokens. Seconds add up each Run's time from start to finish or now,
  so two concurrent 30-second runs use 60 seconds. Time waiting between
  runs does not count.
- While the detail is open, a warning appears at 80%. This is a turn
  admission limit. TeamHub checks before dispatching a new Task turn.
  Accepted turns may finish and report usage late, so the total can exceed
  the limit. The limit does not interrupt native tools or individual calls
  inside an accepted turn. Independent chat runs are outside the budget.
- At exhaustion, pending turns wait with their original inputs, effect IDs,
  and Attempt. **Add and resume** raises the shared total. Add enough to
  exceed current use. The same pending turns become claimable, with their
  deadlines extended by the pause. Completed effects stay completed.
  A Task with no pending work waits for its usual next input.
- **End tasks** requires confirmation. It stops active members using normal
  cancellation and Runtime cleanup. This permanently closes the budget
  and cannot undo completed actions. A failed edit can be retried. A stale
  edit conflicts with a newer limit instead of applying an increment twice.

TeamHub stores the limit, membership and checkpoints in PostgreSQL. No
separate usage feed, paid request, or model-generated instruction is needed.
The signed-in session can read or replace an absolute limit at
`/v0/tasks/{taskId}/budget`. Writes target the root Task and include the
last observed revision. Upgrade TeamHub before using this control. Older
clients can still stop active Tasks and may show a paused Attempt as running.
