# Test a Skill upgrade

On the host computer, sign in as the host owner and open **Settings → Skills**.
In the library, choose a personal Skill bound to an Agent you sponsor, then open
**Test upgrade** on its bound version. To choose a specific Agent, inspect
the binding in the Agent view. Testing supports active, private, single-file
`SKILL.md` packages up to 8,000 characters. Start a local chat model in Local AI Lab
before comparing. There is no fallback to a cloud model.

1. Choose **Add case** and select a past run or enter a sample. The picker lists
   up to 50 of your own accessible messages from the Agent's last 200 completed,
   failed or canceled local runs. It does not assert that a particular Skill ran.
   Only selecting a message loads its text. Attachments and other turns stay out.
2. Review the masked input, enter the expected reply and choose which proposed
   actions should fail the case. Each text field allows up to 2,000 characters.
   Check names, identifiers and other private details manually. Automatic masking
   covers common secrets, email addresses, URLs and home paths and can miss data.
3. **Save locally** keeps up to ten cases in this browser profile, scoped by
   space, account, Agent and Skill. Browser storage is plaintext. Use **Remove**
   to delete a case. **Settings → General → This browser → Clear** asks for
   confirmation before removing the listed preferences and your account's
   saved cases across spaces. Drafts and results disappear when the view closes.
4. Edit the candidate instructions, keep the package name and choose **Compare
   versions**. Each pair uses the same edited input and local model. The model
   receives neither the expectation nor the forbidden-action list. No tool is
   registered or invoked. Proposed actions are model predictions. Native tool
   calls are blocked even if the action was allowed in the case.
5. Check the outputs, elapsed times and failure reasons. Matching is exact and
   case-sensitive after trimming surrounding whitespace. A fail turning into a
   pass is an improvement. A pass turning into a failure is a regression.
   Invalid responses and model failures are inconclusive. **Stop comparison**
   keeps completed pairs visible. Start the local model if needed and compare again.
6. **Reject candidate** discards the draft. **Adopt candidate** requires every
   pair to be conclusive and every candidate to pass. Confirm to publish a new
   immutable version for this Agent. To roll back, reopen **Test upgrade**,
   expand **Restore a saved version**, choose a version and confirm. This keeps
   the binding's current configuration, enabled state and local cases. If the
   binding changed elsewhere, reload and review the current version first.

A simulation evaluates a text reply and reported actions only. Review the actual
instructions before adopting them for normal Agent use.
