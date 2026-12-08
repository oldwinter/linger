package transport

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/protocol"
	wire "github.com/simplexai-labs/linger/contracts-go/runnergateway"
	"pgregory.net/rapid"
)

func propSynthesizeWireValue(t *rapid.T, typ reflect.Type, fieldName string) any {
	switch typ.Kind() {
	case reflect.Pointer:
		return propSynthesizeWireValue(t, typ.Elem(), fieldName)
	case reflect.String:
		return fieldName + "-" + rapid.StringMatching(`[a-z0-9]{4,12}`).Draw(t, fieldName+"_str")
	case reflect.Bool:
		return rapid.Bool().Draw(t, fieldName+"_bool")
	case reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64:
		return rapid.Uint64Range(1, 10000).Draw(t, fieldName+"_uint")
	case reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64:
		return rapid.Int64Range(1, 10000).Draw(t, fieldName+"_int")
	case reflect.Float32, reflect.Float64:
		return float64(rapid.IntRange(1, 1000).Draw(t, fieldName+"_flt"))
	case reflect.Slice:
		if typ.Elem().Kind() == reflect.Uint8 {
			// json.RawMessage
			if fieldName == "request" {
				return json.RawMessage(`{"kind":"run.start"}`)
			}
			return json.RawMessage(`{"ok":true}`)
		}
		return []any{}
	case reflect.Map:
		return map[string]any{}
	case reflect.Struct:
		return propSynthesizeStructMap(t, typ)
	default:
		return "v"
	}
}

func propSynthesizeStructMap(t *rapid.T, structType reflect.Type) map[string]any {
	out := make(map[string]any)
	for i := range structType.NumField() {
		f := structType.Field(i)
		if !f.IsExported() {
			continue
		}
		tag := f.Tag.Get("json")
		if tag == "" || tag == "-" {
			continue
		}
		name, _, _ := strings.Cut(tag, ",")
		if name == "" {
			continue
		}
		out[name] = propSynthesizeWireValue(t, f.Type, name)
	}
	return out
}

func propBuildValidEnvelopeForMessage(t *rapid.T, msg wire.Message) ([]byte, error) {
	ctor := agentShapes[msg.Name]
	if ctor == nil {
		return nil, fmt.Errorf("missing agentShapes constructor for %s", msg.Name)
	}
	shape := ctor()
	structType := reflect.TypeOf(shape).Elem()
	fieldTypes := make(map[string]reflect.Type, structType.NumField())
	for i := range structType.NumField() {
		f := structType.Field(i)
		tag := f.Tag.Get("json")
		name, _, _ := strings.Cut(tag, ",")
		if name != "" && name != "-" {
			fieldTypes[name] = f.Type
		}
	}

	envelope := make(map[string]any)
	for _, reqField := range shape.RequiredFields() {
		ft, ok := fieldTypes[reqField]
		if !ok {
			envelope[reqField] = "val"
			continue
		}
		envelope[reqField] = propSynthesizeWireValue(t, ft, reqField)
	}
	for k, v := range shape.FixedFields() {
		envelope[k] = v
	}
	// DebugInspect requires either detached_history or (registration_id + assignment_revision > 0).
	if msg.Name == "DebugInspect" {
		envelope["registration_id"] = "reg-" + rapid.StringMatching(`[a-z0-9]{4,8}`).Draw(t, "dbg_reg")
		envelope["assignment_revision"] = rapid.Uint64Range(1, 50).Draw(t, "dbg_rev")
	}
	return json.Marshal(envelope)
}

