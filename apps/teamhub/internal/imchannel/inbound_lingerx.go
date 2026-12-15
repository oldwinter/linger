package imchannel

import (
	"context"
	"crypto/subtle"
	"strings"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

const (
	// DecisionSourceTextReply identifies an IM numbered/text card reply.
	DecisionSourceTextReply = "text_reply"
	// DecisionSourceEmojiReaction identifies an IM thumbs-up/thumbs-down reaction approval.
	DecisionSourceEmojiReaction = "emoji_reaction"
)

// VerifiedDecisionInput carries IM channel decision fields with owner identity
// and payload digest verification metadata.
type VerifiedDecisionInput struct {
	SenderExternalID string
	Source           string
	Command          typedcard.DecisionAnswerCommand
}

// DecideCardVerified enforces bound-owner identity and payload_digest locking
// before forwarding an IM channel decision (including emoji reaction approvals)
// to TeamHub's decision engine.
func (s *Service) DecideCardVerified(ctx context.Context, bindingID, decisionID string, input VerifiedDecisionInput) error {
	if s.decisions == nil {
		return ErrUnavailable
	}
	if strings.TrimSpace(decisionID) == "" {
		return ErrInvalid
	}
	source := strings.TrimSpace(input.Source)
	if source != "" && source != DecisionSourceTextReply && source != DecisionSourceEmojiReaction {
		return ErrInvalid
	}
	isEmojiReaction := source == DecisionSourceEmojiReaction
	sender := strings.TrimSpace(input.SenderExternalID)
	if isEmojiReaction {
		if sender == "" {
			return ErrForbidden
		}
		if input.Command.Decision != "approve" && input.Command.Decision != "deny" {
			return ErrInvalid
		}
		if input.Command.Decision == "approve" && !typedcard.IsValidPayloadDigest(input.Command.ExpectedPayloadDigest) {
			return ErrInvalid
		}
		input.Command.ViaEmojiReaction = true
	}

	binding, err := s.loadEnabledBinding(ctx, bindingID)
	if err != nil {
		return err
	}

	expected := strings.TrimSpace(expectedRemoteUserID(binding))
	if isEmojiReaction || sender != "" {
		if expected == "" || sender == "" || subtle.ConstantTimeCompare([]byte(expected), []byte(sender)) != 1 {
			return ErrForbidden
		}
	}

	roomID, _, err := s.resolveChannelRoom(ctx, binding, false)
	if err != nil {
		return err
	}
	return s.submitGuardedDecision(
		ctx,
		binding,
		roomID,
		decisionID,
		expected,
		sender,
		isEmojiReaction || sender != "",
		input.Command,
	)
}

func (s *Service) clearDecisionPendingCard(ctx context.Context, bindingID, decisionID string) {
	params := store.ClearIMChannelPendingCardByDecisionParams{
		ID:         bindingID,
		DecisionID: decisionID,
	}
	_ = s.store.ClearIMChannelPendingCardByDecision(ctx, params)
}
