package typedcard

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"testing"
	"unicode"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"
	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"pgregory.net/rapid"
)

type statefulExternalAskerStore struct {
	baseActiveCount int64
	askers          map[string]string // identityKey -> status ("active", "revoked", ...)
	lockErr         error
	ops             []string
	upsertCount     int
}

func askerIdentityKey(tenantID, agentActorID, provider, workspaceID, externalUserID string) string {
	return tenantID + "|" + agentActorID + "|" + provider + "|" + workspaceID + "|" + externalUserID
}

func (s *statefulExternalAskerStore) activeCount() int64 {
	total := s.baseActiveCount
	for _, status := range s.askers {
		if status == "active" {
			total++
		}
	}
	return total
}

func (s *statefulExternalAskerStore) resetCallLog() {
	s.ops = nil
	s.upsertCount = 0
}

func (s *statefulExternalAskerStore) AcquireAdvisoryTransactionLock(_ context.Context, lockKey string) error {
	s.ops = append(s.ops, "lock:"+lockKey)
	return s.lockErr
}

func (s *statefulExternalAskerStore) GetExternalAskerByIdentity(_ context.Context, arg store.GetExternalAskerByIdentityParams) (store.AgentExternalAsker, error) {
	s.ops = append(s.ops, "get")
	key := askerIdentityKey(arg.TenantID, arg.AgentActorID, arg.Provider, arg.WorkspaceID, arg.ExternalUserID)
	status, ok := s.askers[key]
	if !ok {
		return store.AgentExternalAsker{}, pgx.ErrNoRows
	}
	return store.AgentExternalAsker{Status: status}, nil
}

func (s *statefulExternalAskerStore) CountActiveExternalAskersForAgent(_ context.Context, _ store.CountActiveExternalAskersForAgentParams) (int64, error) {
	s.ops = append(s.ops, "count")
	return s.activeCount(), nil
}

func (s *statefulExternalAskerStore) UpsertExternalAsker(_ context.Context, arg store.UpsertExternalAskerParams) (store.AgentExternalAsker, error) {
	s.ops = append(s.ops, "upsert")
	s.upsertCount++
	key := askerIdentityKey(arg.TenantID, arg.AgentActorID, arg.Provider, arg.WorkspaceID, arg.ExternalUserID)
	s.askers[key] = "active"
	return store.AgentExternalAsker{ID: arg.ID, Status: "active"}, nil
}