// Commit e45bb7160: transport-gateway-agent-shape-decoder-completeness.
func TestPropertyGatewayAgentShapeDecoderCompletenesse45bb7160(t *testing.T) {
	// Every generated AgentToDaemonMessages entry must be registered in agentShapes,
	// and agentShapes must not hold unregistered stray entries.
	wireNames := make(map[string]bool, len(wire.AgentToDaemonMessages))
	for _, msg := range wire.AgentToDaemonMessages {
		wireNames[msg.Name] = true
		if agentShapes[msg.Name] == nil {
			t.Fatalf("wire.AgentToDaemonMessages entry %q is missing from agentShapes", msg.Name)
		}
	}
	for name := range agentShapes {
		if !wireNames[name] {
			t.Fatalf("agentShapes contains unregistered entry %q", name)
		}
	}

	t.Run("all_agent_shapes_decode", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			msg := wire.AgentToDaemonMessages[rapid.IntRange(0, len(wire.AgentToDaemonMessages)-1).Draw(t, "msg_idx")]
			raw, err := propBuildValidEnvelopeForMessage(t, msg)
			if err != nil {
				t.Fatalf("build envelope for %s: %v", msg.Name, err)
			}
			cmd, err := decodeGatewayCommand(raw)
			if err != nil {
				t.Fatalf("decodeGatewayCommand(%s) failed: %v (raw=%s)", msg.Name, err, string(raw))
			}
			wantType := protocol.Route(msg)
			if cmd.Type != wantType {
				t.Fatalf("decodeGatewayCommand(%s).Type = %q, want %q", msg.Name, cmd.Type, wantType)
			}
		})
	})

	t.Run("capability_local_ai_control_roundtrip", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			frame := wire.CapabilityLocalAiControl{
				ProtocolVersion: protocol.Version,
				CommandID:       rapid.StringMatching(`[A-Za-z0-9_-]{1,32}`).Draw(t, "cmd_id"),
				RunnerID:        rapid.StringMatching(`[A-Za-z0-9_-]{1,32}`).Draw(t, "runner_id"),
				TenantID:        rapid.StringMatching(`[A-Za-z0-9_-]{1,32}`).Draw(t, "tenant_id"),
				OwnerActorID:    rapid.StringMatching(`[A-Za-z0-9_-]{1,32}`).Draw(t, "owner_id"),
				ConnectionEpoch: rapid.Uint64Range(1, 1_000_000).Draw(t, "epoch"),
				ExpiresAt:       time.Now().UTC().Add(time.Duration(rapid.IntRange(1, 600).Draw(t, "ttl")) * time.Second).Format(time.RFC3339),
				Type:            wire.TypeExecute,
				Kind:            wire.KindLocalAiControl,
				Action:          rapid.SampledFrom([]string{"status", "start", "stop", "restart", "probe", "configure"}).Draw(t, "action"),
			}
			if rapid.Bool().Draw(t, "with_payload") {
				payloadMap := map[string]any{
					"model": rapid.StringMatching(`[a-z0-9._-]{1,24}`).Draw(t, "model"),
					"force": rapid.Bool().Draw(t, "force"),
				}
				pBytes, err := json.Marshal(payloadMap)
				if err != nil {
					t.Fatal(err)
				}
				frame.Payload = pBytes
			}
			encoded, err := json.Marshal(frame)
			if err != nil {
				t.Fatal(err)
			}
			cmd, err := decodeGatewayCommand(encoded)
			if err != nil {
				t.Fatalf("decodeGatewayCommand(CapabilityLocalAiControl) failed: %v", err)
			}
			if cmd.Type != protocol.CommandCapabilityLocalAiControl {
				t.Fatalf("cmd.Type = %q, want %q", cmd.Type, protocol.CommandCapabilityLocalAiControl)
			}
			if cmd.CommandID != frame.CommandID || cmd.RunnerID != frame.RunnerID ||
				cmd.TenantID != frame.TenantID || cmd.ConnectionEpoch != frame.ConnectionEpoch {
				t.Fatalf("decoded identity mismatch: got %+v, want %+v", cmd, frame)
			}
			var redecoded wire.CapabilityLocalAiControl
			if err := json.Unmarshal(cmd.Payload, &redecoded); err != nil {
				t.Fatalf("cmd.Payload unmarshal failed: %v", err)
			}
			if redecoded.Action != frame.Action || redecoded.OwnerActorID != frame.OwnerActorID {
				t.Fatalf("redecoded payload mismatch: got %+v, want %+v", redecoded, frame)
			}
		})
	})

	t.Run("malformed_and_unregistered_rejected", func(t *testing.T) {
		knownTypes := make(map[string]bool)
		for _, m := range wire.AgentToDaemonMessages {
			knownTypes[m.Type] = true
		}
		rapid.Check(t, func(t *rapid.T) {
			var raw []byte
			switch rapid.IntRange(0, 3).Draw(t, "bad_case") {
			case 0:
				// Unregistered type name.
				badType := "unknown." + rapid.StringMatching(`[a-z0-9_]{1,20}`).Draw(t, "bad_type")
				for knownTypes[badType] {
					badType += "_x"
				}
				raw, _ = json.Marshal(map[string]any{
					"type":             badType,
					"protocol_version": protocol.Version,
				})
			case 1:
				// Valid execute type with unregistered kind.
				badKind := "unregistered_" + rapid.StringMatching(`[a-z0-9_]{1,20}`).Draw(t, "bad_kind")
				raw, _ = json.Marshal(map[string]any{
					"type":             wire.TypeExecute,
					"kind":             badKind,
					"protocol_version": protocol.Version,
				})
			case 2:
				// CapabilityLocalAiControl missing one required field.
				req := (wire.CapabilityLocalAiControl{}).RequiredFields()
				drop := req[rapid.IntRange(0, len(req)-1).Draw(t, "drop_field")]
				obj := map[string]any{
					"protocol_version": protocol.Version,
					"command_id":       "cmd-1",
					"runner_id":        "runner-1",
					"tenant_id":        "tenant-1",
					"owner_actor_id":   "actor-1",
					"connection_epoch": uint64(1),
					"expires_at":       "2026-12-07T00:00:00Z",
					"type":             wire.TypeExecute,
					"kind":             wire.KindLocalAiControl,
					"action":           "status",
				}
				delete(obj, drop)
				raw, _ = json.Marshal(obj)
			default:
				// Malformed JSON or non-object JSON.
				raw = []byte(rapid.SampledFrom([]string{"", "{", "[]", "null", "123", `"str"`, `{"type":123}`}).Draw(t, "malformed"))
			}
			if _, err := decodeGatewayCommand(raw); err == nil {
				t.Fatalf("decodeGatewayCommand(%s) succeeded, want error", string(raw))
			}
		})
	})
}

