package components

import (
	"encoding/json"
	"fmt"
	"net/url"
	"strings"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/api"
	"github.com/oldwinter/linger/mobile/internal/edgemodel"
	"github.com/oldwinter/linger/mobile/internal/theme"
	"pgregory.net/rapid"
)

// Covers commits: 1a2428f15, 4b9bda805, 90caac2ec
// Bug classes:
// - mobile-decision-card-safe-http-external-url
// - mobile-decision-card-high-risk-two-step-arming

func TestProperty_SafeHTTPExternalURL_1a2428f15_4b9bda805(t *testing.T) {
	if theme.TouchTarget < 44 {
		t.Fatalf("TouchTarget=%v violates >= 44pt accessibility invariant", theme.TouchTarget)
	}

	rapid.Check(t, func(t *rapid.T) {
		kind := rapid.IntRange(0, 6).Draw(t, "urlKind")
		var raw string
		switch kind {
		case 0:
			// Valid HTTP/HTTPS URL with optional surrounding whitespace.
			scheme := rapid.SampledFrom([]string{"http", "https", "HTTP", "HTTPS", "Https"}).Draw(t, "scheme")
			host := rapid.StringMatching(`[a-z0-9-]{1,12}\.[a-z]{2,6}`).Draw(t, "host")
			path := rapid.StringMatching(`(/[a-z0-9._-]{1,10}){0,3}`).Draw(t, "path")
			lead := strings.Repeat(" ", rapid.IntRange(0, 2).Draw(t, "lead"))
			trail := strings.Repeat("\t", rapid.IntRange(0, 2).Draw(t, "trail"))
			raw = lead + scheme + "://" + host + path + trail
		case 1:
			// Disallowed schemes.
			scheme := rapid.SampledFrom([]string{"javascript", "data", "file", "tel", "mailto", "ftp", "lingerx", "chrome"}).Draw(t, "badScheme")
			raw = scheme + "://example.com/path"
		case 2:
			// Hostless HTTP/HTTPS URLs.
			raw = rapid.SampledFrom([]string{"https:///hostless", "http:///a/b", "https://:8080/p", "http://", "https://"}).Draw(t, "hostless")
		case 3:
			// Control characters embedded inside otherwise valid HTTPS URL.
			ctrl := rapid.SampledFrom([]byte{0x00, 0x07, 0x0a, 0x0d, 0x1b, 0x1f, 0x7f}).Draw(t, "ctrl")
			raw = "https://example.com/a" + string([]byte{ctrl}) + "b"
		case 4:
			// Internal whitespace inside HTTPS URL.
			ws := rapid.SampledFrom([]string{" ", "\t", "\r", "\n"}).Draw(t, "ws")
			raw = "https://example.com/a" + ws + "b"
		case 5:
			// Empty or whitespace-only.
			raw = strings.Repeat(" ", rapid.IntRange(0, 4).Draw(t, "spaces"))
		default:
			raw = rapid.String().Draw(t, "arbitrary")
		}

		out := safeHTTPExternalURL(raw)
		trimmed := strings.TrimSpace(raw)
		hasForbidden := trimmed == "" || strings.ContainsAny(trimmed, " \t\r\n")
		if !hasForbidden {
			for _, r := range trimmed {
				if r < 0x20 || r == 0x7f {
					hasForbidden = true
					break
				}
			}
		}
		var wantValid bool
		if !hasForbidden {
			if u, err := url.Parse(trimmed); err == nil {
				s := strings.ToLower(u.Scheme)
				if (s == "http" || s == "https") && strings.TrimSpace(u.Hostname()) != "" {
					wantValid = true
				}
			}
		}

		if wantValid {
			if out != trimmed {
				t.Fatalf("safeHTTPExternalURL(%q) = %q, want %q", raw, out, trimmed)
			}
			if safeHTTPExternalURL(out) != out {
				t.Fatalf("safeHTTPExternalURL not idempotent on %q", out)
			}
		} else if out != "" {
			t.Fatalf("safeHTTPExternalURL(%q) = %q, expected empty string", raw, out)
		}
	})
}

