package mcpproxy

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"pgregory.net/rapid"
)

func genPropValidCredentialID(t *rapid.T, label string) string {
	const alpha = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-"
	n := rapid.IntRange(1, 32).Draw(t, label+"_len")
	buf := make([]byte, n)
	for i := range buf {
		buf[i] = alpha[rapid.IntRange(0, len(alpha)-1).Draw(t, label+"_ch")]
	}
	return string(buf)
}

func isValidCredentialIDSpec(raw string) bool {
	trimmed := strings.TrimSpace(raw)
	if len(trimmed) < 1 || len(trimmed) > 128 {
		return false
	}
	for i := range len(trimmed) {
		c := trimmed[i]
		ok := (c >= 'A' && c <= 'Z') || (c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '.' || c == '_' || c == '-'
		if !ok {
			return false
		}
	}
	return true
}

// Commit c8126360c: mcpproxy-credential-proxy-id-and-expiry-eviction.
func TestPropertyCredentialProxyIDValidationc8126360c(t *testing.T) {
	baseNow := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	proxy, err := NewCredentialProxy(
		WithAllowUnsafeTargetsForTest(),
		WithCredentialProxyClock(func() time.Time { return baseNow }),
	)
	if err != nil {
		t.Fatalf("NewCredentialProxy: %v", err)
	}
	defer func() { _ = proxy.Close() }()

	rapid.Check(t, func(t *rapid.T) {
		var rawID string
		switch rapid.IntRange(0, 6).Draw(t, "id_case") {
		case 0:
			rawID = genPropValidCredentialID(t, "valid")
		case 1:
			// Valid ID with surrounding whitespace (Register trims spaces).
			rawID = "  " + genPropValidCredentialID(t, "padded") + "\t"
		case 2:
			// Boundary length 128 vs 129.
			n := rapid.IntRange(126, 132).Draw(t, "boundary_len")
			rawID = strings.Repeat("a", n)
		case 3:
			// Empty or whitespace-only.
			rawID = rapid.SampledFrom([]string{"", " ", "\t\n"}).Draw(t, "blank")
		case 4:
			// Forbidden path/query/delimiter characters.
			bad := rapid.SampledFrom([]string{"/", "\\", "?", "#", "%", ":", " ", "@", ";", "\x00", "\u4e2d"}).Draw(t, "bad_char")
			rawID = genPropValidCredentialID(t, "pre") + bad + genPropValidCredentialID(t, "post")
		case 5:
			// Path traversal with slash.
			rawID = "../escape"
		default:
			rawID = rapid.String().Draw(t, "arb_id")
		}

		ep, regErr := proxy.Register(CredentialServerSpec{
			ID:          rawID,
			Name:        "ext_srv",
			Transport:   "streamable_http",
			UpstreamURL: "http://127.0.0.1:9999/mcp",
			ExpiresAt:   baseNow.Add(time.Hour),
		})
		wantOK := isValidCredentialIDSpec(rawID)
		if (regErr == nil) != wantOK {
			t.Fatalf("Register(ID=%q) err=%v, wantOK=%v", rawID, regErr, wantOK)
		}
		if regErr == nil {
			if ep.ID != strings.TrimSpace(rawID) {
				t.Fatalf("endpoint.ID = %q, want trimmed %q", ep.ID, strings.TrimSpace(rawID))
			}
			proxy.Revoke(ep.ID)
		}
	})
}

// Commit c8126360c: mcpproxy-credential-proxy-id-and-expiry-eviction.
func TestPropertyCredentialProxyClockExpiryAndEvictionc8126360c(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{}}`))
	}))
	defer upstream.Close()

	var clockMu sync.Mutex
	curNow := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
	getNow := func() time.Time {
		clockMu.Lock()
		defer clockMu.Unlock()
		return curNow
	}
	setNow := func(ts time.Time) {
		clockMu.Lock()
		curNow = ts
		clockMu.Unlock()
	}

	proxy, err := NewCredentialProxy(
		WithAllowUnsafeTargetsForTest(),
		WithCredentialProxyClock(getNow),
	)
	if err != nil {
		t.Fatalf("NewCredentialProxy: %v", err)
	}
	defer func() { _ = proxy.Close() }()

	idPool := []string{"srv-a", "srv-b", "srv-c", "srv-d", "srv-e"}

	type trackedRoute struct {
		route     *credentialRoute
		token     string
		expiresAt time.Time
	}

	rapid.Check(t, func(t *rapid.T) {
		// Reset proxy routes and clock at the start of each iteration.
		for _, id := range idPool {
			proxy.Revoke(id)
		}
		now := time.Date(2026, 12, 7, 12, 0, 0, 0, time.UTC)
		setNow(now)

		tracked := make(map[string]trackedRoute)
		steps := rapid.IntRange(3, 20).Draw(t, "steps")

		for step := range steps {
			switch rapid.IntRange(0, 3).Draw(t, fmt.Sprintf("op_%d", step)) {
			case 0:
				// Advance injected clock monotonically.
				delta := rapid.IntRange(0, 60).Draw(t, fmt.Sprintf("dt_%d", step))
				now = now.Add(time.Duration(delta) * time.Second)
				setNow(now)

			case 1:
				// Register with positive or non-positive TTL.
				id := rapid.SampledFrom(idPool).Draw(t, fmt.Sprintf("reg_id_%d", step))
				ttl := rapid.IntRange(-5, 60).Draw(t, fmt.Sprintf("ttl_%d", step))
				exp := now.Add(time.Duration(ttl) * time.Second)

				// Snapshot previously tracked routes to verify eviction and cancellation.
				prevRoutes := make(map[string]trackedRoute, len(tracked))
				for k, v := range tracked {
					prevRoutes[k] = v
				}

				ep, regErr := proxy.Register(CredentialServerSpec{
					ID:          id,
					Name:        "srv_" + strings.ReplaceAll(id, "-", "_"),
					Transport:   "streamable_http",
					UpstreamURL: upstream.URL,
					AuthHeaders: map[string]string{"X-Api-Key": "secret-val"},
					ExpiresAt:   exp,
				})
				if ttl <= 0 {
					if regErr == nil {
						t.Fatalf("step %d: Register with non-future ExpiresAt (ttl=%d) succeeded", step, ttl)
					}
					continue
				}
				if regErr != nil {
					t.Fatalf("step %d: Register(%q) failed: %v", step, id, regErr)
				}

				// Verify every previously expired route and replaced same-ID route was evicted & cancelled.
				for prevID, prev := range prevRoutes {
					if prevID == id || !prev.expiresAt.After(now) {
						if prev.route.ctx.Err() == nil {
							t.Fatalf("step %d: evicted/replaced route %q was not cancelled", step, prevID)
						}
						if prevID != id {
							if proxy.lookupRoute(prevID) != nil {
								t.Fatalf("step %d: expired route %q still present after Register", step, prevID)
							}
							delete(tracked, prevID)
						}
					} else {
						// Active non-expired sibling must remain registered and uncancelled.
						live := proxy.lookupRoute(prevID)
						if live != prev.route || live.ctx.Err() != nil {
							t.Fatalf("step %d: active sibling route %q was disturbed", step, prevID)
						}
					}
				}

				newRoute := proxy.lookupRoute(id)
				if newRoute == nil {
					t.Fatalf("step %d: newly registered route %q missing", step, id)
				}
				tracked[id] = trackedRoute{
					route:     newRoute,
					token:     ep.SessionToken,
					expiresAt: exp,
				}

			case 2:
				// Serve an HTTP request directly through serveHTTP against a tracked or missing route.
				id := rapid.SampledFrom(idPool).Draw(t, fmt.Sprintf("req_id_%d", step))
				rec := httptest.NewRecorder()
				req := httptest.NewRequest(http.MethodPost, "http://127.0.0.1"+credentialRoutePrefix+id, strings.NewReader(`{}`))
				req.Header.Set("Content-Type", "application/json")

				tr, exists := tracked[id]
				if exists {
					req.Header.Set("Authorization", "Bearer "+tr.token)
				}
				proxy.serveHTTP(rec, req)

				if !exists {
					if rec.Code != http.StatusNotFound {
						t.Fatalf("step %d: unknown route %q status=%d, want 404", step, id, rec.Code)
					}
					continue
				}
				if !tr.expiresAt.After(now) {
					if rec.Code != http.StatusUnauthorized {
						t.Fatalf("step %d: expired route %q status=%d, want 401", step, id, rec.Code)
					}
					if proxy.lookupRoute(id) != nil {
						t.Fatalf("step %d: expired route %q was not revoked on serveHTTP", step, id)
					}
					if tr.route.ctx.Err() == nil {
						t.Fatalf("step %d: expired route %q ctx not cancelled on serveHTTP", step, id)
					}
					delete(tracked, id)
				} else {
					if rec.Code != http.StatusOK {
						t.Fatalf("step %d: active route %q status=%d, want 200", step, id, rec.Code)
					}
				}

			default:
				// Explicit Revoke.
				id := rapid.SampledFrom(idPool).Draw(t, fmt.Sprintf("rev_id_%d", step))
				tr, exists := tracked[id]
				revoked := proxy.Revoke(id)
				if revoked != exists {
					t.Fatalf("step %d: Revoke(%q) = %v, want %v", step, id, revoked, exists)
				}
				if exists {
					if tr.route.ctx.Err() == nil {
						t.Fatalf("step %d: Revoke(%q) did not cancel route ctx", step, id)
					}
					delete(tracked, id)
				}
			}
		}

		// Clean up all remaining routes after iteration.
		for id := range tracked {
			proxy.Revoke(id)
		}
	})
}
