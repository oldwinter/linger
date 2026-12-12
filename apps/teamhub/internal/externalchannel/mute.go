package externalchannel

import (
	"context"
	"errors"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/agentauth"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

// LeaveThreadForAgent mutes a linked external thread via Agent CLI, refusing
// calls from an external non-Owner context so an untrusted prompt cannot mute
// its own thread to clear attribution checks.
func (s *Service) LeaveThreadForAgent(
	ctx context.Context,
	authz agentauth.Authorizer,
	token, linkID string,
) (ConversationLink, error) {
	auth, err := authz.Authorize(ctx, token, ActionLeaveExternalThread)
	if err != nil {
		return ConversationLink{}, err
	}
	if err := s.rejectIfExternalNonOwnerContext(ctx, auth); err != nil {
		return ConversationLink{}, err
	}
	if !s.hasDB() {
		return ConversationLink{}, ErrNotFound
	}
	row, err := s.queries().MuteExternalConversationLink(ctx, store.MuteExternalConversationLinkParams{
		ID:             strings.TrimSpace(linkID),
		TenantID:       auth.TenantID,
		AgentActorID:   auth.AgentActorID,
		MutedByActorID: auth.AgentActorID,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return ConversationLink{}, ErrNotFound
	}
	if err != nil {
		return ConversationLink{}, err
	}
	return s.linkFromRow(row), nil
}

// mutedThreadSwallow returns a deterministic 0-token muted outcome when the
// linked external thread is muted and the event cannot unmute it (either a
// non-@mention message or an @mention from an unauthorized sender).
func mutedThreadSwallow(wasMuted bool, linkID string, authorized bool) (InboundOutcome, bool) {
	if !wasMuted {
		return InboundOutcome{}, false
	}
	if !authorized {
		return InboundOutcome{
			Status:       "muted",
			LinkID:       linkID,
			CanAuthorize: false,
			Executed:     false,
		}, true
	}
	return InboundOutcome{}, false
}

// unmuteExternalThreadInTx clears muted_at on an existing external conversation
// link when an authorized human explicitly @mentions the Agent.
func unmuteExternalThreadInTx(
	ctx context.Context,
	txQueries *store.Queries,
	wasMuted bool,
	linkID, tenantID, agentActorID string,
) error {
	if !wasMuted {
		return nil
	}
	_, err := txQueries.UnmuteExternalConversationLink(ctx, store.UnmuteExternalConversationLinkParams{
		ID:           linkID,
		TenantID:     tenantID,
		AgentActorID: agentActorID,
	})
	return err
}
