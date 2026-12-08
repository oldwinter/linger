package clicredential

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	"pgregory.net/rapid"
)

type propRoundTripFunc func(*http.Request) (*http.Response, error)

func (f propRoundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) {
	return f(req)
}

func genPropTokenChar(t *rapid.T) byte {
	const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789_-"
	return alphabet[rapid.IntRange(0, len(alphabet)-1).Draw(t, "char")]
}

func genPropTokenSegment(t *rapid.T, label string, minLen, maxLen int) string {
	n := rapid.IntRange(minLen, maxLen).Draw(t, label+"_len")
	buf := make([]byte, n)
	for i := range buf {
		buf[i] = genPropTokenChar(t)
	}
	return string(buf)
}

func genPropValidRunToken(t *rapid.T, label string) string {
	partA := genPropTokenSegment(t, label+"_a", 1, 64)
	partB := genPropTokenSegment(t, label+"_b", 1, 64)
	return RunTokenPrefix + partA + "." + partB
}

func genPropValidID(t *rapid.T, label string) string {
	const firstAlpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
	const restAlpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._:-"
	total := rapid.IntRange(1, 48).Draw(t, label+"_len")
	buf := make([]byte, total)
	buf[0] = firstAlpha[rapid.IntRange(0, len(firstAlpha)-1).Draw(t, label+"_first")]
	for i := 1; i < total; i++ {
		buf[i] = restAlpha[rapid.IntRange(0, len(restAlpha)-1).Draw(t, label+"_rest")]
	}
	return string(buf)
}

func genPropBootstrapToken(t *rapid.T) string {
	return "th_agent_" + genPropTokenSegment(t, "bootstrap", 43, 43)
}

func isValidRunTokenSpec(token string) bool {
	if len(token) > maxCredentialBytes || !strings.HasPrefix(token, RunTokenPrefix) {
		return false
	}
	rest := strings.TrimPrefix(token, RunTokenPrefix)
	dot := strings.IndexByte(rest, '.')
	if dot <= 0 || dot == len(rest)-1 {
		return false
	}
	left, right := rest[:dot], rest[dot+1:]
	isBase64URLChar := func(b byte) bool {
		return (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z') || (b >= '0' && b <= '9') || b == '_' || b == '-'
	}
	for i := range len(left) {
		if !isBase64URLChar(left[i]) {
			return false
		}
	}
	for i := range len(right) {
		if !isBase64URLChar(right[i]) {
			return false
		}
	}
	return true
}

// Commit 1ca578d95: daemon-run-token-validation-and-exchange-isolation.
func TestPropertyValidRunToken1ca578d95(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		var candidate string
		switch rapid.IntRange(0, 7).Draw(t, "case") {
		case 0:
			candidate = genPropValidRunToken(t, "valid")
		case 1:
			// Exact boundary maxCredentialBytes and maxCredentialBytes+1.
			extra := rapid.IntRange(-2, 4).Draw(t, "delta")
			sigLen := 16
			bodyLen := maxCredentialBytes - len(RunTokenPrefix) - 1 - sigLen + extra
			if bodyLen < 1 {
				bodyLen = 1
			}
			candidate = RunTokenPrefix + strings.Repeat("a", bodyLen) + "." + strings.Repeat("b", sigLen)
		case 2:
			// Bootstrap credential must never be accepted as a Run Token.
			candidate = genPropBootstrapToken(t)
		case 3:
			// Missing dot or extra dots.
			if rapid.Bool().Draw(t, "extra_dot") {
				candidate = genPropValidRunToken(t, "three") + "." + genPropTokenSegment(t, "c", 1, 16)
			} else {
				candidate = RunTokenPrefix + genPropTokenSegment(t, "nodot", 1, 32)
			}
		case 4:
			// Empty left or right segment.
			if rapid.Bool().Draw(t, "empty_left") {
				candidate = RunTokenPrefix + "." + genPropTokenSegment(t, "r", 1, 16)
			} else {
				candidate = RunTokenPrefix + genPropTokenSegment(t, "l", 1, 16) + "."
			}
		case 5:
			// Illegal character injected into valid token.
			base := genPropValidRunToken(t, "badchar")
			badChars := []string{" ", "\n", "\r", "\t", "!", "/", "=", "+", ":", "\x00", "\u4e2d"}
			ch := badChars[rapid.IntRange(0, len(badChars)-1).Draw(t, "bad")]
			pos := rapid.IntRange(len(RunTokenPrefix), len(base)).Draw(t, "pos")
			candidate = base[:pos] + ch + base[pos:]
		case 6:
			// Leading/trailing whitespace around a valid token must be rejected.
			candidate = " " + genPropValidRunToken(t, "padded")
		default:
			candidate = rapid.String().Draw(t, "arbitrary")
		}

		got := ValidRunToken(candidate)
		want := isValidRunTokenSpec(candidate)
		if got != want {
			t.Fatalf("ValidRunToken(%q) = %v, want %v (len=%d)", candidate, got, want, len(candidate))
		}
	})
}

