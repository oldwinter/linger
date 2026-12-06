package pairedphone

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/jobs"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilegateway"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/mobilepush"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	// LiveActivityTokenKindPushToStart identifies the APNs push-to-start grant.
	LiveActivityTokenKindPushToStart = "push_to_start"
	// LiveActivityTokenKindActivityUpdate identifies the active Live Activity update grant.
	LiveActivityTokenKindActivityUpdate = "activity_update"
)

// LiveActivityGrantInput holds the validated fields saved for one paired phone's
// Pocket Handoff Live Activity registration.
type LiveActivityGrantInput struct {
	TokenKind      string
	Grant          string
	ActivityID     *string
	HandoffEnabled *bool
}

// DesktopHandoffDispatchInput carries one desktop lock/unlock state transition
// to record and, when eligible, enqueue as a Live Activity push job.
type DesktopHandoffDispatchInput struct {
	AccountID             string
	ComputerID            string
	LockState             string
	DefaultPushServiceURL string
	HostName              string
	RoomID                string
	EventID               string
	DecisionID            string
	ContentState          mobilepush.LiveActivityContentState
	ContentStateJSON      []byte
}

// DesktopHandoffDispatchResult summarizes the persisted transition and whether
// a Live Activity push job was enqueued.
type DesktopHandoffDispatchResult struct {
	HandoffTriggered bool
	Action           string
	Reason           string
}

// SetLiveActivityGrant saves a paired phone's push-to-start or activity-update
// Live Activity grant along with optional activity_id and handoff_enabled flags.
func (s *Service) SetLiveActivityGrant(ctx context.Context, phoneID string, input LiveActivityGrantInput) error {
	var activityID pgtype.Text
	if input.ActivityID != nil {
		activityID = pgtype.Text{String: *input.ActivityID, Valid: true}
	}
	var handoffEnabled pgtype.Bool
	if input.HandoffEnabled != nil {
		handoffEnabled = pgtype.Bool{Bool: *input.HandoffEnabled, Valid: true}
	}

	var (
		rows int64
		err  error
	)
	switch input.TokenKind {
	case LiveActivityTokenKindPushToStart:
		rows, err = s.queries.SetPairedPhonePushToStartGrant(ctx, store.SetPairedPhonePushToStartGrantParams{
			ID:               phoneID,
			PushToStartGrant: input.Grant,
			ActivityID:       activityID,
			HandoffEnabled:   handoffEnabled,
		})
	case LiveActivityTokenKindActivityUpdate:
		rows, err = s.queries.SetPairedPhoneActiveActivityGrant(ctx, store.SetPairedPhoneActiveActivityGrantParams{
			ID:                  phoneID,
			ActiveActivityGrant: input.Grant,
			ActivityID:          activityID,
			HandoffEnabled:      handoffEnabled,
		})
	default:
		return fmt.Errorf("unsupported live activity token kind %q", input.TokenKind)
	}
	if err != nil {
		return fmt.Errorf("save live activity grant: %w", err)
	}
	if rows == 0 {
		return mobilegateway.ErrUnknownPhone
	}
	return nil
}

// ClearLiveActivityGrant clears one token kind or all Live Activity grants for
// phoneID without touching the phone's primary alert push_grant.
func (s *Service) ClearLiveActivityGrant(ctx context.Context, phoneID, tokenKind string) error {
	var err error
	switch tokenKind {
	case LiveActivityTokenKindPushToStart:
		err = s.queries.ClearPairedPhonePushToStartGrant(ctx, phoneID)
	case LiveActivityTokenKindActivityUpdate:
		err = s.queries.ClearPairedPhoneActiveActivityGrant(ctx, phoneID)
	case "":
		err = s.queries.ClearAllPairedPhoneLiveActivityGrants(ctx, phoneID)
	default:
		return fmt.Errorf("unsupported live activity token kind %q", tokenKind)
	}
	if err != nil {
		return fmt.Errorf("clear live activity grant: %w", err)
	}
	return nil
}

