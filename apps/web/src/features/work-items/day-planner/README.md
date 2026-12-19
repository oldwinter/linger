# Day planner

In **Tasks**, select active issues in the list or board and choose **Plan my day**. The action is available when every selection is active and no selected Agent is running or awaiting approval. Nothing is sent to an Agent.

1. Choose today or a later local date, working hours and an optional lunch break. Set each estimate in minutes and, if needed, a deadline on that day.
2. Use working hours alone, import a local ICS file, or choose an existing Google Calendar connection in Apps. The connected option reads the primary calendar through Composio. It requires an active connection with permission to query availability. It does not use delegated Agent grants or the separate Google Direct connector.
3. Generate a draft. Drag a task to the start of a free slot, or edit its start time and press Enter. Lock a task to keep its start time, then replace the ICS file or refresh the connected calendar with **Replan**. Unlock a conflicting block before saving.
4. **Confirm & save** replaces the last plan for this account, space and actor in this browser. The planner checks the selected calendar again. **Export ICS** downloads only scheduled tasks with their current titles. It never updates Work Items or writes to an external calendar. Importing the download elsewhere is your choice.

To reopen, show the saved tasks in the active list, select an eligible task and open the planner. Choose the dated saved plan. Reattach availability before replanning. Sign-out clears local plans. They store task references, time choices and locks, without task titles, source files, calendar identities or busy intervals. A plan saved in a different device time zone is not restored.

## Scheduling and limits

Each task must fit in a single continuous interval. The planner compares earliest-deadline-first and shortest-first placements, favors more completed tasks and breaks ties in deadline order. This heuristic does not guarantee an optimal packing. Today's elapsed time, overlapping meetings and lunch are excluded. A lock stays visible even if a new meeting overlaps it. The planner blocks confirmation until the conflict is resolved.

ICS import runs in a disposable worker with a 2 MB file limit, an eight-second timeout and a 50,000-occurrence budget. Use one file including all current meetings. UTC, IANA time zones, local floating times, all-day events, recurring events, exceptions and free/busy periods are supported. Use standard IANA zone names. Unknown zones, nonexistent wall times and range overrides require a corrected or expanded file. Ambiguous local times select the first occurrence. Exports use UTC instants. If access is lost, retry after reconnecting, import ICS, or remove the calendar explicitly.
