package agentauth

import (
	"context"
	"errors"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentcredential"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/idempotency"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/messagecreation"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// RunInbox is derived exclusively from a signed, authorized foreground Run.
// No field is decoded from tool arguments or taken from a workspace profile.
type RunInbox struct {
	ContextKey, RunID, TenantID, ActorID string
	RoomID, InboxID, SourceID            string
}

// ResolveRunInbox is called again under the Run lock in the writing transaction.
// Same-inbox mid-run steers keep the binding anchored to the single initial
// input; cross-inbox steers, multi-initial batches, or invalid/withdrawn
// sources fail closed.
func ResolveRunInbox(ctx context.Context, q *store.Queries, p *agentcredential.Principal) (RunInbox, error) {
	if p == nil || p.RunToken == nil {
		return RunInbox{}, ErrForbidden
	}
	c := p.RunToken
	if c.TenantID == "" || c.AgentID == "" || c.AgentActorID == "" || c.RunID == "" || c.RunID != messagecreation.RunClaim(ctx) || c.ContextKind != "room" ||
		c.ContextID == "" || c.TenantID != p.TenantID || c.AgentID != p.AgentID || c.AgentActorID != p.AgentActorID ||
		c.PolicyMode != agentcredential.PolicyModeDefault || c.ExternalNonOwner {
		return RunInbox{}, ErrForbidden
	}
	key, err := q.GetAgentLocalRunContextKey(ctx, c.RunID)
	if err != nil {
		return RunInbox{}, err
	}
	exec, err := q.GetAgentExecutionContext(ctx, key)
	if err != nil {
		return RunInbox{}, err
	}
	if exec.ContextKind != "meta" || exec.RoomID.String != c.ContextID || exec.TerminatedAt.Valid ||
		exec.AgentActorID != c.AgentActorID || exec.TenantID != c.TenantID || exec.AgentManagementID != c.AgentID {
		return RunInbox{}, ErrForbidden
	}
	run, err := q.GetAgentLocalRun(ctx, store.GetAgentLocalRunParams{ContextKey: key, RunID: c.RunID})
	if err != nil {
		return RunInbox{}, err
	}
	if run.Status != "running" || run.CancellationRequested || run.AttemptCount != 1 ||
		run.VisibilityKind.String != "foreground" || run.PolicyMode != agentcredential.PolicyModeDefault {
		return RunInbox{}, ErrForbidden
	}
	inputs, err := q.ListAgentLocalRunInputs(ctx, c.RunID)
	if err != nil {
		return RunInbox{}, err
	}
	inbox, source, sourceIDs, err := resolveRunInboxInputs(key, inputs)
	if err != nil {
		return RunInbox{}, err
	}
	kind, room, ok := strings.Cut(inbox, ":")
	if !ok || room == "" || !run.StatusRoomID.Valid || run.StatusRoomID.String != room {
		return RunInbox{}, ErrForbidden
	}
	switch kind {
	case "room":
		if room != c.ContextID {
			return RunInbox{}, ErrForbidden
		}
	case "thread":
		thread, err := q.GetAgentSendMessageThreadRoom(ctx, store.GetAgentSendMessageThreadRoomParams{
			ThreadID: room, TenantID: c.TenantID, AgentActorID: c.AgentActorID,
		})
		if err != nil {
			return RunInbox{}, err
		}
		if thread.RoomID != room || thread.ParentRoomID != c.ContextID || thread.TenantID != c.TenantID || thread.AgentID != c.AgentActorID {
			return RunInbox{}, ErrForbidden
		}
	default:
		return RunInbox{}, ErrForbidden
	}
	for _, sourceID := range sourceIDs {
		if err := messagecreation.ValidateAgentReplySource(ctx, q, c.TenantID, room, c.AgentActorID, sourceID); err != nil {
			if errors.Is(err, messagecreation.ErrInvalidReference) {
				return RunInbox{}, ErrForbidden
			}
			return RunInbox{}, err
		}
	}
	return RunInbox{ContextKey: key, RunID: c.RunID, TenantID: c.TenantID, ActorID: c.AgentActorID,
		RoomID: room, InboxID: inbox, SourceID: source}, nil
}

func resolveRunInboxInputs(key string, inputs []store.ListAgentLocalRunInputsRow) (inboxID, initialSourceID string, sourceMessageIDs []string, err error) {
	if len(inputs) == 0 {
		return "", "", nil, ErrForbidden
	}
	var (
		hasInitial bool
		initial    store.ListAgentLocalRunInputsRow
	)
	for _, input := range inputs {
		if input.SourceKind != "inbox" || input.ContextKey != key ||
			!input.SourceInboxID.Valid || input.SourceInboxID.String == "" ||
			!input.SourceMessageID.Valid || input.SourceMessageID.String == "" {
			return "", "", nil, ErrForbidden
		}
		switch input.RunRelation {
		case "initial":
			if hasInitial {
				return "", "", nil, ErrForbidden
			}
			initial = input
			hasInitial = true
		case "steer":
		default:
			return "", "", nil, ErrForbidden
		}
	}
	if !hasInitial {
		return "", "", nil, ErrForbidden
	}
	inboxID = initial.SourceInboxID.String
	initialSourceID = initial.SourceMessageID.String
	sourceMessageIDs = make([]string, 0, len(inputs))
	seen := make(map[string]struct{}, len(inputs))
	for _, input := range inputs {
		if input.SourceInboxID.String != inboxID {
			return "", "", nil, ErrForbidden
		}
		msgID := input.SourceMessageID.String
		if _, dup := seen[msgID]; !dup {
			seen[msgID] = struct{}{}
			sourceMessageIDs = append(sourceMessageIDs, msgID)
		}
	}
	return inboxID, initialSourceID, sourceMessageIDs, nil
}

// Invocation returns one durable slot per action. A different call ID after a restart cannot turn
// an ambiguous outcome into a second Message. Changed content conflicts.
func (b RunInbox) Invocation(action string) string {
	return "agent-invocation-sha256:" + fingerprint("run-communication-v1", b.TenantID, b.ActorID, b.ContextKey, b.RunID, b.RoomID, b.InboxID, b.SourceID, action)
}

// RunMessageOperation identifies the idempotency namespace for native messages.
const RunMessageOperation = "run_communication_message"

// ReceiptKey returns the durable idempotency key for one native action.
func (b RunInbox) ReceiptKey(action string) idempotency.Key {
	if action == "decision" {
		return idempotency.AgentKey(b.ActorID, "createAgentMessage:"+b.RoomID, "run-question-"+b.Invocation(action))
	}
	return idempotency.AgentKey(b.ActorID, RunMessageOperation, IdempotencyKey(RunMessageOperation, b.Invocation(action)))
}

// RequireUnanswered rejects a new write after a legacy delivery, which is never proof of this
// invocation's delivery. Replays are checked before this precondition.
func (b RunInbox) RequireUnanswered(ctx context.Context, q *store.Queries) error {
	replied, err := q.GetAgentLocalRunReplyDelivered(ctx, store.GetAgentLocalRunReplyDeliveredParams{ContextKey: b.ContextKey, RunID: b.RunID})
	if err != nil {
		return err
	}
	if replied {
		return ErrForbidden
	}
	return nil
}
