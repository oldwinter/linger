package opscanvas

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

func findExportedStep(t *testing.T, tpl WorkflowTemplate, stepID string) WorkflowStep {
	t.Helper()
	for _, st := range tpl.Steps {
		if st.ID == stepID {
			return st
		}
	}
	t.Fatalf("step %q not found in exported steps: %+v", stepID, tpl.Steps)
	return WorkflowStep{}
}

func findExportedStepByHint(t *testing.T, tpl WorkflowTemplate, hint string) WorkflowStep {
	t.Helper()
	for _, st := range tpl.Steps {
		if st.AssigneeHint == hint {
			return st
		}
	}
	t.Fatalf("step with assignee_hint %q not found in exported steps: %+v", hint, tpl.Steps)
	return WorkflowStep{}
}

func findExportedHandoff(t *testing.T, tpl WorkflowTemplate, fromID, toID string) WorkflowHandoff {
	t.Helper()
	for _, h := range tpl.Handoffs {
		if h.From == fromID && h.To == toID {
			return h
		}
	}
	t.Fatalf("handoff %s -> %s not found in exported handoffs: %+v", fromID, toID, tpl.Handoffs)
	return WorkflowHandoff{}
}

func assertWorkflowExportRoundTripAndDefaultDiff(t *testing.T, ctx context.Context, svc *Service, scope Scope) WorkflowExportResult {
	t.Helper()
	exp, err := svc.ExportWorkflow(ctx, scope)
	if err != nil {
		t.Fatalf("ExportWorkflow failed: %v", err)
	}
	reparsed, err := ParseWorkflowYAML(exp.YAML)
	if err != nil {
		t.Fatalf("ParseWorkflowYAML round-trip failed: %v\nYAML:\n%s", err, exp.YAML)
	}
	marshaled, sum, err := MarshalWorkflowYAML(reparsed)
	if err != nil {
		t.Fatalf("MarshalWorkflowYAML round-trip failed: %v", err)
	}
	if marshaled != exp.YAML || sum != exp.SHA256 {
		t.Fatalf("exported workflow is not deterministic on round-trip (sha1=%s sha2=%s)", exp.SHA256, sum)
	}

	// Default DiffWorkflow (PreviousYAML == "") must succeed cleanly against the exported live workspace.
	diff, err := svc.DiffWorkflow(ctx, scope, WorkflowDiffInput{
		PreviousYAML: "",
		NextYAML:     exp.YAML,
	})
	if err != nil {
		t.Fatalf("default DiffWorkflow (PreviousYAML empty) failed: %v", err)
	}
	if diff.RiskLevel != WorkflowDiffRiskLow || len(diff.Reasons) != 0 || len(diff.Changes) != 0 {
		t.Fatalf("expected zero-change low-risk self-diff, got level=%s reasons=%+v changes=%+v", diff.RiskLevel, diff.Reasons, diff.Changes)
	}
	if diff.PreviousSHA256 != exp.SHA256 || diff.NextSHA256 != exp.SHA256 {
		t.Fatalf("expected matching self-diff SHAs %s, got prev=%s next=%s", exp.SHA256, diff.PreviousSHA256, diff.NextSHA256)
	}
	return exp
}

