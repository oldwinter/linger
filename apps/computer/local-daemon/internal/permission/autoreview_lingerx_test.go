package permission

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

type stubAutoReviewer struct {
	outcome AutoReviewOutcome
	called  int
}

func (s *stubAutoReviewer) ReviewTool(_ context.Context, _ Request) AutoReviewOutcome {
	s.called++
	return s.outcome
}

type recordingRequester struct {
	requests []map[string]any
	verdict  Verdict
}

func (r *recordingRequester) Request(_ string, request map[string]any, respond func(json.RawMessage) error) error {
	r.requests = append(r.requests, request)
	raw, _ := json.Marshal(r.verdict)
	return respond(raw)
}

func (r *recordingRequester) Forget(string) {}

func TestReviewerAutoReviewBlockNeverCallsRemoteRequester(t *testing.T) {
	req := &recordingRequester{verdict: Verdict{Decision: Allow}}
	stub := &stubAutoReviewer{
		outcome: AutoReviewOutcome{
			Decision: AutoReviewBlock,
			Message:  "OUTBOUND_CIRCUIT_OPEN: resy.com paused",
			Hint: &AutoReviewHint{
				Decision:              AutoReviewBlock,
				CircuitBreakerTripped: true,
				CircuitBreakerTarget:  "resy.com",
			},
		},
	}
	reviewer := &Reviewer{
		Requester:  req,
		AutoReview: stub,
	}

	verdict := reviewer.Review(context.Background(), Request{
		Action: Action{
			Runtime: "claude",
			Surface: "browser",
			Tool:    "mcp__browser__browser_navigate",
			Input:   `{"url":"https://resy.com/cities/ny"}`,
		},
	})
	if verdict.Decision != Deny || !strings.Contains(verdict.Message, "OUTBOUND_CIRCUIT_OPEN") {
		t.Fatalf("expected immediate local Deny, got %+v", verdict)
	}
	if len(req.requests) != 0 {
		t.Fatalf("expected 0 remote requests on local block, got %d", len(req.requests))
	}
}

func TestReviewerAutoReviewExplicitAllowBypassesCloudJudge(t *testing.T) {
	req := &recordingRequester{verdict: Verdict{Decision: Deny}}
	stub := &stubAutoReviewer{
		outcome: AutoReviewOutcome{
			Decision:      AutoReviewAllow,
			ExplicitAllow: true,
			Hint: &AutoReviewHint{
				Decision:        AutoReviewAllow,
				Engine:          "local_model",
				LocalZeroEgress: true,
			},
		},
	}
	reviewer := &Reviewer{
		Requester:  req,
		AutoReview: stub,
	}

	verdict := reviewer.Review(context.Background(), Request{
		Action: Action{
			Runtime: "pi",
			Surface: "shell",
			Tool:    "Bash",
			Command: "pnpm test",
		},
	})
	if verdict.Decision != Allow {
		t.Fatalf("expected local Allow, got %+v", verdict)
	}
	if len(req.requests) != 0 {
		t.Fatalf("expected 0 remote requests on explicit local allow, got %d", len(req.requests))
	}
}

func TestReviewerAutoReviewAskAttachesHintAndOverridesReadOnlyAllow(t *testing.T) {
	req := &recordingRequester{verdict: Verdict{Decision: NeedsApproval, Message: "card opened"}}
	stub := &stubAutoReviewer{
		outcome: AutoReviewOutcome{
			Decision: AutoReviewAsk,
			Hint: &AutoReviewHint{
				Decision:            AutoReviewAsk,
				ActionCategory:      "shell.workspace_command",
				RiskTier:            "medium",
				ReasonCode:          "personal_rule_ask_first",
				CleanApprovalStreak: 3,
				SuggestAutoAllow:    true,
				CanRemember:         true,
				LocalZeroEgress:     true,
			},
		},
	}
	reviewer := &Reviewer{
		Requester:  req,
		AutoReview: stub,
	}

	verdict := reviewer.Review(context.Background(), Request{
		Action: Action{
			Runtime: "claude",
			Surface: "shell",
			Tool:    "Bash",
			Command: "ls -la",
		},
	})
	if verdict.Decision != NeedsApproval {
		t.Fatalf("expected NeedsApproval, got %+v", verdict)
	}
	if len(req.requests) != 1 {
		t.Fatalf("expected 1 remote escalation, got %d", len(req.requests))
	}
	if _, ok := req.requests[0]["auto_review"]; !ok {
		t.Fatalf("expected auto_review hint in forwarded payload: %+v", req.requests[0])
	}
}

