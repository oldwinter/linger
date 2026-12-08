package taskexecution

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"slices"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/simplexai-labs/linger/apps/teamhub/internal/store"
	"pgregory.net/rapid"
)

// Regression commits: 6620626db
func TestPropertyInspectCurrentAttemptRunsDeterministicFailurePrecedence(t *testing.T) {
	t.Parallel()

	rapid.Check(t, func(t *rapid.T) {
		numEffects := rapid.IntRange(1, 3).Draw(t, "numEffects")
		effectIDs := make([]string, numEffects)

		type effectBlueprint struct {
			id        string
			runs      []participantRun
			terminals []participantTerminal
		}

		blueprints := make([]effectBlueprint, numEffects)
		allTerminals := make(map[string]participantTerminal)
		totalRuns := 0
		runSeq := 0

		for e := range numEffects {
			effID := fmt.Sprintf("eff_%d", e)
			effectIDs[e] = effID
			nRuns := rapid.IntRange(1, 4).Draw(t, "nRuns")
			runs := make([]participantRun, nRuns)
			var terms []participantTerminal

			for r := range nRuns {
				runSeq++
				// Randomize run ref prefix so sorted order differs from insertion order.
				refPrefix := rapid.StringMatching(`[a-z]{2}`).Draw(t, "refPrefix")
				runRef := fmt.Sprintf("%s_run_%02d", refPrefix, runSeq)
				runs[r] = participantRun{
					ActorID:           fmt.Sprintf("actor_%d", runSeq),
					AgentManagementID: fmt.Sprintf("agent_%d", runSeq),
					AgentRunRef:       runRef,
				}
				totalRuns++

				if rapid.Bool().Draw(t, "hasTerminal") {
					status := rapid.SampledFrom([]string{"succeeded", "failed", "canceled"}).Draw(t, "termStatus")
					term := participantTerminal{
						AgentRunRef: runRef,
						Status:      status,
						RuntimeType: rapid.SampledFrom([]string{"", "claude", "codex", "antigravity", "gemini"}).Draw(t, "rt"),
					}
					if status == "failed" {
						term.TerminalCode = rapid.SampledFrom([]string{
							"rate_limited",
							" rate_limited ",
							"runtime_crash",
							processInterruptedCode,
							"timeout",
							"",
						}).Draw(t, "termCode")
						term.TerminalMessage = rapid.SampledFrom([]string{
							"",
							"   ",
							"provider crash",
							processInterruptedCode,
							"quota reached",
						}).Draw(t, "termMsg")
						term.QuotaResetsAt = rapid.SampledFrom([]string{"", "2026-12-06T12:00:00Z"}).Draw(t, "resetsAt")
						term.ProfileID = rapid.SampledFrom([]string{"", "sub_01", "sub_02"}).Draw(t, "profileID")
					}
					terms = append(terms, term)
					allTerminals[runRef] = term
				}
			}
			blueprints[e] = effectBlueprint{id: effID, runs: runs, terminals: terms}
		}

		// Build original effects plus one unrelated distractor effect that must be fenced out.
		buildEffects := func(permute bool) []store.TaskEffect {
			effs := make([]store.TaskEffect, 0, numEffects+1)
			for idx, bp := range blueprints {
				terms := slices.Clone(bp.terminals)
				if permute && len(terms) > 1 {
					perm := rapid.Permutation(slices.Collect(func(yield func(int) bool) {
						for i := range terms {
							if !yield(i) {
								return
							}
						}
					})).Draw(t, fmt.Sprintf("termPerm_%d", idx))
					shuffled := make([]participantTerminal, len(terms))
					for i, p := range perm {
						shuffled[i] = terms[p]
					}
					terms = shuffled
				}
				obsBytes, err := json.Marshal(struct {
					ParticipantRuns      []participantRun      `json:"participant_runs"`
					ParticipantTerminals []participantTerminal `json:"participant_terminals,omitempty"`
				}{
					ParticipantRuns:      bp.runs,
					ParticipantTerminals: terms,
				})
				if err != nil {
					t.Fatalf("marshal observation: %v", err)
				}
				effs = append(effs, store.TaskEffect{
					ID:          bp.id,
					Operation:   "submit_agent_turn",
					Status:      "succeeded",
					Observation: obsBytes,
				})
			}
			// Distractor effect from another input revision must not leak in.
			effs = append(effs, store.TaskEffect{
				ID:        "eff_old_distractor",
				Operation: "submit_agent_turn",
				Status:    "succeeded",
				Observation: []byte(`{
					"participant_runs":[{"actor_id":"old","agent_management_id":"old","agent_run_ref":"old_run"}],
					"participant_terminals":[{"agent_run_ref":"old_run","status":"failed","terminal_code":"distractor_crash"}]
				}`),
			})
			if permute && len(effs) > 1 {
				perm := rapid.Permutation(slices.Collect(func(yield func(int) bool) {
					for i := range effs {
						if !yield(i) {
							return
						}
					}
				})).Draw(t, "effPerm")
				shuffled := make([]store.TaskEffect, len(effs))
				for i, p := range perm {
					shuffled[i] = effs[p]
				}
				effs = shuffled
			}
			return effs
		}

		idsJSON, err := json.Marshal(effectIDs)
		if err != nil {
			t.Fatalf("marshal effectIDs: %v", err)
		}
		input := store.TaskInputRevision{MessageEffectIds: idsJSON}

		effsA := buildEffects(false)
		effsB := buildEffects(true)

		resA, err := inspectCurrentAttemptRuns(input, effsA)
		if err != nil {
			t.Fatalf("inspectCurrentAttemptRuns(A) err = %v", err)
		}
		resB, err := inspectCurrentAttemptRuns(input, effsB)
		if err != nil {
			t.Fatalf("inspectCurrentAttemptRuns(B) err = %v", err)
		}

		// Repeated runs and permuted effects/terminals must be strictly deterministic.
		if resA != resB {
			t.Fatalf("non-deterministic result across permutations:\nA=%+v\nB=%+v", resA, resB)
		}
		for range 5 {
			resRepeat, repeatErr := inspectCurrentAttemptRuns(input, effsA)
			if repeatErr != nil || resRepeat != resA {
				t.Fatalf("repeated inspectCurrentAttemptRuns drifted: %+v vs %+v (err=%v)", resRepeat, resA, repeatErr)
			}
		}

		// Check independent reference invariants.
		wantAllTerminal := totalRuns > 0 && len(allTerminals) == totalRuns
		if resA.allTerminal != wantAllTerminal {
			t.Fatalf("allTerminal=%v, want %v", resA.allTerminal, wantAllTerminal)
		}

		hasFailed := false
		hasNonRateLimitedFailed := false
		hasCanceled := false
		for _, term := range allTerminals {
			switch term.Status {
			case "failed":
				hasFailed = true
				if strings.TrimSpace(term.TerminalCode) != "rate_limited" {
					hasNonRateLimitedFailed = true
				}
			case "canceled":
				hasCanceled = true
			}
		}
		if resA.failed != hasFailed {
			t.Fatalf("failed=%v, want %v", resA.failed, hasFailed)
		}
		if resA.canceled != hasCanceled {
			t.Fatalf("canceled=%v, want %v", resA.canceled, hasCanceled)
		}
		wantAllSucceeded := wantAllTerminal && !hasFailed && !hasCanceled
		if resA.allSucceeded != wantAllSucceeded {
			t.Fatalf("allSucceeded=%v, want %v", resA.allSucceeded, wantAllSucceeded)
		}
		if hasNonRateLimitedFailed && resA.terminalCode == "rate_limited" {
			t.Fatalf("rate_limited masked a non-rate-limited failure: %+v", resA)
		}
		if hasFailed && strings.TrimSpace(resA.failureMessage) == "" {
			t.Fatalf("failed attempt must always have a non-empty failureMessage: %+v", resA)
		}
	})
}

