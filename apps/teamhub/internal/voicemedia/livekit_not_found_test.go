package voicemedia

import (
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"testing"
)

// encodeGRPCStatusProto encodes a minimal protobuf google.rpc.Status message
// with field 1 (code varint) and field 2 (message string) for testing Twirp
// error_details decoding without importing protobuf/grpc.
func encodeGRPCStatusProto(code uint64, msg string) []byte {
	var out []byte
	out = append(out, 0x08) // field 1, wire type 0 (varint)
	out = binary.AppendUvarint(out, code)
	if msg != "" {
		out = append(out, 0x12) // field 2, wire type 2 (bytes)
		out = binary.AppendUvarint(out, uint64(len(msg)))
		out = append(out, msg...)
	}
	return out
}

// liveKitErrorServer answers every Room Service call with a Twirp error in
// LiveKit's wire format.
func liveKitErrorServer(t *testing.T, httpStatus int, body map[string]any) *LiveKitProvider {
	t.Helper()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/twirp/livekit.RoomService/ListParticipants", "/twirp/livekit.RoomService/DeleteRoom":
		default:
			t.Errorf("unexpected LiveKit method %s", r.URL.Path)
		}
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(httpStatus)
		_ = json.NewEncoder(w).Encode(body)
	}))
	t.Cleanup(server.Close)
	provider, err := NewLiveKitProvider(LiveKitConfig{APIURL: server.URL, PublicURL: server.URL, APIKey: "test", APISecret: "test-secret"}, nil)
	if err != nil {
		t.Fatal(err)
	}
	return provider
}

func assertLiveKitNotFoundBehavior(t *testing.T, provider *LiveKitProvider) {
	t.Helper()
	session := providerSession{RoomName: "voice-room", ParticipantIdentity: "human", RequirePublisher: true}
	if status, err := provider.RuntimeInputStatus(t.Context(), session, 1); status.InputReadyGeneration != 0 || status.RuntimeFailureCode != "" || err != nil {
		t.Fatalf("RuntimeInputStatus = %+v, %v", status, err)
	}
	if err := provider.RevokePublisher(t.Context(), session); err != nil {
		t.Fatalf("RevokePublisher = %v", err)
	}
	if err := provider.EnsureSession(t.Context(), session); !errors.Is(err, errPublisherAbsent) {
		t.Fatalf("EnsureSession = %v", err)
	}
}

func TestLiveKitTwirpNotFoundReachesTwirpError(t *testing.T) {
	provider := liveKitErrorServer(t, http.StatusNotFound, map[string]any{
		"code": "not_found", "msg": "requested room does not exist",
	})
	_, err := provider.client.ListParticipants(t.Context(), &liveKitListParticipantsRequest{Room: "voice-room"})
	var twirpErr *liveKitTwirpError
	if !errors.As(err, &twirpErr) || twirpErr.Code != twirpCodeNotFound {
		t.Fatalf("raw LiveKit client error = %#v", err)
	}
	if !isLiveKitNotFound(err) {
		t.Fatalf("Twirp not_found was not recognized: %v", err)
	}
	assertLiveKitNotFoundBehavior(t, provider)
}

func TestLiveKitErrorDetailsNotFoundIsDecoded(t *testing.T) {
	encoded := encodeGRPCStatusProto(5, "room gone") // gRPC codes.NotFound = 5
	for _, tc := range []struct {
		name    string
		details string
	}{
		{name: "padded std base64", details: base64.StdEncoding.EncodeToString(encoded)},
		{name: "unpadded raw std base64", details: base64.RawStdEncoding.EncodeToString(encoded)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			provider := liveKitErrorServer(t, http.StatusNotFound, map[string]any{
				"code": "unknown", "msg": "room gone",
				"meta": map[string]string{"error_details": tc.details},
			})
			_, err := provider.client.ListParticipants(t.Context(), &liveKitListParticipantsRequest{Room: "voice-room"})
			var twirpErr *liveKitTwirpError
			if !errors.As(err, &twirpErr) || twirpErr.Code != twirpCodeNotFound {
				t.Fatalf("raw LiveKit client error = %#v", err)
			}
			if !isLiveKitNotFound(err) {
				t.Fatalf("gRPC NotFound error_details (%s) was not recognized: %v", tc.name, err)
			}
			assertLiveKitNotFoundBehavior(t, provider)
		})
	}
}

func TestLiveKitNotFoundIgnoresMessageText(t *testing.T) {
	provider := liveKitErrorServer(t, http.StatusInternalServerError, map[string]any{
		"code": "internal", "msg": "upstream not found",
	})
	_, err := provider.client.ListParticipants(t.Context(), &liveKitListParticipantsRequest{Room: "voice-room"})
	if err == nil || isLiveKitNotFound(err) {
		t.Fatalf("Internal error with not-found wording was treated as not found: %v", err)
	}
	if isLiveKitNotFound(errors.New("room not found")) {
		t.Fatal("plain error text was treated as not found")
	}
	session := providerSession{RoomName: "voice-room", ParticipantIdentity: "human", RequirePublisher: true}
	if err := provider.RevokePublisher(t.Context(), session); err == nil {
		t.Fatal("RevokePublisher hid an Internal error")
	}
}
