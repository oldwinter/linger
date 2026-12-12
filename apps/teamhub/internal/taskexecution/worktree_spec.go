package taskexecution

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"unicode"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
)

const (
	maxWorktreeRefLen      = 128
	maxWorktreeHeadSHALen  = 64
	maxWorktreeDiffStatLen = 4096
)

// ValidateWorktreeRef validates a Git branch or ref name supplied for Task worktree isolation.
func ValidateWorktreeRef(value string) error {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" || trimmed != value || len(trimmed) > maxWorktreeRefLen {
		return ErrInvalid
	}
	if strings.HasPrefix(trimmed, "-") || strings.HasPrefix(trimmed, "/") ||
		strings.HasSuffix(trimmed, "/") || strings.HasSuffix(trimmed, ".") {
		return ErrInvalid
	}
	if strings.Contains(trimmed, "..") || strings.Contains(trimmed, "//") ||
		strings.Contains(trimmed, "@{") || trimmed == "@" {
		return ErrInvalid
	}
	for _, r := range trimmed {
		if r <= 0x20 || r == 0x7f || unicode.IsControl(r) || unicode.IsSpace(r) {
			return ErrInvalid
		}
		switch r {
		case '~', '^', ':', '?', '*', '[', '\\':
			return ErrInvalid
		}
	}
	for _, seg := range strings.Split(trimmed, "/") {
		if !isValidWorktreeRefSegment(seg) {
			return ErrInvalid
		}
	}
	return nil
}

func isValidWorktreeRefSegment(seg string) bool {
	if seg == "" || seg == "." || seg == ".." {
		return false
	}
	return !strings.HasPrefix(seg, ".") && !strings.HasSuffix(seg, ".lock")
}

// NormalizeWorktreeSpec validates and normalizes a TaskWorktreeSpec.
func NormalizeWorktreeSpec(spec TaskWorktreeSpec) (TaskWorktreeSpec, error) {
	spec.BaseBranch = strings.TrimSpace(spec.BaseBranch)
	if !spec.Enabled {
		if spec.BaseBranch != "" {
			return TaskWorktreeSpec{}, ErrInvalid
		}
		return TaskWorktreeSpec{}, nil
	}
	if spec.BaseBranch != "" {
		if err := ValidateWorktreeRef(spec.BaseBranch); err != nil {
			return TaskWorktreeSpec{}, err
		}
	}
	return spec, nil
}

func normalizeWorktreeSummary(summary *TaskWorktreeSummary) (*TaskWorktreeSummary, error) {
	if summary == nil {
		return nil, nil
	}
	branch := strings.TrimSpace(summary.Branch)
	headSHA := strings.TrimSpace(summary.HeadSHA)
	diffStat := strings.TrimSpace(summary.DiffStat)
	if branch == "" || len(branch) > maxWorktreeRefLen ||
		headSHA == "" || len(headSHA) > maxWorktreeHeadSHALen ||
		summary.ChangedFilesCount < 0 || summary.ChangedFilesCount > 1_000_000 ||
		len(diffStat) > maxWorktreeDiffStatLen {
		return nil, ErrInvalid
	}
	return &TaskWorktreeSummary{
		Branch:            branch,
		HeadSHA:           headSHA,
		ChangedFilesCount: summary.ChangedFilesCount,
		DiffStat:          diffStat,
		Dirty:             summary.Dirty,
	}, nil
}

func worktreeSummariesEqual(left, right *TaskWorktreeSummary) bool {
	if left == nil && right == nil {
		return true
	}
	if left == nil || right == nil {
		return false
	}
	return *left == *right
}

// AttachWorktreeSpecInTx attaches a validated isolated Git worktree spec onto
// an existing Task generation inside the caller's creation transaction.
func AttachWorktreeSpecInTx(
	ctx context.Context,
	queries *store.Queries,
	taskID, tenantID string,
	generation int64,
	spec TaskWorktreeSpec,
) error {
	normalized, err := NormalizeWorktreeSpec(spec)
	if err != nil {
		return err
	}
	if !normalized.Enabled {
		return nil
	}
	row, err := queries.GetTaskExecutionGeneration(ctx, store.GetTaskExecutionGenerationParams{
		TaskID: taskID, Generation: generation,
	})
	if errors.Is(err, pgx.ErrNoRows) {
		return ErrNotFound
	}
	if err != nil {
		return err
	}
	if row.TenantID != tenantID {
		return ErrNotFound
	}
	var runSpec RunSpecV1
	if err := json.Unmarshal(row.Spec, &runSpec); err != nil {
		return err
	}
	runSpec.Worktree = &normalized
	_, encoded, specHash, err := NormalizeRunSpecV1(runSpec)
	if err != nil {
		return err
	}
	updated, err := queries.UpdateTaskExecutionGenerationSpec(ctx, store.UpdateTaskExecutionGenerationSpecParams{
		TaskID: taskID, TenantID: tenantID, Generation: generation,
		Spec: encoded, SpecHash: specHash,
	})
	if err != nil {
		return err
	}
	if updated != 1 {
		return ErrConflict
	}
	return nil
}

// FormatWorktreeSummaryNote renders a compact, deterministic Git summary block
// appended to the coordinating Meta callback when a Task ran in an isolated worktree.
func FormatWorktreeSummaryNote(summary *TaskWorktreeSummary) string {
	if summary == nil {
		return ""
	}
	header := fmt.Sprintf(
		"[Worktree: branch=%s head=%s changed_files=%d dirty=%t]",
		summary.Branch, summary.HeadSHA, summary.ChangedFilesCount, summary.Dirty,
	)
	if strings.TrimSpace(summary.DiffStat) == "" {
		return header
	}
	return header + "\n" + strings.TrimSpace(summary.DiffStat)
}

// ExtractWorktreeSummaryFromFacts returns the newest worktree_summary recorded
// on a Task generation's fact payloads, or nil if none was reported.
func ExtractWorktreeSummaryFromFacts(facts []Fact) *TaskWorktreeSummary {
	for index := len(facts) - 1; index >= 0; index-- {
		if len(facts[index].Payload) == 0 {
			continue
		}
		var payload struct {
			WorktreeSummary *TaskWorktreeSummary `json:"worktree_summary"`
		}
		if json.Unmarshal(facts[index].Payload, &payload) == nil && payload.WorktreeSummary != nil {
			if normalized, err := normalizeWorktreeSummary(payload.WorktreeSummary); err == nil {
				return normalized
			}
		}
	}
	return nil
}