// Regression commits: 6620626db
func TestPropertyTruncateRunesSmallLimitSafety(t *testing.T) {
	t.Parallel()

	truncLen := utf8.RuneCountInString(taskReportTruncation)
	alphabet := []rune{'a', 'Z', '0', ' ', '\n', '\u4e2d', '\u6587', '\u26a0', '\U0001f680'}

	rapid.Check(t, func(t *rapid.T) {
		nRunes := rapid.IntRange(0, 120).Draw(t, "nRunes")
		runes := make([]rune, nRunes)
		for i := range nRunes {
			runes[i] = rapid.SampledFrom(alphabet).Draw(t, "r")
		}
		text := string(runes)

		var limit int
		switch rapid.IntRange(0, 3).Draw(t, "limitBucket") {
		case 0:
			limit = rapid.IntRange(-50, 0).Draw(t, "nonPositiveLimit")
		case 1:
			limit = rapid.IntRange(1, truncLen).Draw(t, "smallLimit")
		case 2:
			limit = rapid.IntRange(truncLen+1, 130).Draw(t, "mediumLimit")
		default:
			limit = rapid.IntRange(131, 5000).Draw(t, "largeLimit")
		}

		got := truncateRunes(text, limit)
		if !utf8.ValidString(got) {
			t.Fatalf("truncateRunes(%q, %d) returned invalid UTF-8: %q", text, limit, got)
		}
		gotLen := utf8.RuneCountInString(got)
		maxAllowed := max(0, limit)
		if gotLen > maxAllowed {
			t.Fatalf("truncateRunes rune length %d > max(0, %d)", gotLen, limit)
		}

		switch {
		case limit <= 0:
			if got != "" {
				t.Fatalf("truncateRunes(limit=%d) = %q, want empty", limit, got)
			}
		case nRunes <= limit:
			if got != text {
				t.Fatalf("text within limit altered: got %q want %q", got, text)
			}
		case limit <= truncLen:
			want := string(runes[:limit])
			if got != want {
				t.Fatalf("small limit(%d): got %q want %q", limit, got, want)
			}
		default:
			if gotLen != limit {
				t.Fatalf("truncated rune length = %d, want exact limit %d", gotLen, limit)
			}
			if !strings.HasSuffix(got, taskReportTruncation) {
				t.Fatalf("truncated output %q missing suffix %q", got, taskReportTruncation)
			}
			wantPrefix := string(runes[:limit-truncLen])
			if strings.TrimSuffix(got, taskReportTruncation) != wantPrefix {
				t.Fatalf("truncated prefix mismatch for limit=%d", limit)
			}
		}
	})
}