func TestProperty_HighRiskTwoStepArmingAndSetBusy_90caac2ec(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		decID := rapid.StringMatching(`dec_[a-z0-9]{4,12}`).Draw(t, "decID")
		roomID := rapid.StringMatching(`room_[a-z0-9]{4,12}`).Draw(t, "roomID")
		ver := rapid.Int64Range(1, 20).Draw(t, "ver")
		actionKey := rapid.SampledFrom([]string{"approve", "approve_task", "approve_always", "approve_remember"}).Draw(t, "actionKey")

		cardKind := rapid.IntRange(0, 3).Draw(t, "cardKind")
		var card api.DecisionRequestedMessageCard
		switch cardKind {
		case 0:
			// High-risk shell command.
			cmd := rapid.SampledFrom([]string{"rm -rf /tmp/x && echo done", "ls | sh", "cat ~/.ssh/id_rsa"}).Draw(t, "hiCmd")
			raw, _ := json.Marshal(api.RuntimePermissionDecisionView{Tool: "bash", Input: cmd})
			card = api.DecisionRequestedMessageCard{
				DecisionID:        decID,
				Version:           ver,
				Status:            "pending",
				Kind:              "runtime_permission",
				Title:             "Run shell command",
				RuntimePermission: raw,
			}
		case 1:
			// High-risk computer_permission / external_access_request.
			k := rapid.SampledFrom([]string{"computer_permission", "external_access_request"}).Draw(t, "hiKind")
			card = api.DecisionRequestedMessageCard{
				DecisionID: decID,
				Version:    ver,
				Status:     "pending",
				Kind:       k,
				Title:      "Grant elevated access",
			}
		case 2:
			// Safe read-only runtime_permission command.
			raw, _ := json.Marshal(api.RuntimePermissionDecisionView{Tool: "bash", Input: "ls -la"})
			card = api.DecisionRequestedMessageCard{
				DecisionID:        decID,
				Version:           ver,
				Status:            "pending",
				Kind:              "runtime_permission",
				Title:             "List directory",
				RuntimePermission: raw,
			}
		default:
			// Benign question card (may be elevated to RiskHigh via matching cached triage).
			card = api.DecisionRequestedMessageCard{
				DecisionID: decID,
				Version:    ver,
				Status:     "pending",
				Kind:       "question",
				Title:      "Pick branch name",
			}
		}

		st := &DecisionCardState{}
		cacheMode := rapid.IntRange(0, 2).Draw(t, "cacheMode")
		switch cacheMode {
		case 1:
			// Matching cached RiskHigh result must make isDecisionHighRisk true even for benign card.
			st.triageKey = fmt.Sprintf("%s:%d:%s", card.DecisionID, card.Version, card.Status)
			st.triageResult = &edgemodel.DecisionTriageResult{Risk: edgemodel.RiskHigh, Score: 85}
		case 2:
			// Stale/mismatched cached RiskHigh result must NOT override fast deterministic triage.
			st.triageKey = fmt.Sprintf("%s:%d:%s", card.DecisionID, card.Version+1, card.Status)
			st.triageResult = &edgemodel.DecisionTriageResult{Risk: edgemodel.RiskHigh, Score: 85}
		}

		expectedHigh := (cacheMode == 1) || (edgemodel.TriageTeamHubDecisionFast(card).Risk == edgemodel.RiskHigh)
		if gotHigh := isDecisionHighRisk(card, st); gotHigh != expectedHigh {
			t.Fatalf("isDecisionHighRisk = %v, want %v (kind=%s cacheMode=%d)", gotHigh, expectedHigh, card.Kind, cacheMode)
		}

		decidedCount := 0
		var gotReq api.DecisionRequest
		req := api.DecisionRequest{
			Decision:        "approve",
			ExpectedVersion: card.Version,
		}
		cb := DecisionCardCallbacks{
			OnDecide: func(gotRoom, gotDec string, r api.DecisionRequest) {
				decidedCount++
				gotReq = r
				if gotRoom != roomID || gotDec != card.DecisionID {
					t.Errorf("OnDecide args mismatch: (%q,%q) vs (%q,%q)", gotRoom, gotDec, roomID, card.DecisionID)
				}
			},
		}

		triggerCardApprove(roomID, card, st, actionKey, req, cb)

		if expectedHigh {
			if decidedCount != 0 {
				t.Fatalf("high-risk card triggered immediate OnDecide (%d calls) instead of arming", decidedCount)
			}
			if !st.isHighRiskArmed() || st.highRiskArmedAction != actionKey || st.highRiskArmedReq.ExpectedVersion != req.ExpectedVersion {
				t.Fatalf("high-risk arming state mismatch: armed=%v action=%q", st.isHighRiskArmed(), st.highRiskArmedAction)
			}
			if st.BusyAction() != "" {
				t.Fatalf("high-risk arming should not set busyAction, got %q", st.BusyAction())
			}
			// Calling SetBusy(nonEmpty) must always clear armed high-risk state.
			st.SetBusy("confirm")
			if st.isHighRiskArmed() {
				t.Fatalf("SetBusy(nonEmpty) failed to clear highRiskArmedAction")
			}
		} else {
			if decidedCount != 1 {
				t.Fatalf("non-high-risk card OnDecide calls=%d, want 1", decidedCount)
			}
			if gotReq.Decision != req.Decision || gotReq.ExpectedVersion != req.ExpectedVersion {
				t.Fatalf("OnDecide request mismatch: %+v vs %+v", gotReq, req)
			}
			if st.BusyAction() != actionKey {
				t.Fatalf("BusyAction=%q, want %q", st.BusyAction(), actionKey)
			}
			if st.isHighRiskArmed() {
				t.Fatalf("non-high-risk card unexpectedly armed high-risk state")
			}
		}
	})
}
