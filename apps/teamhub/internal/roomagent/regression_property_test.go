package roomagent

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"pgregory.net/rapid"
)

// Regression commits: 9bd230220
func TestPropertyLocalComputerPermissionStatusPlatformSemantics(t *testing.T) {
	t.Parallel()

	permPool := []string{"screen_recording", "accessibility", "automation", "microphone", "camera"}
	subjectPool := []string{"linger", "computer_use", "herdr", "browser"}
	statePool := []string{"granted", "denied", "not_determined", "restricted", ""}

	rapid.Check(t, func(t *rapid.T) {
		subject := rapid.SampledFrom(subjectPool).Draw(t, "target_subject")
		nPerms := rapid.IntRange(0, 4).Draw(t, "n_perms")
		requestedPerms := make([]string, nPerms)
		for i := range nPerms {
			requestedPerms[i] = rapid.SampledFrom(permPool).Draw(t, fmt.Sprintf("rp_%d", i))
		}

		// Build a Subjects list that even grants every requested permission for the target subject.
		grantedEntries := make([]LocalComputerPermissionEntry, 0, len(requestedPerms))
		for _, p := range requestedPerms {
			grantedEntries = append(grantedEntries, LocalComputerPermissionEntry{ID: p, State: "granted"})
		}
		allGrantedSubjects := []LocalComputerPermissionSubject{{
			Subject:     subject,
			Permissions: grantedEntries,
		}}

		// Empty platform MUST ALWAYS fail closed, even when every permission is granted or list is empty.
		emptyStatus := LocalComputerPermissionStatus{
			Platform: "",
			Host:     rapid.StringMatching(`[a-z]{0,12}`).Draw(t, "host"),
			Subjects: allGrantedSubjects,
		}
		if emptyStatus.Granted(subject, requestedPerms) {
			t.Fatalf("empty-platform status returned Granted=true for subject=%q perms=%v", subject, requestedPerms)
		}

		// Non-empty non-darwin platforms ALWAYS treat macOS permissions as granted.
		nonDarwin := rapid.SampledFrom([]string{"linux", "windows", "freebsd", "DARWIN"}).Draw(t, "non_darwin")
		nonDarwinStatus := LocalComputerPermissionStatus{Platform: nonDarwin}
		if !nonDarwinStatus.Granted(subject, requestedPerms) {
			t.Fatalf("non-darwin platform %q returned Granted=false", nonDarwin)
		}

		// On darwin, Granted holds iff the first matching subject contains a "granted" entry for every requested perm.
		nSubj := rapid.IntRange(0, 3).Draw(t, "n_subj")
		subjects := make([]LocalComputerPermissionSubject, nSubj)
		for i := range nSubj {
			sName := rapid.SampledFrom(subjectPool).Draw(t, fmt.Sprintf("sn_%d", i))
			nE := rapid.IntRange(0, 4).Draw(t, fmt.Sprintf("ne_%d", i))
			entries := make([]LocalComputerPermissionEntry, nE)
			for j := range nE {
				entries[j] = LocalComputerPermissionEntry{
					ID:    rapid.SampledFrom(permPool).Draw(t, fmt.Sprintf("eid_%d_%d", i, j)),
					State: rapid.SampledFrom(statePool).Draw(t, fmt.Sprintf("est_%d_%d", i, j)),
				}
			}
			subjects[i] = LocalComputerPermissionSubject{Subject: sName, Permissions: entries}
		}
		darwinStatus := LocalComputerPermissionStatus{Platform: "darwin", Subjects: subjects}
		got := darwinStatus.Granted(subject, requestedPerms)

		want := false
		if idx := slices.IndexFunc(subjects, func(s LocalComputerPermissionSubject) bool { return s.Subject == subject }); idx >= 0 {
			want = true
			for _, perm := range requestedPerms {
				if !slices.ContainsFunc(subjects[idx].Permissions, func(e LocalComputerPermissionEntry) bool {
					return e.ID == perm && e.State == "granted"
				}) {
					want = false
					break
				}
			}
		}
		if got != want {
			t.Fatalf("darwin Granted(%q, %v) = %v, want %v (subjects=%+v)", subject, requestedPerms, got, want, subjects)
		}
	})
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (f roundTripFunc) RoundTrip(r *http.Request) (*http.Response, error) {
	return f(r)
}

// Regression commits: 9bd230220
func TestPropertyHTTPGatewayOpaqueIDAndTokenValidation(t *testing.T) {
	t.Parallel()

	genValidOpaqueID := func(t *rapid.T, label string) string {
		return rapid.StringMatching(`[A-Za-z0-9][A-Za-z0-9_-]{0,31}`).Draw(t, label)
	}

	genInvalidOpaqueID := func(t *rapid.T, label string) string {
		kind := rapid.IntRange(0, 6).Draw(t, label+"_kind")
		switch kind {
		case 0:
			return ""
		case 1:
			return "../" + rapid.StringMatching(`[a-z0-9]{1,8}`).Draw(t, label+"_trav")
		case 2:
			return rapid.StringMatching(`[a-z0-9]{1,6}`).Draw(t, label+"_a") + "/" + rapid.StringMatching(`[a-z0-9]{1,6}`).Draw(t, label+"_b")
		case 3:
			sep := rapid.SampledFrom([]string{"?", "#", " ", "\t", "\r", "\n", "\\", "%2f", ":"}).Draw(t, label+"_sep")
			return "id" + sep + "tail"
		case 4:
			return rapid.SampledFrom([]string{"-", "_"}).Draw(t, label+"_lead") + "abc"
		case 5:
			return strings.Repeat("a", rapid.IntRange(65, 80).Draw(t, label+"_long"))
		default:
			return "id_\u00e9"
		}
	}

	t.Run("agent_management_client_token_and_url_validation", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			// Blank/whitespace tokens or CR/LF-bearing tokens MUST always be rejected.
			badTokenKind := rapid.IntRange(0, 3).Draw(t, "bad_tok_kind")
			var badToken string
			switch badTokenKind {
			case 0:
				badToken = rapid.StringMatching(`[ \t\r\n]{0,6}`).Draw(t, "blank_tok")
			case 1:
				badToken = rapid.StringMatching(`[A-Za-z0-9]{1,8}`).Draw(t, "lf_l") + "\n" + rapid.StringMatching(`[A-Za-z0-9]{0,8}`).Draw(t, "lf_r")
			case 2:
				badToken = rapid.StringMatching(`[A-Za-z0-9]{1,8}`).Draw(t, "cr_l") + "\r" + rapid.StringMatching(`[A-Za-z0-9]{0,8}`).Draw(t, "cr_r")
			default:
				badToken = "tok\r\nX-Injected: " + rapid.StringMatching(`[a-z0-9]{1,8}`).Draw(t, "hdr")
			}
			if _, err := NewAgentManagementClient("http://agent.test", badToken, nil); err == nil {
				t.Fatalf("NewAgentManagementClient accepted invalid token %q", badToken)
			}

			// Valid origin + non-blank CR/LF-free token succeeds.
			goodToken := rapid.StringMatching(`[A-Za-z0-9._-]{1,32}`).Draw(t, "good_tok")
			scheme := rapid.SampledFrom([]string{"http", "https"}).Draw(t, "scheme")
			origin := scheme + "://agent.test"
			if rapid.Bool().Draw(t, "trailing_slash") {
				origin += "/"
			}
			client, err := NewAgentManagementClient(origin, goodToken, nil)
			if err != nil || client == nil {
				t.Fatalf("NewAgentManagementClient(%q, %q) = (%v, %v), want non-nil client", origin, goodToken, client, err)
			}
		})
	})

	t.Run("scan_local_skills_and_cancel_run_reject_invalid_ids_before_http", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(t *rapid.T) {
			var hits atomic.Int32
			httpClient := &http.Client{
				Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
					hits.Add(1)
					return &http.Response{
						StatusCode: http.StatusOK,
						Header:     http.Header{"Content-Type": []string{"application/json"}},
						Body:       io.NopCloser(strings.NewReader(`{"run_id":"run_ok","status":"cancel_requested"}`)),
						Request:    r,
					}, nil
				}),
			}
			gateway, err := NewHTTPGateway("http://agent.test", "valid-service-token", httpClient)
			if err != nil {
				t.Fatalf("NewHTTPGateway failed: %v", err)
			}

			// ScanLocalSkills: invalid TenantID, OwnerActorID, or ComputerID fails before HTTP.
			tID := genValidOpaqueID(t, "scan_t")
			oID := genValidOpaqueID(t, "scan_o")
			cID := genValidOpaqueID(t, "scan_c")
			badField := rapid.IntRange(0, 2).Draw(t, "scan_bad_field")
			badID := genInvalidOpaqueID(t, "scan_bad_id")
			switch badField {
			case 0:
				tID = badID
			case 1:
				oID = badID
			default:
				cID = badID
			}
			_, scanErr := gateway.ScanLocalSkills(context.Background(), LocalSkillScanCommand{
				TenantID: tID, OwnerActorID: oID, ComputerID: cID,
				CommandID: "cmd_1", ScanID: "scan_1", RuntimeType: "codex",
				ExpiresAt: time.Now().Add(time.Minute),
			})
			if !errors.Is(scanErr, ErrLocalComputerNotFound) {
				t.Fatalf("ScanLocalSkills(t=%q o=%q c=%q) err=%v, want ErrLocalComputerNotFound", tID, oID, cID, scanErr)
			}
			if hits.Load() != 0 {
				t.Fatalf("ScanLocalSkills dispatched %d HTTP requests on invalid opaque ID", hits.Load())
			}

			// CancelRun: invalid RunID, half-populated (AgentID, RoomID), or invalid AgentID/RoomID fails before HTTP.
			cancelBadCase := rapid.IntRange(0, 4).Draw(t, "cancel_bad_case")
			cmd := RunCancelCommand{
				RequestID: "req_1",
				RunID:     genValidOpaqueID(t, "cancel_run"),
			}
			switch cancelBadCase {
			case 0:
				cmd.RunID = genInvalidOpaqueID(t, "bad_run")
			case 1:
				// Half-populated: AgentID set, RoomID empty.
				cmd.AgentID = genValidOpaqueID(t, "only_agent")
				cmd.RoomID = ""
			case 2:
				// Half-populated: RoomID set, AgentID empty.
				cmd.AgentID = ""
				cmd.RoomID = genValidOpaqueID(t, "only_room")
			case 3:
				cmd.AgentID = genInvalidOpaqueID(t, "bad_agent")
				cmd.RoomID = genValidOpaqueID(t, "good_room")
			default:
				cmd.AgentID = genValidOpaqueID(t, "good_agent")
				cmd.RoomID = genInvalidOpaqueID(t, "bad_room")
			}
			if _, cancelErr := gateway.CancelRun(context.Background(), cmd); cancelErr == nil {
				t.Fatalf("CancelRun(%+v) unexpectedly succeeded", cmd)
			}
			if hits.Load() != 0 {
				t.Fatalf("CancelRun dispatched %d HTTP requests on invalid ID/context", hits.Load())
			}

			// Contrast: valid opaque IDs (either both AgentID/RoomID empty or both valid) reach transport.
			validCmd := RunCancelCommand{RequestID: "req_ok", RunID: "run_ok"}
			if rapid.Bool().Draw(t, "with_context_pair") {
				validCmd.AgentID = genValidOpaqueID(t, "ok_agent")
				validCmd.RoomID = genValidOpaqueID(t, "ok_room")
			}
			res, okErr := gateway.CancelRun(context.Background(), validCmd)
			if okErr != nil || res.RunID != "run_ok" || hits.Load() != 1 {
				t.Fatalf("valid CancelRun(%+v) = (%+v, %v, hits=%d), want success with 1 hit", validCmd, res, okErr, hits.Load())
			}
		})
	})
}