// Regression commits: 6620626db
func TestPropertyClampClaimDelayOverflowSafety(t *testing.T) {
	t.Parallel()

	const maxMs = math.MaxInt64 / int64(time.Millisecond)

	drawDelay := func(t *rapid.T, name string) int64 {
		switch rapid.IntRange(0, 4).Draw(t, name+"_kind") {
		case 0:
			return rapid.Int64Range(math.MinInt64, 0).Draw(t, name+"_nonPos")
		case 1:
			return rapid.Int64Range(1, 1_000_000).Draw(t, name+"_small")
		case 2:
			return rapid.Int64Range(maxMs-10, maxMs+10).Draw(t, name+"_boundary")
		case 3:
			return rapid.Int64Range(maxMs+1, math.MaxInt64).Draw(t, name+"_huge")
		default:
			return rapid.SampledFrom([]int64{math.MinInt64, -1, 0, 1, maxMs - 1, maxMs, maxMs + 1, math.MaxInt64}).Draw(t, name+"_edge")
		}
	}

	rapid.Check(t, func(t *rapid.T) {
		a := drawDelay(t, "a")
		b := drawDelay(t, "b")
		if a > b {
			a, b = b, a
		}

		da := clampClaimDelay(a)
		db := clampClaimDelay(b)

		for _, pair := range []struct {
			in  int64
			out time.Duration
		}{{a, da}, {b, db}} {
			if pair.out < 0 {
				t.Fatalf("clampClaimDelay(%d) overflowed to negative duration %v", pair.in, pair.out)
			}
			switch {
			case pair.in <= 0:
				if pair.out != 0 {
					t.Fatalf("clampClaimDelay(%d) = %v, want 0", pair.in, pair.out)
				}
			case pair.in >= maxMs:
				if pair.out != time.Duration(math.MaxInt64) {
					t.Fatalf("clampClaimDelay(%d) = %v, want MaxInt64", pair.in, pair.out)
				}
			default:
				if pair.out != time.Duration(pair.in)*time.Millisecond || int64(pair.out/time.Millisecond) != pair.in {
					t.Fatalf("clampClaimDelay(%d) = %v, exact ms mismatch", pair.in, pair.out)
				}
			}
		}

		if da > db {
			t.Fatalf("clampClaimDelay not monotonic: a=%d (%v) > b=%d (%v)", a, da, b, db)
		}
	})
}