func TestExportAndDefaultDiff_MixedYouReviewOutgoingWiresFromSameSource(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 28, 10, 0, 0, 0, time.UTC)

	baseRaw := func() RawState {
		return RawState{
			Rooms: []RoomRecord{
				{ID: "room_team", Name: "Team Room", UpdatedAt: now},
				{ID: "room_exec", Name: "Executive Room", UpdatedAt: now},
			},
			Agents: []AgentRecord{
				{ActorID: "act_writer", DisplayName: "Brief Writer", UpdatedAt: now},
			},
			Tasks: []TaskRecord{
				{ID: "wi_draft", Title: "Prepare Weekly Summary", State: "in_progress", OriginRoomID: "room_team", UpdatedAt: now},
			},
		}
	}

	for _, tc := range []struct {
		name           string
		firstTargetID  string
		firstYouRev    bool
		secondTargetID string
		secondYouRev   bool
	}{
		{
			name:           "reviewed wire first then unreviewed wire",
			firstTargetID:  "room_team",
			firstYouRev:    true,
			secondTargetID: "room_exec",
			secondYouRev:   false,
		},
		{
			name:           "unreviewed wire first then reviewed wire",
			firstTargetID:  "room_exec",
			firstYouRev:    false,
			secondTargetID: "room_team",
			secondYouRev:   true,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var clock time.Time = now
			scope := Scope{AccountID: "acc_owner", TenantID: "ten_2919_mix", HumanActorID: "hum_owner"}
			reader := newFakeReader()
			reader.setRaw(scope.TenantID, baseRaw())
			svc := New(Config{
				Reader:              reader,
				DataRoot:            t.TempDir(),
				HandoffRiskAssessor: &fakeRiskAssessor{},
				Now:                 func() time.Time { return clock },
			})

			if _, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
				Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_writer"},
				Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: tc.firstTargetID},
				Trigger:               HandoffTriggerOnComplete,
				HandoffPromptTemplate: "Share first summary.",
				YouReview:             boolPtr(tc.firstYouRev),
			}); err != nil {
				t.Fatalf("create first wire failed: %v", err)
			}
			clock = clock.Add(time.Minute)
			if _, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
				Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_writer"},
				Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: tc.secondTargetID},
				Trigger:               HandoffTriggerOnComplete,
				HandoffPromptTemplate: "Share second summary.",
				YouReview:             boolPtr(tc.secondYouRev),
			}); err != nil {
				t.Fatalf("create second wire failed: %v", err)
			}

			exp := assertWorkflowExportRoundTripAndDefaultDiff(t, ctx, svc, scope)

			srcStep := findExportedStep(t, exp.Template, "agent_act_writer")
			if srcStep.YouReview {
				t.Fatalf("expected agent_act_writer.YouReview == false for mixed outgoing wires, got true")
			}

			hTeam := findExportedHandoff(t, exp.Template, "agent_act_writer", "room_room_team")
			if hTeam.YouReview == nil || !*hTeam.YouReview {
				t.Fatalf("expected agent_act_writer -> room_room_team YouReview == true, got %v", hTeam.YouReview)
			}
			hExec := findExportedHandoff(t, exp.Template, "agent_act_writer", "room_room_exec")
			if hExec.YouReview == nil || *hExec.YouReview {
				t.Fatalf("expected agent_act_writer -> room_room_exec YouReview == false, got %v", hExec.YouReview)
			}

			// Re-import dry-run must preserve exact per-wire review gates.
			imp, err := svc.ImportWorkflow(ctx, scope, WorkflowImportInput{
				YAML:   exp.YAML,
				DryRun: true,
			})
			if err != nil {
				t.Fatalf("ImportWorkflow dry-run of exported mixed-review YAML failed: %v", err)
			}
			if len(imp.Wires) != 2 {
				t.Fatalf("expected 2 wires on dry-run import, got %d", len(imp.Wires))
			}
			for _, w := range imp.Wires {
				switch w.Target.ID {
				case "room_team":
					if !w.YouReview {
						t.Fatalf("expected room_team wire YouReview == true after re-import")
					}
				case "room_exec":
					if w.YouReview {
						t.Fatalf("expected room_exec wire YouReview == false after re-import")
					}
				default:
					t.Fatalf("unexpected target wire: %+v", w)
				}
			}
		})
	}

	t.Run("all outgoing wires reviewed sets step you_review true even when first seen as target", func(t *testing.T) {
		clock := now
		scope := Scope{AccountID: "acc_owner", TenantID: "ten_2919_all_rev", HumanActorID: "hum_owner"}
		reader := newFakeReader()
		reader.setRaw(scope.TenantID, baseRaw())
		svc := New(Config{
			Reader:              reader,
			DataRoot:            t.TempDir(),
			HandoffRiskAssessor: &fakeRiskAssessor{},
			Now:                 func() time.Time { return clock },
		})

		// Create incoming wire first so agent:act_writer is encountered as a target (youReview=false) before its outgoing wires.
		if _, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "wi_draft"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_writer"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Draft the team briefing.",
			YouReview:             boolPtr(false),
		}); err != nil {
			t.Fatalf("create incoming wire failed: %v", err)
		}
		clock = clock.Add(time.Minute)
		if _, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_writer"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_team"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Post to team room.",
			YouReview:             boolPtr(true),
		}); err != nil {
			t.Fatalf("create outgoing wire 1 failed: %v", err)
		}
		clock = clock.Add(time.Minute)
		if _, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_writer"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "room_exec"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Post to executive room.",
			YouReview:             boolPtr(true),
		}); err != nil {
			t.Fatalf("create outgoing wire 2 failed: %v", err)
		}

		exp := assertWorkflowExportRoundTripAndDefaultDiff(t, ctx, svc, scope)

		if findExportedStep(t, exp.Template, "task_wi_draft").YouReview {
			t.Fatalf("expected task_wi_draft.YouReview == false")
		}
		if !findExportedStep(t, exp.Template, "agent_act_writer").YouReview {
			t.Fatalf("expected agent_act_writer.YouReview == true when all outgoing wires require review")
		}
		if findExportedStep(t, exp.Template, "room_room_team").YouReview {
			t.Fatalf("expected room_room_team.YouReview == false (no outgoing wires)")
		}
		if findExportedStep(t, exp.Template, "room_room_exec").YouReview {
			t.Fatalf("expected room_room_exec.YouReview == false (no outgoing wires)")
		}
	})

	t.Run("imported active template patched to mixed live wire you_review preserves per-handoff review gates", func(t *testing.T) {
		svc, scope := newPhase3TestService(t, baseRaw(), nil)
		multiYAML := `schema_version: "1"
id: multi-out-brief
name: Multi Audience Briefing
steps:
  - id: draft_brief
    name: Draft Brief
    assignee_hint: agent:act_writer
    hand_in: note
    you_review: true
    send_back_limit: 3
    prompt: Draft the weekly highlights note.
  - id: share_team
    name: Share Team
    assignee_hint: room:room_team
    hand_in: note
    you_review: false
    send_back_limit: 3
    prompt: Share highlights in the team room.
  - id: share_exec
    name: Share Executive
    assignee_hint: room:room_exec
    hand_in: document
    you_review: false
    send_back_limit: 3
    prompt: Share highlights in the executive room.
handoffs:
  - from: draft_brief
    to: share_team
    trigger: on_complete
    you_review: true
    send_back_limit: 3
    max_hops: 5
  - from: draft_brief
    to: share_exec
    trigger: on_complete
    you_review: true
    send_back_limit: 3
    max_hops: 5
`
		imp, err := svc.ImportWorkflow(ctx, scope, WorkflowImportInput{YAML: multiYAML})
		if err != nil {
			t.Fatalf("ImportWorkflow failed: %v", err)
		}
		var execWireID string
		for _, w := range imp.Wires {
			if w.Target.ID == "room_exec" {
				execWireID = w.WireID
			}
		}
		if execWireID == "" {
			t.Fatal("failed to locate room_exec wire after import")
		}
		if _, err := svc.UpdateHandoffWire(ctx, scope, execWireID, UpdateHandoffWireInput{
			YouReview: boolPtr(false),
		}); err != nil {
			t.Fatalf("UpdateHandoffWire failed: %v", err)
		}

		exp := assertWorkflowExportRoundTripAndDefaultDiff(t, ctx, svc, scope)
		if findExportedStep(t, exp.Template, "draft_brief").YouReview {
			t.Fatalf("expected draft_brief.YouReview == false after patching one outgoing wire to false")
		}
		hTeam := findExportedHandoff(t, exp.Template, "draft_brief", "share_team")
		if hTeam.YouReview == nil || !*hTeam.YouReview {
			t.Fatalf("expected draft_brief -> share_team YouReview == true, got %v", hTeam.YouReview)
		}
		hExec := findExportedHandoff(t, exp.Template, "draft_brief", "share_exec")
		if hExec.YouReview == nil || *hExec.YouReview {
			t.Fatalf("expected draft_brief -> share_exec YouReview == false, got %v", hExec.YouReview)
		}
	})
}