var xFillChunk = bytes.Repeat([]byte{'x'}, 64<<10)

// sizedJSONReader streams prefix + fillCount bytes of 'x' + suffix without
// allocating a multi-megabyte buffer per property check, while counting total
// bytes read by the consumer.
type sizedJSONReader struct {
	prefix    string
	fillCount int
	suffix    string
	offset    int
	bytesRead int
}

func (r *sizedJSONReader) Read(p []byte) (int, error) {
	total := len(r.prefix) + r.fillCount + len(r.suffix)
	if r.offset >= total {
		return 0, io.EOF
	}
	written := 0
	for written < len(p) && r.offset < total {
		switch {
		case r.offset < len(r.prefix):
			n := copy(p[written:], r.prefix[r.offset:])
			written += n
			r.offset += n
		case r.offset < len(r.prefix)+r.fillCount:
			rem := len(r.prefix) + r.fillCount - r.offset
			avail := min(len(p)-written, rem, len(xFillChunk))
			n := copy(p[written:], xFillChunk[:avail])
			written += n
			r.offset += n
		default:
			sufOff := r.offset - len(r.prefix) - r.fillCount
			n := copy(p[written:], r.suffix[sufOff:])
			written += n
			r.offset += n
		}
	}
	r.bytesRead += written
	return written, nil
}