// Regression commits: 2d194c82e
func TestPropertyQuotaAutoResumeCounterAndEscalationBounds(t *testing.T) {
	t.Parallel()

	baseNow := time.Date(2026, 12, 5, 10, 0, 0, 0, time.UTC)

	t.Run("CountConsecutiveAutoQuotaResumes resets on manual progress and counts trailing auto-resumes", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			n := rapid.IntRange(0, 25).Draw(t, "nFacts")
			facts := make([]QuotaFactRecord, n)
			for i := range n {
				switch rapid.IntRange(0, 7).Draw(t, "factKind") {
				case 0:
					facts[i] = QuotaFactRecord{
						ExecutionStatus: "idle",
						ReasonCode:      QuotaStopReasonCode,
						Payload:         []byte(`{"runtime":"claude","wake_source":"quota_reset"}`),
					}
				case 1:
					facts[i] = QuotaFactRecord{
						ExecutionStatus: "running",
						ReasonCode:      TaskInputSystem,
						Payload:         []byte(`{"quota_auto_resume":true}`),
					}
				case 2:
					facts[i] = QuotaFactRecord{
						ExecutionStatus: "running",
						ReasonCode:      TaskInputSystem,
						Payload:         []byte(`{"delivery":"started"}`),
					}
				case 3:
					facts[i] = QuotaFactRecord{
						ExecutionStatus: "running",
						ReasonCode:      TaskInputMetaMessage,
					}
				case 4:
					facts[i] = QuotaFactRecord{
						ExecutionStatus: "idle",
						ReasonCode:      "run_succeeded",
					}
				case 5:
					facts[i] = QuotaFactRecord{
						ExecutionStatus: "failed",
						ReasonCode:      "agent_run_failed",
					}
				case 6:
					facts[i] = QuotaFactRecord{
						ExecutionStatus: "idle",
						ReasonCode:      QuotaResumeLimitReasonCode,
					}
				default:
					facts[i] = QuotaFactRecord{
						ExecutionStatus: "running",
						ReasonCode:      TaskInputSystem,
						Payload:         []byte(`{bad-json`),
					}
				}
			}

			got := CountConsecutiveAutoQuotaResumes(facts)
			if got < 0 || got > len(facts) {
				t.Fatalf("CountConsecutiveAutoQuotaResumes out of range [0,%d]: %d", len(facts), got)
			}

			// Appending a human/Meta running intervention MUST reset the streak to 0.
			afterManual := append(slices.Clone(facts), QuotaFactRecord{
				ExecutionStatus: "running",
				ReasonCode:      TaskInputMetaMessage,
			})
			if c := CountConsecutiveAutoQuotaResumes(afterManual); c != 0 {
				t.Fatalf("manual progress did not reset streak: got %d, want 0", c)
			}

			// Appending a succeeded turn MUST reset the streak to 0.
			afterSuccess := append(slices.Clone(facts), QuotaFactRecord{
				ExecutionStatus: "idle",
				ReasonCode:      "run_succeeded",
			})
			if c := CountConsecutiveAutoQuotaResumes(afterSuccess); c != 0 {
				t.Fatalf("run_succeeded did not reset streak: got %d, want 0", c)
			}

			// Appending K trailing auto-resume cycles after manual progress MUST yield exact count K.
			k := rapid.IntRange(0, 10).Draw(t, "trailingCycles")
			withTrailing := slices.Clone(afterManual)
			for range k {
				withTrailing = append(withTrailing,
					QuotaFactRecord{ExecutionStatus: "idle", ReasonCode: QuotaStopReasonCode},
					QuotaFactRecord{
						ExecutionStatus: "running",
						ReasonCode:      TaskInputSystem,
						Payload:         []byte(`{"quota_auto_resume":true}`),
					},
				)
			}
			withTrailing = append(withTrailing, QuotaFactRecord{ExecutionStatus: "idle", ReasonCode: QuotaStopReasonCode})
			if c := CountConsecutiveAutoQuotaResumes(withTrailing); c != k {
				t.Fatalf("trailing %d auto-resume cycles produced count=%d", k, c)
			}
		})
	})

	t.Run("LatestQuotaRuntime and quotaRuntimeMatchesFilter", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			runtimes := []string{"", "   ", "claude", "CLAUDE", " Codex ", "AntiGravity", "gemini", "hermes"}
			reasons := []string{QuotaStopReasonCode, QuotaResumeLimitReasonCode, "run_succeeded", TaskInputSystem, "agent_run_failed"}

			n := rapid.IntRange(0, 15).Draw(t, "nFacts")
			facts := make([]QuotaFactRecord, n)
			wantRuntime := ""
			for i := range n {
				reason := rapid.SampledFrom(reasons).Draw(t, "reason")
				rt := rapid.SampledFrom(runtimes).Draw(t, "rt")
				badJSON := rapid.IntRange(0, 5).Draw(t, "badJSON") == 0
				var payload []byte
				if badJSON {
					payload = []byte("{not-json")
				} else {
					payload, _ = json.Marshal(map[string]string{"runtime": rt})
				}
				facts[i] = QuotaFactRecord{ReasonCode: reason, Payload: payload}
				if !badJSON && (reason == QuotaStopReasonCode || reason == QuotaResumeLimitReasonCode) {
					if norm := strings.ToLower(strings.TrimSpace(rt)); norm != "" {
						wantRuntime = norm
					}
				}
			}

			if got := LatestQuotaRuntime(facts); got != wantRuntime {
				t.Fatalf("LatestQuotaRuntime = %q, want %q", got, wantRuntime)
			}

			// Filter matching invariants: symmetric, case/whitespace-insensitive, empty wildcard.
			r1 := rapid.SampledFrom(runtimes).Draw(t, "r1")
			r2 := rapid.SampledFrom(runtimes).Draw(t, "r2")
			got := quotaRuntimeMatchesFilter(r1, r2)
			n1 := strings.ToLower(strings.TrimSpace(r1))
			n2 := strings.ToLower(strings.TrimSpace(r2))
			want := n1 == "" || n2 == "" || n1 == n2
			if got != want {
				t.Fatalf("quotaRuntimeMatchesFilter(%q, %q) = %v, want %v", r1, r2, got, want)
			}
			if quotaRuntimeMatchesFilter(r2, r1) != got {
				t.Fatalf("quotaRuntimeMatchesFilter not symmetric for (%q, %q)", r1, r2)
			}
		})
	})

	t.Run("DeterministicQuotaResumeAt and FormatQuotaEscalatedWaitReason bounds", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			taskID := rapid.StringN(0, 64, 64).Draw(t, "taskID")
			now := baseNow.Add(time.Duration(rapid.Int64Range(-86400, 86400).Draw(t, "nowOffsetSec")) * time.Second)
			var resetsAt time.Time
			switch rapid.IntRange(0, 4).Draw(t, "resetKind") {
			case 0:
				resetsAt = time.Time{}
			case 1:
				resetsAt = now.Add(-time.Duration(rapid.Int64Range(1, 36000).Draw(t, "pastSec")) * time.Second)
			case 2:
				resetsAt = now.Add(time.Duration(rapid.Int64Range(1, int64(MinQuotaResumeLeadTime/time.Second)-1).Draw(t, "soonSec")) * time.Second)
			case 3:
				resetsAt = now.Add(time.Duration(rapid.Int64Range(int64(MinQuotaResumeLeadTime/time.Second), int64(MaxQuotaResumeHorizon/time.Second)).Draw(t, "inRangeSec")) * time.Second)
			default:
				resetsAt = now.Add(MaxQuotaResumeHorizon + time.Duration(rapid.Int64Range(1, 30*86400).Draw(t, "farSec"))*time.Second)
			}

			got1 := DeterministicQuotaResumeAt(taskID, resetsAt, now)
			got2 := DeterministicQuotaResumeAt(taskID, resetsAt, now)
			gotPadded := DeterministicQuotaResumeAt("  "+taskID+"\t", resetsAt, now)
			if !got1.Equal(got2) || !got1.Equal(gotPadded) {
				t.Fatalf("DeterministicQuotaResumeAt not deterministic/trim-invariant: %s vs %s vs %s", got1, got2, gotPadded)
			}
			if got1.Nanosecond() != 0 {
				t.Fatalf("DeterministicQuotaResumeAt must truncate to whole seconds: %s", got1)
			}

			target := resetsAt.UTC()
			if target.IsZero() {
				target = now.UTC().Add(DefaultQuotaResumeBackoff)
			}
			if minT := now.UTC().Add(MinQuotaResumeLeadTime); target.Before(minT) {
				target = minT
			}
			if maxT := now.UTC().Add(MaxQuotaResumeHorizon); target.After(maxT) {
				target = maxT
			}
			minExpected := target.Add(QuotaResumeBaseJitter).Truncate(time.Second)
			maxExpected := target.Add(QuotaResumeBaseJitter + time.Duration(QuotaResumeSpreadSeconds-1)*time.Second).Truncate(time.Second)
			if got1.Before(minExpected) || got1.After(maxExpected) {
				t.Fatalf("DeterministicQuotaResumeAt = %s outside [%s, %s]", got1, minExpected, maxExpected)
			}

			// FormatQuotaEscalatedWaitReason respects maxQuotaWaitReasonRunes and defaults maxResumes <= 0.
			rt := rapid.StringN(0, 700, 700).Draw(t, "runtimeStr")
			maxResumes := rapid.IntRange(-10, 1000).Draw(t, "maxResumes")
			reason := FormatQuotaEscalatedWaitReason(rt, maxResumes)
			if !utf8.ValidString(reason) || reason == "" {
				t.Fatalf("FormatQuotaEscalatedWaitReason returned invalid/empty string: %q", reason)
			}
			if utf8.RuneCountInString(reason) > maxQuotaWaitReasonRunes {
				t.Fatalf("FormatQuotaEscalatedWaitReason exceeded %d runes: %d", maxQuotaWaitReasonRunes, utf8.RuneCountInString(reason))
			}
			wantCount := maxResumes
			if wantCount <= 0 {
				wantCount = MaxAutoQuotaResumes
			}
			if !strings.Contains(reason, fmt.Sprintf("%d consecutive attempts", wantCount)) {
				t.Fatalf("FormatQuotaEscalatedWaitReason(%q, %d) = %q missing attempt count %d", rt, maxResumes, reason, wantCount)
			}
		})
	})
}