// Regression commits: dfed9b5cf
func TestPropertyExternalAskerGrantCapAndLockKey(t *testing.T) {
	t.Parallel()

	rapid.Check(t, func(t *rapid.T) {
		tenantID := "tenant_" + rapid.StringMatching(`[a-z0-9]{1,10}`).Draw(t, "tenant")
		agentID := "actor_agent_" + rapid.StringMatching(`[a-z0-9]{1,10}`).Draw(t, "agent")
		sponsorID := "actor_sponsor_" + rapid.StringMatching(`[a-z0-9]{1,10}`).Draw(t, "sponsor")

		wantLockKey := "external-askers|" + tenantID + "|" + agentID
		if got := externalAskersLockKey(tenantID, agentID); got != wantLockKey {
			t.Fatalf("externalAskersLockKey(%q, %q) = %q, want %q", tenantID, agentID, got, wantLockKey)
		}

		// Start near or below the capacity boundary so sequences exercise transitions across MaxExternalAskersPerAgent.
		baseActive := int64(rapid.IntRange(MaxExternalAskersPerAgent-6, MaxExternalAskersPerAgent).Draw(t, "base_active"))
		st := &statefulExternalAskerStore{
			baseActiveCount: baseActive,
			askers:          map[string]string{},
		}

		// Pre-seed a few known active and revoked identities within cap.
		userPool := []string{"U1", "U2", "U3", "U4", "U5", "U6", "U7", "U8"}
		for _, u := range userPool[:3] {
			if st.activeCount() < MaxExternalAskersPerAgent && rapid.Bool().Draw(t, "seed_active_"+u) {
				st.askers[askerIdentityKey(tenantID, agentID, "slack", "W1", u)] = "active"
			} else if rapid.Bool().Draw(t, "seed_revoked_"+u) {
				st.askers[askerIdentityKey(tenantID, agentID, "slack", "W1", u)] = "revoked"
			}
		}

		steps := rapid.IntRange(1, 20).Draw(t, "steps")
		injectedLockErr := errors.New("advisory lock failed")

		for step := range steps {
			user := rapid.SampledFrom(userPool).Draw(t, fmt.Sprintf("u_%d", step))
			req := externalAccessRequestPayload{
				AgentActorID:   agentID,
				Provider:       "slack",
				WorkspaceID:    "W1",
				ExternalUserID: user,
				DisplayName:    "User " + user,
			}
			key := askerIdentityKey(tenantID, agentID, req.Provider, req.WorkspaceID, req.ExternalUserID)
			wasActive := st.askers[key] == "active"
			beforeCount := st.activeCount()

			failLock := rapid.IntRange(0, 7).Draw(t, fmt.Sprintf("fail_lock_%d", step)) == 0
			if failLock {
				st.lockErr = injectedLockErr
			} else {
				st.lockErr = nil
			}
			st.resetCallLog()

			err := grantExternalAskerInTx(context.Background(), st, tenantID, agentID, sponsorID, req, req.DisplayName)

			// Lock MUST always be the first operation with the exact per-(tenant, agent) key.
			if len(st.ops) == 0 || st.ops[0] != "lock:"+wantLockKey {
				t.Fatalf("step %d: first op=%v, want lock:%s", step, st.ops, wantLockKey)
			}
			if failLock {
				if !errors.Is(err, injectedLockErr) || len(st.ops) != 1 || st.upsertCount != 0 {
					t.Fatalf("step %d: lock error not handled fail-closed: err=%v ops=%v upserts=%d", step, err, st.ops, st.upsertCount)
				}
				continue
			}

			if wasActive {
				// Already-active asker re-upserts idempotently even at capacity without increasing active count.
				if err != nil || st.upsertCount != 1 || st.activeCount() != beforeCount {
					t.Fatalf("step %d: active re-grant failed: err=%v upserts=%d before=%d after=%d",
						step, err, st.upsertCount, beforeCount, st.activeCount())
				}
				if slices.Contains(st.ops, "count") {
					t.Fatalf("step %d: already-active asker unnecessarily counted active askers: ops=%v", step, st.ops)
				}
				continue
			}

			if beforeCount >= MaxExternalAskersPerAgent {
				if !errors.Is(err, ErrConflict) || st.upsertCount != 0 || st.activeCount() != beforeCount {
					t.Fatalf("step %d: cap enforcement failed at %d: err=%v upserts=%d after=%d",
						step, beforeCount, err, st.upsertCount, st.activeCount())
				}
				continue
			}

			if err != nil || st.upsertCount != 1 || st.activeCount() != beforeCount+1 {
				t.Fatalf("step %d: under-cap grant failed (before=%d): err=%v upserts=%d after=%d",
					step, beforeCount, err, st.upsertCount, st.activeCount())
			}
			if st.activeCount() > MaxExternalAskersPerAgent {
				t.Fatalf("step %d: active count %d exceeded cap %d", step, st.activeCount(), MaxExternalAskersPerAgent)
			}
		}
	})
}

