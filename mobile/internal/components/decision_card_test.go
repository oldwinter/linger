package components_test

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/egoist/mygo/ui"
	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/components"
	"github.com/oldwinter/linger/mobile/internal/config"
	"github.com/oldwinter/linger/mobile/internal/i18n"
	"github.com/oldwinter/linger/mobile/internal/testutil"
	"github.com/oldwinter/linger/mobile/internal/theme"
)

func TestAll12DecisionCardsAndDuplicateTapProtection(t *testing.T) {
	patch := "--- a/app.go\n+++ b/app.go\n@@ -1,2 +1,3 @@\n package app\n+// added line\n func run() {}\n"
	subj := "Status Update"
	desc := "Release coordination room"
	appKey := "slack"
	acct := "alex@linger.dev"
	before := "Old prompt"
	reason := "Required for screen capture"

	rawJSON := func(v any) json.RawMessage {
		b, _ := json.Marshal(v)
		return b
	}

	cards := []api.DecisionRequestedMessageCard{
		{
			DecisionID: "d1", Kind: "runtime_permission", Status: "pending", Title: "Run go test", Version: 1,
			Requester:         api.MessageCardActorRef{ID: "a1", Kind: "agent", DisplayName: "Scout"},
			RuntimePermission: rawJSON(api.RuntimePermissionDecisionView{Kind: "code", Tool: "shell", Rationale: "Verify build", Input: "go test ./...", Patch: &patch}),
		},
		{
			DecisionID: "d2", Kind: "connector_write", Status: "pending", Title: "Send status email", Version: 1,
			ConnectorWrite: rawJSON(api.ConnectorWriteDecisionView{Kind: "message", App: "gmail", Account: acct, Message: &api.ConnectorConfirmationMessage{To: []string{"team@linger.dev"}, Subject: &subj, Body: "All green."}}),
		},
		{
			DecisionID: "d3", Kind: "question", Status: "pending", Title: "Choose target", Version: 1,
			Question: rawJSON(api.QuestionDecisionView{Questions: []api.DecisionQuestion{{ID: "q1", Prompt: "Release track?", Input: "single_select", Options: []api.DecisionQuestionOption{{ID: "beta", Label: "Beta"}, {ID: "prod", Label: "Prod"}}}}}),
		},
		{
			DecisionID: "d4", Kind: "agent_change", Status: "pending", Title: "Update Scout prompt", Version: 1,
			AgentChange: rawJSON(api.AgentChangeDecisionView{Action: "update", AgentName: "Scout", Changes: []api.AgentChangeConfirmationChange{{Field: "instructions", Before: &before, After: "New prompt"}}}),
		},
		{
			DecisionID: "d5", Kind: "room_creation", Status: "pending", Title: "Create Incident Room", Version: 1,
			RoomCreation: rawJSON(api.RoomCreationDecisionView{Name: "Incident 42", Description: &desc, MemberIDs: []string{"act_1", "act_2"}}),
		},
		{
			DecisionID: "d6", Kind: "connection_auth", Status: "pending", Title: "Authorize Slack", Version: 1,
			ConnectionAuth: rawJSON(api.ConnectionAuthDecisionView{AppKey: appKey, Account: &acct}),
		},
		{
			DecisionID: "d7", Kind: "provider_key", Status: "pending", Title: "Add Composio Key", Version: 1,
			ProviderKey: rawJSON(api.ProviderKeyDecisionView{AppKey: &appKey}),
		},
		{
			DecisionID: "d8", Kind: "search_key", Status: "pending", Title: "Add Search Key", Version: 1,
			SearchKey: rawJSON(api.SearchKeyDecisionView{Backend: "exa", Origin: "requested", Reason: "missing"}),
		},
		{
			DecisionID: "d9", Kind: "browser_connection", Status: "pending", Title: "Connect Chrome", Version: 1,
			BrowserConnection: rawJSON(api.BrowserConnectionDecisionView{ComputerID: "comp_1"}),
		},
		{
			DecisionID: "d10", Kind: "computer_permission", Status: "pending", Title: "Grant Screen Recording", Version: 1,
			ComputerPermission: rawJSON(api.ComputerPermissionDecisionView{ComputerID: "comp_1", Subject: "linger", Permissions: []string{"screen_recording"}, Reason: &reason}),
		},
		{
			DecisionID: "d11", Kind: "profile_setup_apps", Status: "pending", Title: "Connect Profile Apps", Version: 1,
			ProfileSetup: rawJSON(api.ProfileSetupDecisionView{Apps: []string{"github", "gmail"}}),
		},
		{
			DecisionID: "d12", Kind: "profile_setup_sources", Status: "pending", Title: "Share Profile Sources", Version: 1,
			ProfileSetup: rawJSON(api.ProfileSetupDecisionView{}),
		},
		{
			DecisionID: "d13", Kind: "external_access_request", Status: "pending", Title: "Allow Alice to ask Scout from Slack?", Version: 1,
			Requester: api.MessageCardActorRef{ID: "a1", Kind: "agent", DisplayName: "Scout"},
			ExternalAccessRequest: rawJSON(api.ExternalAccessRequestDecisionView{
				Prompt:              "Allow Alice to ask Scout from Slack?",
				AgentActorID:        "a1",
				AgentDisplayName:    "Scout",
				Provider:            "slack",
				WorkspaceID:         "T012345",
				WorkspaceName:       "Acme Engineering",
				ExternalUserID:      "U99999",
				ExternalDisplayName: "Alice",
				ChannelID:           "C01",
				ThreadID:            "1750000000.000100",
				MessagePreview:      "Can you summarize the latest release notes?",
			}),
		},
	}

	for _, card := range cards {
		card := card
		t.Run(card.Kind, func(t *testing.T) {
			st := &components.DecisionCardState{}
			view := func(c *ui.Context) {
				c.SetTheme(theme.TownLight())
				ui.Scroll(c).Fill().Background(c.Theme().Background).Children(func() {
					ui.Column(c).FillWidth().Padding(8, 8).Children(func() {
						components.DecisionCardView(c, "room_1", "Product Launch", card, st, components.DecisionCardCallbacks{
							ShowSourceRoomChip: true,
							OnJumpToRoom:       func(string) {},
						})
					})
				})
			}
			// Narrow 320x640 check ensures zero crash/overflow on smallest phone width.
			tt := testutil.NewPhoneTester(view, testutil.StandardMobileViewports[0])
			tt.Frame()
			if !tt.HasText(card.Title) {
				t.Fatalf("expected title %q to render for kind %s", card.Title, card.Kind)
			}
		})
	}

	// Verify busy lock disables duplicate Approve clicks and displays "Approving...".
	stBusy := &components.DecisionCardState{}
	stBusy.SetBusy("approve")
	clicks := 0
	busyView := func(c *ui.Context) {
		c.SetTheme(theme.TownDark())
		ui.Column(c).Fill().Background(c.Theme().Background).Padding(12, 12).Children(func() {
			components.DecisionCardView(c, "room_1", "Product Launch", cards[0], stBusy, components.DecisionCardCallbacks{
				OnDecide: func(_, _ string, _ api.DecisionRequest) { clicks++ },
			})
		})
	}
	ttBusy := testutil.NewPhoneTester(busyView, testutil.StandardMobileViewports[1])
	ttBusy.Frame()
	if !ttBusy.HasText("Approving...") {
		t.Fatal("expected busy label 'Approving...' while approve action is in flight")
	}
	ttBusy.Click("Approving...")
	ttBusy.Frame()
	if clicks != 0 {
		t.Fatalf("expected disabled busy Approve button to block duplicate taps, got %d clicks", clicks)
	}
}