// Commit 1ca578d95: daemon-run-token-validation-and-exchange-isolation.
func TestPropertyValidateRunTokenRequest1ca578d95(t *testing.T) {
	genMaybeID := func(t *rapid.T, name string) string {
		switch rapid.IntRange(0, 5).Draw(t, name+"_kind") {
		case 0, 1, 2:
			return genPropValidID(t, name)
		case 3:
			badPrefixes := []string{"", "-", ".", "_", ":", "/", "..", " "}
			return badPrefixes[rapid.IntRange(0, len(badPrefixes)-1).Draw(t, name+"_badpref")] + "abc"
		case 4:
			return strings.Repeat("a", rapid.IntRange(128, 132).Draw(t, name+"_maxlen"))
		default:
			return rapid.String().Draw(t, name+"_arb")
		}
	}

	genKind := func(t *rapid.T) string {
		kinds := []string{"room", "task", "document", "look_around", "", "ROOM", "workspace", "admin", "room "}
		if rapid.Bool().Draw(t, "preset_kind") {
			return kinds[rapid.IntRange(0, len(kinds)-1).Draw(t, "kind_idx")]
		}
		return rapid.String().Draw(t, "kind_arb")
	}

	genPolicy := func(t *rapid.T) string {
		modes := []string{"", "default", "read_only_sweep", "DEFAULT", "read_only", "sweep", "unrestricted"}
		if rapid.Bool().Draw(t, "preset_policy") {
			return modes[rapid.IntRange(0, len(modes)-1).Draw(t, "policy_idx")]
		}
		return rapid.String().Draw(t, "policy_arb")
	}

	rapid.Check(t, func(t *rapid.T) {
		req := RunTokenRequest{
			TenantID:    genMaybeID(t, "tenant"),
			AgentID:     genMaybeID(t, "agent"),
			RunID:       genMaybeID(t, "run"),
			ContextKind: genKind(t),
			ContextID:   genMaybeID(t, "ctx"),
			PolicyMode:  genPolicy(t),
		}

		wantOK := idPattern.MatchString(req.TenantID) &&
			idPattern.MatchString(req.AgentID) &&
			idPattern.MatchString(req.RunID) &&
			idPattern.MatchString(req.ContextID) &&
			(req.ContextKind == "room" || req.ContextKind == "task" || req.ContextKind == "document" || req.ContextKind == "look_around") &&
			(req.PolicyMode == "" || req.PolicyMode == "default" || req.PolicyMode == "read_only_sweep")

		err := validateRunTokenRequest(req)
		if (err == nil) != wantOK {
			t.Fatalf("validateRunTokenRequest(%+v) err=%v, wantOK=%v", req, err, wantOK)
		}
	})
}