func TestExportAndDefaultDiff_LiveWorkspaceTitlesAndPromptsWithForbiddenTerms(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 28, 10, 0, 0, 0, time.UTC)

	assertNoForbiddenTermsInTemplate := func(t *testing.T, tpl WorkflowTemplate) {
		t.Helper()
		fields := map[string]string{
			"name":        tpl.Name,
			"description": tpl.Description,
		}
		for _, st := range tpl.Steps {
			fields["step."+st.ID+".name"] = st.Name
			fields["step."+st.ID+".description"] = st.Description
			fields["step."+st.ID+".agent_role"] = st.AgentRole
			fields["step."+st.ID+".prompt"] = st.Prompt
			if strings.TrimSpace(st.Name) == "" {
				t.Fatalf("step %q exported empty name", st.ID)
			}
			if utf8.RuneCountInString(st.Name) > MaxWorkflowNameRunes {
				t.Fatalf("step %q name exceeds %d runes: %d", st.ID, MaxWorkflowNameRunes, utf8.RuneCountInString(st.Name))
			}
			if strings.TrimSpace(st.Prompt) == "" {
				t.Fatalf("step %q exported empty prompt", st.ID)
			}
			if utf8.RuneCountInString(st.Prompt) > MaxHandoffPromptRunes {
				t.Fatalf("step %q prompt exceeds %d runes: %d", st.ID, MaxHandoffPromptRunes, utf8.RuneCountInString(st.Prompt))
			}
			for _, outcome := range st.Outcomes {
				if term := findForbiddenEngineeringTerm(outcome); term != "" {
					t.Fatalf("step %q outcome %q still contains forbidden term %q", st.ID, outcome, term)
				}
			}
		}
		for _, h := range tpl.Handoffs {
			fields["handoff."+h.From+"->"+h.To+".prompt"] = h.Prompt
			fields["handoff."+h.From+"->"+h.To+".when_outcome"] = h.WhenOutcome
			if utf8.RuneCountInString(h.Prompt) > MaxHandoffPromptRunes {
				t.Fatalf("handoff %s->%s prompt exceeds %d runes", h.From, h.To, MaxHandoffPromptRunes)
			}
		}
		for field, val := range fields {
			if term := findForbiddenEngineeringTerm(val); term != "" {
				t.Fatalf("exported field %s (%q) still contains forbidden term %q", field, val, term)
			}
		}
	}

	t.Run("wired workspace with West Branch Operations and multiple forbidden terms", func(t *testing.T) {
		raw := RawState{
			Rooms: []RoomRecord{
				{ID: "rm_west_branch", Name: "West Branch Operations", UpdatedAt: now},
				{ID: "rm_regional_repo", Name: "Regional Repository & Branches", UpdatedAt: now},
			},
			Agents: []AgentRecord{
				{ActorID: "act_git_ops", DisplayName: "Git & SSH Worktree Coordinator", UpdatedAt: now},
			},
			Tasks: []TaskRecord{
				{ID: "wi_allowlist", Title: "Review code_path_allowlist and allowlist_paths", State: "in_progress", OriginRoomID: "rm_west_branch", UpdatedAt: now},
			},
		}
		svc, scope := newPhase3TestService(t, raw, nil)

		if _, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindTask, ID: "wi_allowlist"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_git_ops"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Coordinate West Branch Operations with git repo worktree and ssh.",
			YouReview:             boolPtr(true),
		}); err != nil {
			t.Fatalf("create wire 1 failed: %v", err)
		}
		if _, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_git_ops"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "rm_west_branch"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Publish kubectl, terraform, dockerfile, shell_run, and bash-exec notes to West Branch Operations.",
			YouReview:             boolPtr(false),
		}); err != nil {
			t.Fatalf("create wire 2 failed: %v", err)
		}
		if _, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "rm_west_branch"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "rm_regional_repo"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Archive quarterly report for all branches in the repository.",
			YouReview:             boolPtr(true),
		}); err != nil {
			t.Fatalf("create wire 3 failed: %v", err)
		}

		exp := assertWorkflowExportRoundTripAndDefaultDiff(t, ctx, svc, scope)
		assertNoForbiddenTermsInTemplate(t, exp.Template)

		// Exact canonical endpoint identities must be preserved in assignee_hint.
		for _, hint := range []string{
			"task:wi_allowlist",
			"agent:act_git_ops",
			"room:rm_west_branch",
			"room:rm_regional_repo",
		} {
			findExportedStepByHint(t, exp.Template, hint)
		}

		// Exported YAML must also be directly re-importable via assignee_hint bindings.
		if _, err := svc.ImportWorkflow(ctx, scope, WorkflowImportInput{
			YAML:   exp.YAML,
			DryRun: true,
		}); err != nil {
			t.Fatalf("ImportWorkflow dry-run of sanitized export failed: %v", err)
		}
	})

	t.Run("unwired starter workspace with West Branch Operations room and forbidden agent name", func(t *testing.T) {
		raw := RawState{
			Rooms: []RoomRecord{
				{ID: "rm_west_branch", Name: "West Branch Operations", UpdatedAt: now},
			},
			Agents: []AgentRecord{
				{ActorID: "act_worktree", DisplayName: "Worktree & Repo Assistant", UpdatedAt: now},
			},
		}
		svc, scope := newPhase3TestService(t, raw, nil)

		exp := assertWorkflowExportRoundTripAndDefaultDiff(t, ctx, svc, scope)
		assertNoForbiddenTermsInTemplate(t, exp.Template)
		findExportedStepByHint(t, exp.Template, "room:rm_west_branch")
		findExportedStepByHint(t, exp.Template, "agent:act_worktree")
	})

	t.Run("blank entity titles with forbidden tokens in endpoint IDs and truncation-boundary report prefix", func(t *testing.T) {
		// Construct a room name > 120 runes whose 117-rune truncation slices "report" into "repo...".
		truncationTrapName := strings.Repeat("a", 112) + " report summary"
		raw := RawState{
			Rooms: []RoomRecord{
				{ID: "rm_branch_west", Name: "", UpdatedAt: now},
				{ID: "rm_trunc_trap", Name: truncationTrapName, UpdatedAt: now},
			},
			Agents: []AgentRecord{
				{ActorID: "act_git_helper", DisplayName: "", UpdatedAt: now},
			},
		}
		svc, scope := newPhase3TestService(t, raw, nil)

		if _, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_git_helper"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "rm_branch_west"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "git branch repo ssh worktree",
			YouReview:             boolPtr(true),
		}); err != nil {
			t.Fatalf("create wire 1 failed: %v", err)
		}
		if _, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "rm_branch_west"},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "rm_trunc_trap"},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Forward weekly highlights.",
			YouReview:             boolPtr(false),
		}); err != nil {
			t.Fatalf("create wire 2 failed: %v", err)
		}

		exp := assertWorkflowExportRoundTripAndDefaultDiff(t, ctx, svc, scope)
		assertNoForbiddenTermsInTemplate(t, exp.Template)
		findExportedStepByHint(t, exp.Template, "agent:act_git_helper")
		findExportedStepByHint(t, exp.Template, "room:rm_branch_west")
		findExportedStepByHint(t, exp.Template, "room:rm_trunc_trap")
	})

	t.Run("imported active template with live wire prompt patched to West Branch Operations", func(t *testing.T) {
		svc, scope := newPhase3TestService(t, phase3SampleRawState(), nil)
		imp, err := svc.ImportWorkflow(ctx, scope, WorkflowImportInput{YAML: sampleEverydayWorkflowYAML})
		if err != nil {
			t.Fatalf("ImportWorkflow failed: %v", err)
		}
		patchedPrompt := "Share final brief with West Branch Operations."
		if _, err := svc.UpdateHandoffWire(ctx, scope, imp.Wires[0].WireID, UpdateHandoffWireInput{
			HandoffPromptTemplate: &patchedPrompt,
		}); err != nil {
			t.Fatalf("UpdateHandoffWire failed: %v", err)
		}

		exp := assertWorkflowExportRoundTripAndDefaultDiff(t, ctx, svc, scope)
		assertNoForbiddenTermsInTemplate(t, exp.Template)
	})
}

