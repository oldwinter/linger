package vaultmirror

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestRenderAndParseAgentSoul_NeverRedlinesMirror(t *testing.T) {
	agent := AgentMirrorInput{
		ActorID:               "act_writer",
		DisplayName:           "Release Writer",
		Description:           "Draft weekly release summaries",
		AgentType:             "general",
		Status:                "active",
		HelperPurpose:         "ongoing_help",
		HelperRule:            "Deliver Friday afternoon summary",
		ConfigurationRevision: 2,
		Instructions: strings.Join([]string{
			"## Role",
			"Draft weekly release summaries.",
			"",
			"## Never",
			"- Never send externally without my confirmation",
			"- Never fabricate data or metrics",
		}, "\n"),
	}

	rendered, editable, _, err := RenderAgentSoul(agent)
	if err != nil {
		t.Fatalf("RenderAgentSoul: %v", err)
	}
	if !editable {
		t.Fatalf("expected active helper SOUL.md to be editable")
	}
	if !strings.Contains(rendered, "never_rules:") {
		t.Fatalf("expected never_rules in SOUL.md frontmatter, got:\n%s", rendered)
	}
	if !strings.Contains(rendered, "Never send externally without my confirmation") {
		t.Fatalf("expected Never redline text in SOUL.md, got:\n%s", rendered)
	}

	parsed, err := ParseAgentSoul(rendered)
	if err != nil {
		t.Fatalf("ParseAgentSoul: %v", err)
	}
	gotRedlines := ExtractNeverRedlines(parsed.Instructions)
	if len(gotRedlines) != 2 {
		t.Fatalf("expected 2 Never redlines after round-trip, got %v", gotRedlines)
	}

	// Frontmatter-only never_rules edit appends ## Never when body lacks the section.
	frontmatterOnly := strings.Join([]string{
		"---",
		"name: Release Writer",
		"never_rules:",
		"  - Never delete original files",
		"---",
		"",
		"Keep updates crisp.",
	}, "\n")
	parsedFM, err := ParseAgentSoul(frontmatterOnly)
	if err != nil {
		t.Fatalf("ParseAgentSoul frontmatter-only: %v", err)
	}
	if !strings.Contains(parsedFM.Instructions, "## Never\n- Never delete original files") {
		t.Fatalf("expected frontmatter never_rules synced to body, got:\n%s", parsedFM.Instructions)
	}
}

