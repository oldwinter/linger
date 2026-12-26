package ux

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/linger/herdrcore/transcript"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/provider/redact"
)

// BranchMode selects whether the non-destructive fork includes the anchor
// message ("after") or stops immediately before it ("before").
type BranchMode string

// Supported non-destructive session branch anchor modes.
const (
	BranchModeAfter  BranchMode = "after"
	BranchModeBefore BranchMode = "before"
)

var (
	// ErrInvalidBranchRequest indicates missing or invalid branch request parameters.
	ErrInvalidBranchRequest = errors.New("invalid branch request")
	// ErrBranchAnchorNotFound indicates the requested message_id was not found in the conversation.
	ErrBranchAnchorNotFound = errors.New("branch anchor not found in conversation")
)

// Valid reports whether m is "after" or "before".
func (m BranchMode) Valid() bool {
	return m == BranchModeAfter || m == BranchModeBefore
}

// BranchRequest describes a non-destructive session branch request.
type BranchRequest struct {
	Address   string     `json:"address"`
	MessageID string     `json:"message_id"`
	Mode      BranchMode `json:"mode"`
	Cwd       string     `json:"-"`
	Agent     string     `json:"-"`
	SessionID string     `json:"-"`
	Items     []transcript.Item
}

// BranchPlan holds the redacted context prepared for spawning the forked tab.
type BranchPlan struct {
	BranchID       string     `json:"branch_id"`
	SourceAddress  string     `json:"source_address"`
	MessageID      string     `json:"message_id"`
	Mode           BranchMode `json:"mode"`
	Cwd            string     `json:"cwd"`
	Agent          string     `json:"agent,omitempty"`
	SeedItemCount  int        `json:"seed_item_count"`
	ContextSummary string     `json:"context_summary,omitempty"`
	Labels         map[string]string
	CreatedAt      string `json:"created_at"`
}

// BranchResult is returned after non-destructively forking a conversation into
// a new terminal tab.
type BranchResult struct {
	BranchID      string     `json:"branch_id"`
	SourceAddress string     `json:"source_address"`
	NewAddress    string     `json:"new_address,omitempty"`
	MessageID     string     `json:"message_id"`
	Mode          BranchMode `json:"mode"`
	SeedItemCount int        `json:"seed_item_count"`
	CreatedAt     string     `json:"created_at"`
}

// BuildBranchPlan builds a non-destructive fork plan from the conversation items
// up to messageID (inclusive for "after", exclusive for "before"), redacting
// all summary text so no secret leaks into the forked tab's prompt/labels.
func BuildBranchPlan(req BranchRequest, now time.Time) (BranchPlan, error) {
	addr := strings.TrimSpace(req.Address)
	msgID := strings.TrimSpace(req.MessageID)
	if addr == "" || msgID == "" {
		return BranchPlan{}, fmt.Errorf("%w: address and message_id are required", ErrInvalidBranchRequest)
	}
	if !req.Mode.Valid() {
		return BranchPlan{}, fmt.Errorf("%w: mode must be after or before", ErrInvalidBranchRequest)
	}
	if now.IsZero() {
		now = time.Now()
	}

	cutoff := -1
	for i, item := range req.Items {
		if item.ID == msgID {
			if req.Mode == BranchModeBefore {
				cutoff = i
			} else {
				cutoff = i + 1
			}
			break
		}
	}
	if cutoff < 0 {
		return BranchPlan{}, ErrBranchAnchorNotFound
	}
	seed := req.Items[:cutoff]

	var summaryParts []string
	startIdx := max(0, len(seed)-4)
	for _, item := range seed[startIdx:] {
		if txt := strings.TrimSpace(redact.Text(item.Text)); txt != "" {
			summaryParts = append(summaryParts, clipRunes(txt, 140))
		}
	}

	sum := sha256.Sum256([]byte(fmt.Sprintf("%s|%s|%s|%d", addr, msgID, req.Mode, now.UnixNano())))
	branchID := "br-" + hex.EncodeToString(sum[:8])

	labels := map[string]string{
		"linger.branch_id":      branchID,
		"linger.branch_source":  addr,
		"linger.branch_message": msgID,
		"linger.branch_mode":    string(req.Mode),
	}

	return BranchPlan{
		BranchID:       branchID,
		SourceAddress:  addr,
		MessageID:      msgID,
		Mode:           req.Mode,
		Cwd:            strings.TrimSpace(req.Cwd),
		Agent:          strings.TrimSpace(req.Agent),
		SeedItemCount:  len(seed),
		ContextSummary: clipRunes(strings.Join(summaryParts, " | "), 480),
		Labels:         labels,
		CreatedAt:      now.UTC().Format(time.RFC3339),
	}, nil
}

// ExecuteBranch builds the non-destructive fork plan and invokes launchTab to
// open a fresh terminal tab while leaving the source terminal untouched.
func ExecuteBranch(
	ctx context.Context,
	req BranchRequest,
	now time.Time,
	launchTab func(ctx context.Context, plan BranchPlan) (string, error),
) (BranchResult, error) {
	plan, err := BuildBranchPlan(req, now)
	if err != nil {
		return BranchResult{}, err
	}
	newAddr := ""
	if launchTab != nil {
		newAddr, err = launchTab(ctx, plan)
		if err != nil {
			return BranchResult{}, err
		}
	}
	return BranchResult{
		BranchID:      plan.BranchID,
		SourceAddress: plan.SourceAddress,
		NewAddress:    strings.TrimSpace(newAddr),
		MessageID:     plan.MessageID,
		Mode:          plan.Mode,
		SeedItemCount: plan.SeedItemCount,
		CreatedAt:     plan.CreatedAt,
	}, nil
}