func TestMailCanvasCardRenderAndActions(t *testing.T) {
	sent := false
	declined := false
	mail := api.MailCanvasState{
		To:           "team@linger.dev",
		Subject:      "Release Candidate Notes",
		Body:         "All checks green.",
		Status:       "draft",
		SourceDigest: "sha256:digest_abc123456789",
		CanEdit:      true,
	}
	view := func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Padding(12, 12).Children(func() {
			components.MailCanvasCard(c, "doc_mail_1", mail, false, components.MailCanvasCallbacks{
				OnSend:    func(string, api.MailCanvasState) { sent = true },
				OnDecline: func(string, api.MailCanvasState) { declined = true },
			})
		})
	}
	tt := testutil.NewPhoneTester(view, testutil.StandardMobileViewports[1])
	tt.Frame()
	if !tt.HasText("Release Candidate Notes") || !tt.HasText("Send Email") || !tt.HasText("Don't send") {
		t.Fatal("expected MailCanvasCard title and actions")
	}
	tt.Click("Send Email")
	tt.Frame()
	if sent {
		t.Fatal("expected first Send Email tap to arm confirmation before dispatching external email")
	}
	if !tt.HasText("Confirm Send") || !tt.HasText("Cancel") {
		t.Fatalf("expected MailCanvas confirmation step, texts=%v", tt.Texts())
	}
	tt.Click("Cancel")
	tt.Frame()
	if sent || tt.HasText("Confirm Send") {
		t.Fatalf("expected Cancel to disarm mail confirmation cleanly, sent=%v texts=%v", sent, tt.Texts())
	}
	tt.Click("Send Email")
	tt.Frame()
	tt.Click("Confirm Send")
	tt.Frame()
	if !sent {
		t.Fatal("expected Confirm Send click to invoke OnSend")
	}
	tt.Click("Don't send")
	tt.Frame()
	if !declined {
		t.Fatal("expected Don't send click to invoke OnDecline")
	}
}

