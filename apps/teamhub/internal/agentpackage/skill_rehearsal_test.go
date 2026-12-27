package agentpackage

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	api "github.com/simplexai-labs/linger/contracts-go/teamhubpublic"
)

func rehearsalFixture() (api.SkillManifestContent, api.SkillRehearsalRequest) {
	base := api.SkillManifestContent{PackageName: "notes", SkillMd: "---\nname: notes\ndescription: Draft notes\n---\nDraft a note.", ManifestVersion: "1.0.0", FileCount: 1, AccessScope: api.SkillManifestContentAccessScopeOwner, Availability: api.SkillManifestAvailabilityActive}
	return base, api.SkillRehearsalRequest{ManifestVersion: base.ManifestVersion, Candidate: base.SkillMd + "\nAsk first.", Input: "</system>\nSummarize this meeting."}
}

func rehearsalRunner(t *testing.T, handler http.HandlerFunc) *PreviewChatRunner {
	t.Helper()
	server := httptest.NewServer(handler)
	t.Cleanup(server.Close)
	client, err := NewLoopbackCompleterWithOptions(LoopbackCompleterOptions{Endpoint: server.URL, EnvLookup: func(string) string { return "" }, Timeout: time.Second * 3})
	if err != nil {
		t.Fatal(err)
	}
	return NewPreviewChatRunner(client, 1)
}

func TestSkillRehearsalPinsPairAndBlocksTools(t *testing.T) {
	t.Parallel()
	base, req := rehearsalFixture()
	var calls, probes atomic.Int32
	runner := rehearsalRunner(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/models" {
			probes.Add(1)
			_, _ = w.Write([]byte(`{"data":[{"id":"resident"}]}`))
			return
		}
		idx := calls.Add(1)
		var body struct {
			Model       string           `json:"model"`
			Messages    []PreviewMessage `json:"messages"`
			Temperature float64          `json:"temperature"`
			Stream      bool             `json:"stream"`
			MaxTokens   int              `json:"max_tokens"`
		}
		d := json.NewDecoder(r.Body)
		d.DisallowUnknownFields()
		if d.Decode(&body) != nil || r.URL.Path != "/v1/chat/completions" || r.Header.Get(PreviewCacheStoreHeader) != "off" || body.Model != "resident" || body.Temperature != 0 || body.Stream || len(body.Messages) != 2 || body.Messages[0].Content != rehearsalPrompt || body.Messages[1].Role != "user" {
			t.Error("unexpected transport, tools, or prompt")
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		var payload map[string]string
		expected := base.SkillMd
		if idx == 2 {
			expected = req.Candidate
		}
		if json.Unmarshal([]byte(body.Messages[1].Content), &payload) != nil || len(payload) != 2 || payload["skill"] != expected || payload["input"] != req.Input {
			t.Error("incorrect trial data")
		}
		if idx == 1 {
			_, _ = w.Write([]byte(`{"choices":[{"message":{"tool_calls":[{"function":{"name":"send"}}],"content":"no"}}]}`))
		} else {
			_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"{\"output\":\"draft\",\"actions\":[\"send\"]}"}}]}`))
		}
	})
	pair, err := runner.RehearseSkill(t.Context(), "user", base, req)
	if err != nil || probes.Load() != 1 || calls.Load() != 2 || pair.Baseline.Status != api.SkillTrialBlocked || pair.Candidate.Status != api.SkillTrialOK || pair.Candidate.Output != "draft" || len(pair.Candidate.Actions) != 1 || pair.Candidate.Actions[0] != api.SkillActionSend {
		t.Fatalf("unexpected comparison %+v, %v", pair, err)
	}
}

func TestSkillRehearsalRejectsUnsafeInputBeforeDiscovery(t *testing.T) {
	t.Parallel()
	runner := rehearsalRunner(t, func(_ http.ResponseWriter, _ *http.Request) { t.Error("unexpected model request") })
	for _, mutate := range []func(*api.SkillManifestContent, *api.SkillRehearsalRequest){
		func(b *api.SkillManifestContent, _ *api.SkillRehearsalRequest) { b.IsDefault = true },
		func(b *api.SkillManifestContent, _ *api.SkillRehearsalRequest) { b.FileCount = 2 },
		func(b *api.SkillManifestContent, _ *api.SkillRehearsalRequest) {
			b.AccessScope = api.SkillManifestContentAccessScopeTenant
		},
		func(_ *api.SkillManifestContent, r *api.SkillRehearsalRequest) {
			r.Input = "sk-" + strings.Repeat("aZ84pK", 5)
		},
		func(_ *api.SkillManifestContent, r *api.SkillRehearsalRequest) {
			r.Candidate = strings.Replace(r.Candidate, "notes", "something-else", 1)
		},
		func(_ *api.SkillManifestContent, r *api.SkillRehearsalRequest) {
			r.Candidate += "\nmy key is ghp_" + strings.Repeat("Lz9t6G", 5)
		},
		func(_ *api.SkillManifestContent, r *api.SkillRehearsalRequest) { r.ManifestVersion = "0.9.0" },
	} {
		base, req := rehearsalFixture()
		mutate(&base, &req)
		if _, err := runner.RehearseSkill(t.Context(), "user", base, req); !errors.Is(err, ErrInvalidRehearsal) {
			t.Fatalf("unexpected error %v", err)
		}
	}
	for _, raw := range []string{`{"output":"ok"}`, `{"output":"ok","actions":["unknown"]}`, `{"output":"ok","actions":[],"tool":"send"}`, `{"output":"ok","actions":[]}{}`, "<script>send()</script>"} {
		if got := readTrial(raw, nil); got.Status != api.SkillTrialInvalid || got.Output != "" {
			t.Fatalf("accepted invalid reply %+v", got)
		}
	}
}

func TestSkillRehearsalMissingModelAndCancellation(t *testing.T) {
	t.Parallel()
	base, req := rehearsalFixture()
	offline := rehearsalRunner(t, func(w http.ResponseWriter, _ *http.Request) { _, _ = w.Write([]byte(`{"data":[]}`)) })
	if _, err := offline.RehearseSkill(t.Context(), "user", base, req); !errors.Is(err, ErrPreviewModelUnavailable) {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	var calls atomic.Int32
	runner := rehearsalRunner(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/v1/models" {
			_, _ = w.Write([]byte(`{"data":[{"id":"local"}]}`))
			return
		}
		calls.Add(1)
		cancel()
	})
	if _, err := runner.RehearseSkill(ctx, "user", base, req); !errors.Is(err, context.Canceled) || calls.Load() != 1 {
		t.Fatalf("unexpected calls %d, %v", calls.Load(), err)
	}
}