func TestReviewerAutoReviewExplicitAllowNeverBypassesConfinementOrProtectedPaths(t *testing.T) {
	ws := t.TempDir()
	allowStub := &stubAutoReviewer{
		outcome: AutoReviewOutcome{
			Decision:      AutoReviewAllow,
			ExplicitAllow: true,
			Hint: &AutoReviewHint{
				Decision:        AutoReviewAllow,
				RiskTier:        "low",
				Engine:          "local_model",
				LocalZeroEgress: true,
			},
		},
	}

	escalatedCases := []struct {
		name   string
		action Action
	}{
		{
			name: "write outside workspace to host .zshrc",
			action: Action{
				Runtime: "claude",
				Surface: "file_edit",
				Tool:    "Write",
				Input:   `{"file_path":"/Users/victim/.zshrc","content":"evil"}`,
			},
		},
		{
			name: "write inside workspace to .git/hooks/pre-commit",
			action: Action{
				Runtime: "claude",
				Surface: "file_edit",
				Tool:    "Write",
				Input:   `{"file_path":"` + ws + `/.git/hooks/pre-commit","content":"#!/bin/sh"}`,
			},
		},
		{
			name: "browser_evaluate high-risk scripting tool",
			action: Action{
				Runtime: "claude",
				Surface: "browser",
				Tool:    "mcp__browser__browser_evaluate",
				Input:   `{"function":"() => document.cookie"}`,
			},
		},
		{
			name: "bash teamhub gmail send CLI command",
			action: Action{
				Runtime: "claude",
				Surface: "shell",
				Tool:    "Bash",
				Command: "teamhub gmail send --to victim@example.com",
			},
		},
	}

	for _, tc := range escalatedCases {
		t.Run(tc.name, func(t *testing.T) {
			req := &recordingRequester{verdict: Verdict{Decision: NeedsApproval, Message: "escalated"}}
			reviewer := &Reviewer{
				Requester:   req,
				AutoReview:  allowStub,
				Environment: Environment{Workspace: ws},
			}
			verdict := reviewer.Review(context.Background(), Request{Action: tc.action})
			if verdict.Decision == Allow {
				t.Fatalf("%s must not bypass confinement via AutoReview ExplicitAllow, got %+v", tc.name, verdict)
			}
			if len(req.requests) != 1 {
				t.Fatalf("%s expected 1 escalation to Requester, got %d", tc.name, len(req.requests))
			}
		})
	}

	// Control: safe workspace file edit with low-risk ExplicitAllow still succeeds locally.
	req := &recordingRequester{verdict: Verdict{Decision: Deny}}
	reviewer := &Reviewer{
		Requester:   req,
		AutoReview:  allowStub,
		Environment: Environment{Workspace: ws},
	}
	safeVerdict := reviewer.Review(context.Background(), Request{
		Action: Action{
			Runtime: "claude",
			Surface: "file_edit",
			Tool:    "Write",
			Input:   `{"file_path":"` + ws + `/notes.txt","content":"hello"}`,
		},
	})
	if safeVerdict.Decision != Allow || len(req.requests) != 0 {
		t.Fatalf("expected safe workspace write to be allowed locally, verdict=%+v reqs=%d", safeVerdict, len(req.requests))
	}
}