// Commit 1ca578d95: daemon-run-token-validation-and-exchange-isolation.
func TestPropertyExchangeRunTokenHTTPIsolation1ca578d95(t *testing.T) {
	rapid.Check(t, func(t *rapid.T) {
		tenantID := genPropValidID(t, "tenant")
		agentID := genPropValidID(t, "agent")
		runID := genPropValidID(t, "run")
		contextID := genPropValidID(t, "ctx")
		contextKind := rapid.SampledFrom([]string{"room", "task", "document", "look_around"}).Draw(t, "kind")
		policyMode := rapid.SampledFrom([]string{"", "default", "read_only_sweep"}).Draw(t, "policy")
		bootstrap := genPropBootstrapToken(t)
		profile := Profile{
			URL:      "https://teamhub.example.test" + rapid.SampledFrom([]string{"", "/", "//"}).Draw(t, "slash"),
			TenantID: tenantID,
			AgentID:  agentID,
		}
		req := RunTokenRequest{
			TenantID:    tenantID,
			AgentID:     agentID,
			RunID:       runID,
			ContextKind: contextKind,
			ContextID:   contextID,
			PolicyMode:  policyMode,
		}

		scenario := rapid.IntRange(0, 6).Draw(t, "scenario")
		expectedToken := genPropValidRunToken(t, "issued")
		expectedExpiry := time.Now().UTC().Add(15 * time.Minute).Truncate(time.Second)

		var gotMethod, gotPath, gotAuth, gotExpectedTenant, gotExpectedAgent string
		client := &http.Client{
			Transport: propRoundTripFunc(func(httpReq *http.Request) (*http.Response, error) {
				gotMethod = httpReq.Method
				gotPath = httpReq.URL.Path
				gotAuth = httpReq.Header.Get("Authorization")
				gotExpectedTenant = httpReq.Header.Get("X-TeamHub-Expected-Tenant-Id")
				gotExpectedAgent = httpReq.Header.Get("X-TeamHub-Expected-Agent-Id")

				switch scenario {
				case 0:
					// Transport failure whose error string embeds the bootstrap secret.
					return nil, errors.New("dial failed with Authorization: Bearer " + bootstrap)
				case 1:
					// Non-200/201 HTTP status echoing the bootstrap token in the body.
					status := rapid.SampledFrom([]int{
						http.StatusAccepted, http.StatusNoContent, http.StatusFound,
						http.StatusBadRequest, http.StatusUnauthorized, http.StatusForbidden,
						http.StatusNotFound, http.StatusTooManyRequests, http.StatusInternalServerError,
						http.StatusBadGateway, http.StatusServiceUnavailable,
					}).Draw(t, "bad_status")
					return &http.Response{
						StatusCode: status,
						Body:       io.NopCloser(strings.NewReader("denied for " + bootstrap)),
						Header:     make(http.Header),
					}, nil
				case 2:
					// Oversized body (> 16 KiB) with valid status.
					overflow := rapid.IntRange(1, 2048).Draw(t, "overflow")
					pad := strings.Repeat("x", maxRunTokenResponseBytes+overflow)
					payload := `{"access_token":"` + expectedToken + `","pad":"` + pad + `"}`
					return &http.Response{
						StatusCode: http.StatusCreated,
						Body:       io.NopCloser(strings.NewReader(payload)),
						Header:     make(http.Header),
					}, nil
				case 3:
					// Malformed JSON or invalid access_token format (including bootstrap token echoed back).
					var body string
					if rapid.Bool().Draw(t, "bad_json") {
						body = "{not-json " + bootstrap
					} else {
						badTok := rapid.SampledFrom([]string{"", bootstrap, "th_run_nodot", "th_run_a.", "th_run_.b", "Bearer " + expectedToken}).Draw(t, "bad_tok")
						raw, _ := json.Marshal(map[string]any{
							"access_token": badTok,
							"tenant_id":    tenantID,
							"agent_id":     agentID,
						})
						body = string(raw)
					}
					return &http.Response{
						StatusCode: http.StatusOK,
						Body:       io.NopCloser(strings.NewReader(body)),
						Header:     make(http.Header),
					}, nil
				case 4:
					// Mismatched tenant_id or agent_id.
					respTenant := tenantID
					respAgent := agentID
					if rapid.Bool().Draw(t, "mismatch_tenant") {
						respTenant = tenantID + "-other"
					} else {
						respAgent = agentID + "-other"
					}
					raw, _ := json.Marshal(map[string]any{
						"access_token": expectedToken,
						"tenant_id":    respTenant,
						"agent_id":     respAgent,
					})
					return &http.Response{
						StatusCode: http.StatusCreated,
						Body:       io.NopCloser(bytes.NewReader(raw)),
						Header:     make(http.Header),
					}, nil
				default:
					// Valid 200 or 201 response (either matching identity or empty identity fields).
					status := rapid.SampledFrom([]int{http.StatusOK, http.StatusCreated}).Draw(t, "ok_status")
					bodyMap := map[string]any{
						"access_token":       expectedToken,
						"external_non_owner": rapid.Bool().Draw(t, "ext"),
						"expires_at":         expectedExpiry.Format(time.RFC3339),
					}
					if rapid.Bool().Draw(t, "include_tenant") {
						bodyMap["tenant_id"] = tenantID
					}
					if rapid.Bool().Draw(t, "include_agent") {
						bodyMap["agent_id"] = agentID
					}
					if rapid.Bool().Draw(t, "include_meta") {
						bodyMap["run_id"] = runID
						bodyMap["context_kind"] = contextKind
						bodyMap["context_id"] = contextID
						bodyMap["policy_mode"] = policyMode
					}
					raw, _ := json.Marshal(bodyMap)
					return &http.Response{
						StatusCode: status,
						Body:       io.NopCloser(bytes.NewReader(raw)),
						Header:     make(http.Header),
					}, nil
				}
			}),
		}

		issued, err := exchangeRunTokenHTTP(context.Background(), client, profile, bootstrap, req)
		if gotMethod != http.MethodPost || gotPath != runTokenExchangePath {
			t.Fatalf("unexpected request %s %q", gotMethod, gotPath)
		}
		if gotAuth != "Bearer "+bootstrap {
			t.Fatalf("Authorization header mismatch")
		}
		if gotExpectedTenant != tenantID || gotExpectedAgent != agentID {
			t.Fatalf("identity headers = (%q, %q), want (%q, %q)", gotExpectedTenant, gotExpectedAgent, tenantID, agentID)
		}

		if scenario <= 4 {
			if !errors.Is(err, ErrRunTokenExchangeFailed) {
				t.Fatalf("scenario %d: err = %v, want ErrRunTokenExchangeFailed", scenario, err)
			}
			if strings.Contains(err.Error(), bootstrap) {
				t.Fatalf("scenario %d: error leaked bootstrap token: %v", scenario, err)
			}
			return
		}

		if err != nil {
			t.Fatalf("valid scenario %d failed: %v", scenario, err)
		}
		if issued.AccessToken != expectedToken {
			t.Fatalf("issued.AccessToken = %q, want %q", issued.AccessToken, expectedToken)
		}
		if issued.RunID != runID || issued.ContextKind != contextKind || issued.ContextID != contextID || issued.PolicyMode != policyMode {
			t.Fatalf("issued metadata mismatch: got %+v, req %+v", issued, req)
		}
		if issued.Profile != profile || !issued.ExpiresAt.Equal(expectedExpiry) {
			t.Fatalf("issued profile/expiry mismatch: %+v", issued)
		}
	})
}
