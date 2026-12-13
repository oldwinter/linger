package voicemedia

import (
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestLiveKitTwirpClientAllRPCsAndAuthGrants(t *testing.T) {
	const (
		apiKey    = "devkey"
		apiSecret = "devsecret-livekit-test-32-bytes!!"
	)
	fixedNow := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)

	type recordedCall struct {
		path      string
		body      map[string]any
		claims    liveKitTokenClaims
		timeoutMs string
	}
	var (
		mu    sync.Mutex
		calls []recordedCall
	)

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			t.Errorf("method = %s, want POST", r.Method)
		}
		if ct := r.Header.Get("Content-Type"); ct != "application/json" {
			t.Errorf("Content-Type = %q, want application/json", ct)
		}
		authHeader := r.Header.Get("Authorization")
		if !strings.HasPrefix(authHeader, "Bearer ") {
			t.Errorf("Authorization = %q, want Bearer prefix", authHeader)
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		claims, err := verifyLiveKitJWT(strings.TrimPrefix(authHeader, "Bearer "), apiKey, apiSecret, fixedNow)
		if err != nil {
			t.Errorf("verifyLiveKitJWT(%s) failed: %v", r.URL.Path, err)
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		rawBody, err := io.ReadAll(r.Body)
		if err != nil {
			t.Error(err)
			return
		}
		var bodyMap map[string]any
		if err := json.Unmarshal(rawBody, &bodyMap); err != nil {
			t.Errorf("decode %s body: %v", r.URL.Path, err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		mu.Lock()
		calls = append(calls, recordedCall{
			path:      r.URL.Path,
			body:      bodyMap,
			claims:    claims,
			timeoutMs: r.Header.Get(liveKitTwirpTimeoutHeader),
		})
		mu.Unlock()

		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/twirp/livekit.RoomService/CreateRoom":
			_, _ = w.Write([]byte(`{"sid":"RM_1","name":"room-1"}`))
		case "/twirp/livekit.RoomService/ListRooms":
			_, _ = w.Write([]byte(`{"rooms":[{"sid":"RM_1","name":"room-1","metadata":"{\"k\":\"v\"}"}]}`))
		case "/twirp/livekit.RoomService/DeleteRoom":
			_, _ = w.Write([]byte(`{}`))
		case "/twirp/livekit.RoomService/ListParticipants":
			_, _ = w.Write([]byte(`{"participants":[{"sid":"PA_1","identity":"alice","state":"ACTIVE","kind":"AGENT","attributes":{"a":"1"},"tracks":[{"sid":"TR_1","source":"MICROPHONE"}]}]}`))
		case "/twirp/livekit.RoomService/RemoveParticipant":
			_, _ = w.Write([]byte(`{}`))
		case "/twirp/livekit.RoomService/UpdateRoomMetadata":
			_, _ = w.Write([]byte(`{"sid":"RM_1","name":"room-1","metadata":"{\"updated\":true}"}`))
		case "/twirp/livekit.RoomService/SendData":
			_, _ = w.Write([]byte(`{}`))
		case "/twirp/livekit.AgentDispatchService/CreateDispatch":
			_, _ = w.Write([]byte(`{"id":"AD_1","agent_name":"linger-voice-runtime","room":"room-1","metadata":"{}"}`))
		case "/twirp/livekit.AgentDispatchService/DeleteDispatch":
			_, _ = w.Write([]byte(`{"id":"AD_1","agent_name":"linger-voice-runtime","room":"room-1"}`))
		case "/twirp/livekit.AgentDispatchService/ListDispatch":
			_, _ = w.Write([]byte(`{"agent_dispatches":[{"id":"AD_1","agent_name":"linger-voice-runtime","room":"room-1","metadata":"{}","state":{"created_at":"1700000000000000000","jobs":[{"id":"AJ_1","state":{"status":"JS_RUNNING","started_at":"1700000001000000000","participant_identity":"agent-1"}}]}}]}`))
		default:
			t.Errorf("unexpected path %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer server.Close()

	// Exercise ws:// -> http:// URL normalization too.
	wsURL := strings.Replace(server.URL, "http://", "ws://", 1) + "/"
	client := newLiveKitTwirpClient(wsURL, apiKey, apiSecret)
	client.now = func() time.Time { return fixedNow }

	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()

	room, err := client.CreateRoom(ctx, &liveKitCreateRoomRequest{Name: "room-1", EmptyTimeout: 300, DepartureTimeout: 10, MaxParticipants: 8})
	if err != nil || room.Sid != "RM_1" || room.Name != "room-1" {
		t.Fatalf("CreateRoom = %+v, %v", room, err)
	}
	rooms, err := client.ListRooms(ctx, &liveKitListRoomsRequest{Names: []string{"room-1"}})
	if err != nil || len(rooms.Rooms) != 1 || rooms.Rooms[0].Metadata != `{"k":"v"}` {
		t.Fatalf("ListRooms = %+v, %v", rooms, err)
	}
	if err := client.DeleteRoom(ctx, &liveKitDeleteRoomRequest{Room: "room-1"}); err != nil {
		t.Fatalf("DeleteRoom: %v", err)
	}
	participants, err := client.ListParticipants(ctx, &liveKitListParticipantsRequest{Room: "room-1"})
	if err != nil || len(participants.Participants) != 1 {
		t.Fatalf("ListParticipants = %+v, %v", participants, err)
	}
	p := participants.Participants[0]
	if p.Identity != "alice" || p.State != liveKitParticipantStateActive || p.Kind != liveKitParticipantKindAgent ||
		len(p.Tracks) != 1 || p.Tracks[0].Sid != "TR_1" || p.Tracks[0].Source != liveKitTrackSourceMicrophone {
		t.Fatalf("unexpected participant: %+v", p)
	}
	if err := client.RemoveParticipant(ctx, &liveKitRemoveParticipantRequest{Room: "room-1", Identity: "alice"}); err != nil {
		t.Fatalf("RemoveParticipant: %v", err)
	}
	updated, err := client.UpdateRoomMetadata(ctx, &liveKitUpdateRoomMetadataRequest{Room: "room-1", Metadata: `{"updated":true}`})
	if err != nil || updated.Metadata != `{"updated":true}` {
		t.Fatalf("UpdateRoomMetadata = %+v, %v", updated, err)
	}
	topic := "control.topic"
	if err := client.SendData(ctx, &liveKitSendDataRequest{Room: "room-1", Data: []byte("hello"), Kind: liveKitDataPacketReliable, Topic: &topic}); err != nil {
		t.Fatalf("SendData: %v", err)
	}
	created, err := client.CreateDispatch(ctx, &liveKitCreateAgentDispatchRequest{Room: "room-1", AgentName: "linger-voice-runtime", Metadata: "{}"})
	if err != nil || created.ID != "AD_1" || created.AgentName != "linger-voice-runtime" {
		t.Fatalf("CreateDispatch = %+v, %v", created, err)
	}
	deleted, err := client.DeleteDispatch(ctx, &liveKitDeleteAgentDispatchRequest{Room: "room-1", DispatchID: "AD_1"})
	if err != nil || deleted.ID != "AD_1" {
		t.Fatalf("DeleteDispatch = %+v, %v", deleted, err)
	}
	listed, err := client.ListDispatch(ctx, &liveKitListAgentDispatchRequest{Room: "room-1"})
	if err != nil || len(listed.AgentDispatches) != 1 {
		t.Fatalf("ListDispatch = %+v, %v", listed, err)
	}
	d := listed.AgentDispatches[0]
	if d.ID != "AD_1" || d.AgentName != "linger-voice-runtime" || d.State == nil || d.State.CreatedAt != 1_700_000_000_000_000_000 ||
		len(d.State.Jobs) != 1 || d.State.Jobs[0].State == nil || d.State.Jobs[0].State.Status != liveKitJobStatusRunning ||
		d.State.Jobs[0].State.StartedAt != 1_700_000_001_000_000_000 || d.State.Jobs[0].State.ParticipantIdentity != "agent-1" {
		t.Fatalf("unexpected dispatch: %+v", d)
	}

	if len(calls) != 10 {
		t.Fatalf("recorded %d calls, want 10", len(calls))
	}
	for _, call := range calls {
		if call.timeoutMs == "" {
			t.Errorf("%s missing %s header", call.path, liveKitTwirpTimeoutHeader)
		}
		if call.claims.Video == nil {
			t.Fatalf("%s missing video grant", call.path)
		}
		switch call.path {
		case "/twirp/livekit.RoomService/CreateRoom", "/twirp/livekit.RoomService/DeleteRoom":
			if !call.claims.Video.RoomCreate {
				t.Errorf("%s missing RoomCreate grant: %+v", call.path, call.claims.Video)
			}
		case "/twirp/livekit.RoomService/ListRooms":
			if !call.claims.Video.RoomList {
				t.Errorf("%s missing RoomList grant: %+v", call.path, call.claims.Video)
			}
		default:
			if !call.claims.Video.RoomAdmin || call.claims.Video.Room != "room-1" {
				t.Errorf("%s missing RoomAdmin/Room grant: %+v", call.path, call.claims.Video)
			}
		}
		if call.path == "/twirp/livekit.RoomService/SendData" {
			if call.body["kind"] != "RELIABLE" || call.body["topic"] != "control.topic" {
				t.Errorf("SendData payload = %+v", call.body)
			}
			nonceStr, _ := call.body["nonce"].(string)
			nonceBytes, err := base64.StdEncoding.DecodeString(nonceStr)
			if err != nil || len(nonceBytes) != 16 {
				t.Errorf("SendData nonce = %q (%v), want 16-byte base64 UUID", nonceStr, err)
			}
		}
	}
}

func TestLiveKitTwirpClientDecodesCamelCaseAndNumericWireVariants(t *testing.T) {
	// LiveKit Cloud or alternate Twirp servers may serialize protojson using
	// lowerCamelCase field names, numeric enums, or numeric int64 timestamps.
	var listResp liveKitListAgentDispatchResponse
	camelPayload := `{
		"agentDispatches": [{
			"id": "AD_camel",
			"agentName": "linger-voice-runtime",
			"room": "room-2",
			"metadata": "{}",
			"state": {
				"createdAt": 1700000000000000000,
				"jobs": [{
					"id": "AJ_2",
					"state": {
						"status": 1,
						"startedAt": "1700000002000000000",
						"participantIdentity": "agent-camel"
					}
				}]
			}
		}]
	}`
	if err := json.Unmarshal([]byte(camelPayload), &listResp); err != nil {
		t.Fatalf("unmarshal camelCase dispatch response: %v", err)
	}
	if len(listResp.AgentDispatches) != 1 {
		t.Fatalf("dispatches len = %d, want 1", len(listResp.AgentDispatches))
	}
	d := listResp.AgentDispatches[0]
	if d.AgentName != "linger-voice-runtime" || d.State == nil || d.State.CreatedAt != 1_700_000_000_000_000_000 ||
		len(d.State.Jobs) != 1 || d.State.Jobs[0].State.Status != liveKitJobStatusRunning ||
		d.State.Jobs[0].State.StartedAt != 1_700_000_002_000_000_000 || d.State.Jobs[0].State.ParticipantIdentity != "agent-camel" {
		t.Fatalf("unexpected decoded camelCase dispatch: %+v", d)
	}

	var partResp liveKitListParticipantsResponse
	numericEnums := `{"participants":[{"identity":"bot","state":2,"kind":4,"tracks":[{"sid":"T1","source":2}]}]}`
	if err := json.Unmarshal([]byte(numericEnums), &partResp); err != nil {
		t.Fatalf("unmarshal numeric enum participant response: %v", err)
	}
	if len(partResp.Participants) != 1 || partResp.Participants[0].State != liveKitParticipantStateActive ||
		partResp.Participants[0].Kind != liveKitParticipantKindAgent ||
		partResp.Participants[0].Tracks[0].Source != liveKitTrackSourceMicrophone {
		t.Fatalf("unexpected decoded numeric participant: %+v", partResp.Participants)
	}
}

func TestLiveKitTwirpClientErrorMappingAndCancellation(t *testing.T) {
	for _, tc := range []struct {
		name        string
		status      int
		contentType string
		body        string
		wantCode    string
		wantNotFnd  bool
	}{
		{
			name:        "structured twirp permission_denied",
			status:      http.StatusForbidden,
			contentType: "application/json",
			body:        `{"code":"permission_denied","msg":"denied"}`,
			wantCode:    twirpCodePermissionDenied,
		},
		{
			name:        "non-json 404 maps to bad_route not not_found",
			status:      http.StatusNotFound,
			contentType: "text/plain",
			body:        "404 page not found",
			wantCode:    twirpCodeBadRoute,
			wantNotFnd:  false,
		},
		{
			name:        "proxy 503 maps to unavailable",
			status:      http.StatusServiceUnavailable,
			contentType: "text/html",
			body:        "<h1>Service Unavailable</h1>",
			wantCode:    twirpCodeUnavailable,
		},
		{
			name:        "proxy 401 maps to unauthenticated",
			status:      http.StatusUnauthorized,
			contentType: "text/plain",
			body:        "unauthorized",
			wantCode:    twirpCodeUnauthenticated,
		},
		{
			name:        "error_details gRPC unavailable overrides unknown",
			status:      http.StatusServiceUnavailable,
			contentType: "application/json",
			body:        `{"code":"unknown","msg":"down","meta":{"error_details":"` + base64.StdEncoding.EncodeToString(encodeGRPCStatusProto(14, "down")) + `"}}`,
			wantCode:    twirpCodeUnavailable,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
				w.Header().Set("Content-Type", tc.contentType)
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			}))
			defer server.Close()
			client := newLiveKitTwirpClient(server.URL, "k", "s")
			_, err := client.ListRooms(t.Context(), &liveKitListRoomsRequest{Names: []string{"r"}})
			if err == nil {
				t.Fatal("expected error")
			}
			var twirpErr *liveKitTwirpError
			if !errors.As(err, &twirpErr) {
				t.Fatalf("expected *liveKitTwirpError, got %T: %v", err, err)
			}
			if twirpErr.Code != tc.wantCode {
				t.Fatalf("code = %q, want %q", twirpErr.Code, tc.wantCode)
			}
			if isLiveKitNotFound(err) != tc.wantNotFnd {
				t.Fatalf("isLiveKitNotFound = %v, want %v", isLiveKitNotFound(err), tc.wantNotFnd)
			}
			if got := providerFailureCode(err); got != tc.wantCode {
				t.Fatalf("providerFailureCode = %q, want %q", got, tc.wantCode)
			}
		})
	}

	// Context cancellation stops an in-flight RPC promptly.
	block := make(chan struct{})
	server := httptest.NewServer(http.HandlerFunc(func(_ http.ResponseWriter, r *http.Request) {
		select {
		case <-r.Context().Done():
		case <-block:
		}
	}))
	defer func() {
		close(block)
		server.Close()
	}()
	client := newLiveKitTwirpClient(server.URL, "k", "s")
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if err := client.DeleteRoom(ctx, &liveKitDeleteRoomRequest{Room: "r"}); !errors.Is(err, context.Canceled) {
		t.Fatalf("canceled DeleteRoom err = %v, want context.Canceled", err)
	}
}