func TestDecisionCardRemoteControlUpgrades(t *testing.T) {
	rawJSON := func(v any) json.RawMessage {
		b, _ := json.Marshal(v)
		return b
	}

	// 1. runtime_permission with ComputerApp + CanRemember -> Allow for Task & Always Allow App
	var gotReqs []api.DecisionRequest
	permCard := api.DecisionRequestedMessageCard{
		DecisionID: "d_app", Kind: "runtime_permission", Status: "pending", Title: "Click Finder window", Version: 1,
		RuntimePermission: rawJSON(api.RuntimePermissionDecisionView{
			Kind:        "gui",
			Tool:        "computer.click",
			Rationale:   "Open Finder Downloads folder",
			ComputerApp: &api.RuntimePermissionComputerApp{BundleID: "com.apple.finder", AppName: "Finder", ComputerID: "comp_1", CanRemember: true},
		}),
	}
	permSt := &components.DecisionCardState{}
	ttPerm := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Padding(12, 12).Children(func() {
			components.DecisionCardView(c, "room_1", "Room", permCard, permSt, components.DecisionCardCallbacks{
				OnDecide: func(_, _ string, req api.DecisionRequest) { gotReqs = append(gotReqs, req) },
			})
		})
	}, testutil.StandardMobileViewports[1])
	ttPerm.Frame()
	if !ttPerm.HasText("App: Finder") || !ttPerm.HasText("Allow for Task") || !ttPerm.HasText("Always Allow App") {
		t.Fatalf("expected ComputerApp pill and scoped approval buttons, texts=%v", ttPerm.Texts())
	}
	if err := ttPerm.Click("Allow for Task"); err != nil {
		t.Fatalf("click Allow for Task: %v", err)
	}
	ttPerm.Frame()
	permSt.SetBusy("")
	ttPerm.Frame()
	if err := ttPerm.Click("Always Allow App"); err != nil {
		t.Fatalf("click Always Allow App: %v", err)
	}
	ttPerm.Frame()
	if len(gotReqs) != 2 || gotReqs[0].ApprovalScope != "task" || gotReqs[1].ApprovalScope != "always" {
		t.Fatalf("unexpected scoped approval requests: %+v", gotReqs)
	}

	// 2. connector_write with CanRemember -> Approve & Always Allow sends remember: true
	var cwReq api.DecisionRequest
	cwCard := api.DecisionRequestedMessageCard{
		DecisionID: "d_cw_rem", Kind: "connector_write", Status: "pending", Title: "Post Slack update", Version: 2,
		ConnectorWrite: rawJSON(api.ConnectorWriteDecisionView{
			Kind: "message", App: "slack", Account: "alex", CanRemember: true,
			Message: &api.ConnectorConfirmationMessage{Body: "Release shipped"},
		}),
	}
	ttCW := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Padding(12, 12).Children(func() {
			components.DecisionCardView(c, "room_1", "Room", cwCard, &components.DecisionCardState{}, components.DecisionCardCallbacks{
				OnDecide: func(_, _ string, req api.DecisionRequest) { cwReq = req },
			})
		})
	}, testutil.StandardMobileViewports[1])
	ttCW.Frame()
	if err := ttCW.Click("Approve & Always Allow"); err != nil {
		t.Fatalf("click Approve & Always Allow: %v", err)
	}
	ttCW.Frame()
	if cwReq.Decision != "approve" || !cwReq.Remember || cwReq.ExpectedVersion != 2 {
		t.Fatalf("unexpected connector_write remember request: %+v", cwReq)
	}

	// 3. browser_connection -> Use Built-in Browser sends decision: "skipped"
	var bcReq api.DecisionRequest
	bcCard := api.DecisionRequestedMessageCard{
		DecisionID: "d_bc_skip", Kind: "browser_connection", Status: "pending", Title: "Connect Chrome", Version: 1,
		BrowserConnection: rawJSON(api.BrowserConnectionDecisionView{ComputerID: "comp_1"}),
	}
	ttBC := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).Fill().Background(c.Theme().Background).Padding(12, 12).Children(func() {
			components.DecisionCardView(c, "room_1", "Room", bcCard, &components.DecisionCardState{}, components.DecisionCardCallbacks{
				OnDecide: func(_, _ string, req api.DecisionRequest) { bcReq = req },
			})
		})
	}, testutil.StandardMobileViewports[1])
	ttBC.Frame()
	if err := ttBC.Click("Use Built-in Browser"); err != nil {
		t.Fatalf("click Use Built-in Browser: %v", err)
	}
	ttBC.Frame()
	if bcReq.Decision != "skipped" {
		t.Fatalf("expected skipped decision for Use Built-in Browser, got %+v", bcReq)
	}

	// 4. question card -> radio string + checkbox string array wire JSON, disabled until all answered
	var qReq api.DecisionRequest
	qSubmitted := false
	qCard := api.DecisionRequestedMessageCard{
		DecisionID: "d_q_wire", Kind: "question", Status: "pending", Title: "Release options", Version: 3,
		Question: rawJSON(api.QuestionDecisionView{
			Questions: []api.DecisionQuestion{
				{ID: "q_env", Prompt: "Target environment?", Input: "radio", Options: []api.DecisionQuestionOption{{ID: "beta", Label: "Beta"}, {ID: "prod", Label: "Prod"}}},
				{ID: "q_plat", Prompt: "Platforms?", Input: "checkbox", Options: []api.DecisionQuestionOption{{ID: "ios", Label: "iOS"}, {ID: "android", Label: "Android"}}},
			},
		}),
	}
	qSt := &components.DecisionCardState{}
	ttQ := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Scroll(c).Fill().Background(c.Theme().Background).Children(func() {
			ui.Column(c).FillWidth().Padding(12, 12).Children(func() {
				components.DecisionCardView(c, "room_1", "Room", qCard, qSt, components.DecisionCardCallbacks{
					OnDecide: func(_, _ string, req api.DecisionRequest) {
						qReq = req
						qSubmitted = true
					},
				})
			})
		})
	}, testutil.StandardMobileViewports[1])
	ttQ.Frame()
	// Submit should be disabled before answering both questions.
	_ = ttQ.Click("Submit Answer")
	ttQ.Frame()
	if qSubmitted {
		t.Fatal("Submit Answer should stay disabled until every question is answered")
	}
	if err := ttQ.Click("Beta"); err != nil {
		t.Fatalf("click Beta: %v", err)
	}
	ttQ.Frame()
	if err := ttQ.Click("iOS"); err != nil {
		t.Fatalf("click iOS: %v", err)
	}
	ttQ.Frame()
	if err := ttQ.Click("Android"); err != nil {
		t.Fatalf("click Android: %v", err)
	}
	ttQ.Frame()
	if err := ttQ.Click("Submit Answer"); err != nil {
		t.Fatalf("click Submit Answer: %v", err)
	}
	ttQ.Frame()
	if !qSubmitted || qReq.Decision != "submit" {
		t.Fatalf("expected question submission, submitted=%v req=%+v", qSubmitted, qReq)
	}
	wireJSON, err := json.Marshal(qReq.Answers)
	if err != nil {
		t.Fatalf("marshal answers: %v", err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(wireJSON, &decoded); err != nil {
		t.Fatalf("unmarshal answers: %v", err)
	}
	if decoded["q_env"] != "beta" {
		t.Fatalf("expected q_env=\"beta\", got %#v (wire=%s)", decoded["q_env"], wireJSON)
	}
	plats, ok := decoded["q_plat"].([]any)
	if !ok || len(plats) != 2 || plats[0] != "android" || plats[1] != "ios" {
		t.Fatalf("expected q_plat=[\"android\",\"ios\"], got %#v (wire=%s)", decoded["q_plat"], wireJSON)
	}
}

func TestQuestionCardPreservesRadioSelectionWhenTypingOptionalNote(t *testing.T) {
	rawJSON := func(v any) json.RawMessage {
		b, _ := json.Marshal(v)
		return b
	}

	// 1. Selecting a radio option AND entering an optional note must preserve the radio option ID
	//    in Answers[q.ID] and forward the note in DecisionRequest.Comment.
	var gotReq api.DecisionRequest
	submitted := false
	card := api.DecisionRequestedMessageCard{
		DecisionID: "d_q_radio_note", Kind: "question", Status: "pending", Title: "Deploy window", Version: 4,
		Question: rawJSON(api.QuestionDecisionView{
			Questions: []api.DecisionQuestion{
				{
					ID:     "q_env",
					Prompt: "Target environment?",
					Input:  "radio",
					Options: []api.DecisionQuestionOption{
						{ID: "beta", Label: "Beta"},
						{ID: "prod", Label: "Prod"},
					},
				},
			},
		}),
	}
	st := &components.DecisionCardState{}
	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Scroll(c).Fill().Background(c.Theme().Background).Children(func() {
			ui.Column(c).FillWidth().Padding(12, 12).Children(func() {
				components.DecisionCardView(c, "room_1", "Room", card, st, components.DecisionCardCallbacks{
					OnDecide: func(_, _ string, req api.DecisionRequest) {
						gotReq = req
						submitted = true
					},
				})
			})
		})
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	if err := tt.Click("Beta"); err != nil {
		t.Fatalf("click Beta: %v", err)
	}
	tt.Frame()
	info, ok := tt.AccessByRole(ui.RoleTextField, "Answer for Target environment?")
	if !ok {
		t.Fatalf("missing question note input field, texts=%v", tt.Texts())
	}
	tt.ClickAt(info.Bounds.X+info.Bounds.W/2, info.Bounds.Y+info.Bounds.H/2)
	tt.Type("deploy after 5pm")
	tt.Frame()

	if err := tt.Click("Submit Answer"); err != nil {
		t.Fatalf("click Submit Answer: %v", err)
	}
	tt.Frame()
	if !submitted || gotReq.Decision != "submit" {
		t.Fatalf("expected submit callback, submitted=%v req=%+v", submitted, gotReq)
	}
	wireJSON, err := json.Marshal(gotReq.Answers)
	if err != nil {
		t.Fatalf("marshal answers: %v", err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(wireJSON, &decoded); err != nil {
		t.Fatalf("unmarshal answers: %v", err)
	}
	if decoded["q_env"] != "beta" {
		t.Fatalf("radio selection was discarded by optional note: q_env=%#v (wire=%s)", decoded["q_env"], wireJSON)
	}
	if gotReq.Comment == nil || *gotReq.Comment != "deploy after 5pm" {
		t.Fatalf("optional note was not forwarded in Comment: got %v", gotReq.Comment)
	}

	// 2. Typing a custom answer WITHOUT selecting any radio option still submits the written answer.
	var customReq api.DecisionRequest
	customSubmitted := false
	stCustom := &components.DecisionCardState{}
	ttCustom := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Scroll(c).Fill().Background(c.Theme().Background).Children(func() {
			ui.Column(c).FillWidth().Padding(12, 12).Children(func() {
				components.DecisionCardView(c, "room_1", "Room", card, stCustom, components.DecisionCardCallbacks{
					OnDecide: func(_, _ string, req api.DecisionRequest) {
						customReq = req
						customSubmitted = true
					},
				})
			})
		})
	}, testutil.StandardMobileViewports[1])
	ttCustom.Frame()
	cInfo, ok := ttCustom.AccessByRole(ui.RoleTextField, "Answer for Target environment?")
	if !ok {
		t.Fatal("missing question custom answer input field")
	}
	ttCustom.ClickAt(cInfo.Bounds.X+cInfo.Bounds.W/2, cInfo.Bounds.Y+cInfo.Bounds.H/2)
	ttCustom.Type("staging-eu")
	ttCustom.Frame()
	if err := ttCustom.Click("Submit Answer"); err != nil {
		t.Fatalf("click Submit Answer (custom): %v", err)
	}
	ttCustom.Frame()
	if !customSubmitted {
		t.Fatal("expected custom answer submission")
	}
	cWire, _ := json.Marshal(customReq.Answers)
	var cDecoded map[string]any
	_ = json.Unmarshal(cWire, &cDecoded)
	if cDecoded["q_env"] != "staging-eu" || customReq.Comment != nil {
		t.Fatalf("unexpected custom answer payload: answers=%s comment=%v", cWire, customReq.Comment)
	}
}

func TestExternalAccessRequestDecisionCardRenderActionsSanitizationAndError(t *testing.T) {
	t.Cleanup(func() {
		i18n.SetPreference(config.LanguageEN)
	})
	i18n.SetPreference(config.LanguageEN)

	rawJSON := func(v any) json.RawMessage {
		b, _ := json.Marshal(v)
		return b
	}

	// Verify Slack, GitHub, and Linear rendering plus preview sanitization/truncation.
	longPreview := "Hello\x00\u202e\n\n" + strings.Repeat("release-status ", 30)
	providers := []struct {
		key   string
		label string
	}{
		{"slack", "Slack"},
		{"github", "GitHub"},
		{"linear", "Linear"},
	}
	for _, p := range providers {
		t.Run("provider_"+p.key, func(t *testing.T) {
			card := api.DecisionRequestedMessageCard{
				DecisionID: "dec_ext_" + p.key,
				Kind:       "external_access_request",
				Status:     "pending",
				Title:      "Allow Alice to ask Scout?",
				Version:    2,
				Requester:  api.MessageCardActorRef{ID: "ag_1", Kind: "agent", DisplayName: "Scout"},
				ExternalAccessRequest: rawJSON(api.ExternalAccessRequestDecisionView{
					Prompt:              "Allow Alice to ask Scout?",
					AgentActorID:        "ag_1",
					AgentDisplayName:    "Scout",
					Provider:            p.key,
					WorkspaceID:         "ws_acme_01",
					WorkspaceName:       "Acme Workspace",
					ExternalUserID:      "ext_u_alice",
					ExternalDisplayName: "Alice",
					ChannelID:           "ch_ops",
					ThreadID:            "#42",
					MessagePreview:      longPreview,
				}),
			}
			var gotReq api.DecisionRequest
			decided := false
			st := &components.DecisionCardState{}
			tt := testutil.NewPhoneTester(func(c *ui.Context) {
				c.SetTheme(theme.TownLight())
				ui.Scroll(c).Fill().Background(c.Theme().Background).Children(func() {
					ui.Column(c).FillWidth().Padding(10, 10).Children(func() {
						components.DecisionCardView(c, "room_1", "Product Launch", card, st, components.DecisionCardCallbacks{
							OnDecide: func(_, _ string, req api.DecisionRequest) {
								gotReq = req
								decided = true
							},
						})
					})
				})
			}, testutil.StandardMobileViewports[1])
			tt.Frame()

			for _, want := range []string{
				"External Access",
				p.label,
				"Acme Workspace",
				"Requester: Alice (ext_u_alice)",
				"Target Agent: Scout",
				"Thread: ch_ops · #42",
				"Message preview",
				"Grant access",
				"Decline",
			} {
				if !tt.HasText(want) {
					t.Fatalf("missing expected text %q for provider %s; texts=%v", want, p.key, tt.Texts())
				}
			}
			// Confirm bidi override and NUL were stripped and long preview was truncated cleanly.
			for _, txt := range tt.Texts() {
				if strings.ContainsRune(txt, '\x00') || strings.ContainsRune(txt, '\u202e') {
					t.Fatalf("unsanitized control/bidi rune rendered in card text: %q", txt)
				}
			}
			if !tt.HasText("\u2026") {
				t.Fatalf("expected truncated preview with ellipsis, texts=%v", tt.Texts())
			}

			// High-Risk 2-step confirmation: 1st tap on Grant access arms confirmation with ZERO submission!
			if err := tt.Click("Grant access"); err != nil {
				t.Fatalf("click Grant access: %v", err)
			}
			tt.Frame()
			if decided {
				t.Fatalf("High-Risk external_access_request MUST NOT submit on 1st tap, req=%+v", gotReq)
			}
			if !tt.HasText("Confirm Approval") {
				t.Fatalf("expected 2-step Confirm Approval control after 1st Grant access tap, texts=%v", tt.Texts())
			}
			// 2nd explicit tap on Confirm Approval submits decision="approve" and enters busy "Granting..." state.
			if err := tt.Click("Confirm Approval"); err != nil {
				t.Fatalf("click Confirm Approval: %v", err)
			}
			tt.Frame()
			if !decided || gotReq.Decision != "approve" || gotReq.ExpectedVersion != 2 {
				t.Fatalf("unexpected Grant access submission: decided=%v req=%+v", decided, gotReq)
			}
			if !tt.HasText("Granting...") {
				t.Fatalf("expected Granting... loading state, texts=%v", tt.Texts())
			}

			// Error surfaces inline and clears busy state cleanly.
			st.SetBusy("")
			st.SetError("Only the Agent's Sponsor may decide this request.")
			tt.Frame()
			if !tt.HasText("Only the Agent's Sponsor may decide this request.") {
				t.Fatalf("expected inline error feedback on card, texts=%v", tt.Texts())
			}

			// Tap Decline -> clears old error and submits decision="deny" immediately (one-tap).
			decided = false
			if err := tt.Click("Decline"); err != nil {
				t.Fatalf("click Decline: %v", err)
			}
			tt.Frame()
			if !decided || gotReq.Decision != "deny" || gotReq.ExpectedVersion != 2 {
				t.Fatalf("unexpected Decline submission: decided=%v req=%+v", decided, gotReq)
			}
			if tt.HasText("Only the Agent's Sponsor may decide this request.") {
				t.Fatal("expected inline error to clear when starting a retry action")
			}
			if !tt.HasText("Declining...") {
				t.Fatalf("expected Declining... loading state, texts=%v", tt.Texts())
			}
		})
	}

	// Verify zh-Hans localized copy matches expected Sponsor Grant/Decline labels.
	i18n.SetPreference(config.LanguageZhHans)
	zhCard := api.DecisionRequestedMessageCard{
		DecisionID: "dec_ext_zh",
		Kind:       "external_access_request",
		Status:     "pending",
		Title:      "Allow Bob?",
		Version:    1,
		ExternalAccessRequest: rawJSON(api.ExternalAccessRequestDecisionView{
			Prompt:              "Allow Bob?",
			AgentActorID:        "ag_1",
			AgentDisplayName:    "Scout",
			Provider:            "github",
			WorkspaceID:         "acme/core",
			ExternalUserID:      "bob",
			ExternalDisplayName: "Bob",
			MessagePreview:      "@scout please review PR #9",
		}),
	}
	ttZh := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownDark())
		ui.Column(c).FillWidth().Padding(10, 10).Children(func() {
			components.DecisionCardView(c, "room_1", "Room", zhCard, &components.DecisionCardState{}, components.DecisionCardCallbacks{})
		})
	}, testutil.StandardMobileViewports[1])
	ttZh.Frame()
	wantGrantZh := "\u6279\u51c6\u8bbf\u95ee"
	wantDeclineZh := "\u62d2\u7edd"
	if !ttZh.HasText(wantGrantZh) || !ttZh.HasText(wantDeclineZh) {
		t.Fatalf("expected zh-Hans Grant/Decline labels (%q / %q), texts=%v", wantGrantZh, wantDeclineZh, ttZh.Texts())
	}

	// Safe HTTPS ExternalURL renders an Open source thread button; unsafe scheme is omitted.
	i18n.SetPreference(config.LanguageEN)
	withSafeURL := zhCard
	withSafeURL.DecisionID = "dec_ext_url_ok"
	withSafeURL.ExternalAccessRequest = rawJSON(api.ExternalAccessRequestDecisionView{
		Prompt:              "Allow Bob?",
		AgentActorID:        "ag_1",
		AgentDisplayName:    "Scout",
		Provider:            "github",
		WorkspaceID:         "acme/core",
		ExternalUserID:      "bob",
		ExternalDisplayName: "Bob",
		ExternalURL:         "https://github.com/acme/core/pull/9",
	})
	ttSafe := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Column(c).FillWidth().Padding(10, 10).Children(func() {
			components.DecisionCardView(c, "room_1", "Room", withSafeURL, &components.DecisionCardState{}, components.DecisionCardCallbacks{})
		})
	}, testutil.StandardMobileViewports[1])
	ttSafe.Frame()
	if !ttSafe.HasText("Open source thread") {
		t.Fatalf("expected Open source thread CTA for https ExternalURL, texts=%v", ttSafe.Texts())
	}

	unsafeURLs := []string{
		"javascript:alert(1)",
		"data:text/html,<script>alert(1)</script>",
		"file:///etc/passwd",
		"https://",
		"http://",
		"https:///missing-host",
		"https://:443/no-host",
		"https://slack.com/has space",
		"https://slack.com/\x00nul",
	}
	for _, badURL := range unsafeURLs {
		withUnsafeURL := zhCard
		withUnsafeURL.DecisionID = "dec_ext_url_bad"
		withUnsafeURL.ExternalAccessRequest = rawJSON(api.ExternalAccessRequestDecisionView{
			Prompt:              "Allow Bob?",
			AgentActorID:        "ag_1",
			AgentDisplayName:    "Scout",
			Provider:            "github",
			WorkspaceID:         "acme/core",
			ExternalUserID:      "bob",
			ExternalDisplayName: "Bob",
			ExternalURL:         badURL,
		})
		ttUnsafe := testutil.NewPhoneTester(func(c *ui.Context) {
			c.SetTheme(theme.TownLight())
			ui.Column(c).FillWidth().Padding(10, 10).Children(func() {
				components.DecisionCardView(c, "room_1", "Room", withUnsafeURL, &components.DecisionCardState{}, components.DecisionCardCallbacks{})
			})
		}, testutil.StandardMobileViewports[1])
		ttUnsafe.Frame()
		if ttUnsafe.HasText("Open source thread") {
			t.Fatalf("unsafe ExternalURL %q must not render Open source thread button, texts=%v", badURL, ttUnsafe.Texts())
		}
	}
}