func TestExportAndDefaultDiff_LongAndPunctuationCollidingEndpointIDs(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 28, 10, 0, 0, 0, time.UTC)

	assertValidDistinctStepIDs := func(t *testing.T, tpl WorkflowTemplate, expectedHints []string) map[string]string {
		t.Helper()
		seenStepIDs := make(map[string]struct{}, len(tpl.Steps))
		stepIDByHint := make(map[string]string, len(tpl.Steps))
		for _, st := range tpl.Steps {
			if st.ID == "" || len(st.ID) > MaxWorkflowStepIDLength || !workflowStepIDPattern.MatchString(st.ID) {
				t.Fatalf("invalid exported step ID %q (len=%d)", st.ID, len(st.ID))
			}
			if _, dup := seenStepIDs[st.ID]; dup {
				t.Fatalf("duplicate exported step ID %q", st.ID)
			}
			seenStepIDs[st.ID] = struct{}{}
			stepIDByHint[st.AssigneeHint] = st.ID
		}
		for _, hint := range expectedHints {
			if _, ok := stepIDByHint[hint]; !ok {
				t.Fatalf("missing step for assignee_hint %q in %+v", hint, stepIDByHint)
			}
		}
		return stepIDByHint
	}

	t.Run("two 61-char room IDs sharing 60-char prefix have zero false self-loop", func(t *testing.T) {
		prefix60 := "rm_" + strings.Repeat("a", 57)
		id1 := prefix60 + "1"
		id2 := prefix60 + "2"
		if len(id1) != 61 || len(id2) != 61 {
			t.Fatalf("expected 61-char room IDs, got %d and %d", len(id1), len(id2))
		}
		raw := RawState{
			Rooms: []RoomRecord{
				{ID: id1, Name: "Long Room One", UpdatedAt: now},
				{ID: id2, Name: "Long Room Two", UpdatedAt: now},
			},
			Agents: []AgentRecord{
				{ActorID: "act_writer", DisplayName: "Brief Writer", UpdatedAt: now},
			},
		}

		// Verify wire-order independence by checking both creation orders.
		var mappingA, mappingB map[string]string
		for idx, reverse := range []bool{false, true} {
			clock := now
			scope := Scope{AccountID: "acc_owner", TenantID: "ten_2919_long", HumanActorID: "hum_owner"}
			reader := newFakeReader()
			reader.setRaw(scope.TenantID, raw)
			svc := New(Config{
				Reader:              reader,
				DataRoot:            t.TempDir(),
				HandoffRiskAssessor: &fakeRiskAssessor{},
				Now:                 func() time.Time { return clock },
			})

			wiresToCreate := []CreateHandoffWireInput{
				{
					Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: id1},
					Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: id2},
					Trigger:               HandoffTriggerOnComplete,
					HandoffPromptTemplate: "Forward brief to room two.",
					YouReview:             boolPtr(true),
				},
				{
					Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: id2},
					Target:                HandoffEndpoint{Kind: HandoffEndpointKindAgent, ID: "act_writer"},
					Trigger:               HandoffTriggerOnComplete,
					HandoffPromptTemplate: "Draft follow-up summary.",
					YouReview:             boolPtr(false),
				},
			}
			if reverse {
				wiresToCreate[0], wiresToCreate[1] = wiresToCreate[1], wiresToCreate[0]
			}
			for _, wIn := range wiresToCreate {
				if _, err := svc.CreateHandoffWire(ctx, scope, wIn); err != nil {
					t.Fatalf("create wire failed: %v", err)
				}
				clock = clock.Add(time.Minute)
			}

			exp := assertWorkflowExportRoundTripAndDefaultDiff(t, ctx, svc, scope)
			mapping := assertValidDistinctStepIDs(t, exp.Template, []string{
				"room:" + id1,
				"room:" + id2,
				"agent:act_writer",
			})
			if mapping["room:"+id1] == mapping["room:"+id2] {
				t.Fatalf("61-char room IDs collided onto identical step ID %q", mapping["room:"+id1])
			}
			if mapping["agent:act_writer"] != "agent_act_writer" {
				t.Fatalf("expected readable non-colliding step ID agent_act_writer, got %q", mapping["agent:act_writer"])
			}

			h := findExportedHandoff(t, exp.Template, mapping["room:"+id1], mapping["room:"+id2])
			if h.From == h.To {
				t.Fatalf("false self-loop detected: %+v", h)
			}

			if _, err := svc.ImportWorkflow(ctx, scope, WorkflowImportInput{
				YAML:   exp.YAML,
				DryRun: true,
			}); err != nil {
				t.Fatalf("ImportWorkflow dry-run for long room IDs failed: %v", err)
			}

			if idx == 0 {
				mappingA = mapping
			} else {
				mappingB = mapping
			}
		}

		for hint, idA := range mappingA {
			if mappingB[hint] != idA {
				t.Fatalf("step ID for %q changed with wire order: %q vs %q", hint, idA, mappingB[hint])
			}
		}
	})

	t.Run("punctuation-differing and punctuation-colliding endpoint IDs are distinct and order-independent", func(t *testing.T) {
		raw := RawState{
			Rooms: []RoomRecord{
				{ID: "ops-1", Name: "Ops Hyphen One", UpdatedAt: now},
				{ID: "ops_1", Name: "Ops Underscore One", UpdatedAt: now},
				{ID: "ops/1", Name: "Ops Slash One", UpdatedAt: now},
				{ID: "ops+1", Name: "Ops Plus One", UpdatedAt: now},
			},
		}

		var mappingA, mappingB map[string]string
		for idx, reverse := range []bool{false, true} {
			clock := now
			scope := Scope{AccountID: "acc_owner", TenantID: "ten_2919_punct", HumanActorID: "hum_owner"}
			reader := newFakeReader()
			reader.setRaw(scope.TenantID, raw)
			svc := New(Config{
				Reader:              reader,
				DataRoot:            t.TempDir(),
				HandoffRiskAssessor: &fakeRiskAssessor{},
				Now:                 func() time.Time { return clock },
			})

			wiresToCreate := []CreateHandoffWireInput{
				{
					Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "ops-1"},
					Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "ops_1"},
					Trigger:               HandoffTriggerOnComplete,
					HandoffPromptTemplate: "Pass from hyphen to underscore.",
					YouReview:             boolPtr(true),
				},
				{
					Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "ops/1"},
					Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "ops+1"},
					Trigger:               HandoffTriggerOnComplete,
					HandoffPromptTemplate: "Pass from slash to plus.",
					YouReview:             boolPtr(false),
				},
				{
					Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "ops_1"},
					Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: "ops/1"},
					Trigger:               HandoffTriggerOnComplete,
					HandoffPromptTemplate: "Pass from underscore to slash.",
					YouReview:             boolPtr(true),
				},
			}
			if reverse {
				wiresToCreate[0], wiresToCreate[2] = wiresToCreate[2], wiresToCreate[0]
			}
			for _, wIn := range wiresToCreate {
				if _, err := svc.CreateHandoffWire(ctx, scope, wIn); err != nil {
					t.Fatalf("create punctuation wire failed: %v", err)
				}
				clock = clock.Add(time.Minute)
			}

			exp := assertWorkflowExportRoundTripAndDefaultDiff(t, ctx, svc, scope)
			mapping := assertValidDistinctStepIDs(t, exp.Template, []string{
				"room:ops-1",
				"room:ops_1",
				"room:ops/1",
				"room:ops+1",
			})
			// Non-colliding room:ops-1 keeps its readable step ID.
			if mapping["room:ops-1"] != "room_ops-1" {
				t.Fatalf("expected non-colliding room:ops-1 to keep step ID room_ops-1, got %q", mapping["room:ops-1"])
			}
			if _, err := svc.ImportWorkflow(ctx, scope, WorkflowImportInput{
				YAML:   exp.YAML,
				DryRun: true,
			}); err != nil {
				t.Fatalf("ImportWorkflow dry-run for punctuation-colliding IDs failed: %v", err)
			}
			if idx == 0 {
				mappingA = mapping
			} else {
				mappingB = mapping
			}
		}

		for hint, idA := range mappingA {
			if mappingB[hint] != idA {
				t.Fatalf("punctuation-disambiguated step ID for %q changed with wire order: %q vs %q", hint, idA, mappingB[hint])
			}
		}

		// Direct sanitizeWorkflowStepID check on >64-char inputs sharing their first 64 chars.
		longRaw1 := "room_rm_" + strings.Repeat("z", 58) + "1"
		longRaw2 := "room_rm_" + strings.Repeat("z", 58) + "2"
		s1 := sanitizeWorkflowStepID(longRaw1)
		s2 := sanitizeWorkflowStepID(longRaw2)
		if s1 == s2 || len(s1) > MaxWorkflowStepIDLength || len(s2) > MaxWorkflowStepIDLength || !workflowStepIDPattern.MatchString(s1) || !workflowStepIDPattern.MatchString(s2) {
			t.Fatalf("expected distinct valid <=64-char step IDs from sanitizeWorkflowStepID, got %q and %q", s1, s2)
		}
	})

	t.Run("unwired starter workspace with colliding 61-char room IDs keeps both steps distinct", func(t *testing.T) {
		prefix60 := "rm_" + strings.Repeat("b", 57)
		id1 := prefix60 + "1"
		id2 := prefix60 + "2"
		raw := RawState{
			Rooms: []RoomRecord{
				{ID: id1, Name: "Starter One", UpdatedAt: now},
				{ID: id2, Name: "Starter Two", UpdatedAt: now},
			},
		}
		svc, scope := newPhase3TestService(t, raw, nil)

		exp := assertWorkflowExportRoundTripAndDefaultDiff(t, ctx, svc, scope)
		mapping := assertValidDistinctStepIDs(t, exp.Template, []string{
			"room:" + id1,
			"room:" + id2,
		})
		if len(exp.Template.Steps) != 2 || mapping["room:"+id1] == mapping["room:"+id2] {
			t.Fatalf("expected 2 distinct starter steps for colliding 61-char rooms, got %+v", exp.Template.Steps)
		}
	})

	t.Run("adversarial collision between hashed long step ID and matching short room ID resolves deterministically", func(t *testing.T) {
		longID := "rm_" + strings.Repeat("c", 57) + "1"
		longEndpoint := HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: longID}
		initialHashed := buildWorkflowEndpointStepIDs([]HandoffEndpoint{longEndpoint})[longEndpoint.CanonicalNodeID()]
		collidingShortID := strings.TrimPrefix(initialHashed, "room_")

		raw := RawState{
			Rooms: []RoomRecord{
				{ID: longID, Name: "Long Room", UpdatedAt: now},
				{ID: collidingShortID, Name: "Crafted Short Room", UpdatedAt: now},
			},
		}
		svc, scope := newPhase3TestService(t, raw, nil)
		if _, err := svc.CreateHandoffWire(ctx, scope, CreateHandoffWireInput{
			Source:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: longID},
			Target:                HandoffEndpoint{Kind: HandoffEndpointKindRoom, ID: collidingShortID},
			Trigger:               HandoffTriggerOnComplete,
			HandoffPromptTemplate: "Forward from long room to crafted short room.",
			YouReview:             boolPtr(true),
		}); err != nil {
			t.Fatalf("create adversarial collision wire failed: %v", err)
		}

		exp := assertWorkflowExportRoundTripAndDefaultDiff(t, ctx, svc, scope)
		mapping := assertValidDistinctStepIDs(t, exp.Template, []string{
			"room:" + longID,
			"room:" + collidingShortID,
		})
		if mapping["room:"+longID] == mapping["room:"+collidingShortID] {
			t.Fatalf("adversarial collision was not disambiguated: %q", mapping["room:"+longID])
		}
	})
}