type propWatchdogStore struct {
	now          time.Time
	candidates   []QuotaWaitingTaskCandidate
	outcomes     map[string]QuotaResumeDecision
	errs         map[string]error
	seenOpts     map[string]QuotaResumeOptions
	processCalls int
}

func (s *propWatchdogStore) DatabaseNow(context.Context) (time.Time, error) { return s.now, nil }
func (s *propWatchdogStore) ListQuotaWaitingTasks(context.Context, int32) ([]QuotaWaitingTaskCandidate, error) {
	return s.candidates, nil
}
func (s *propWatchdogStore) ProcessDueQuotaTask(_ context.Context, c QuotaWaitingTaskCandidate, _ string, opts QuotaResumeOptions) (QuotaResumeDecision, error) {
	s.processCalls++
	s.seenOpts[c.TaskID] = opts
	if err := s.errs[c.TaskID]; err != nil {
		return QuotaResumeDecision{}, err
	}
	return s.outcomes[c.TaskID], nil
}

// Regression commits: 2d194c82e
func TestPropertyQuotaWatchdogWakeTimeResolutionAndDueGate(t *testing.T) {
	t.Parallel()

	baseNow := time.Date(2026, 12, 5, 12, 0, 0, 0, time.UTC)
	discardLogger := slog.New(slog.NewTextHandler(io.Discard, nil))

	t.Run("ResolveQuotaWakeAt enforces strict source precedence", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			taskID := rapid.StringMatching(`task_[a-z0-9]{1,12}`).Draw(t, "taskID")
			hasRoutine := rapid.Bool().Draw(t, "hasRoutine")
			hasFactResume := rapid.Bool().Draw(t, "hasFactResume")
			hasFactReset := rapid.Bool().Draw(t, "hasFactReset")
			malformedPayload := rapid.IntRange(0, 6).Draw(t, "malformedPayload") == 0
			hasExecUpdated := rapid.Bool().Draw(t, "hasExecUpdated")
			hasUpdated := rapid.Bool().Draw(t, "hasUpdated")
			hasFactCreated := rapid.Bool().Draw(t, "hasFactCreated")

			rtRaw := rapid.SampledFrom([]string{"", "  Claude ", "codex", "ANTIGRAVITY"}).Draw(t, "rtRaw")
			routineAt := baseNow.Add(time.Duration(rapid.IntRange(-7200, 7200).Draw(t, "routineSec")) * time.Second)
			resumeAt := baseNow.Add(time.Duration(rapid.IntRange(-7200, 7200).Draw(t, "resumeSec")) * time.Second)
			resetAt := baseNow.Add(time.Duration(rapid.IntRange(-7200, 7200).Draw(t, "resetSec")) * time.Second)
			execUpdated := baseNow.Add(time.Duration(rapid.IntRange(-7200, 7200).Draw(t, "execUpdSec")) * time.Second)
			updated := baseNow.Add(time.Duration(rapid.IntRange(-7200, 7200).Draw(t, "updSec")) * time.Second)
			factCreated := baseNow.Add(time.Duration(rapid.IntRange(-7200, 7200).Draw(t, "factCrSec")) * time.Second)

			cand := QuotaWaitingTaskCandidate{TaskID: taskID}
			if hasRoutine {
				ts := routineAt
				cand.ActiveRoutineNextRunAt = &ts
			}
			if malformedPayload {
				cand.LatestQuotaFactPayload = []byte(`{bad-json`)
			} else {
				m := map[string]string{}
				if rtRaw != "" {
					m["runtime"] = rtRaw
				}
				if hasFactResume {
					m["resume_at"] = resumeAt.Format(time.RFC3339)
				}
				if hasFactReset {
					m["quota_resets_at"] = resetAt.Format(time.RFC3339)
				}
				cand.LatestQuotaFactPayload, _ = json.Marshal(m)
			}
			if hasExecUpdated {
				cand.ExecutionUpdatedAt = execUpdated
			}
			if hasUpdated {
				cand.UpdatedAt = updated
			}
			if hasFactCreated {
				ts := factCreated
				cand.LatestQuotaFactCreatedAt = &ts
			}

			wakeAt, runtime, source := ResolveQuotaWakeAt(cand)
			wantRuntime := ""
			if !malformedPayload {
				wantRuntime = strings.ToLower(strings.TrimSpace(rtRaw))
			}
			if runtime != wantRuntime {
				t.Fatalf("runtime = %q, want %q", runtime, wantRuntime)
			}

			switch {
			case hasRoutine:
				if source != "active_routine" || !wakeAt.Equal(routineAt.UTC()) {
					t.Fatalf("active routine precedence failed: got (%s, %q), want (%s, active_routine)", wakeAt, source, routineAt)
				}
			case !malformedPayload && hasFactResume:
				if source != "fact_resume_at" || !wakeAt.Equal(resumeAt.UTC()) {
					t.Fatalf("fact_resume_at precedence failed: got (%s, %q), want (%s, fact_resume_at)", wakeAt, source, resumeAt)
				}
			case !malformedPayload && hasFactReset:
				want := resetAt.UTC().Add(QuotaResumeBaseJitter + quotaResumeSpread(taskID)).Truncate(time.Second)
				if source != "fact_quota_resets_at" || !wakeAt.Equal(want) {
					t.Fatalf("fact_quota_resets_at precedence failed: got (%s, %q), want (%s, fact_quota_resets_at)", wakeAt, source, want)
				}
			case hasExecUpdated:
				want := execUpdated.UTC().Add(DefaultQuotaResumeBackoff).Truncate(time.Second)
				if source != "updated_at_fallback" || !wakeAt.Equal(want) {
					t.Fatalf("execUpdated fallback failed: got (%s, %q), want (%s, updated_at_fallback)", wakeAt, source, want)
				}
			case hasUpdated:
				want := updated.UTC().Add(DefaultQuotaResumeBackoff).Truncate(time.Second)
				if source != "updated_at_fallback" || !wakeAt.Equal(want) {
					t.Fatalf("updated fallback failed: got (%s, %q), want (%s, updated_at_fallback)", wakeAt, source, want)
				}
			case hasFactCreated:
				want := factCreated.UTC().Add(DefaultQuotaResumeBackoff).Truncate(time.Second)
				if source != "updated_at_fallback" || !wakeAt.Equal(want) {
					t.Fatalf("factCreated fallback failed: got (%s, %q), want (%s, updated_at_fallback)", wakeAt, source, want)
				}
			default:
				if source != "unknown" || !wakeAt.IsZero() {
					t.Fatalf("unknown fallback failed: got (%s, %q), want (zero, unknown)", wakeAt, source)
				}
			}
		})
	})

	t.Run("IsQuotaWakeDue handles zero wakeAt and grace window monotonically", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			now := baseNow.Add(time.Duration(rapid.Int64Range(-86400, 86400).Draw(t, "nowSec")) * time.Second)
			grace := time.Duration(rapid.Int64Range(-600, 3600).Draw(t, "graceSec")) * time.Second

			// Zero wakeAt is always treated as immediately due so malformed legacy rows cannot stay wedged.
			if !IsQuotaWakeDue(time.Time{}, now, grace) {
				t.Fatalf("IsQuotaWakeDue(zero, %s, %s) = false, want true", now, grace)
			}

			wakeAt := now.Add(time.Duration(rapid.Int64Range(-7200, 7200).Draw(t, "wakeOffsetSec")) * time.Second)
			effGrace := max(time.Duration(0), grace)
			want := !now.UTC().Before(wakeAt.UTC().Add(effGrace))
			got := IsQuotaWakeDue(wakeAt, now, grace)
			if got != want {
				t.Fatalf("IsQuotaWakeDue(%s, %s, %s) = %v, want %v", wakeAt, now, grace, got, want)
			}

			// Monotonicity in time: if due at now, still due at any later time.
			later := now.Add(time.Duration(rapid.Int64Range(0, 7200).Draw(t, "laterDelta")) * time.Second)
			if got && !IsQuotaWakeDue(wakeAt, later, grace) {
				t.Fatalf("due task became not-due at later timestamp: now=%s later=%s", now, later)
			}
		})
	})

	t.Run("QuotaWatchdog.Sweep isolates per-task errors and tallies exact stats", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			grace := time.Duration(rapid.IntRange(-10, 600).Draw(t, "graceSec")) * time.Second
			effGrace := grace
			switch {
			case effGrace == 0:
				effGrace = DefaultQuotaWatchdogGrace
			case effGrace < 0:
				effGrace = 0
			}
			maxResumes := rapid.IntRange(1, 12).Draw(t, "maxResumes")

			n := rapid.IntRange(0, 20).Draw(t, "numCandidates")
			st := &propWatchdogStore{
				now:        baseNow,
				candidates: make([]QuotaWaitingTaskCandidate, n),
				outcomes:   make(map[string]QuotaResumeDecision, n),
				errs:       make(map[string]error),
				seenOpts:   make(map[string]QuotaResumeOptions, n),
			}

			var wantDue, wantNotDue, wantResumed, wantEscalated, wantSkipped, wantFailed int
			var expectedErrs []error

			for i := range n {
				taskID := fmt.Sprintf("task_%d", i)
				isDue := rapid.Bool().Draw(t, "isDue")
				var wake time.Time
				if isDue {
					wake = baseNow.Add(-effGrace - time.Duration(rapid.IntRange(0, 3600).Draw(t, "overdueSec"))*time.Second)
				} else {
					wake = baseNow.Add(-effGrace + time.Duration(rapid.IntRange(1, 3600).Draw(t, "futureSec"))*time.Second)
				}
				gen := rapid.Int64Range(1, 5).Draw(t, "gen")
				rev := rapid.Int64Range(1, 50).Draw(t, "rev")
				st.candidates[i] = QuotaWaitingTaskCandidate{
					TaskID:                 taskID,
					TenantID:               "tenant_prop",
					Generation:             gen,
					ExecutionRevision:      rev,
					ActiveRoutineNextRunAt: &wake,
				}
				if !isDue {
					wantNotDue++
					continue
				}
				wantDue++
				switch rapid.IntRange(0, 3).Draw(t, "outcomeKind") {
				case 0:
					wantResumed++
					st.outcomes[taskID] = QuotaResumeDecision{Outcome: QuotaResumeOutcomeResumed, TaskID: taskID}
				case 1:
					wantEscalated++
					st.outcomes[taskID] = QuotaResumeDecision{Outcome: QuotaResumeOutcomeEscalated, TaskID: taskID}
				case 2:
					wantSkipped++
					st.outcomes[taskID] = QuotaResumeDecision{Outcome: QuotaResumeOutcomeSkipped, TaskID: taskID}
				default:
					wantFailed++
					e := fmt.Errorf("transient_err_%d", i)
					st.errs[taskID] = e
					expectedErrs = append(expectedErrs, e)
				}
			}

			wd := NewQuotaWatchdogWithStore(st, QuotaWatchdogOptions{
				GraceWindow:    grace,
				MaxAutoResumes: maxResumes,
				Logger:         discardLogger,
			})

			stats, err := wd.Sweep(context.Background())
			if stats.Scanned != n || stats.Due != wantDue || stats.NotDue != wantNotDue ||
				stats.Resumed != wantResumed || stats.Escalated != wantEscalated ||
				stats.Skipped != wantSkipped || stats.Failed != wantFailed {
				t.Fatalf("stats=%+v, want Scanned=%d Due=%d NotDue=%d Resumed=%d Escalated=%d Skipped=%d Failed=%d",
					stats, n, wantDue, wantNotDue, wantResumed, wantEscalated, wantSkipped, wantFailed)
			}
			if st.processCalls != wantDue {
				t.Fatalf("ProcessDueQuotaTask called %d times, want %d (error isolation broken)", st.processCalls, wantDue)
			}
			if (err != nil) != (wantFailed > 0) {
				t.Fatalf("err=%v wantFailed=%d", err, wantFailed)
			}
			for _, wantErr := range expectedErrs {
				if !errors.Is(err, wantErr) {
					t.Fatalf("Sweep error %v missing per-task error %v", err, wantErr)
				}
			}
			for _, cand := range st.candidates {
				opts, called := st.seenOpts[cand.TaskID]
				if !called {
					continue
				}
				if opts.ExpectedGeneration != cand.Generation ||
					opts.ExpectedExecutionRevision != cand.ExecutionRevision ||
					opts.Source != QuotaResumeSourceWatchdog ||
					opts.MaxAutoResumes != maxResumes {
					t.Fatalf("wrong ProcessDueQuotaTask opts for %s: %+v", cand.TaskID, opts)
				}
			}
		})
	})
}