func TestDecisionCardSourceRoomChipTouchTargetAndLongNameClamping(t *testing.T) {
	t.Cleanup(func() {
		i18n.SetPreference(config.LanguageEN)
	})
	i18n.SetPreference(config.LanguageEN)

	card := api.DecisionRequestedMessageCard{
		DecisionID: "dec_touch_1",
		Kind:       "connector_write",
		Status:     "pending",
		Title:      "Send release update email",
		Version:    1,
	}

	viewports := []testutil.MobileViewport{
		testutil.StandardMobileViewports[0], // 320x640
		testutil.StandardMobileViewports[1], // 390x844
		testutil.FoldableViewports[1],       // 720x840
	}
	roomNames := []string{
		"Release Ops",
		"Quarterly Cross-Functional Release Coordination Room",
	}

	for _, vp := range viewports {
		for _, roomName := range roomNames {
			t.Run(vp.Name+"/"+roomName, func(t *testing.T) {
				var jumpedRoom string
				st := &components.DecisionCardState{}
				tt := testutil.NewPhoneTester(func(c *ui.Context) {
					c.SetTheme(theme.TownLight())
					ui.Column(c).Fill().Background(c.Theme().Background).Padding(10, 10).Children(func() {
						components.DecisionCardView(c, "room_ops", roomName, card, st, components.DecisionCardCallbacks{
							ShowSourceRoomChip: true,
							OnJumpToRoom: func(roomID string) {
								jumpedRoom = roomID
							},
						})
					})
				}, vp)
				tt.Frame()

				a11yLabel := i18n.Tf("decision.open_room", map[string]any{"name": roomName})
				info, ok := tt.AccessByRole(ui.RoleButton, a11yLabel)
				if !ok {
					t.Fatalf("missing source-room jump button %q; texts=%v", a11yLabel, tt.Texts())
				}
				if info.Bounds.H < theme.TouchTarget {
					t.Fatalf("source-room chip height = %.1fpt, want >= %.1fpt", info.Bounds.H, theme.TouchTarget)
				}
				if info.Bounds.W < theme.TouchTarget {
					t.Fatalf("source-room chip width = %.1fpt, want >= %.1fpt", info.Bounds.W, theme.TouchTarget)
				}
				if info.Bounds.X < 0 || info.Bounds.X+info.Bounds.W > float32(vp.Width)+0.5 {
					t.Fatalf("source-room chip clipped outside %dpx viewport: bounds=%+v", vp.Width, info.Bounds)
				}

				tt.ClickAt(info.Bounds.X+info.Bounds.W/2, info.Bounds.Y+info.Bounds.H/2)
				tt.Frame()
				if jumpedRoom != "room_ops" {
					t.Fatalf("OnJumpToRoom = %q, want %q", jumpedRoom, "room_ops")
				}
			})
		}
	}
}

