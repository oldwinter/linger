package document

import (
	"errors"
	"strings"
	"testing"
)

func boolPtr(v bool) *bool { return &v }

func TestEvaluateAndAdaptWikiDevSourceAgentReport(t *testing.T) {
	t.Parallel()

	policy := DefaultWikiDevSourcePolicy("tenant_1", "actor_1")
	body := "The architecture audit confirmed PostgreSQL River handles Wiki refresh retries without a parallel message broker."

	adapted, err := EvaluateAndAdaptWikiDevSource(policy, IngestWikiDevSourceInput{
		Kind:        WikiDevSourceAgentReport,
		SourceID:    "audit-2026-12",
		Title:       "Wiki Refresh Architecture Audit",
		Filename:    "reports/architecture-audit.md",
		Content:     body,
		Author:      "Architecture Evolver",
		ProjectSlug: "lingerx",
		SourceURL:   "https://github.com/oldwinter/linger/pull/504",
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !adapted.Admitted {
		t.Fatalf("expected agent report admitted, got rejected=%q", adapted.RejectionReason)
	}
	if !strings.HasPrefix(adapted.SourceKey, "dev:agent_report:audit-2026-12-") {
		t.Fatalf("unexpected SourceKey=%q", adapted.SourceKey)
	}
	if adapted.Filename != "architecture-audit.md" {
		t.Fatalf("Filename=%q, want architecture-audit.md", adapted.Filename)
	}
	for _, want := range []string{
		"# Wiki Refresh Architecture Audit",
		"- Source Kind: agent_report",
		"- Author: Architecture Evolver",
		"- Project: lingerx",
		body,
	} {
		if !strings.Contains(adapted.Markdown, want) {
			t.Fatalf("adapted markdown missing %q:\n%s", want, adapted.Markdown)
		}
	}
}

func TestEvaluateAndAdaptWikiDevSourceNoiseAndDraftRejections(t *testing.T) {
	t.Parallel()

	policy := DefaultWikiDevSourcePolicy("tenant_1", "actor_1")
	policy.BlockedExtensions = []string{"snap"}
	prose := "Detailed engineering analysis explaining why memory pressure spikes under concurrent local inference."

	cases := []struct {
		name       string
		input      IngestWikiDevSourceInput
		wantReason WikiDevSourceRejectionReason
	}{
		{
			name: "patch extension rejected",
			input: IngestWikiDevSourceInput{
				Kind:     WikiDevSourceAgentReport,
				Title:    "Diff artifact",
				Filename: "changes.patch",
				Content:  prose,
			},
			wantReason: WikiDevRejectBlockedExtension,
		},
		{
			name: "custom blocked extension rejected",
			input: IngestWikiDevSourceInput{
				Kind:     WikiDevSourceAgentReport,
				Title:    "Snapshot dump",
				Filename: "memory.snap",
				Content:  prose,
			},
			wantReason: WikiDevRejectBlockedExtension,
		},
		{
			name: "binary nul byte rejected",
			input: IngestWikiDevSourceInput{
				Kind:     WikiDevSourceAgentReport,
				Title:    "Binary blob",
				Filename: "report.md",
				Content:  prose + "\x00binary",
			},
			wantReason: WikiDevRejectNoisePatchOrBinary,
		},
		{
			name: "raw unified diff rejected",
			input: IngestWikiDevSourceInput{
				Kind:     WikiDevSourceAgentReport,
				Title:    "Raw patch body",
				Filename: "notes.md",
				Content: strings.Join([]string{
					"diff --git a/main.go b/main.go",
					"index 1111111..2222222 100644",
					"--- a/main.go",
					"+++ b/main.go",
					"@@ -1,3 +1,4 @@",
					"-oldLine()",
					"+newLine()",
					"+secondLine()",
				}, "\n"),
			},
			wantReason: WikiDevRejectNoisePatchOrBinary,
		},
		{
			name: "explicit unfinalized flag rejected",
			input: IngestWikiDevSourceInput{
				Kind:      WikiDevSourceAgentReport,
				Title:     "WIP notes",
				Filename:  "audit.md",
				Content:   prose,
				Finalized: boolPtr(false),
			},
			wantReason: WikiDevRejectNotFinalized,
		},
		{
			name: "draft filename rejected",
			input: IngestWikiDevSourceInput{
				Kind:     WikiDevSourceAgentReport,
				Title:    "Draft design",
				Filename: "draft-architecture.md",
				Content:  prose,
			},
			wantReason: WikiDevRejectNotFinalized,
		},
		{
			name: "draft frontmatter rejected",
			input: IngestWikiDevSourceInput{
				Kind:     WikiDevSourceAgentReport,
				Title:    "Frontmatter draft",
				Filename: "architecture.md",
				Content:  "---\nstatus: draft\n---\n\n" + prose,
			},
			wantReason: WikiDevRejectNotFinalized,
		},
		{
			name: "insufficient prose when only fenced code",
			input: IngestWikiDevSourceInput{
				Kind:     WikiDevSourceAgentReport,
				Title:    "Code only",
				Filename: "code.md",
				Content:  "OK\n```go\n" + strings.Repeat("fmt.Println(\"hello\")\n", 10) + "```\n",
			},
			wantReason: WikiDevRejectInsufficientProse,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			adapted, err := EvaluateAndAdaptWikiDevSource(policy, tc.input)
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if adapted.Admitted {
				t.Fatalf("expected rejection %q, got admitted", tc.wantReason)
			}
			if adapted.RejectionReason != tc.wantReason {
				t.Fatalf("RejectionReason=%q, want %q", adapted.RejectionReason, tc.wantReason)
			}
		})
	}

	// Allowing unfinalized reports admits draft-named reports.
	relaxedPolicy := policy
	relaxedPolicy.RequireFinalizedReports = false
	adapted, err := EvaluateAndAdaptWikiDevSource(relaxedPolicy, IngestWikiDevSourceInput{
		Kind:      WikiDevSourceAgentReport,
		Title:     "Early design sketch",
		Filename:  "draft-design.md",
		Content:   prose,
		Finalized: boolPtr(false),
	})
	if err != nil || !adapted.Admitted {
		t.Fatalf("expected draft admitted when RequireFinalizedReports=false, got admitted=%v reason=%q err=%v",
			adapted.Admitted, adapted.RejectionReason, err)
	}
}

func TestEvaluateAndAdaptWikiDevSourceGitHubAndWebClip(t *testing.T) {
	t.Parallel()

	policy := DefaultWikiDevSourcePolicy("tenant_1", "actor_1")
	policy.AllowedGitHubRepos = []string{"oldwinter/linger"}
	policy.AllowedWebDomains = []string{"postgresql.org"}

	// Allowed GitHub PR strips fenced diff noise and preserves summary prose.
	prAdapted, err := EvaluateAndAdaptWikiDevSource(policy, IngestWikiDevSourceInput{
		Kind:         WikiDevSourceGitHubPR,
		Title:        "Add Wiki dev source whitelist",
		GitHubRepo:   "https://github.com/OldWinter/Linger.git",
		GitHubNumber: 512,
		GitHubState:  "merged",
		Author:       "oldwinter",
		Labels:       []string{"wiki", "architecture"},
		Content:      "Implemented persistent whitelist table and adapters for high-signal dev sources.\n\n```diff\n-old\n+new\n```\n",
	})
	if err != nil || !prAdapted.Admitted {
		t.Fatalf("expected PR admitted, got admitted=%v reason=%q err=%v", prAdapted.Admitted, prAdapted.RejectionReason, err)
	}
	if prAdapted.SourceKey != "dev:github_pr:oldwinter/linger#512" {
		t.Fatalf("SourceKey=%q", prAdapted.SourceKey)
	}
	if strings.Contains(prAdapted.Markdown, "```diff") {
		t.Fatalf("expected diff fence stripped from PR markdown:\n%s", prAdapted.Markdown)
	}

	// Disallowed GitHub repo rejected.
	deniedPR, err := EvaluateAndAdaptWikiDevSource(policy, IngestWikiDevSourceInput{
		Kind:         WikiDevSourceGitHubIssue,
		Title:        "Unrelated repo issue",
		GitHubRepo:   "other/repo",
		GitHubNumber: 9,
		Content:      "A long enough prose explanation that should still be blocked by repository allowlist.",
	})
	if err != nil || deniedPR.Admitted || deniedPR.RejectionReason != WikiDevRejectRepoNotAllowed {
		t.Fatalf("expected repo_not_allowed, got admitted=%v reason=%q err=%v", deniedPR.Admitted, deniedPR.RejectionReason, err)
	}

	// Allowed web clip subdomain strips script/HTML tags and fragment.
	clipAdapted, err := EvaluateAndAdaptWikiDevSource(policy, IngestWikiDevSourceInput{
		Kind:      WikiDevSourceWebClip,
		Title:     "PostgreSQL Serializable Isolation",
		SourceURL: "https://www.postgresql.org/docs/current/transaction-iso.html#XACT-SERIALIZABLE",
		Content:   "<html><head><script>alert(1)</script><style>body{}</style></head><body><p>Serializable Snapshot Isolation tracks predicate locks &amp; rw-antidependencies safely.</p></body></html>",
	})
	if err != nil || !clipAdapted.Admitted {
		t.Fatalf("expected web clip admitted, got admitted=%v reason=%q err=%v", clipAdapted.Admitted, clipAdapted.RejectionReason, err)
	}
	if strings.Contains(clipAdapted.Markdown, "alert(1)") || strings.Contains(clipAdapted.Markdown, "<p>") {
		t.Fatalf("expected HTML and scripts stripped:\n%s", clipAdapted.Markdown)
	}
	if !strings.Contains(clipAdapted.Markdown, "predicate locks & rw-antidependencies safely.") {
		t.Fatalf("expected unescaped prose in web clip:\n%s", clipAdapted.Markdown)
	}
	if strings.Contains(clipAdapted.Markdown, "#XACT-SERIALIZABLE") {
		t.Fatalf("expected URL fragment stripped:\n%s", clipAdapted.Markdown)
	}

	// Disallowed web domain rejected.
	deniedClip, err := EvaluateAndAdaptWikiDevSource(policy, IngestWikiDevSourceInput{
		Kind:      WikiDevSourceWebClip,
		Title:     "Noise blog",
		SourceURL: "https://spam.example.com/post",
		Content:   "Enough prose text to clear the minimum prose bytes check while failing the domain allowlist.",
	})
	if err != nil || deniedClip.Admitted || deniedClip.RejectionReason != WikiDevRejectDomainNotAllowed {
		t.Fatalf("expected domain_not_allowed, got admitted=%v reason=%q err=%v", deniedClip.Admitted, deniedClip.RejectionReason, err)
	}

	// Disallowed URL scheme rejected as invalid input.
	if _, err := EvaluateAndAdaptWikiDevSource(policy, IngestWikiDevSourceInput{
		Kind:      WikiDevSourceWebClip,
		Title:     "Bad scheme",
		SourceURL: "javascript:alert(1)",
		Content:   "Long enough prose content to test URL scheme validation.",
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for javascript URL, got %v", err)
	}

	// Kind disabled & content too large.
	policy.EnabledKinds = []WikiDevSourceKind{WikiDevSourceAgentReport}
	disabledRes, err := EvaluateAndAdaptWikiDevSource(policy, IngestWikiDevSourceInput{
		Kind:         WikiDevSourceGitHubPR,
		Title:        "Disabled PR",
		GitHubRepo:   "oldwinter/linger",
		GitHubNumber: 1,
		Content:      "Substantive prose content for disabled source kind check.",
	})
	if err != nil || disabledRes.Admitted || disabledRes.RejectionReason != WikiDevRejectKindDisabled {
		t.Fatalf("expected kind_disabled, got admitted=%v reason=%q err=%v", disabledRes.Admitted, disabledRes.RejectionReason, err)
	}

	policy.MaxContentBytes = 1024
	largeRes, err := EvaluateAndAdaptWikiDevSource(policy, IngestWikiDevSourceInput{
		Kind:    WikiDevSourceAgentReport,
		Title:   "Oversized",
		Content: strings.Repeat("word ", 400),
	})
	if err != nil || largeRes.Admitted || largeRes.RejectionReason != WikiDevRejectContentTooLarge {
		t.Fatalf("expected content_too_large, got admitted=%v reason=%q err=%v", largeRes.Admitted, largeRes.RejectionReason, err)
	}
}

func TestNormalizeWikiDevSourcePolicyInput(t *testing.T) {
	t.Parallel()

	got, err := normalizeWikiDevSourcePolicyInput(UpdateWikiDevSourcePolicyInput{
		EnabledKinds: []WikiDevSourceKind{
			WikiDevSourceAgentReport,
			WikiDevSourceAgentReport,
			WikiDevSourceGitHubPR,
		},
		AllowedGitHubRepos:      []string{"https://github.com/OldWinter/Linger.git", "oldwinter/linger"},
		AllowedWebDomains:       []string{"https://Docs.Example.com/guide", "docs.example.com"},
		BlockedExtensions:       []string{".TMP", "tmp", "lock"},
		MaxContentBytes:         DefaultWikiDevSourceMaxContentBytes,
		MinProseBytes:           DefaultWikiDevSourceMinProseBytes,
		RequireFinalizedReports: true,
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(got.EnabledKinds) != 2 || got.EnabledKinds[0] != WikiDevSourceAgentReport || got.EnabledKinds[1] != WikiDevSourceGitHubPR {
		t.Fatalf("unexpected EnabledKinds: %v", got.EnabledKinds)
	}
	if len(got.AllowedGitHubRepos) != 1 || got.AllowedGitHubRepos[0] != "oldwinter/linger" {
		t.Fatalf("unexpected AllowedGitHubRepos: %v", got.AllowedGitHubRepos)
	}
	if len(got.AllowedWebDomains) != 1 || got.AllowedWebDomains[0] != "docs.example.com" {
		t.Fatalf("unexpected AllowedWebDomains: %v", got.AllowedWebDomains)
	}
	if len(got.BlockedExtensions) != 2 || got.BlockedExtensions[0] != "tmp" || got.BlockedExtensions[1] != "lock" {
		t.Fatalf("unexpected BlockedExtensions: %v", got.BlockedExtensions)
	}

	if _, err := normalizeWikiDevSourcePolicyInput(UpdateWikiDevSourcePolicyInput{
		EnabledKinds:    []WikiDevSourceKind{"unknown"},
		MaxContentBytes: DefaultWikiDevSourceMaxContentBytes,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid kind, got %v", err)
	}
	if _, err := normalizeWikiDevSourcePolicyInput(UpdateWikiDevSourcePolicyInput{
		AllowedGitHubRepos: []string{"not-a-repo"},
		MaxContentBytes:    DefaultWikiDevSourceMaxContentBytes,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for invalid repo, got %v", err)
	}
	if _, err := normalizeWikiDevSourcePolicyInput(UpdateWikiDevSourcePolicyInput{
		MaxContentBytes: 512,
	}); !errors.Is(err, ErrInvalidInput) {
		t.Fatalf("expected ErrInvalidInput for small MaxContentBytes, got %v", err)
	}
}