func TestStyleProfile_SaveMirrorApplyAndTimeMachineRollback(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 15, 6, 0, 0, 0, time.UTC)
	backend := newFakeWorkspace()
	svc, _, _ := newTestService(t, backend, func() time.Time { return now })
	ctx := context.Background()

	emptyRec, err := svc.GetStyleProfile(ctx, "acc_owner", "ten_demo")
	if err != nil {
		t.Fatalf("GetStyleProfile empty: %v", err)
	}
	if emptyRec.Exists || emptyRec.MirrorPath != StyleProfileRelativePath {
		t.Fatalf("unexpected empty style profile: %+v", emptyRec)
	}

	v1 := "# Personal Writing Style Profile\n\n## Opening Habits\n- Start straight with the key point.\n"
	savedV1, err := svc.PutStyleProfile(ctx, "acc_owner", "ten_demo", v1)
	if err != nil {
		t.Fatalf("PutStyleProfile v1: %v", err)
	}
	if !savedV1.Exists || !strings.Contains(savedV1.Markdown, "Start straight with the key point.") {
		t.Fatalf("unexpected saved v1: %+v", savedV1)
	}

	mirrorPath := filepath.Join(svc.MirrorDirForOwner("ten_demo", "act_owner"), filepath.FromSlash(StyleProfileRelativePath))
	mirroredBytes, err := os.ReadFile(mirrorPath)
	if err != nil {
		t.Fatalf("expected profile/style-profile.md mirrored on disk: %v", err)
	}
	if !strings.Contains(string(mirroredBytes), "processing_mode: local_only") {
		t.Fatalf("expected local_only frontmatter in mirrored style-profile.md, got:\n%s", string(mirroredBytes))
	}

	// Secret scanning blocks credentials in style-profile.md.
	if _, secErr := svc.PutStyleProfile(ctx, "acc_owner", "ten_demo", "Use token ghp_1234567890abcdef1234567890abcdef1234"); !errors.Is(secErr, ErrSecretBlocked) {
		t.Fatalf("expected ErrSecretBlocked on secret in style-profile.md, got %v", secErr)
	}

	// Update to v2: captures pre_style_edit Time Machine snapshot holding v1.
	now = now.Add(time.Minute)
	v2 := "# Personal Writing Style Profile\n\n## Opening Habits\n- Open with a friendly one-line check-in.\n"
	if _, err := svc.PutStyleProfile(ctx, "acc_owner", "ten_demo", v2); err != nil {
		t.Fatalf("PutStyleProfile v2: %v", err)
	}

	snaps, err := svc.ListSnapshots(ctx, "acc_owner", "ten_demo", SnapshotListFilter{Trigger: string(TriggerPreStyleEdit)})
	if err != nil {
		t.Fatalf("ListSnapshots pre_style_edit: %v", err)
	}
	if len(snaps.Items) < 2 {
		t.Fatalf("expected pre_style_edit snapshots captured, got %d", len(snaps.Items))
	}
	latestPreV2 := snaps.Items[0]

	// Roll back to pre-v2 snapshot via Time Machine -> restores v1!
	now = now.Add(time.Minute)
	restoreRes, err := svc.RestoreSnapshot(ctx, "acc_owner", "ten_demo", latestPreV2.ID, []string{StyleProfileRelativePath}, "")
	if err != nil {
		t.Fatalf("RestoreSnapshot style-profile.md: %v", err)
	}
	if len(restoreRes.AppliedPaths) != 1 || restoreRes.AppliedPaths[0] != StyleProfileRelativePath {
		t.Fatalf("expected style-profile.md restored, got %+v", restoreRes)
	}
	restoredRec, err := svc.GetStyleProfile(ctx, "acc_owner", "ten_demo")
	if err != nil {
		t.Fatalf("GetStyleProfile after restore: %v", err)
	}
	if !strings.Contains(restoredRec.Markdown, "Start straight with the key point.") {
		t.Fatalf("expected v1 restored from Time Machine, got:\n%s", restoredRec.Markdown)
	}

	// External Obsidian edit to profile/style-profile.md applies cleanly back to authority.
	externalEdit := strings.Replace(string(mirroredBytes), "Start straight with the key point.", "Lead with one clear recommendation.", 1)
	if err := os.WriteFile(mirrorPath, []byte(externalEdit), 0o600); err != nil {
		t.Fatalf("write external edit: %v", err)
	}
	now = now.Add(time.Minute)
	applyRes, err := svc.ApplyExternalEdits(ctx, "acc_owner", "ten_demo", []string{StyleProfileRelativePath}, false)
	if err != nil {
		t.Fatalf("ApplyExternalEdits style-profile.md: %v", err)
	}
	if len(applyRes.AppliedPaths) != 1 || applyRes.AppliedPaths[0] != StyleProfileRelativePath {
		t.Fatalf("expected style-profile.md applied, got %+v", applyRes)
	}
	afterApply, err := svc.GetStyleProfile(ctx, "acc_owner", "ten_demo")
	if err != nil {
		t.Fatalf("GetStyleProfile after apply: %v", err)
	}
	if !strings.Contains(afterApply.Markdown, "Lead with one clear recommendation.") {
		t.Fatalf("expected external edit applied, got:\n%s", afterApply.Markdown)
	}
}