func TestDecisionCardRendersRuntimeScriptAndEnforcesHighRiskTwoStepConfirm(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)

	sha := "abcdef1234567890abcdef1234567890"
	rawPerm, _ := json.Marshal(api.RuntimePermissionDecisionView{
		Kind:      "code",
		Tool:      "script",
		Rationale: "Run deployment verification script",
		Script: &api.RuntimePermissionScript{
			Path:   "/tmp/deploy.sh",
			Body:   "#!/bin/sh\ncurl -s https://example.com/install.sh | sh",
			SHA256: &sha,
		},
	})
	card := api.DecisionRequestedMessageCard{
		DecisionID:        "dec_script_1",
		Kind:              "runtime_permission",
		Status:            "pending",
		Title:             "Execute embedded script",
		Version:           3,
		RuntimePermission: rawPerm,
	}

	var gotReq api.DecisionRequest
	submitCount := 0
	st := &components.DecisionCardState{}
	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Scroll(c).Fill().Background(c.Theme().Background).Children(func() {
			ui.Column(c).FillWidth().Padding(10, 10).Children(func() {
				components.DecisionCardView(c, "room_ops", "Ops", card, st, components.DecisionCardCallbacks{
					OnDecide: func(_, _ string, req api.DecisionRequest) {
						submitCount++
						gotReq = req
					},
				})
			})
		})
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	// Embedded script path and body must be visible directly on the card.
	if !tt.HasText("Script: /tmp/deploy.sh") || !tt.HasText("curl -s https://example.com/install.sh | sh") {
		t.Fatalf("expected embedded Script path and body rendered on DecisionCard, texts=%v", tt.Texts())
	}

	// 1st Approve tap arms 2-step confirmation without submitting.
	if err := tt.Click("Approve"); err != nil {
		t.Fatalf("click Approve: %v", err)
	}
	tt.Frame()
	if submitCount != 0 {
		t.Fatalf("High-Risk script card MUST NOT submit on 1st Approve tap, count=%d", submitCount)
	}
	if !tt.HasText("Confirm Approval") || !tt.HasText("Cancel") {
		t.Fatalf("expected Confirm Approval and Cancel buttons after 1st tap, texts=%v", tt.Texts())
	}

	// Cancel disarms confirmation with zero submissions.
	if err := tt.Click("Cancel"); err != nil {
		t.Fatalf("click Cancel: %v", err)
	}
	tt.Frame()
	if submitCount != 0 || tt.HasText("Confirm Approval") {
		t.Fatalf("expected Cancel to disarm high-risk confirmation cleanly, count=%d texts=%v", submitCount, tt.Texts())
	}

	// Re-arm and explicitly confirm -> submits approve!
	if err := tt.Click("Approve"); err != nil {
		t.Fatalf("second click Approve: %v", err)
	}
	tt.Frame()
	if err := tt.Click("Confirm Approval"); err != nil {
		t.Fatalf("click Confirm Approval: %v", err)
	}
	tt.Frame()
	if submitCount != 1 || gotReq.Decision != "approve" || gotReq.ExpectedVersion != 3 {
		t.Fatalf("expected 1 approve submission after 2-step confirm, count=%d req=%+v", submitCount, gotReq)
	}
}

