package voicetranscription

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"pgregory.net/rapid"
)

var propOversizeChunk = []byte(strings.Repeat("a", 64<<10))

type countingPatternReader struct {
	prefix  []byte
	suffix  []byte
	total   int
	offset  int
	readCnt int
	closed  bool
}

func (r *countingPatternReader) Read(p []byte) (int, error) {
	if r.offset >= r.total {
		return 0, io.EOF
	}
	n := min(len(p), r.total-r.offset)
	bodyEnd := r.total - len(r.suffix)
	written := 0
	for written < n {
		pos := r.offset + written
		switch {
		case pos < len(r.prefix):
			k := copy(p[written:n], r.prefix[pos:])
			written += k
		case pos < bodyEnd:
			rem := min(n-written, bodyEnd-pos)
			k := copy(p[written:written+rem], propOversizeChunk)
			written += k
		default:
			k := copy(p[written:n], r.suffix[pos-bodyEnd:])
			written += k
		}
	}
	r.offset += written
	r.readCnt += written
	return written, nil
}

func (r *countingPatternReader) Close() error {
	r.closed = true
	return nil
}

// Regression commits: 346f83196
func TestPropertyTranscriberNoRedirectsAndResponseSizeBounds(t *testing.T) {
	t.Parallel()

	// Reusable loopback servers to verify end-to-end redirect refusal without leaking bearer tokens.
	var canaryHits atomic.Int32
	canary := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		canaryHits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(canary.Close)

	var currentRedirectStatus atomic.Int32
	currentRedirectStatus.Store(http.StatusFound)
	redirectServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, canary.URL+"/steal", int(currentRedirectStatus.Load()))
	}))
	t.Cleanup(redirectServer.Close)

	pcm := make([]byte, 3200) // 100ms of 16kHz mono PCM

	t.Run("no_redirects", func(t *testing.T) {
		t.Parallel()
		rapid.Check(t, func(rt *rapid.T) {
			// Part A: Default HTTP clients built by NewLocalTranscriber and NewSonioxTranscriber
			// always refuse redirects with http.ErrUseLastResponse.
			scheme := rapid.SampledFrom([]string{"http", "https"}).Draw(rt, "scheme")
			host := rapid.StringMatching(`[a-z0-9]{1,8}\.example\.local`).Draw(rt, "host")
			origin := fmt.Sprintf("%s://%s", scheme, host)
			token := rapid.StringMatching(`[A-Za-z0-9_-]{8,24}`).Draw(rt, "token")

			localRelay, err := NewLocalTranscriber(LocalConfig{
				RelayURL:   origin,
				RelayToken: token,
			}, LocalTarget{TenantID: "t1", OwnerActorID: "a1", ComputerID: "c1"})
			if err != nil {
				rt.Fatalf("NewLocalTranscriber relay: %v", err)
			}
			localDirect, err := NewLocalTranscriber(LocalConfig{
				DirectURL: origin + "/asr",
			}, LocalTarget{})
			if err != nil {
				rt.Fatalf("NewLocalTranscriber direct: %v", err)
			}
			soniox, err := NewSonioxTranscriber(SonioxConfig{
				APIKey:  token,
				BaseURL: origin,
			})
			if err != nil {
				rt.Fatalf("NewSonioxTranscriber: %v", err)
			}

			req, _ := http.NewRequest(http.MethodPost, origin+"/target", nil)
			viaLen := rapid.IntRange(1, 5).Draw(rt, "via_len")
			via := make([]*http.Request, viaLen)
			for i := range via {
				via[i], _ = http.NewRequest(http.MethodPost, fmt.Sprintf("%s/hop/%d", origin, i), nil)
			}
			for name, client := range map[string]*http.Client{
				"localRelay":  localRelay.httpClient,
				"localDirect": localDirect.httpClient,
				"soniox":      soniox.httpClient,
			} {
				if client == nil || client.CheckRedirect == nil {
					rt.Fatalf("%s default httpClient missing CheckRedirect", name)
				}
				if gotErr := client.CheckRedirect(req, via); !errors.Is(gotErr, http.ErrUseLastResponse) {
					rt.Fatalf("%s CheckRedirect = %v, want http.ErrUseLastResponse", name, gotErr)
				}
			}

			// End-to-end check on generated 3xx status codes via loopback redirect server.
			status := rapid.SampledFrom([]int{
				http.StatusMovedPermanently,
				http.StatusFound,
				http.StatusSeeOther,
				http.StatusTemporaryRedirect,
				http.StatusPermanentRedirect,
			}).Draw(rt, "redirect_status")
			currentRedirectStatus.Store(int32(status))

			if rapid.Bool().Draw(rt, "e2e_local") {
				lt, err := NewLocalTranscriber(LocalConfig{
					RelayURL:   redirectServer.URL,
					RelayToken: token,
				}, LocalTarget{TenantID: "t1", OwnerActorID: "a1", ComputerID: "c1"})
				if err != nil {
					rt.Fatalf("NewLocalTranscriber loopback: %v", err)
				}
				_, err = lt.TranscribeArchivePCM(context.Background(), pcm)
				if !errors.Is(err, ErrProviderFailure) {
					rt.Fatalf("local redirect %d err=%v want ErrProviderFailure", status, err)
				}
				if strings.Contains(err.Error(), token) {
					rt.Fatalf("local redirect error leaked bearer token")
				}
			} else {
				st, err := NewSonioxTranscriber(SonioxConfig{
					APIKey:  token,
					BaseURL: redirectServer.URL,
				})
				if err != nil {
					rt.Fatalf("NewSonioxTranscriber loopback: %v", err)
				}
				_, err = st.TranscribeArchivePCM(context.Background(), pcm)
				if !errors.Is(err, ErrProviderFailure) {
					rt.Fatalf("soniox redirect %d err=%v want ErrProviderFailure", status, err)
				}
				if strings.Contains(err.Error(), token) {
					rt.Fatalf("soniox redirect error leaked API key")
				}
			}
			if canaryHits.Load() != 0 {
				rt.Fatalf("redirect target was hit %d times", canaryHits.Load())
			}
		})
	})

	// Part B: Relay and direct bodies exceeding maxLocalResponseBytes fail with ErrInvalidProviderPayload
	// and bound bytes read to at most maxLocalResponseBytes+1 while closing the response body.
	// Run across boundary cases in parallel instead of streaming 4 MiB 100x serially under -race.
	t.Run("oversize_response_cap", func(t *testing.T) {
		t.Parallel()
		for _, tc := range []struct {
			name     string
			useRelay bool
			extra    int
		}{
			{"relay_plus_1", true, 1},
			{"relay_plus_64k", true, 64 << 10},
			{"direct_plus_1", false, 1},
			{"direct_plus_64k", false, 64 << 10},
		} {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				reader := &countingPatternReader{
					prefix: []byte(`{"text":"`),
					suffix: []byte(`"}`),
					total:  maxLocalResponseBytes + tc.extra,
				}
				client := &http.Client{
					Transport: roundTripFunc(func(*http.Request) (*http.Response, error) {
						return &http.Response{
							StatusCode: http.StatusOK,
							Header:     http.Header{"Content-Type": []string{"application/json"}},
							Body:       reader,
						}, nil
					}),
				}
				cfg := LocalConfig{HTTPClient: client}
				target := LocalTarget{}
				if tc.useRelay {
					cfg.RelayURL = "http://node-services.local"
					cfg.RelayToken = "relay-token-secret"
					target = LocalTarget{TenantID: "t1", OwnerActorID: "a1", ComputerID: "c1"}
				} else {
					cfg.DirectURL = "http://127.0.0.1:18220"
				}
				lt, err := NewLocalTranscriber(cfg, target)
				if err != nil {
					t.Fatalf("NewLocalTranscriber oversized: %v", err)
				}
				_, err = lt.TranscribeArchivePCM(context.Background(), pcm)
				if !errors.Is(err, ErrInvalidProviderPayload) {
					t.Fatalf("oversized body (relay=%v, extra=%d) err=%v want ErrInvalidProviderPayload", tc.useRelay, tc.extra, err)
				}
				if !reader.closed {
					t.Fatalf("oversized body was not closed (relay=%v)", tc.useRelay)
				}
				if reader.readCnt > maxLocalResponseBytes+1 {
					t.Fatalf("read %d bytes, exceeded cap %d", reader.readCnt, maxLocalResponseBytes+1)
				}
			})
		}
	})
}