func TestLiveKitJWTAndWebhookVerification(t *testing.T) {
	const (
		apiKey    = "api-key-1"
		apiSecret = "super-secret-livekit-signing-key-32b"
	)
	now := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)

	canPub := true
	token, err := signLiveKitJWT(apiKey, apiSecret, now, 5*time.Minute, liveKitTokenClaims{
		Identity:   "user-1",
		Attributes: map[string]string{"role": "publisher"},
		Video: &liveKitVideoGrant{
			RoomJoin:          true,
			Room:              "room-a",
			CanPublish:        &canPub,
			CanPublishSources: []string{"microphone"},
		},
	})
	if err != nil {
		t.Fatalf("signLiveKitJWT: %v", err)
	}

	claims, err := verifyLiveKitJWT(token, apiKey, apiSecret, now.Add(4*time.Minute))
	if err != nil {
		t.Fatalf("verifyLiveKitJWT: %v", err)
	}
	if claims.Issuer != apiKey || claims.Subject != "user-1" || claims.Identity != "user-1" ||
		claims.Video == nil || !claims.Video.RoomJoin || claims.Video.Room != "room-a" ||
		!claims.Video.getCanPublish() || claims.Attributes["role"] != "publisher" {
		t.Fatalf("unexpected verified claims: %+v", claims)
	}

	// Reject wrong secret, wrong issuer, expired token, future nbf, and alg=none.
	if _, err := verifyLiveKitJWT(token, apiKey, "wrong-secret", now); err == nil {
		t.Fatal("accepted JWT signed with wrong secret")
	}
	if _, err := verifyLiveKitJWT(token, "other-key", apiSecret, now); err == nil {
		t.Fatal("accepted JWT with mismatched issuer")
	}
	if _, err := verifyLiveKitJWT(token, apiKey, apiSecret, now.Add(5*time.Minute+liveKitTokenLeeway+time.Second)); err == nil {
		t.Fatal("accepted expired JWT past leeway")
	}
	if _, err := verifyLiveKitJWT(token, apiKey, apiSecret, now.Add(-liveKitTokenLeeway-time.Second)); err == nil {
		t.Fatal("accepted not-yet-valid JWT before nbf leeway")
	}
	noneHeader := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"none","typ":"JWT"}`))
	parts := strings.Split(token, ".")
	if _, err := verifyLiveKitJWT(noneHeader+"."+parts[1]+"."+parts[2], apiKey, apiSecret, now); err == nil {
		t.Fatal("accepted alg=none JWT")
	}

	// Webhook verification checks both JWT signature and body SHA-256 checksum.
	body := []byte(`{"event":"room_finished","room":{"name":"room-a"}}`)
	sum := sha256.Sum256(body)
	webhookToken, err := signLiveKitJWT(apiKey, apiSecret, now, 5*time.Minute, liveKitTokenClaims{
		Sha256: base64.StdEncoding.EncodeToString(sum[:]),
	})
	if err != nil {
		t.Fatalf("sign webhook JWT: %v", err)
	}
	if _, err := verifyLiveKitWebhook(webhookToken, body, apiKey, apiSecret, now); err != nil {
		t.Fatalf("verifyLiveKitWebhook(raw): %v", err)
	}
	if _, err := verifyLiveKitWebhook("Bearer "+webhookToken, body, apiKey, apiSecret, now); err != nil {
		t.Fatalf("verifyLiveKitWebhook(bearer): %v", err)
	}
	if _, err := verifyLiveKitWebhook("", body, apiKey, apiSecret, now); err == nil {
		t.Fatal("accepted webhook with empty Authorization header")
	}
	if _, err := verifyLiveKitWebhook(webhookToken, []byte(`{"event":"tampered"}`), apiKey, apiSecret, now); !errors.Is(err, errLiveKitInvalidChecksum) {
		t.Fatalf("tampered webhook err = %v, want errLiveKitInvalidChecksum", err)
	}
	if _, err := verifyLiveKitWebhook(token, body, apiKey, apiSecret, now); !errors.Is(err, errLiveKitInvalidChecksum) {
		t.Fatalf("webhook without sha256 claim err = %v, want errLiveKitInvalidChecksum", err)
	}
}