// Regression commits: 9bd230220
func TestPropertyModelCallResponseSizeCap(t *testing.T) {
	t.Parallel()

	type testFailer interface {
		Helper()
		Fatalf(format string, args ...any)
	}
	checkModelCallSize := func(tb testFailer, targetSize int, isOversized, useStructured bool, statusCode int) {
		tb.Helper()
		var prefix, suffix string
		if useStructured {
			prefix = `{"model":"m","output":{"v":"`
			suffix = `"}}`
		} else {
			prefix = `{"model":"m","text":"`
			suffix = `"}`
		}
		fillCount := targetSize - (len(prefix) + len(suffix))
		reader := &sizedJSONReader{prefix: prefix, fillCount: fillCount, suffix: suffix}

		httpClient := &http.Client{
			Transport: roundTripFunc(func(r *http.Request) (*http.Response, error) {
				return &http.Response{
					StatusCode: statusCode,
					Header:     http.Header{"Content-Type": []string{"application/json"}},
					Body:       io.NopCloser(reader),
					Request:    r,
				}, nil
			}),
		}
		api, err := NewAgentManagementClient("http://agent.test", "service-token", httpClient)
		if err != nil {
			tb.Fatalf("NewAgentManagementClient failed: %v", err)
		}
		client := &ModelCallClient{api: api}
		req := ModelCallRequest{Kind: KindProfile, Key: "profile:cap-prop", Input: "hello"}

		if useStructured {
			out, model, callErr := client.Structured(context.Background(), req, "res", json.RawMessage(`{"type":"object"}`))
			if isOversized {
				if callErr == nil || !strings.Contains(callErr.Error(), "exceeded") {
					tb.Fatalf("oversized Structured (len=%d, status=%d) err=%v, want explicit size-exceeded error", targetSize, statusCode, callErr)
				}
				if errors.Is(callErr, ErrModelCallNoAnswer) {
					tb.Fatalf("oversized Structured silently fell through to ErrModelCallNoAnswer: %v", callErr)
				}
				var statusErr *ModelCallStatusError
				if errors.As(callErr, &statusErr) {
					tb.Fatalf("oversized Structured returned ModelCallStatusError instead of size cap error: %v", callErr)
				}
				if reader.bytesRead > maxModelCallResponseBytes+1 {
					tb.Fatalf("read %d bytes from oversized body, want <= %d", reader.bytesRead, maxModelCallResponseBytes+1)
				}
				return
			}
			if callErr != nil || model != "m" {
				tb.Fatalf("within-cap Structured (len=%d) failed: model=%q err=%v", targetSize, model, callErr)
			}
			var decoded struct {
				V string `json:"v"`
			}
			if err := json.Unmarshal(out, &decoded); err != nil || len(decoded.V) != fillCount {
				tb.Fatalf("within-cap Structured decoded len=%d want %d (err=%v)", len(decoded.V), fillCount, err)
			}
			return
		}

		text, model, callErr := client.Text(context.Background(), req)
		if isOversized {
			if callErr == nil || !strings.Contains(callErr.Error(), "exceeded") {
				tb.Fatalf("oversized Text (len=%d, status=%d) err=%v, want explicit size-exceeded error", targetSize, statusCode, callErr)
			}
			if errors.Is(callErr, ErrModelCallNoAnswer) {
				tb.Fatalf("oversized Text silently fell through to ErrModelCallNoAnswer: %v", callErr)
			}
			var statusErr *ModelCallStatusError
			if errors.As(callErr, &statusErr) {
				tb.Fatalf("oversized Text returned ModelCallStatusError instead of size cap error: %v", callErr)
			}
			if reader.bytesRead > maxModelCallResponseBytes+1 {
				tb.Fatalf("read %d bytes from oversized body, want <= %d", reader.bytesRead, maxModelCallResponseBytes+1)
			}
			return
		}
		if callErr != nil || model != "m" || len(text) != fillCount {
			tb.Fatalf("within-cap Text (len=%d) = (len=%d, model=%q, err=%v), want fill=%d", targetSize, len(text), model, callErr, fillCount)
		}
	}

	// Exercise the exact 4 MiB cap boundary and oversize error paths in parallel
	// instead of streaming 4 MiB ~20x serially inside rapid.Check under -race.
	t.Run("exact_4mib_boundary_and_oversize", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name          string
			targetSize    int
			isOversized   bool
			useStructured bool
			statusCode    int
		}{
			{"structured_at_cap", maxModelCallResponseBytes, false, true, http.StatusOK},
			{"text_at_cap", maxModelCallResponseBytes, false, false, http.StatusOK},
			{"structured_over_200", maxModelCallResponseBytes + 1, true, true, http.StatusOK},
			{"structured_over_502", maxModelCallResponseBytes + 4096, true, true, http.StatusBadGateway},
			{"text_over_200", maxModelCallResponseBytes + 1, true, false, http.StatusOK},
			{"text_over_503", maxModelCallResponseBytes + 4096, true, false, http.StatusServiceUnavailable},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				checkModelCallSize(t, tc.targetSize, tc.isOversized, tc.useStructured, tc.statusCode)
			})
		}
	})

	t.Run("within_cap_property", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(rt *rapid.T) {
			useStructured := rapid.Bool().Draw(rt, "structured")
			targetSize := 64 + rapid.IntRange(1, 4096).Draw(rt, "small_fill")
			checkModelCallSize(rt, targetSize, false, useStructured, http.StatusOK)
		})
	})
}