// Regression commits: 9bd230220
func TestPropertyProfileSourcesAndDecisionAuthorityBounds(t *testing.T) {
	t.Parallel()

	t.Run("normalize_profile_sources_upload_ids_and_links", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			decision := rapid.SampledFrom([]string{"done", "skipped", "approve", "deny", ""}).Draw(t, "decision")

			nUploads := rapid.IntRange(0, maxProfileSourceAttachments+2).Draw(t, "n_uploads")
			uploads := make([]string, nUploads)
			for i := range nUploads {
				kind := rapid.IntRange(0, 5).Draw(t, fmt.Sprintf("uk_%d", i))
				switch kind {
				case 0:
					uploads[i] = rapid.StringMatching(`[ \t\r\n]{0,4}`).Draw(t, fmt.Sprintf("u_blank_%d", i))
				case 1:
					uploads[i] = strings.Repeat("a", rapid.IntRange(129, 160).Draw(t, fmt.Sprintf("u_long_%d", i)))
				case 2:
					// Exact 128-byte boundary with surrounding whitespace.
					uploads[i] = " " + strings.Repeat("b", 128) + " "
				case 3:
					// Small pool to trigger trimmed duplicates frequently.
					tok := rapid.SampledFrom([]string{"up_1", "up_2", "up_3"}).Draw(t, fmt.Sprintf("u_dup_%d", i))
					padL := rapid.StringMatching(`[ \t]{0,2}`).Draw(t, fmt.Sprintf("u_pl_%d", i))
					padR := rapid.StringMatching(`[ \t]{0,2}`).Draw(t, fmt.Sprintf("u_pr_%d", i))
					uploads[i] = padL + tok + padR
				default:
					uploads[i] = fmt.Sprintf("upload_%d_%s", i, rapid.StringMatching(`[a-z0-9]{1,12}`).Draw(t, fmt.Sprintf("u_ok_%d", i)))
				}
			}

			nLinks := rapid.IntRange(0, maxProfileSourceLinks+2).Draw(t, "n_links")
			links := make([]string, nLinks)
			for i := range nLinks {
				lKind := rapid.IntRange(0, 4).Draw(t, fmt.Sprintf("lk_%d", i))
				switch lKind {
				case 0:
					links[i] = " https://example.com/" + rapid.SampledFrom([]string{"a", "b", "c"}).Draw(t, fmt.Sprintf("l_ok_%d", i)) + " "
				case 1:
					links[i] = "http://portfolio.test/" + rapid.StringMatching(`[a-z0-9]{1,8}`).Draw(t, fmt.Sprintf("l_http_%d", i))
				case 2:
					links[i] = "javascript:alert(1)"
				case 3:
					links[i] = "https://example.com/with space"
				default:
					links[i] = "https://example.com/" + strings.Repeat("x", maxProfileSourceLinkLength)
				}
			}

			cmd := DecisionAnswerCommand{
				Decision:            decision,
				Links:               links,
				AttachmentUploadIDs: uploads,
			}
			got, err := normalizeProfileSourcesAnswer(cmd)

			// Oracle matching exact specification.
			wantValid := (decision == "done" || decision == "skipped") &&
				len(links) <= maxProfileSourceLinks &&
				len(uploads) <= maxProfileSourceAttachments &&
				!(decision == "skipped" && (len(links) > 0 || len(uploads) > 0))

			var wantLinks []string
			if wantValid {
				seenLinks := map[string]struct{}{}
				for _, raw := range links {
					trimmed := strings.TrimSpace(raw)
					if !validProfileSourceLink(trimmed) {
						wantValid = false
						break
					}
					if _, dup := seenLinks[trimmed]; dup {
						continue
					}
					seenLinks[trimmed] = struct{}{}
					wantLinks = append(wantLinks, trimmed)
				}
			}
			var wantUploads []string
			if wantValid {
				seenUploads := map[string]struct{}{}
				for _, raw := range uploads {
					trimmed := strings.TrimSpace(raw)
					if trimmed == "" || len(trimmed) > 128 {
						wantValid = false
						break
					}
					if _, dup := seenUploads[trimmed]; dup {
						wantValid = false
						break
					}
					seenUploads[trimmed] = struct{}{}
					wantUploads = append(wantUploads, trimmed)
				}
			}

			if !wantValid {
				if !errors.Is(err, ErrInvalid) {
					t.Fatalf("normalizeProfileSourcesAnswer(%+v) = (%+v, %v), want ErrInvalid", cmd, got, err)
				}
				return
			}
			if err != nil {
				t.Fatalf("normalizeProfileSourcesAnswer(%+v) unexpectedly failed: %v", cmd, err)
			}
			if got.Decision != decision || !slices.Equal(got.Links, wantLinks) || !slices.Equal(got.AttachmentUploadIDs, wantUploads) {
				t.Fatalf("normalizeProfileSourcesAnswer mismatch: got=%+v want=(decision=%q links=%v uploads=%v)",
					got, decision, wantLinks, wantUploads)
			}
		})
	})

	t.Run("authorize_decision_authority_and_non_pending_cards_fail_closed", func(t *testing.T) {
		t.Parallel()
		allKinds := []string{
			DecisionKindConnectorWrite,
			DecisionKindAgentChange,
			DecisionKindQuestion,
			DecisionKindRuntimePermission,
			DecisionKindProfileSetupApps,
			DecisionKindProfileSetupSources,
			DecisionKindConnectionAuth,
			DecisionKindProviderKey,
			DecisionKindBrowserConnection,
			DecisionKindRoomCreation,
			DecisionKindComputerPermission,
			DecisionKindSearchKey,
			DecisionKindExternalAccessRequest,
			"",
			"unknown_kind",
		}
		actorPool := []string{"", "actor_alice", "actor_bob", "actor_carol"}
		scopePool := []string{"", "private", "workspace", "public", "org"}

		rapid.Check(t, func(t *rapid.T) {
			row := store.GetDecisionAuthorityRow{
				Kind:                     rapid.SampledFrom(allKinds).Draw(t, "kind"),
				CallerActorID:            rapid.SampledFrom(actorPool).Draw(t, "caller"),
				DeciderActorID:           rapid.SampledFrom(actorPool).Draw(t, "decider"),
				RequesterVisibilityScope: rapid.SampledFrom(scopePool).Draw(t, "scope"),
			}

			err := authorizeDecisionAuthority(row)
			wantAllowed := row.CallerActorID != "" && row.DeciderActorID != "" &&
				(row.CallerActorID == row.DeciderActorID ||
					(row.Kind == DecisionKindRoomCreation && row.RequesterVisibilityScope == "workspace"))
			if wantAllowed {
				if err != nil {
					t.Fatalf("authorizeDecisionAuthority(%+v) = %v, want nil", row, err)
				}
			} else if !errors.Is(err, ErrForbidden) {
				t.Fatalf("authorizeDecisionAuthority(%+v) = %v, want ErrForbidden", row, err)
			}

			// Non-open (non-pending), version-mismatched, or authorizing-non-deny cards MUST fail closed with ErrConflict.
			cardVer := int64(rapid.IntRange(1, 5).Draw(t, "card_ver"))
			expVer := cardVer
			var open bool
			status := rapid.SampledFrom([]string{"answered", "denied", "expired", "succeeded", "failed", "pending"}).Draw(t, "status")
			dec := rapid.SampledFrom([]string{"approve", "deny", "submit"}).Draw(t, "dec")

			conflictMode := rapid.IntRange(0, 2).Draw(t, "conflict_mode")
			switch conflictMode {
			case 0:
				open = false
			case 1:
				open = true
				expVer = cardVer + 1
			default:
				open = true
				status = "authorizing"
				dec = rapid.SampledFrom([]string{"approve", "submit", "done"}).Draw(t, "non_deny")
			}

			step := &decisionAnswerStep{
				command: DecisionAnswerCommand{ExpectedVersion: expVer, Decision: dec},
				authority: store.GetDecisionAuthorityRow{
					Kind:        DecisionKindConnectorWrite,
					CardVersion: cardVer,
					Open:        open,
					Status:      status,
					Request:     []byte(`{}`),
				},
			}
			if _, applyErr := step.apply(context.Background(), nil, nil); !errors.Is(applyErr, ErrConflict) {
				t.Fatalf("decisionAnswerStep.apply (mode=%d open=%v ver=%d/%d status=%q dec=%q) err=%v, want ErrConflict",
					conflictMode, open, cardVer, expVer, status, dec, applyErr)
			}
		})
	})

	t.Run("checkbox_answer_bounds", func(t *testing.T) {
		t.Parallel()
		q := DecisionQuestion{
			ID:      "q1",
			Prompt:  "Choose",
			Input:   "checkbox",
			Options: []DecisionQuestionOption{{ID: "o1", Label: "One"}},
		}
		rapid.Check(t, func(t *rapid.T) {
			mode := rapid.IntRange(0, 5).Draw(t, "cb_mode")
			switch mode {
			case 0:
				// Empty slice must fail.
				if _, err := normalizeQuestionAnswer(q, []string{}); !errors.Is(err, ErrInvalid) {
					t.Fatalf("empty checkbox err=%v, want ErrInvalid", err)
				}
			case 1:
				// Exceeding maxCheckboxAnswerItems must fail.
				n := maxCheckboxAnswerItems + rapid.IntRange(1, 20).Draw(t, "over_n")
				items := make([]string, n)
				for i := range n {
					items[i] = fmt.Sprintf("opt_%d", i)
				}
				if _, err := normalizeQuestionAnswer(q, items); !errors.Is(err, ErrInvalid) {
					t.Fatalf("oversized checkbox len=%d err=%v, want ErrInvalid", n, err)
				}
			case 2:
				// Whitespace-only item must fail.
				if _, err := normalizeQuestionAnswer(q, []string{"ok", "   \t "}); !errors.Is(err, ErrInvalid) {
					t.Fatalf("blank checkbox item err=%v, want ErrInvalid", err)
				}
			case 3:
				// Item exceeding 200 runes must fail.
				longItem := strings.Repeat("\u00e9", rapid.IntRange(201, 230).Draw(t, "long_cb"))
				if _, err := normalizeQuestionAnswer(q, []string{longItem}); !errors.Is(err, ErrInvalid) {
					t.Fatalf("oversized checkbox item err=%v, want ErrInvalid", err)
				}
			case 4:
				// Trimmed duplicate items must fail.
				tok := "choice_" + rapid.StringMatching(`[a-z0-9]{1,8}`).Draw(t, "dup_cb")
				if _, err := normalizeQuestionAnswer(q, []string{tok, "  " + tok + "  "}); !errors.Is(err, ErrInvalid) {
					t.Fatalf("duplicate trimmed checkbox item err=%v, want ErrInvalid", err)
				}
			default:
				// Valid 1..maxCheckboxAnswerItems unique trimmed items succeed.
				n := rapid.IntRange(1, maxCheckboxAnswerItems).Draw(t, "ok_n")
				items := make([]string, n)
				want := make([]string, n)
				for i := range n {
					val := fmt.Sprintf("item_%d", i)
					items[i] = " " + val + " "
					want[i] = val
				}
				got, err := normalizeQuestionAnswer(q, items)
				if err != nil {
					t.Fatalf("valid checkbox len=%d failed: %v", n, err)
				}
				gotSlice, ok := got.([]string)
				if !ok || !slices.Equal(gotSlice, want) {
					t.Fatalf("valid checkbox got=%v, want=%v", got, want)
				}
			}
		})
	})
}

