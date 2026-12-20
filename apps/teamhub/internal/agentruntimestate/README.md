# Reviewing conflicting Agent memories

In a direct chat, open the Agent's details, choose **Memory**, and expand
**Check conflicting memories**. Only the Agent's sponsor or represented owner
can review its working memory. Save or discard pending edits first.

To try the review with synthetic facts, save the first address, then add the
second in another edit. Each line will show the revision that introduced it.

```markdown
## Delivery

- Address: 12 Pine Lane
- Address: 8 Lake Road
```

The review compares distinct values under the same field and section.
Capitalization, repeated whitespace, date markers and trailing `· from:`
citations alone do not create conflicts. For free text, expand **Compare two
facts**. Quotes and fenced or indented code are excluded. The panel displays
the original line as text. It marks missing provenance when it cannot locate
the line in the latest 50 revisions within 90 days.

| Choice           | Effect on the next Agent memory load                                                                                                               |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| Keep one         | The selected fact applies across this Agent.                                                                                                       |
| Use both by Room | The selected fact applies in this shared Room. The other applies in other Rooms, Tasks and documents. Open the Agent from the intended Room first. |
| Correct both     | Enter a complete replacement fact. It takes the place of the reviewed lines.                                                                       |
| Decide later     | Both facts remain available. Undo the deferral to review again.                                                                                    |

Use **Cancel** before saving or **Undo decision** afterward. A saved choice
locks its sources against edits and background consolidation. The editor
retains the originals for review. Undo releases the choice without restoring
an old snapshot or discarding unrelated edits. Explicit forget takes priority
and clears affected decisions. If the revision changed elsewhere, reload and
review the latest facts.

## Boundaries

Decisions are local to one Agent's working memory. They do not rewrite past
messages, personal knowledge or another Agent's memory. They apply when
the read-only memory files are next prepared. A running conversation may
already contain previous information. The runtime filters literal copies
of excluded values in summaries and journals. Paraphrases require separate
review. No model call, additional activation request or database migration
is needed.

The existing sponsor API stores a review under the same revision check as
a memory edit. TeamHub derives source identities from the Agent, section,
field and normalized value. Only the maintenance coordinator requests the
source view. Older runtimes without Room context see the default choice.
Update TeamHub and Node Services together for Room-specific behavior.