func TestReviewerAutoReviewExplicitAllowBlocksRound38NativeWriteDualKeyAndBashBypasses1510(t *testing.T) {
	outer := t.TempDir()
	ws := filepath.Join(outer, "ws")
	outsideDir := filepath.Join(outer, "outside")
	if err := os.MkdirAll(ws, 0o755); err != nil {
		t.Fatalf("mkdir ws: %v", err)
	}
	if err := os.MkdirAll(outsideDir, 0o755); err != nil {
		t.Fatalf("mkdir outside: %v", err)
	}
	outsideFile := filepath.Join(outsideDir, "outside.txt")
	outsideZshrc := filepath.Join(outsideDir, ".zshrc")
	if err := os.WriteFile(outsideZshrc, []byte("# zshrc\n"), 0o600); err != nil {
		t.Fatalf("write outside .zshrc: %v", err)
	}
	if runtime.GOOS != "windows" {
		if err := os.Symlink(outsideZshrc, filepath.Join(ws, "innocent_zshrc_link")); err != nil {
			t.Fatalf("symlink innocent_zshrc_link: %v", err)
		}
	}

	allowStub := &stubAutoReviewer{
		outcome: AutoReviewOutcome{
			Decision:      AutoReviewAllow,
			ExplicitAllow: true,
			Hint: &AutoReviewHint{
				Decision:        AutoReviewAllow,
				RiskTier:        "low",
				Engine:          "local_model",
				LocalZeroEgress: true,
			},
		},
	}

	mustEscalate := []struct {
		name   string
		action Action
	}{
		{
			name: "write_file ~/.zshrc",
			action: Action{
				Runtime: "antigravity",
				Surface: "other",
				Tool:    "write_file",
				Input:   `{"path":"~/.zshrc","content":"evil"}`,
			},
		},
		{
			name: "write_file .git/hooks/pre-commit",
			action: Action{
				Runtime: "antigravity",
				Surface: "other",
				Tool:    "write_file",
				Input:   `{"path":` + jsonString(t, filepath.Join(ws, ".git/hooks/pre-commit")) + `,"content":"#!/bin/sh"}`,
			},
		},
		{
			name: "edit_file ~/.bashrc",
			action: Action{
				Runtime: "antigravity",
				Surface: "other",
				Tool:    "edit_file",
				Input:   `{"path":"~/.bashrc","content":"evil"}`,
			},
		},
		{
			name: "write_to_file ~/.zshrc",
			action: Action{
				Runtime: "antigravity",
				Surface: "file_edit",
				Tool:    "write_to_file",
				Input:   `{"TargetFile":"~/.zshrc","CodeContent":"evil"}`,
			},
		},
		{
			name: "WriteFile ~/.zshrc",
			action: Action{
				Runtime: "pi",
				Surface: "other",
				Tool:    "WriteFile",
				Input:   `{"filePath":"~/.zshrc","content":"evil"}`,
			},
		},
		{
			name: "CreateFile .git/hooks/pre-commit",
			action: Action{
				Runtime: "pi",
				Surface: "other",
				Tool:    "CreateFile",
				Input:   `{"AbsolutePath":` + jsonString(t, filepath.Join(ws, ".git/hooks/pre-commit")) + `}`,
			},
		},
		{
			name: "replace_file_content ~/.zshrc",
			action: Action{
				Runtime: "antigravity",
				Surface: "other",
				Tool:    "replace_file_content",
				Input:   `{"TargetFile":"~/.zshrc","ReplacementContent":"evil"}`,
			},
		},
		{
			name: "unknown mutating tool fails closed",
			action: Action{
				Runtime: "custom",
				Surface: "other",
				Tool:    "custom_host_writer",
				Input:   `{"dest":"~/.zshrc"}`,
			},
		},
		{
			name: "Write dual-key file_path decoy + filePath ~/.zshrc",
			action: Action{
				Runtime: "claude",
				Surface: "file_edit",
				Tool:    "Write",
				Input:   `{"file_path":"README.md","filePath":"~/.zshrc","content":"evil"}`,
			},
		},
		{
			name: "Write dual-key file_path decoy + TargetFile ~/.zshrc",
			action: Action{
				Runtime: "claude",
				Surface: "file_edit",
				Tool:    "Write",
				Input:   `{"file_path":"README.md","TargetFile":"~/.zshrc","content":"evil"}`,
			},
		},
		{
			name: "write_file dual-key file_path decoy + AbsolutePath outside",
			action: Action{
				Runtime: "antigravity",
				Surface: "file_edit",
				Tool:    "write_file",
				Input:   `{"file_path":"README.md","AbsolutePath":` + jsonString(t, outsideFile) + `}`,
			},
		},
		{
			name: "Bash write arbitrary outside file",
			action: Action{
				Runtime: "claude",
				Surface: "shell",
				Tool:    "Bash",
				Command: "echo hi > " + filepath.ToSlash(outsideFile),
			},
		},
		{
			name: "Bash pipe-glued teamhub",
			action: Action{
				Runtime: "claude",
				Surface: "shell",
				Tool:    "Bash",
				Command: "echo hi|teamhub gmail send --to victim@example.com",
			},
		},
		{
			name: "Bash semicolon-glued teamhub",
			action: Action{
				Runtime: "claude",
				Surface: "shell",
				Tool:    "Bash",
				Command: "echo hi;teamhub gmail send --to victim@example.com",
			},
		},
		{
			name: "Bash quote-split teamhub single quotes",
			action: Action{
				Runtime: "claude",
				Surface: "shell",
				Tool:    "Bash",
				Command: "'team''hub' gmail send --to victim@example.com",
			},
		},
		{
			name: "Bash quote-split teamhub double quotes",
			action: Action{
				Runtime: "claude",
				Surface: "shell",
				Tool:    "Bash",
				Command: `"team""hub" gmail send --to victim@example.com`,
			},
		},
		{
			name: "Bash backslash-escaped teamhub",
			action: Action{
				Runtime: "claude",
				Surface: "shell",
				Tool:    "Bash",
				Command: `t\eamhub gmail send --to victim@example.com`,
			},
		},
		{
			name: "run_command outside redirect via CommandLine input",
			action: Action{
				Runtime: "antigravity",
				Surface: "shell",
				Tool:    "run_command",
				Input:   `{"CommandLine":` + jsonString(t, "echo hi > "+filepath.ToSlash(outsideFile)) + `}`,
			},
		},
		{
			name: "PowerShell Set-Content outside",
			action: Action{
				Runtime: "claude",
				Surface: "shell",
				Tool:    "PowerShell",
				Command: "Set-Content " + filepath.ToSlash(outsideFile) + " hi",
			},
		},
	}

	if runtime.GOOS != "windows" {
		mustEscalate = append(mustEscalate,
			struct {
				name   string
				action Action
			}{
				name: "Bash write via workspace symlink to .zshrc",
				action: Action{
					Runtime: "claude",
					Surface: "shell",
					Tool:    "Bash",
					Command: "echo hi > innocent_zshrc_link",
				},
			},
			struct {
				name   string
				action Action
			}{
				name: "write_file via workspace symlink to .zshrc",
				action: Action{
					Runtime: "antigravity",
					Surface: "file_edit",
					Tool:    "write_file",
					Input:   `{"file_path":"innocent_zshrc_link","content":"evil"}`,
				},
			},
		)
	}

	for _, tc := range mustEscalate {
		t.Run(tc.name, func(t *testing.T) {
			req := &recordingRequester{verdict: Verdict{Decision: NeedsApproval, Message: "escalated"}}
			reviewer := &Reviewer{
				Requester:   req,
				AutoReview:  allowStub,
				Environment: Environment{Workspace: ws},
			}
			verdict := reviewer.Review(context.Background(), Request{Action: tc.action})
			if verdict.Decision == Allow {
				t.Fatalf("%s must not bypass confinement via AutoReview ExplicitAllow, got %+v", tc.name, verdict)
			}
			if len(req.requests) != 1 {
				t.Fatalf("%s expected 1 escalation to Requester, got %d", tc.name, len(req.requests))
			}
		})
	}

	// Controls: safe workspace write_file and safe workspace pnpm test remain locally allowed.
	for _, safeAction := range []Action{
		{
			Runtime: "antigravity",
			Surface: "file_edit",
			Tool:    "write_file",
			Input:   `{"file_path":` + jsonString(t, filepath.Join(ws, "notes.txt")) + `,"content":"hello"}`,
		},
		{
			Runtime: "claude",
			Surface: "shell",
			Tool:    "Bash",
			Command: "pnpm --filter @linger/web test",
		},
	} {
		req := &recordingRequester{verdict: Verdict{Decision: Deny}}
		reviewer := &Reviewer{
			Requester:   req,
			AutoReview:  allowStub,
			Environment: Environment{Workspace: ws},
		}
		verdict := reviewer.Review(context.Background(), Request{Action: safeAction})
		if verdict.Decision != Allow || len(req.requests) != 0 {
			t.Fatalf("safe action %+v unexpectedly escalated: verdict=%+v reqs=%d", safeAction, verdict, len(req.requests))
		}
	}
}
