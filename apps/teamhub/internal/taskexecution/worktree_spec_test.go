package taskexecution

import (
	"encoding/json"
	"errors"
	"strings"
	"testing"
)

func TestNormalizeRunSpecV1WorktreeValidation(t *testing.T) {
	baseSpec := RunSpecV1{
		SchemaVersion:      1,
		ResultAgentActorID: "actor_agent_1",
		AttemptPolicy:      DelegatedAttemptPolicyV1(),
		Worktree: &TaskWorktreeSpec{
			Enabled:    true,
			BaseBranch: "main",
		},
	}
	normalized, encoded, digest, err := NormalizeRunSpecV1(baseSpec)
	if err != nil {
		t.Fatalf("NormalizeRunSpecV1 valid worktree: %v", err)
	}
	if normalized.Worktree == nil || !normalized.Worktree.Enabled || normalized.Worktree.BaseBranch != "main" {
		t.Fatalf("unexpected normalized worktree: %#v", normalized.Worktree)
	}
	if len(encoded) == 0 || len(digest) != 32 {
		t.Fatalf("expected canonical JSON and 32-byte digest")
	}

	// base_branch without enabled=true fails validation.
	badDisabled := baseSpec
	badDisabled.Worktree = &TaskWorktreeSpec{Enabled: false, BaseBranch: "main"}
	if _, _, _, err := NormalizeRunSpecV1(badDisabled); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for base_branch with enabled=false, got %v", err)
	}

	// Git option injection in base_branch fails validation.
	badRef := baseSpec
	badRef.Worktree = &TaskWorktreeSpec{Enabled: true, BaseBranch: "--upload-pack=evil"}
	if _, _, _, err := NormalizeRunSpecV1(badRef); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid for option-injected base_branch, got %v", err)
	}
}

func TestWorktreeSummaryFormattingAndExtraction(t *testing.T) {
	summary := &TaskWorktreeSummary{
		Branch:            "linger/abc123-task",
		HeadSHA:           "deadbeef",
		ChangedFilesCount: 3,
		DiffStat:          "main.go | 10 +++++-----\n1 file changed, 5 insertions(+), 5 deletions(-)",
		Dirty:             true,
	}
	note := FormatWorktreeSummaryNote(summary)
	if !strings.Contains(note, "branch=linger/abc123-task") ||
		!strings.Contains(note, "head=deadbeef") ||
		!strings.Contains(note, "changed_files=3") ||
		!strings.Contains(note, "dirty=true") ||
		!strings.Contains(note, "main.go | 10") {
		t.Fatalf("unexpected formatted note: %q", note)
	}

	payload, err := json.Marshal(map[string]any{"worktree_summary": summary})
	if err != nil {
		t.Fatalf("marshal fact payload: %v", err)
	}
	extracted := ExtractWorktreeSummaryFromFacts([]Fact{
		{ExecutionRevision: 1, Payload: json.RawMessage(`{}`)},
		{ExecutionRevision: 2, Payload: payload},
	})
	if extracted == nil || *extracted != *summary {
		t.Fatalf("extracted = %#v, want %#v", extracted, summary)
	}

	t1 := participantTerminal{AgentRunRef: "run_1", Status: "succeeded", WorktreeSummary: summary}
	copySummary := *summary
	t2 := participantTerminal{AgentRunRef: "run_1", Status: "succeeded", WorktreeSummary: &copySummary}
	if !participantTerminalsEqual(t1, t2) {
		t.Fatalf("expected identical participantTerminals with equal WorktreeSummary to compare equal")
	}
	diffSummary := *summary
	diffSummary.HeadSHA = "11111111"
	t3 := participantTerminal{AgentRunRef: "run_1", Status: "succeeded", WorktreeSummary: &diffSummary}
	if participantTerminalsEqual(t1, t3) {
		t.Fatalf("expected participantTerminals with different WorktreeSummary head_sha to compare unequal")
	}
}
