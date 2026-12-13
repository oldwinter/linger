package ui

import (
	"bytes"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/web-installer/internal/audit"
	"github.com/simplexai-labs/linger/apps/web-installer/internal/manifest"
)

func TestCLIModePromptAndPlanConfirmation(t *testing.T) {
	var out bytes.Buffer
	p := &Presenter{
		In:   strings.NewReader("2\n"),
		Out:  &out,
		Err:  &out,
		Mode: UIModeCLI,
		TTY:  true,
	}
	chosen, err := p.PromptMode(manifest.ModeSimple)
	if err != nil {
		t.Fatalf("PromptMode failed: %v", err)
	}
	if chosen != manifest.ModeExpert {
		t.Fatalf("expected expert mode, got %q", chosen)
	}

	plan := audit.NetworkPlan{
		ReleaseVersion: "0.5.0",
		InstallDir:     "/tmp/lingerx",
		TotalBytes:     4096,
		Components: []audit.PlannedComponent{
			{ID: "core", Label: "Core", SizeBytes: 4096, Domain: "github.com"},
		},
	}

	p.In = strings.NewReader("y\n")
	ok, err := p.ConfirmPlan(plan)
	if err != nil || !ok {
		t.Fatalf("expected ConfirmPlan y -> true, got %v (%v)", ok, err)
	}

	p.In = strings.NewReader("n\n")
	ok, err = p.ConfirmPlan(plan)
	if err != nil || ok {
		t.Fatalf("expected ConfirmPlan n -> false, got %v (%v)", ok, err)
	}
}

func TestVerificationOutputIncludesBadges(t *testing.T) {
	var out bytes.Buffer
	p := &Presenter{Out: &out, Err: &out, Mode: UIModeCLI}
	p.PrintVerified(audit.ComponentAudit{
		ID:           "core",
		Domain:       "github.com",
		SizeBytes:    2048,
		ActualSHA256: strings.Repeat("a", 64),
	})
	text := out.String()
	for _, want := range []string{"Ed25519 OK", "SHA-256 OK", "github.com"} {
		if !strings.Contains(text, want) {
			t.Errorf("expected %q in verification line: %q", want, text)
		}
	}
}