// Regression commits: 4fc2b2e5b
func TestPropertyClassifyAttemptStopPrecedenceAndMetaCallbackSuppression(t *testing.T) {
	t.Parallel()

	baseNow := time.Date(2026, 12, 6, 15, 0, 0, 0, time.UTC)

	rapid.Check(t, func(t *rapid.T) {
		timedOut := rapid.Bool().Draw(t, "timedOut")
		now := baseNow.Add(time.Duration(rapid.Int64Range(-86400, 86400).Draw(t, "nowSec")) * time.Second)
		runs := currentAttemptRuns{
			allTerminal:  rapid.Bool().Draw(t, "allTerminal"),
			allSucceeded: rapid.Bool().Draw(t, "allSucceeded"),
			failed:       rapid.Bool().Draw(t, "failed"),
			canceled:     rapid.Bool().Draw(t, "canceled"),
			terminalCode: rapid.SampledFrom([]string{"", "rate_limited", "runtime_crash", "timeout", "other"}).Draw(t, "terminalCode"),
			failureMessage: rapid.SampledFrom([]string{
				"",
				processInterruptedCode,
				"provider failed",
				"quota exceeded",
				"process_interrupted_extra",
			}).Draw(t, "failureMessage"),
			runtimeType: rapid.SampledFrom([]string{"", "claude", "codex", "antigravity", "custom"}).Draw(t, "runtimeType"),
			quotaResetsAt: rapid.SampledFrom([]string{
				"",
				"not-a-timestamp",
				"2026-12-06T20:00:00Z",
				"2026-12-07T02:30:00+02:00",
			}).Draw(t, "quotaResetsAt"),
		}

		outcome, stopped := classifyAttemptStopAt(timedOut, runs, now)

		switch {
		case timedOut:
			if !stopped || outcome.status != "failed" || outcome.stopReason != "attempt_timeout" ||
				!outcome.notifyMeta || outcome.workItemState != "" {
				t.Fatalf("timedOut precedence violated: outcome=%+v stopped=%v", outcome, stopped)
			}
		case runs.failed && !runs.canceled && runs.terminalCode == "rate_limited":
			if !stopped || outcome.status != "idle" || outcome.workItemState != "waiting" ||
				outcome.stopReason != QuotaStopReasonCode || outcome.wakeSource != QuotaWakeSource ||
				outcome.notifyMeta || outcome.quotaRuntime != runs.runtimeType {
				t.Fatalf("rate_limited precedence violated: outcome=%+v stopped=%v", outcome, stopped)
			}
			if utf8.RuneCountInString(outcome.waitReason) > maxQuotaWaitReasonRunes {
				t.Fatalf("waitReason exceeded max runes: %d", utf8.RuneCountInString(outcome.waitReason))
			}
			wantResetsAt := parseQuotaResetsAt(runs.quotaResetsAt, now)
			if !outcome.quotaResetsAt.Equal(wantResetsAt) {
				t.Fatalf("quotaResetsAt = %s, want %s", outcome.quotaResetsAt, wantResetsAt)
			}
		case runs.failed || runs.canceled:
			if info, ok := ClassifyAttemptInterrupt(runs); ok {
				if !stopped || outcome.status != "idle" || outcome.workItemState != "waiting" ||
					outcome.stopReason != InterruptStopReasonCode || outcome.wakeSource != InterruptWakeSource ||
					outcome.interruptReason != info.Reason || outcome.interruptCode != info.Code ||
					outcome.notifyMeta {
					t.Fatalf("interrupt recovery precedence violated: outcome=%+v stopped=%v info=%+v", outcome, stopped, info)
				}
			} else if runs.failed {
				wantNotify := runs.failureMessage != processInterruptedCode
				if !stopped || outcome.status != "failed" || outcome.stopReason != "agent_run_failed" ||
					outcome.failureMessage != runs.failureMessage || outcome.notifyMeta != wantNotify ||
					outcome.workItemState != "" {
					t.Fatalf("failed precedence violated: outcome=%+v stopped=%v wantNotify=%v", outcome, stopped, wantNotify)
				}
			} else {
				if !stopped || outcome.status != "canceled" || outcome.stopReason != "agent_run_canceled" ||
					outcome.notifyMeta || outcome.workItemState != "" {
					t.Fatalf("canceled precedence violated: outcome=%+v stopped=%v", outcome, stopped)
				}
			}
		default:
			if stopped || outcome != (attemptStopOutcome{}) {
				t.Fatalf("non-stopped attempt returned outcome=%+v stopped=%v", outcome, stopped)
			}
		}
	})
}