func TestExportAndDefaultDiff_StarterWorkspaceDeterministicAcrossInputPermutations(t *testing.T) {
	ctx := context.Background()
	now := time.Date(2026, 12, 28, 10, 0, 0, 0, time.UTC)

	reverseRooms := func(in []RoomRecord) []RoomRecord {
		out := make([]RoomRecord, len(in))
		for i := range in {
			out[len(in)-1-i] = in[i]
		}
		return out
	}
	reverseAgents := func(in []AgentRecord) []AgentRecord {
		out := make([]AgentRecord, len(in))
		for i := range in {
			out[len(in)-1-i] = in[i]
		}
		return out
	}
	rotateRooms := func(in []RoomRecord, shift int) []RoomRecord {
		out := make([]RoomRecord, len(in))
		for i := range in {
			out[i] = in[(i+shift)%len(in)]
		}
		return out
	}
	rotateAgents := func(in []AgentRecord, shift int) []AgentRecord {
		out := make([]AgentRecord, len(in))
		for i := range in {
			out[i] = in[(i+shift)%len(in)]
		}
		return out
	}

	t.Run("over-cap rooms and agents with collisions and duplicate IDs export byte-identical YAML and SHA", func(t *testing.T) {
		rooms := []RoomRecord{
			{ID: "ops+1", Name: "Ops Plus", UpdatedAt: now},
			{ID: "rm_west", Name: "West Branch Operations", UpdatedAt: now},
			{ID: "ops/1", Name: "Ops Slash", UpdatedAt: now},
			{ID: "rm_dup", Name: "Zulu Duplicate Room", UpdatedAt: now},
			{ID: "rm_dup", Name: "", UpdatedAt: now},
			{ID: "rm_dup", Name: "Alpha Duplicate Room", UpdatedAt: now},
			{ID: "ops_1", Name: "Ops Underscore", UpdatedAt: now},
			{ID: "ops-1", Name: "Ops Hyphen", UpdatedAt: now},
			{ID: "rm_alpha", Name: "Alpha Room", UpdatedAt: now},
		}
		agents := []AgentRecord{
			{ActorID: "act_zulu", DisplayName: "Zulu Writer", UpdatedAt: now},
			{ActorID: "act_bravo", DisplayName: "Bravo Editor", UpdatedAt: now},
			{ActorID: "act_alpha", DisplayName: "Alpha Analyst", UpdatedAt: now},
			{ActorID: "act_alpha", DisplayName: "Omega Analyst", UpdatedAt: now},
			{ActorID: "act_charlie", DisplayName: "Charlie Reviewer", UpdatedAt: now},
			{ActorID: "act_delta", DisplayName: "Delta Coordinator", UpdatedAt: now},
		}

		perms := []RawState{
			{Rooms: rooms, Agents: agents},
			{Rooms: reverseRooms(rooms), Agents: reverseAgents(agents)},
			{Rooms: rotateRooms(rooms, 4), Agents: rotateAgents(agents, 3)},
		}

		var baseline WorkflowExportResult
		for i, raw := range perms {
			svc, scope := newPhase3TestService(t, raw, nil)
			exp := assertWorkflowExportRoundTripAndDefaultDiff(t, ctx, svc, scope)
			if len(exp.Template.Steps) != 10 {
				t.Fatalf("perm %d: expected 10 starter steps, got %d", i, len(exp.Template.Steps))
			}
			if i == 0 {
				baseline = exp
				// 7 distinct rooms sorted by canonical ID, followed by first 3 sorted agents.
				wantHints := []string{
					"room:ops+1",
					"room:ops-1",
					"room:ops/1",
					"room:ops_1",
					"room:rm_alpha",
					"room:rm_dup",
					"room:rm_west",
					"agent:act_alpha",
					"agent:act_bravo",
					"agent:act_charlie",
				}
				for idx, want := range wantHints {
					if exp.Template.Steps[idx].AssigneeHint != want {
						t.Fatalf("step[%d] assignee_hint=%q, want %q", idx, exp.Template.Steps[idx].AssigneeHint, want)
					}
				}
				if got := findExportedStepByHint(t, exp.Template, "room:rm_dup").Name; got != "Alpha Duplicate Room" {
					t.Fatalf("expected deterministic duplicate room title Alpha Duplicate Room, got %q", got)
				}
				if got := findExportedStepByHint(t, exp.Template, "agent:act_alpha").Name; got != "Alpha Analyst" {
					t.Fatalf("expected deterministic duplicate agent title Alpha Analyst, got %q", got)
				}
			} else if exp.YAML != baseline.YAML || exp.SHA256 != baseline.SHA256 {
				t.Fatalf("perm %d diverged from baseline (sha=%s vs %s)\ngot:\n%s\nwant:\n%s",
					i, exp.SHA256, baseline.SHA256, exp.YAML, baseline.YAML)
			}

			// Default DiffWorkflow against baseline YAML must report zero changes across every permutation.
			diff, err := svc.DiffWorkflow(ctx, scope, WorkflowDiffInput{
				PreviousYAML: "",
				NextYAML:     baseline.YAML,
			})
			if err != nil {
				t.Fatalf("perm %d default DiffWorkflow failed: %v", i, err)
			}
			if diff.RiskLevel != WorkflowDiffRiskLow || len(diff.Changes) != 0 || len(diff.Reasons) != 0 {
				t.Fatalf("perm %d expected zero-change low-risk diff against baseline, got level=%s changes=%+v reasons=%+v",
					i, diff.RiskLevel, diff.Changes, diff.Reasons)
			}
		}
	})

	t.Run("over-10 rooms with 61-char and punctuation collisions stay byte-identical when reversed", func(t *testing.T) {
		longPrefix := "rm_" + strings.Repeat("d", 57)
		rooms := []RoomRecord{
			{ID: longPrefix + "2", Name: "Long Two", UpdatedAt: now},
			{ID: longPrefix + "1", Name: "Long One", UpdatedAt: now},
			{ID: "rm_09", Name: "Room 09", UpdatedAt: now},
			{ID: "rm_03", Name: "Room 03", UpdatedAt: now},
			{ID: "rm_11", Name: "Room 11", UpdatedAt: now},
			{ID: "rm_01", Name: "Room 01", UpdatedAt: now},
			{ID: "rm_05", Name: "Room 05", UpdatedAt: now},
			{ID: "rm_12", Name: "Room 12", UpdatedAt: now},
			{ID: "rm_02", Name: "Room 02", UpdatedAt: now},
			{ID: "rm_07", Name: "Room 07", UpdatedAt: now},
			{ID: "rm_04", Name: "Room 04", UpdatedAt: now},
			{ID: "rm_06", Name: "Room 06", UpdatedAt: now},
			{ID: "rm_08", Name: "Room 08", UpdatedAt: now},
			{ID: "rm_10", Name: "Room 10", UpdatedAt: now},
		}

		svcFwd, scopeFwd := newPhase3TestService(t, RawState{Rooms: rooms}, nil)
		expFwd := assertWorkflowExportRoundTripAndDefaultDiff(t, ctx, svcFwd, scopeFwd)

		svcRev, scopeRev := newPhase3TestService(t, RawState{Rooms: reverseRooms(rooms)}, nil)
		expRev := assertWorkflowExportRoundTripAndDefaultDiff(t, ctx, svcRev, scopeRev)

		if len(expFwd.Template.Steps) != 10 {
			t.Fatalf("expected 10 capped starter steps, got %d", len(expFwd.Template.Steps))
		}
		if expFwd.YAML != expRev.YAML || expFwd.SHA256 != expRev.SHA256 {
			t.Fatalf("reversed >10 room starter export diverged (shaFwd=%s shaRev=%s)\nfwd:\n%s\nrev:\n%s",
				expFwd.SHA256, expRev.SHA256, expFwd.YAML, expRev.YAML)
		}
	})
}

