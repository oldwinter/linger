package corebridge

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/oldwinter/linger/mobile/internal/api"
)

func TestResolveAgentAvatarPreservesCustomImageAndPerAgentFallback(t *testing.T) {
	t.Parallel()
	seeded := AvatarKeyFromSeed("actor_custom_fox_42")
	parts := strings.Split(seeded, ":")
	if len(parts) != 3 {
		t.Fatalf("unexpected seeded key %q", seeded)
	}
	expectedFigure := parts[1]

	got := ResolveAgentAvatar(
		"image:AC5E4F",
		"/v0/tenants/t1/agents/actor_custom_fox_42/avatar-image?v=v1",
		"actor_custom_fox_42",
		"Fox Scout",
	)
	if got.Kind != "image" {
		t.Fatalf("kind=%q, want image", got.Kind)
	}
	if got.BgHex != "#AC5E4F" {
		t.Fatalf("bg_hex=%q, want #AC5E4F", got.BgHex)
	}
	if got.ImageURL != "/v0/tenants/t1/agents/actor_custom_fox_42/avatar-image?v=v1" {
		t.Fatalf("image_url=%q", got.ImageURL)
	}
	if got.Figure != expectedFigure || got.Drawable != "avatar_"+expectedFigure {
		t.Fatalf("fallback figure=%q drawable=%q, want %q", got.Figure, got.Drawable, expectedFigure)
	}
}

func TestResolveAgentAvatarUpgradesLegacyAnimalsWhileRejectingWrites(t *testing.T) {
	t.Parallel()
	if IsValidAgentAvatarKey("figure:fox:356B70") {
		t.Fatalf("expected legacy animal key to fail IsValidAgentAvatarKey")
	}
	if !IsValidAgentAvatarKey("figure:beat_27:698470") {
		t.Fatalf("expected canonical music key to pass IsValidAgentAvatarKey")
	}

	got := ResolveAgentAvatar("figure:fox:356B70", "", "act_ops", "Release Ops")
	if got.Key != "figure:beat_27:698470" || got.Figure != "beat_27" || got.Drawable != "avatar_beat_27" || got.BgHex != "#698470" {
		t.Fatalf("unexpected legacy fox upgrade: %+v", got)
	}

	gotStem := ResolveAgentAvatar("avatar_polar_bear", "", "act_scout", "Scout")
	if gotStem.Key != "figure:note_18:DC785B" || gotStem.Figure != "note_18" || gotStem.Drawable != "avatar_note_18" || gotStem.BgHex != "#DC785B" {
		t.Fatalf("unexpected legacy polar_bear drawable upgrade: %+v", gotStem)
	}
}

func TestMediaFetchResolvesRelativeAvatarPathOverRelayWSS(t *testing.T) {
	t.Parallel()
	pngBytes := []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n', 0, 0, 0, 0}
	var gotPath string
	transport := roundTripFunc(func(req *http.Request) (*http.Response, error) {
		gotPath = req.URL.RequestURI()
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{"Content-Type": []string{"image/png"}},
			Body:       io.NopCloser(strings.NewReader(string(pngBytes))),
		}, nil
	})

	rt := startDemoOpsRuntime(t)
	rt.httpClient = &http.Client{Transport: transport}

	// Simulate Noise_XK Relay mode where ActiveEndpoint is wss:// while
	// api.Client tunnels HTTP requests over the E2EE transport using https://mobile.invalid.
	baseEndpoint := rt.mediaBaseEndpoint(t.Context(), "wss://relay.example.test/v1/relay/ws")
	if strings.HasPrefix(strings.ToLower(baseEndpoint), "ws") {
		baseEndpoint = "https://mobile.invalid"
	}

	res, err := rt.media.fetch(
		context.Background(),
		rt.httpClient,
		baseEndpoint,
		"/v0/tenants/t1/agents/a1/avatar-image?v=abc",
		false,
	)
	if err != nil {
		t.Fatalf("media.fetch failed: %v", err)
	}
	if gotPath != "/v0/tenants/t1/agents/a1/avatar-image?v=abc" {
		t.Fatalf("requested path=%q", gotPath)
	}
	if res.Mime != "image/png" || res.Bytes != int64(len(pngBytes)) {
		t.Fatalf("unexpected fetch result: %+v", res)
	}
}

func TestOpsAgentsUpdateAvatarLiveAndDemo(t *testing.T) {
	t.Parallel()
	// 1. Demo mode updateAvatar updates avatar_key and image URL.
	demoRT := startDemoOpsRuntime(t)

	_, rawList, err := dispatchOpsJSON(t, demoRT, "ops.agents.list", nil)
	if err != nil {
		t.Fatalf("demo ops.agents.list failed: %v", err)
	}
	var listDTO OpsAgentsListDTO
	if err := json.Unmarshal(rawList, &listDTO); err != nil || len(listDTO.Agents) == 0 {
		t.Fatalf("decode demo list: err=%v count=%d", err, len(listDTO.Agents))
	}
	targetID := listDTO.Agents[0].Actor.ID

	resp, rawMut, err := dispatchOpsJSON(t, demoRT, "ops.agents.updateAvatar", map[string]any{
		"agent_id":     targetID,
		"avatar_key":   "image:216A7A",
		"avatar_image": "data:image/png;base64,iVBORw0KGgo=",
	})
	if err != nil || !resp.OK {
		t.Fatalf("demo ops.agents.updateAvatar failed: err=%v resp=%+v", err, resp)
	}
	var mutDTO OpsAgentMutationDTO
	if err := json.Unmarshal(rawMut, &mutDTO); err != nil {
		t.Fatalf("decode demo mutation: %v", err)
	}
	av, ok := mutDTO.ActorAvatars[targetID]
	if !ok || av.Kind != "image" || av.BgHex != "#216A7A" {
		t.Fatalf("unexpected resolved avatar after demo update: %+v", av)
	}

	// 2. Live API client call PUT /v0/tenants/{tenantId}/agents/{agentId}/avatar.
	var putPath string
	var putBody map[string]any
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		putPath = r.URL.Path
		_ = json.NewDecoder(r.Body).Decode(&putBody)
		key := "figure:band_06:6C86AF"
		_ = json.NewEncoder(w).Encode(api.TenantAgent{
			Actor:     api.Actor{ID: "act_1", TenantID: "t_1", Kind: "agent", DisplayName: "Band"},
			AgentType: "general",
			AvatarKey: &key,
		})
	}))
	defer srv.Close()

	client, err := api.NewClient(api.ClientConfig{
		BaseURL:        srv.URL,
		Mode:           api.AuthModeDirect,
		Token:          "token_1",
		AllowPlainHTTP: true,
	})
	if err != nil {
		t.Fatalf("NewClient: %v", err)
	}
	updated, err := client.UpdateTenantAgentAvatar(context.Background(), "t_1", "act_1", "figure:band_06:6C86AF", nil)
	if err != nil {
		t.Fatalf("UpdateTenantAgentAvatar failed: %v", err)
	}
	if putPath != "/v0/tenants/t_1/agents/act_1/avatar" {
		t.Fatalf("put path=%q", putPath)
	}
	if putBody["avatar_key"] != "figure:band_06:6C86AF" || updated.AvatarKey == nil || *updated.AvatarKey != "figure:band_06:6C86AF" {
		t.Fatalf("unexpected put body=%v updated=%+v", putBody, updated)
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (fn roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) {
	return fn(req)
}