// RecordAndDispatchDesktopHandoff persists the desktop lock/unlock state and
// atomically enqueues a Live Activity River job when the transition qualifies:
//   - "locked" with active_count == 0 && needs_you_count == 0 never enqueues a push.
//   - "locked" with active_count > 0 || needs_you_count > 0 enqueues "start" when
//     at least one approved paired phone holds an eligible grant.
//   - "unlocked" checks prior handoff_active before enqueuing "end" to
//     immediately dismiss active Live Activities on eligible paired phones.
func (s *Service) RecordAndDispatchDesktopHandoff(
	ctx context.Context,
	input DesktopHandoffDispatchInput,
) (DesktopHandoffDispatchResult, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return DesktopHandoffDispatchResult{}, fmt.Errorf("begin desktop handoff transition: %w", err)
	}
	defer tx.Rollback(ctx)

	q := store.New(tx)
	computerID := strings.TrimSpace(input.ComputerID)
	contentJSON := input.ContentStateJSON
	if len(contentJSON) == 0 {
		contentJSON = []byte("{}")
	}

	switch input.LockState {
	case "locked":
		if input.ContentState.ActiveCount <= 0 && input.ContentState.NeedsYouCount <= 0 {
			if err := q.UpsertDesktopHandoffState(ctx, store.UpsertDesktopHandoffStateParams{
				AccountID:     input.AccountID,
				ComputerID:    computerID,
				LockState:     "locked",
				HandoffActive: false,
				ContentState:  []byte("{}"),
			}); err != nil {
				return DesktopHandoffDispatchResult{}, fmt.Errorf("record idle desktop handoff state: %w", err)
			}
			if err := tx.Commit(ctx); err != nil {
				return DesktopHandoffDispatchResult{}, fmt.Errorf("commit idle desktop handoff state: %w", err)
			}
			return DesktopHandoffDispatchResult{
				HandoffTriggered: false,
				Action:           "noop",
				Reason:           "idle",
			}, nil
		}

		targets, err := q.ListLiveActivityTargetsForAccount(ctx, input.AccountID)
		if err != nil {
			return DesktopHandoffDispatchResult{}, fmt.Errorf("list live activity targets: %w", err)
		}
		hasTarget := mobilepush.HasEligibleLiveActivityTarget(targets, mobilepush.LiveActivityEventStart, input.DefaultPushServiceURL)
		if err := q.UpsertDesktopHandoffState(ctx, store.UpsertDesktopHandoffStateParams{
			AccountID:     input.AccountID,
			ComputerID:    computerID,
			LockState:     "locked",
			HandoffActive: hasTarget,
			ContentState:  contentJSON,
		}); err != nil {
			return DesktopHandoffDispatchResult{}, fmt.Errorf("record locked desktop handoff state: %w", err)
		}
		if !hasTarget {
			if err := tx.Commit(ctx); err != nil {
				return DesktopHandoffDispatchResult{}, fmt.Errorf("commit locked desktop handoff state: %w", err)
			}
			return DesktopHandoffDispatchResult{
				HandoffTriggered: false,
				Action:           "noop",
				Reason:           "no_registered_phone",
			}, nil
		}

		args := mobilepush.LiveActivityArgs{
			AccountID:      input.AccountID,
			Event:          mobilepush.LiveActivityEventStart,
			RoomID:         input.RoomID,
			EventID:        input.EventID,
			DecisionID:     input.DecisionID,
			HostName:       input.HostName,
			AttributesType: mobilepush.DefaultLiveActivityAttributesType,
			ContentState:   mobilepush.SanitizeLiveActivityContentState(input.ContentState),
		}
		opts := args.InsertOpts()
		if err := jobs.InsertTx(ctx, tx, args, &opts); err != nil {
			return DesktopHandoffDispatchResult{}, fmt.Errorf("enqueue live activity start job: %w", err)
		}
		if err := tx.Commit(ctx); err != nil {
			return DesktopHandoffDispatchResult{}, fmt.Errorf("commit live activity start job: %w", err)
		}
		return DesktopHandoffDispatchResult{
			HandoffTriggered: true,
			Action:           "start",
		}, nil

	case "unlocked":
		prevState, prevErr := q.GetDesktopHandoffState(ctx, store.GetDesktopHandoffStateParams{
			AccountID:  input.AccountID,
			ComputerID: computerID,
		})
		if prevErr != nil && !errors.Is(prevErr, pgx.ErrNoRows) {
			return DesktopHandoffDispatchResult{}, fmt.Errorf("read desktop handoff state: %w", prevErr)
		}
		wasActive := prevErr == nil && prevState.HandoffActive

		if err := q.UpsertDesktopHandoffState(ctx, store.UpsertDesktopHandoffStateParams{
			AccountID:     input.AccountID,
			ComputerID:    computerID,
			LockState:     "unlocked",
			HandoffActive: false,
			ContentState:  []byte("{}"),
		}); err != nil {
			return DesktopHandoffDispatchResult{}, fmt.Errorf("record unlocked desktop handoff state: %w", err)
		}
		if !wasActive {
			if err := tx.Commit(ctx); err != nil {
				return DesktopHandoffDispatchResult{}, fmt.Errorf("commit inactive unlocked desktop handoff state: %w", err)
			}
			return DesktopHandoffDispatchResult{
				HandoffTriggered: false,
				Action:           "noop",
				Reason:           "not_active",
			}, nil
		}

		targets, err := q.ListLiveActivityTargetsForAccount(ctx, input.AccountID)
		if err != nil {
			return DesktopHandoffDispatchResult{}, fmt.Errorf("list live activity targets: %w", err)
		}
		hasTarget := mobilepush.HasEligibleLiveActivityTarget(targets, mobilepush.LiveActivityEventEnd, input.DefaultPushServiceURL)
		if !hasTarget {
			if err := tx.Commit(ctx); err != nil {
				return DesktopHandoffDispatchResult{}, fmt.Errorf("commit unlocked desktop handoff state: %w", err)
			}
			return DesktopHandoffDispatchResult{
				HandoffTriggered: false,
				Action:           "noop",
				Reason:           "no_registered_phone",
			}, nil
		}

		args := mobilepush.LiveActivityArgs{
			AccountID: input.AccountID,
			Event:     mobilepush.LiveActivityEventEnd,
			RoomID:    input.RoomID,
			EventID:   input.EventID,
			HostName:  input.HostName,
			ContentState: mobilepush.LiveActivityContentState{
				State:    "done",
				RiskTier: "none",
			},
		}
		opts := args.InsertOpts()
		if err := jobs.InsertTx(ctx, tx, args, &opts); err != nil {
			return DesktopHandoffDispatchResult{}, fmt.Errorf("enqueue live activity end job: %w", err)
		}
		if err := tx.Commit(ctx); err != nil {
			return DesktopHandoffDispatchResult{}, fmt.Errorf("commit live activity end job: %w", err)
		}
		return DesktopHandoffDispatchResult{
			HandoffTriggered: true,
			Action:           "end",
		}, nil

	default:
		return DesktopHandoffDispatchResult{}, fmt.Errorf("unsupported desktop lock state %q", input.LockState)
	}
}