func TestExportFixesPreserveUntrustedYAMLSecurityInvariants(t *testing.T) {
	// 1. review_gate_bypass_forbidden must still reject handoff you_review: false when source step has you_review: true.
	bypassYAML := `schema_version: "1"
id: bypass-check
name: Bypass Check
steps:
  - id: step_a
    name: Step A
    hand_in: note
    you_review: true
    send_back_limit: 3
    prompt: Draft note.
  - id: step_b
    name: Step B
    hand_in: note
    you_review: false
    send_back_limit: 3
    prompt: Share note.
handoffs:
  - from: step_a
    to: step_b
    trigger: on_complete
    you_review: false
`
	if _, err := ParseWorkflowYAML(bypassYAML); err == nil {
		t.Fatal("expected ParseWorkflowYAML to reject review_gate_bypass_forbidden")
	} else {
		var valErr *WorkflowValidationError
		if !errors.As(err, &valErr) {
			t.Fatalf("expected WorkflowValidationError, got %T: %v", err, err)
		}
		found := false
		for _, issue := range valErr.Issues {
			if issue.Code == "review_gate_bypass_forbidden" {
				found = true
				break
			}
		}
		if !found {
			t.Fatalf("expected review_gate_bypass_forbidden issue, got %+v", valErr.Issues)
		}
	}

	// 2. forbidden_vocabulary must still reject engineering terms in user-authored YAML.
	forbiddenYAML := `schema_version: "1"
id: branch-authored
name: West Branch Operations
steps:
  - id: step_a
    name: West Branch Operations
    hand_in: note
    you_review: true
    send_back_limit: 3
    prompt: Sync West Branch Operations updates.
handoffs: []
`
	if _, err := ParseWorkflowYAML(forbiddenYAML); err == nil {
		t.Fatal("expected ParseWorkflowYAML to reject forbidden_vocabulary on user-authored YAML")
	} else {
		var valErr *WorkflowValidationError
		if !errors.As(err, &valErr) {
			t.Fatalf("expected WorkflowValidationError, got %T: %v", err, err)
		}
		found := false
		for _, issue := range valErr.Issues {
			if issue.Code == "forbidden_vocabulary" {
				found = true
				break
			}
		}
		if !found {
			t.Fatalf("expected forbidden_vocabulary issue, got %+v", valErr.Issues)
		}
	}
}
