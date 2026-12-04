package workitem

import (
	"errors"
	"strings"
	"testing"
	"time"
)

func TestNormalizeExternalLinks(t *testing.T) {
	t.Parallel()

	links, err := NormalizeExternalLinks([]ExternalLink{
		{
			Kind:    "pr",
			Label:   "  PR #42  ",
			URL:     " https://github.com/example/repo/pull/42 ",
			Ref:     " feat/needs-you ",
			Status:  " checks_pending ",
			Summary: " Waiting on CI ",
		},
		{
			Kind:   "herdr_terminal",
			Label:  "main-shell",
			Ref:    "comp_1/term_1",
			Status: "blocked",
		},
	})
	if err != nil {
		t.Fatalf("NormalizeExternalLinks() unexpected error: %v", err)
	}
	if len(links) != 2 {
		t.Fatalf("len(links) = %d, want 2", len(links))
	}
	if links[0].Label != "PR #42" || links[0].URL != "https://github.com/example/repo/pull/42" || links[0].Ref != "feat/needs-you" {
		t.Fatalf("unexpected normalized link[0]: %+v", links[0])
	}

	encoded, err := EncodeExternalLinks(links)
	if err != nil {
		t.Fatalf("EncodeExternalLinks() error: %v", err)
	}
	decoded := DecodeExternalLinks(encoded)
	if len(decoded) != 2 || decoded[1].Kind != "herdr_terminal" || decoded[1].Ref != "comp_1/term_1" {
		t.Fatalf("unexpected decoded links: %+v", decoded)
	}
}

func TestNormalizeExternalLinksRejectsInvalidInputs(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name  string
		links []ExternalLink
	}{
		{
			name:  "unknown kind",
			links: []ExternalLink{{Kind: "jira", Label: "ENG-1"}},
		},
		{
			name:  "empty label",
			links: []ExternalLink{{Kind: "pr", Label: "   "}},
		},
		{
			name:  "url kind requires url",
			links: []ExternalLink{{Kind: "url", Label: "Dashboard"}},
		},
		{
			name:  "javascript url rejected",
			links: []ExternalLink{{Kind: "url", Label: "Bad", URL: "javascript:alert(1)"}},
		},
		{
			name:  "control char in ref",
			links: []ExternalLink{{Kind: "worktree", Label: "WT", Ref: "branch\x00name"}},
		},
		{
			name:  "too many links",
			links: make([]ExternalLink, maxExternalLinks+1),
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if _, err := NormalizeExternalLinks(tc.links); !errors.Is(err, ErrInvalid) {
				t.Fatalf("NormalizeExternalLinks(%s) err = %v, want ErrInvalid", tc.name, err)
			}
		})
	}
}

func TestNormalizeTransitionAndWaitingMetadata(t *testing.T) {
	t.Parallel()

	reason := "  Waiting for PR review  "
	source := " github:pr#42 "
	normalized, err := normalizeTransition(TransitionInput{
		ExpectedVersion: 1,
		State:           "waiting",
		WaitReason:      &reason,
		WakeSource:      &source,
	})
	if err != nil {
		t.Fatalf("normalizeTransition(waiting) error: %v", err)
	}
	if normalized.WaitReason == nil || *normalized.WaitReason != "Waiting for PR review" {
		t.Fatalf("WaitReason = %v, want trimmed reason", normalized.WaitReason)
	}
	if normalized.WakeSource == nil || *normalized.WakeSource != "github:pr#42" {
		t.Fatalf("WakeSource = %v, want trimmed source", normalized.WakeSource)
	}

	if _, err := normalizeTransition(TransitionInput{
		ExpectedVersion: 1,
		State:           "in_progress",
		WaitReason:      &reason,
	}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("wait_reason on non-waiting transition err = %v, want ErrInvalid", err)
	}

	tooLong := strings.Repeat("a", maxWaitReasonRunes+1)
	if _, err := normalizeTransition(TransitionInput{
		ExpectedVersion: 1,
		State:           "waiting",
		WaitReason:      &tooLong,
	}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("oversized wait_reason err = %v, want ErrInvalid", err)
	}

	if !transitionAllowed("open", "waiting") || !transitionAllowed("in_progress", "waiting") ||
		!transitionAllowed("waiting", "in_progress") || !transitionAllowed("waiting", "open") ||
		!transitionAllowed("waiting", "resolved") || transitionAllowed("resolved", "waiting") {
		t.Fatalf("unexpected transitionAllowed matrix for waiting state")
	}
}

func TestNormalizeUpdateSnoozeConflict(t *testing.T) {
	t.Parallel()

	until := time.Now().UTC().Add(time.Hour)
	if _, err := normalizeUpdate(UpdateInput{
		ExpectedVersion: 1,
		SnoozedUntil:    &until,
		ClearSnooze:     true,
	}); !errors.Is(err, ErrInvalid) {
		t.Fatalf("snoozed_until + clear_snooze err = %v, want ErrInvalid", err)
	}

	if _, err := normalizeUpdate(UpdateInput{
		ExpectedVersion: 1,
		ClearSnooze:     true,
	}); err != nil {
		t.Fatalf("clear_snooze alone err = %v, want nil", err)
	}
}