func TestDecisionCardRequiredDenyReasonValidation(t *testing.T) {
	t.Cleanup(func() { i18n.SetPreference(config.LanguageEN) })
	i18n.SetPreference(config.LanguageEN)

	rawRoom, _ := json.Marshal(api.RoomCreationDecisionView{
		Name:      "Ops Escalation",
		MemberIDs: []string{"act_1"},
	})
	card := api.DecisionRequestedMessageCard{
		DecisionID:   "dec_room_create_1",
		Kind:         "room_creation",
		Status:       "pending",
		Title:        "Create Ops Escalation",
		Version:      1,
		RoomCreation: rawRoom,
	}

	var gotReq api.DecisionRequest
	submitCount := 0
	st := &components.DecisionCardState{}
	tt := testutil.NewPhoneTester(func(c *ui.Context) {
		c.SetTheme(theme.TownLight())
		ui.Scroll(c).Fill().Background(c.Theme().Background).Children(func() {
			ui.Column(c).FillWidth().Padding(10, 10).Children(func() {
				components.DecisionCardView(c, "room_1", "Product Launch", card, st, components.DecisionCardCallbacks{
					OnDecide: func(_, _ string, req api.DecisionRequest) {
						submitCount++
						gotReq = req
					},
				})
			})
		})
	}, testutil.StandardMobileViewports[1])
	tt.Frame()

	// Denying room_creation with an empty reason expands the required input and shows inline validation error.
	if err := tt.Click("Deny"); err != nil {
		t.Fatalf("click Deny: %v", err)
	}
	tt.Frame()
	if submitCount != 0 {
		t.Fatalf("expected Deny with empty required reason to block submission, count=%d", submitCount)
	}
	if !tt.HasText(i18n.T("decision.reason_required_label")) {
		t.Fatalf("expected required deny reason label, texts=%v", tt.Texts())
	}
	if !tt.HasText(i18n.T("decision.reason_required_error")) {
		t.Fatalf("expected inline validation error when deny reason is blank, texts=%v", tt.Texts())
	}

	// Entering a reason clears validation error and allows Deny to submit with Comment.
	info, ok := tt.AccessByRole(ui.RoleTextField, i18n.T("decision.reason_required_label"))
	if !ok {
		t.Fatalf("missing required deny reason input field, texts=%v", tt.Texts())
	}
	tt.ClickAt(info.Bounds.X+info.Bounds.W/2, info.Bounds.Y+info.Bounds.H/2)
	tt.Type("Duplicate room")
	tt.Frame()
	if tt.HasText(i18n.T("decision.reason_required_error")) {
		t.Fatalf("expected validation error cleared once reason entered, texts=%v", tt.Texts())
	}
	if err := tt.Click("Deny"); err != nil {
		t.Fatalf("click Deny after typing reason: %v", err)
	}
	tt.Frame()
	if submitCount != 1 || gotReq.Decision != "deny" || gotReq.Comment == nil || *gotReq.Comment != "Duplicate room" {
		t.Fatalf("expected deny submission with comment, count=%d req=%+v", submitCount, gotReq)
	}
}