// Commit 184b6511c: transport-gateway-daemon-identity-in-use-classification.
func TestPropertyDaemonIdentityInUseClassification184b6511c(t *testing.T) {
	t.Run("receive_close_code_conversion", func(t *testing.T) {
		var mu sync.Mutex
		nextCode := websocket.ClosePolicyViolation
		nextText := ""

		upgrader := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }}
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			mu.Lock()
			code := nextCode
			text := nextText
			mu.Unlock()
			conn, err := upgrader.Upgrade(w, r, nil)
			if err != nil {
				return
			}
			defer conn.Close()
			_ = conn.WriteControl(
				websocket.CloseMessage,
				websocket.FormatCloseMessage(code, text),
				time.Now().Add(2*time.Second),
			)
		}))
		defer server.Close()

		wsURL := "ws" + strings.TrimPrefix(server.URL, "http")
		validCloseCodes := []int{
			websocket.ClosePolicyViolation,
			websocket.CloseNormalClosure,
			websocket.CloseGoingAway,
			websocket.CloseProtocolError,
			websocket.CloseInternalServerErr,
			websocket.CloseServiceRestart,
			websocket.CloseTryAgainLater,
		}

		rapid.Check(t, func(t *rapid.T) {
			// Bias toward ClosePolicyViolation while also exercising other close codes.
			var code int
			if rapid.Bool().Draw(t, "use_policy_violation") {
				code = websocket.ClosePolicyViolation
			} else {
				code = rapid.SampledFrom(validCloseCodes).Draw(t, "code")
			}

			suffix := rapid.StringMatching(`[A-Za-z0-9 _.:/-]{0,60}`).Draw(t, "suffix")
			var text string
			switch rapid.IntRange(0, 3).Draw(t, "prefix_kind") {
			case 0:
				text = "daemon_identity_in_use:" + suffix
			case 1:
				text = "upgrade_required:" + suffix
			case 2:
				text = rapid.SampledFrom([]string{
					credentialScopeViolationReason,
					credentialVerificationUnavailableReason,
					"daemon_identity_in_use",
					"upgrade_required",
					"",
				}).Draw(t, "special_text")
			default:
				text = suffix
			}

			mu.Lock()
			nextCode = code
			nextText = text
			mu.Unlock()

			stream, err := (GatewayControlPlane{
				URL:          wsURL,
				BearerToken:  "test-token",
				PingInterval: time.Hour,
				ReadTimeout:  5 * time.Second,
			}).Connect(context.Background(), Hello{})
			if err != nil {
				t.Fatalf("Connect failed: %v", err)
			}
			defer stream.Close()

			_, err = stream.Receive(context.Background())
			if err == nil {
				t.Fatalf("Receive returned nil error for close (%d, %q)", code, text)
			}

			var conflictErr *DaemonIdentityInUseError
			var upgradeErr *UpgradeRequiredError
			gotConflict := errors.As(err, &conflictErr)
			gotUpgrade := errors.As(err, &upgradeErr)

			wantConflict := code == websocket.ClosePolicyViolation && strings.HasPrefix(text, "daemon_identity_in_use:")
			wantUpgrade := code == websocket.ClosePolicyViolation && strings.HasPrefix(text, "upgrade_required:")

			if gotConflict != wantConflict {
				t.Fatalf("close(%d, %q): got DaemonIdentityInUseError=%v, want %v (err=%v)", code, text, gotConflict, wantConflict, err)
			}
			if gotConflict && conflictErr.Reason != text {
				t.Fatalf("DaemonIdentityInUseError.Reason = %q, want %q", conflictErr.Reason, text)
			}
			if gotUpgrade != wantUpgrade {
				t.Fatalf("close(%d, %q): got UpgradeRequiredError=%v, want %v (err=%v)", code, text, gotUpgrade, wantUpgrade, err)
			}
			if gotUpgrade && upgradeErr.Reason != text {
				t.Fatalf("UpgradeRequiredError.Reason = %q, want %q", upgradeErr.Reason, text)
			}
			if wantConflict && ClassifyConnectionFailure(err) != FailureUnavailable {
				t.Fatalf("ClassifyConnectionFailure(DaemonIdentityInUseError) = %v, want FailureUnavailable", ClassifyConnectionFailure(err))
			}
			if wantUpgrade && ClassifyConnectionFailure(err) != FailureIncompatible {
				t.Fatalf("ClassifyConnectionFailure(UpgradeRequiredError) = %v, want FailureIncompatible", ClassifyConnectionFailure(err))
			}
		})
	})

	t.Run("classify_wrapped_error_chains", func(t *testing.T) {
		wrapError := func(t *rapid.T, base error) error {
			depth := rapid.IntRange(0, 4).Draw(t, "wrap_depth")
			cur := base
			for i := range depth {
				if rapid.Bool().Draw(t, fmt.Sprintf("join_%d", i)) {
					cur = errors.Join(errors.New("context note"), cur)
				} else {
					cur = fmt.Errorf("layer %d: %w", i, cur)
				}
			}
			return cur
		}

		rapid.Check(t, func(t *rapid.T) {
			reason := rapid.String().Draw(t, "reason")
			var root error
			var want ConnectionFailure

			switch rapid.IntRange(0, 8).Draw(t, "err_kind") {
			case 0:
				root = &DaemonIdentityInUseError{Reason: reason}
				want = FailureUnavailable
			case 1:
				root = &UpgradeRequiredError{Reason: reason}
				want = FailureIncompatible
			case 2:
				root = &websocket.CloseError{Code: websocket.CloseProtocolError, Text: reason}
				want = FailureIncompatible
			case 3:
				text := rapid.SampledFrom([]string{credentialScopeViolationReason, "revoked", reason}).Draw(t, "policy_text")
				root = &websocket.CloseError{Code: websocket.ClosePolicyViolation, Text: text}
				if text == credentialScopeViolationReason {
					want = FailureOther
				} else {
					want = FailureUnavailable
				}
			case 4:
				text := rapid.SampledFrom([]string{credentialVerificationUnavailableReason, "boom", reason}).Draw(t, "internal_text")
				root = &websocket.CloseError{Code: websocket.CloseInternalServerErr, Text: text}
				if text == credentialVerificationUnavailableReason {
					want = FailureUnavailable
				} else {
					want = FailureOther
				}
			case 5:
				code := rapid.SampledFrom([]int{
					websocket.CloseGoingAway,
					websocket.CloseAbnormalClosure,
					websocket.CloseServiceRestart,
					websocket.CloseTryAgainLater,
				}).Draw(t, "transient_code")
				root = &websocket.CloseError{Code: code, Text: reason}
				want = FailureUnavailable
			case 6:
				root = &GatewayUnreachableError{Err: errors.New(reason)}
				want = FailureUnavailable
			case 7:
				root = rapid.SampledFrom([]error{io.EOF, io.ErrUnexpectedEOF}).Draw(t, "eof_err")
				want = FailureUnavailable
			default:
				if rapid.Bool().Draw(t, "auth_err") {
					root = &AuthenticationError{StatusCode: rapid.SampledFrom([]int{http.StatusUnauthorized, http.StatusForbidden}).Draw(t, "auth_code")}
				} else {
					root = errors.New("generic failure: " + reason)
				}
				want = FailureOther
			}

			wrapped := wrapError(t, root)
			got := ClassifyConnectionFailure(wrapped)
			if got != want {
				t.Fatalf("ClassifyConnectionFailure(%v) = %v, want %v", wrapped, got, want)
			}
		})
	})
}