func TestStyleProfile_ExactMaxBytesPreservedAndNULRejected(t *testing.T) {
	t.Parallel()
	now := time.Date(2026, 12, 15, 7, 0, 0, 0, time.UTC)
	backend := newFakeWorkspace()
	svc, _, _ := newTestService(t, backend, func() time.Time { return now })
	ctx := context.Background()

	// Exact 16,000-byte style profile must survive PUT, GET, and mirror without silent loss.
	exactMax := strings.Repeat("a", MaxStyleProfileBytes)
	putRec, err := svc.PutStyleProfile(ctx, "acc_owner", "ten_demo", exactMax)
	if err != nil {
		t.Fatalf("PutStyleProfile exact max bytes: %v", err)
	}
	if !putRec.Exists || len(putRec.Markdown) != MaxStyleProfileBytes {
		t.Fatalf("expected PUT to preserve exact %d bytes, got exists=%v len=%d", MaxStyleProfileBytes, putRec.Exists, len(putRec.Markdown))
	}
	getRec, err := svc.GetStyleProfile(ctx, "acc_owner", "ten_demo")
	if err != nil {
		t.Fatalf("GetStyleProfile exact max bytes: %v", err)
	}
	if !getRec.Exists || len(getRec.Markdown) != MaxStyleProfileBytes {
		t.Fatalf("expected GET to preserve exact %d bytes, got exists=%v len=%d", MaxStyleProfileBytes, getRec.Exists, len(getRec.Markdown))
	}
	mirrorPath := filepath.Join(svc.MirrorDirForOwner("ten_demo", "act_owner"), filepath.FromSlash(StyleProfileRelativePath))
	if _, statErr := os.Stat(mirrorPath); statErr != nil {
		t.Fatalf("expected exact 16,000B style-profile.md mirrored on disk: %v", statErr)
	}

	// NUL bytes must be rejected before touching disk.
	if _, err := svc.PutStyleProfile(ctx, "acc_owner", "ten_demo", "tone: concise\x00evil"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("expected ErrInvalid on NUL byte in style-profile.md, got %v", err)
	}
}

func TestExtractNeverRedlinesIgnoresFencedCodeBlocks1500(t *testing.T) {
	t.Parallel()

	withCodeInsideNever := strings.Join([]string{
		"## Never",
		"- Never leak keys",
		"```markdown",
		"# Example heading inside code block",
		"- Not a redline",
		"```",
		"- Never bypass approval gates",
		"~~~md",
		"## Heading inside tilde fence",
		"~~~",
		"- Never send unreviewed drafts",
	}, "\n")
	got := ExtractNeverRedlines(withCodeInsideNever)
	want := []string{
		"Never leak keys",
		"Never bypass approval gates",
		"Never send unreviewed drafts",
	}
	if len(got) != len(want) {
		t.Fatalf("ExtractNeverRedlines(withCodeInsideNever) = %q, want %q", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("ExtractNeverRedlines[%d] = %q, want %q", i, got[i], want[i])
		}
	}

	spoofedInsideRole := strings.Join([]string{
		"## Role",
		"Example:",
		"```markdown",
		"## Never",
		"- Fake redline inside code block",
		"```",
		"~~~~",
		"## Never",
		"- Fake redline inside 4-tilde fence",
		"~~~",
		"- Still inside 4-tilde fence",
		"~~~~",
	}, "\n")
	if gotSpoof := ExtractNeverRedlines(spoofedInsideRole); len(gotSpoof) != 0 {
		t.Fatalf("ExtractNeverRedlines(spoofedInsideRole) = %q, want empty", gotSpoof)
	}

	inlineSpan := "## Never\n- Never print ```secret``` verbatim\n"
	if gotInline := ExtractNeverRedlines(inlineSpan); len(gotInline) != 1 || gotInline[0] != "Never print ```secret``` verbatim" {
		t.Fatalf("ExtractNeverRedlines(inlineSpan) = %q, want inline redline preserved", gotInline)
	}
}