// Regression commits: 7a5e92e56
func TestPropertyHerdrAnswerValidationAndExtraction(t *testing.T) {
	t.Parallel()

	t.Run("target_questions_and_draft_validation", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			compID := rapid.OneOf(
				rapid.Just(""),
				rapid.StringMatching(`[A-Za-z0-9_-]{1,24}`),
			).Draw(t, "comp_id")
			paneID := rapid.OneOf(
				rapid.Just(""),
				rapid.StringMatching(`[ \t\r\n]{1,4}`),
				rapid.StringMatching(`w[0-9]{1,2}:p[0-9]{1,2}`),
				rapid.Just(strings.Repeat("\u00e9", 128)),
				rapid.Just(strings.Repeat("\u00e9", 129)),
			).Draw(t, "pane_id")
			seq := rapid.Int64Range(-10, 500).Draw(t, "seq")

			target := &HerdrAnswerTarget{ComputerID: compID, PaneID: paneID, StateChangeSeq: seq}
			wantValidTarget := compID != "" && strings.TrimSpace(paneID) != "" && utf8.RuneCountInString(paneID) <= 128 && seq >= 0
			if got := target.valid(); got != wantValidTarget {
				t.Fatalf("(%+v).valid() = %v, want %v", target, got, wantValidTarget)
			}

			nQ := rapid.IntRange(0, 3).Draw(t, "n_q")
			questions := make([]DecisionQuestion, nQ)
			for i := range nQ {
				questions[i] = DecisionQuestion{
					ID:     rapid.SampledFrom([]string{herdrAnswerQuestionID, "q1", "other", ""}).Draw(t, fmt.Sprintf("qid_%d", i)),
					Prompt: "Pick one?",
					Input:  rapid.SampledFrom([]string{"radio", "checkbox", "text", ""}).Draw(t, fmt.Sprintf("qin_%d", i)),
					Options: []DecisionQuestionOption{
						{ID: "opt_1", Label: "Yes"},
						{ID: "opt_2", Label: "No"},
					},
				}
			}
			wantHerdrQ := len(questions) == 1 && questions[0].ID == herdrAnswerQuestionID && questions[0].Input == "radio"
			if got := herdrAnswerQuestions(questions); got != wantHerdrQ {
				t.Fatalf("herdrAnswerQuestions(%+v) = %v, want %v", questions, got, wantHerdrQ)
			}

			// DecisionCommand.draft() must reject invalid target, non-herdr questions, AlterEgoTaskID, or Runtime.
			alterEgoTaskID := ""
			if rapid.Bool().Draw(t, "with_alter_ego") {
				alterEgoTaskID = "task_1"
			}
			var runtimeRaw json.RawMessage
			if rapid.Bool().Draw(t, "with_runtime") {
				runtimeRaw = json.RawMessage(`{"run":"r1"}`)
			}
			cmd := DecisionCommand{
				AlterEgoTaskID: alterEgoTaskID,
				Question: &QuestionDecision{
					Prompt:    "A coding agent is waiting",
					Questions: questions,
					Herdr:     target,
					Runtime:   runtimeRaw,
				},
			}
			_, draftErr := cmd.draft()
			wantDraftOK := wantValidTarget && wantHerdrQ && alterEgoTaskID == "" && len(runtimeRaw) == 0
			if wantDraftOK {
				if draftErr != nil {
					t.Fatalf("valid herdr DecisionCommand.draft() failed: %v", draftErr)
				}
			} else if !errors.Is(draftErr, ErrInvalid) {
				t.Fatalf("invalid herdr DecisionCommand.draft() err=%v, want ErrInvalid (validTarget=%v validQ=%v task=%q rt=%s)",
					draftErr, wantValidTarget, wantHerdrQ, alterEgoTaskID, runtimeRaw)
			}
		})
	})

	t.Run("answer_text_extraction_single_pass_and_control_char_rejection", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			// Include cascading options (opt_1.Label == opt_2.ID) to verify single-pass extraction.
			opt1Label := "opt_2"
			opt2Label := "SHOULD_NOT_CASCADE_" + rapid.StringMatching(`[A-Z]{4,8}`).Draw(t, "cascade")
			view := questionView{
				Prompt: "Approve plan?",
				Questions: []DecisionQuestion{{
					ID:     herdrAnswerQuestionID,
					Prompt: "Choose",
					Input:  "radio",
					Options: []DecisionQuestionOption{
						{ID: "opt_1", Label: opt1Label},
						{ID: "opt_2", Label: opt2Label},
						{ID: "opt_ctrl", Label: "bad\nrm -rf /"},
					},
				}},
			}

			// Selecting opt_1 resolves strictly once to "opt_2" (never cascades to opt2Label).
			gotOpt1, ok1 := herdrAnswerText(view, decisionAnswer{Answers: map[string]any{herdrAnswerQuestionID: "opt_1"}})
			if !ok1 || gotOpt1 != opt1Label {
				t.Fatalf("opt_1 extraction = (%q, %v), want (%q, true)", gotOpt1, ok1, opt1Label)
			}

			// Even if an option's label contains a control char, herdrAnswerText must reject it.
			if txt, ok := herdrAnswerText(view, decisionAnswer{Answers: map[string]any{herdrAnswerQuestionID: "opt_ctrl"}}); ok {
				t.Fatalf("option with control char label accepted as %q", txt)
			}

			// Non-string values (slice, int, nil) or missing answer key must fail.
			nonString := rapid.SampledFrom([]any{nil, 42, true, []string{"opt_1"}, map[string]any{"a": "b"}}).Draw(t, "non_str")
			if txt, ok := herdrAnswerText(view, decisionAnswer{Answers: map[string]any{herdrAnswerQuestionID: nonString}}); ok {
				t.Fatalf("non-string answer %#v accepted as %q", nonString, txt)
			}

			// Arbitrary written owner answers: accept iff non-blank, <= maxHerdrAnswerRunes, no control runes.
			caseKind := rapid.IntRange(0, 4).Draw(t, "ans_kind")
			var written string
			switch caseKind {
			case 0:
				written = rapid.StringMatching(`[ \t\r\n]{0,6}`).Draw(t, "blank_ans")
			case 1:
				// Inject control rune (LF, CR, ESC, NUL, TAB, DEL, C1 NEL).
				ctrl := rapid.SampledFrom([]string{"\n", "\r", "\x1b", "\x00", "\t", "\x7f", "\u0085"}).Draw(t, "ctrl_rune")
				written = "yes" + ctrl + "echo pwned"
			case 2:
				// Exceeding maxHerdrAnswerRunes.
				written = strings.Repeat("\u20ac", maxHerdrAnswerRunes+rapid.IntRange(1, 32).Draw(t, "over_runes"))
			case 3:
				// Exact maxHerdrAnswerRunes boundary with multi-byte UTF-8.
				written = strings.Repeat("\u20ac", maxHerdrAnswerRunes)
			default:
				written = "custom_" + rapid.StringMatching(`[A-Za-z0-9 .,!?_-]{1,64}`).Draw(t, "custom_ans")
			}

			got, ok := herdrAnswerText(view, decisionAnswer{Answers: map[string]any{herdrAnswerQuestionID: written}})
			wantOK := strings.TrimSpace(written) != "" &&
				utf8.RuneCountInString(written) <= maxHerdrAnswerRunes &&
				!strings.ContainsFunc(written, unicode.IsControl)
			if ok != wantOK {
				t.Fatalf("herdrAnswerText(%q) ok=%v, want %v (got=%q)", written, ok, wantOK, got)
			}
			if ok {
				if got != written || strings.ContainsFunc(got, unicode.IsControl) || utf8.RuneCountInString(got) > maxHerdrAnswerRunes {
					t.Fatalf("herdrAnswerText(%q) returned invalid text %q", written, got)
				}
			}
		})
	})

	t.Run("outcome_and_notice_text_statuses", func(t *testing.T) {
		t.Parallel()
		allStatuses := []string{
			HerdrAnswerSent,
			HerdrAnswerPaneClosed,
			HerdrAnswerPaneNotBlocked,
			HerdrAnswerOutcomeUnknown,
			HerdrAnswerNotDelivered,
			HerdrAnswerInvalid,
			herdrAnswerSending,
			"",
			"unexpected_status",
		}
		rapid.Check(t, func(t *rapid.T) {
			target := HerdrAnswerTarget{
				ComputerID:     "comp_" + rapid.StringMatching(`[a-z0-9]{1,8}`).Draw(t, "c"),
				PaneID:         "w" + strconv.Itoa(rapid.IntRange(1, 9).Draw(t, "w")) + ":p" + strconv.Itoa(rapid.IntRange(1, 9).Draw(t, "p")),
				StateChangeSeq: rapid.Int64Range(0, 10000).Draw(t, "seq"),
			}
			status := rapid.SampledFrom(allStatuses).Draw(t, "status")

			// herdrOutcome must always produce a non-empty human-readable outcome message.
			if outcome := herdrOutcome(status); strings.TrimSpace(outcome) == "" {
				t.Fatalf("herdrOutcome(%q) returned empty string", status)
			}

			// Nil/empty result or pre-delivery "sending" status MUST return empty notice without error.
			if notice, err := herdrNoticeText(target, nil); err != nil || notice != "" {
				t.Fatalf("herdrNoticeText(nil) = (%q, %v), want (\"\", nil)", notice, err)
			}
			sendingEncoded, err := encodeHerdrResult(herdrAnswerSending)
			if err != nil {
				t.Fatalf("encodeHerdrResult(sending) err=%v", err)
			}
			if notice, err := herdrNoticeText(target, sendingEncoded); err != nil || notice != "" {
				t.Fatalf("herdrNoticeText(sending) = (%q, %v), want (\"\", nil)", notice, err)
			}

			// Recorded delivery statuses produce full notice containing pane, seq, status, outcome, and guardrail.
			encoded, err := encodeHerdrResult(status)
			if err != nil {
				t.Fatalf("encodeHerdrResult(%q) err=%v", status, err)
			}
			notice, err := herdrNoticeText(target, encoded)
			if err != nil {
				t.Fatalf("herdrNoticeText(%q) err=%v", status, err)
			}
			if status == "" || status == herdrAnswerSending {
				if notice != "" {
					t.Fatalf("herdrNoticeText(%q) = %q, want empty", status, notice)
				}
			} else {
				if !strings.Contains(notice, target.PaneID) ||
					!strings.Contains(notice, "state "+strconv.FormatInt(target.StateChangeSeq, 10)) ||
					!strings.Contains(notice, status) ||
					!strings.Contains(notice, herdrOutcome(status)) ||
					!strings.Contains(notice, "never send an answer to the pane yourself") {
					t.Fatalf("herdrNoticeText(%q) missing expected fields: %q", status, notice)
				}
			}

			// Malformed JSON result returns error.
			if _, err := herdrNoticeText(target, []byte("{malformed")); err == nil {
				t.Fatal("herdrNoticeText accepted malformed JSON")
			}
		})
	})
}
