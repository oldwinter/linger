package permission

import (
	"context"
	"encoding/json"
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
