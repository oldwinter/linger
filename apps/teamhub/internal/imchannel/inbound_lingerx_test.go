package imchannel

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/typedcard"
)

func TestDecideCardVerifiedEmojiReactionOwnerAndDigestGates(t *testing.T) {
	t.Parallel()

	validDigest := "sha256:" + strings.Repeat("a", 64)
	setup := func(remoteUserID string, decideErr error) (*Service, *fakeStore, *fakeDecisions) {
		st := newFakeStore()
		cfg := map[string]any{}
		if remoteUserID != "" {
			cfg["remote_user_id"] = remoteUserID
		}
		cfgBytes, _ := json.Marshal(cfg)
		st.bindings["bind_1"] = store.ImChannelBinding{
			ID:           "bind_1",
			TenantID:     "ten_1",
			AccountID:    "acc_1",
			HumanActorID: "act_1",
			Provider:     "wechat",
			Enabled:      true,
			ConfigJson:   cfgBytes,
		}
		st.decisions["dec_1"] = store.GetIMChannelDecisionStateRow{
			RoomID: "room_channel_wechat",
			Status: "pending",
			Open:   true,
		}
		dec := &fakeDecisions{returnEr: decideErr}
		svc := &Service{
			store:     st,
			decisions: dec,
		}
		return svc, st, dec
	}

	t.Run("bound owner with valid digest approves cleanly", func(t *testing.T) {
		t.Parallel()
		svc, _, dec := setup("owner_wx_1", nil)
		err := svc.DecideCardVerified(context.Background(), "bind_1", "dec_1", VerifiedDecisionInput{
			SenderExternalID: "owner_wx_1",
			Source:           DecisionSourceEmojiReaction,
			Command: typedcard.DecisionAnswerCommand{
				ExpectedVersion:       1,
				Decision:              "approve",
				ExpectedPayloadDigest: validDigest,
			},
		})
		if err != nil {
			t.Fatalf("DecideCardVerified: %v", err)
		}
		if dec.lastID != "dec_1" || !dec.lastCmd.ViaEmojiReaction || dec.lastCmd.ExpectedPayloadDigest != validDigest {
			t.Fatalf("unexpected forwarded command: id=%q cmd=%+v", dec.lastID, dec.lastCmd)
		}
	})

	t.Run("non-owner sender is rejected without calling DecideDecision", func(t *testing.T) {
		t.Parallel()
		svc, _, dec := setup("owner_wx_1", nil)
		err := svc.DecideCardVerified(context.Background(), "bind_1", "dec_1", VerifiedDecisionInput{
			SenderExternalID: "stranger_wx_99",
			Source:           DecisionSourceEmojiReaction,
			Command: typedcard.DecisionAnswerCommand{
				ExpectedVersion:       1,
				Decision:              "approve",
				ExpectedPayloadDigest: validDigest,
			},
		})
		if !errors.Is(err, ErrForbidden) {
			t.Fatalf("err = %v, want ErrForbidden", err)
		}
		if dec.lastID != "" {
			t.Fatalf("DecideDecision must not be called for non-owner, got %q", dec.lastID)
		}
	})

	t.Run("unbound channel rejects emoji reaction fail-closed", func(t *testing.T) {
		t.Parallel()
		svc, _, dec := setup("", nil)
		err := svc.DecideCardVerified(context.Background(), "bind_1", "dec_1", VerifiedDecisionInput{
			SenderExternalID: "owner_wx_1",
			Source:           DecisionSourceEmojiReaction,
			Command: typedcard.DecisionAnswerCommand{
				ExpectedVersion:       1,
				Decision:              "approve",
				ExpectedPayloadDigest: validDigest,
			},
		})
		if !errors.Is(err, ErrForbidden) {
			t.Fatalf("err = %v, want ErrForbidden", err)
		}
		if dec.lastID != "" {
			t.Fatalf("DecideDecision must not be called for unbound channel")
		}
	})

	t.Run("emoji approve without payload_digest is rejected", func(t *testing.T) {
		t.Parallel()
		svc, _, dec := setup("owner_wx_1", nil)
		err := svc.DecideCardVerified(context.Background(), "bind_1", "dec_1", VerifiedDecisionInput{
			SenderExternalID: "owner_wx_1",
			Source:           DecisionSourceEmojiReaction,
			Command: typedcard.DecisionAnswerCommand{
				ExpectedVersion: 1,
				Decision:        "approve",
			},
		})
		if !errors.Is(err, ErrInvalid) {
			t.Fatalf("err = %v, want ErrInvalid", err)
		}
		if dec.lastID != "" {
			t.Fatalf("DecideDecision must not be called without digest")
		}
	})

	t.Run("payload digest mismatch maps to ErrDecisionConflict", func(t *testing.T) {
		t.Parallel()
		svc, _, _ := setup("owner_wx_1", typedcard.ErrPayloadDigestMismatch)
		err := svc.DecideCardVerified(context.Background(), "bind_1", "dec_1", VerifiedDecisionInput{
			SenderExternalID: "owner_wx_1",
			Source:           DecisionSourceEmojiReaction,
			Command: typedcard.DecisionAnswerCommand{
				ExpectedVersion:       1,
				Decision:              "approve",
				ExpectedPayloadDigest: validDigest,
			},
		})
		if !errors.Is(err, ErrDecisionConflict) {
			t.Fatalf("err = %v, want ErrDecisionConflict", err)
		}
	})

	t.Run("emoji deny works for bound owner", func(t *testing.T) {
		t.Parallel()
		svc, _, dec := setup("owner_wx_1", nil)
		err := svc.DecideCardVerified(context.Background(), "bind_1", "dec_1", VerifiedDecisionInput{
			SenderExternalID: "owner_wx_1",
			Source:           DecisionSourceEmojiReaction,
			Command: typedcard.DecisionAnswerCommand{
				ExpectedVersion: 1,
				Decision:        "deny",
			},
		})
		if err != nil {
			t.Fatalf("emoji deny: %v", err)
		}
		if dec.lastCmd.Decision != "deny" || !dec.lastCmd.ViaEmojiReaction {
			t.Fatalf("unexpected deny cmd: %+v", dec.lastCmd)
		}
	})

	t.Run("text_reply and empty source require non-empty bound owner and set ViaIMChannel", func(t *testing.T) {
		t.Parallel()
		for _, src := range []string{DecisionSourceTextReply, ""} {
			svc, _, dec := setup("owner_wx_1", nil)
			if err := svc.DecideCardVerified(context.Background(), "bind_1", "dec_1", VerifiedDecisionInput{
				SenderExternalID: "",
				Source:           src,
				Command: typedcard.DecisionAnswerCommand{
					ExpectedVersion: 1,
					Decision:        "approve",
				},
			}); !errors.Is(err, ErrForbidden) {
				t.Fatalf("source=%q empty sender err=%v, want ErrForbidden", src, err)
			}
			if dec.lastID != "" {
				t.Fatalf("source=%q empty sender unexpectedly called DecideDecision", src)
			}

			if err := svc.DecideCardVerified(context.Background(), "bind_1", "dec_1", VerifiedDecisionInput{
				SenderExternalID: "stranger_wx_99",
				Source:           src,
				Command: typedcard.DecisionAnswerCommand{
					ExpectedVersion: 1,
					Decision:        "approve",
				},
			}); !errors.Is(err, ErrForbidden) {
				t.Fatalf("source=%q wrong sender err=%v, want ErrForbidden", src, err)
			}
			if dec.lastID != "" {
				t.Fatalf("source=%q wrong sender unexpectedly called DecideDecision", src)
			}

			if err := svc.DecideCardVerified(context.Background(), "bind_1", "dec_1", VerifiedDecisionInput{
				SenderExternalID: "owner_wx_1",
				Source:           src,
				Command: typedcard.DecisionAnswerCommand{
					ExpectedVersion:       1,
					Decision:              "approve",
					ExpectedPayloadDigest: validDigest,
				},
			}); err != nil {
				t.Fatalf("source=%q valid owner err=%v", src, err)
			}
			if !dec.lastCmd.ViaIMChannel {
				t.Fatalf("source=%q expected ViaIMChannel=true on forwarded command", src)
			}
		}
	})
}
