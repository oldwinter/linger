package mobilegateway

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/flynn/noise"
	"golang.org/x/crypto/curve25519"
)

// vectorsPath holds handshake and transport vectors that the Mobile App's
// TypeScript session must reproduce byte for byte. Regenerate it with
// LINGER_UPDATE_MOBILE_VECTORS=1 only when the protocol changes on purpose.
var vectorsPath = filepath.Join("..", "..", "..", "..", "contracts", "mobile-session", "vectors.json")

type sessionVectors struct {
	Protocol          string            `json:"protocol"`
	Prologue          string            `json:"prologue_hex"`
	ComputerStatic    string            `json:"computer_static_private_hex"`
	ComputerPublic    string            `json:"computer_static_public_hex"`
	ComputerEphemeral string            `json:"computer_ephemeral_private_hex"`
	PhoneStatic       string            `json:"phone_static_private_hex"`
	PhoneEphemeral    string            `json:"phone_ephemeral_private_hex"`
	HostID            string            `json:"host_id"`
	FirstMessage      string            `json:"first_message_hex"`
	SecondMessage     string            `json:"second_message_hex"`
	HelloPayload      string            `json:"hello_payload_hex"`
	ThirdMessage      string            `json:"third_message_hex"`
	WelcomePayload    string            `json:"welcome_payload_hex"`
	WelcomeMessage    string            `json:"welcome_message_hex"`
	PhoneToComputer   []transportVector `json:"phone_to_computer"`
	ComputerToPhone   []transportVector `json:"computer_to_phone"`
	RelayProof        relayProofVector  `json:"relay_proof"`
	ProtocolConstants protocolConstants `json:"protocol_constants"`
}

type protocolConstants struct {
	MaxMessageBytes      int               `json:"max_message_bytes"`
	MaxControlBytes      int               `json:"max_control_bytes"`
	MaxNoiseMessageBytes int               `json:"max_noise_message_bytes"`
	RelayProofLabel      string            `json:"relay_proof_label"`
	RelayCloseCodes      relayCloseCodes   `json:"relay_close_codes"`
	SessionCloseCodes    sessionCloseCodes `json:"session_close_codes"`
	FrameTypes           frameTypeCodes    `json:"frame_types"`
}

type relayCloseCodes struct {
	HostOffline int `json:"host_offline"`
	HostSilent  int `json:"host_silent"`
	TooLarge    int `json:"too_large"`
	RateLimited int `json:"rate_limited"`
}

type sessionCloseCodes struct {
	Normal   int `json:"normal"`
	Protocol int `json:"protocol"`
	Refused  int `json:"refused"`
	Idle     int `json:"idle"`
}

type frameTypeCodes struct {
	Request  byte `json:"request"`
	Data     byte `json:"data"`
	End      byte `json:"end"`
	Response byte `json:"response"`
	Reset    byte `json:"reset"`
	Socket   byte `json:"socket"`
	Text     byte `json:"text"`
	Control  byte `json:"control"`
	Window   byte `json:"window"`
}

type transportVector struct {
	Plaintext  string `json:"plaintext_hex"`
	Ciphertext string `json:"ciphertext_hex"`
}

type relayProofVector struct {
	RelayPrivate string `json:"relay_private_hex"`
	RelayPublic  string `json:"relay_public_hex"`
	Nonce        string `json:"nonce_hex"`
	Proof        string `json:"proof_hex"`
}

func fixed(fill byte) []byte { return bytes.Repeat([]byte{fill}, 32) }

func buildVectors(t *testing.T) sessionVectors {
	t.Helper()
	computer, err := NewStaticKey(fixed(0x11))
	if err != nil {
		t.Fatal(err)
	}
	phonePublic, _ := curve25519.X25519(fixed(0x33), curve25519.Basepoint)
	phone := noise.DHKey{Private: fixed(0x33), Public: phonePublic}
	initiator, err := noise.NewHandshakeState(noise.Config{
		CipherSuite: cipherSuite, Pattern: noise.HandshakeXK, Initiator: true,
		Prologue: prologue(computer.Public()), StaticKeypair: phone, PeerStatic: computer.Public(),
		Random: bytes.NewReader(fixed(0x44)),
	})
	if err != nil {
		t.Fatal(err)
	}
	responderState, err := noise.NewHandshakeState(noise.Config{
		CipherSuite: cipherSuite, Pattern: noise.HandshakeXK, Initiator: false,
		Prologue: prologue(computer.Public()), StaticKeypair: computer.pair,
		Random: bytes.NewReader(fixed(0x22)),
	})
	if err != nil {
		t.Fatal(err)
	}
	first, _, _, err := initiator.WriteMessage(nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := responderState.ReadMessage(nil, first); err != nil {
		t.Fatal(err)
	}
	second, _, _, err := responderState.WriteMessage(nil, nil)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, _, err := initiator.ReadMessage(nil, second); err != nil {
		t.Fatal(err)
	}
	hello := []byte(`{"type":"pair","invite":"aW52aXRl","name":"Pixel","platform":"android"}`)
	third, phoneSend, phoneRecv, err := initiator.WriteMessage(nil, hello)
	if err != nil || phoneSend == nil || phoneRecv == nil {
		t.Fatalf("initiator third message: %v", err)
	}
	if _, recv, send, err := responderState.ReadMessage(nil, third); err != nil || recv == nil || send == nil {
		t.Fatalf("responder third message: %v", err)
	}
	welcome := []byte(`{"type":"welcome","phone_id":"phone_1","name":"Studio Mac","lan":["ws://192.168.1.20:7787"]}`)
	welcomeMessage, err := phoneRecv.Encrypt(nil, nil, welcome)
	if err != nil {
		t.Fatal(err)
	}
	v := sessionVectors{
		Protocol:          "Noise_XK_25519_ChaChaPoly_SHA256",
		Prologue:          hex.EncodeToString(prologue(computer.Public())),
		ComputerStatic:    hex.EncodeToString(fixed(0x11)),
		ComputerPublic:    hex.EncodeToString(computer.Public()),
		ComputerEphemeral: hex.EncodeToString(fixed(0x22)),
		PhoneStatic:       hex.EncodeToString(fixed(0x33)),
		PhoneEphemeral:    hex.EncodeToString(fixed(0x44)),
		HostID:            computer.HostID(),
		FirstMessage:      hex.EncodeToString(first),
		SecondMessage:     hex.EncodeToString(second),
		HelloPayload:      hex.EncodeToString(hello),
		ThirdMessage:      hex.EncodeToString(third),
		WelcomePayload:    hex.EncodeToString(welcome),
		WelcomeMessage:    hex.EncodeToString(welcomeMessage),
	}
	// The phone's receive cipher shares the computer's send key; using a
	// copy on the phone side keeps the vectors' nonces aligned: the welcome
	// took nonce 0, so computer-to-phone frames below start at nonce 1.
	recv, send := phoneSend, phoneRecv
	for _, plain := range [][]byte{
		mustFrame(t, frameRequest, 1, []byte(`{"method":"GET","path":"/v0/me","headers":{}}`)),
		mustFrame(t, frameEnd, 1, nil),
	} {
		ct, err := recv.Encrypt(nil, nil, plain)
		if err != nil {
			t.Fatal(err)
		}
		v.PhoneToComputer = append(v.PhoneToComputer, transportVector{Plaintext: hex.EncodeToString(plain), Ciphertext: hex.EncodeToString(ct)})
	}
	for _, plain := range [][]byte{
		mustFrame(t, frameResponse, 1, []byte(`{"status":200,"headers":{}}`)),
		mustFrame(t, frameData, 1, []byte(`{"id":"account_1"}`)),
	} {
		ct, err := send.Encrypt(nil, nil, plain)
		if err != nil {
			t.Fatal(err)
		}
		v.ComputerToPhone = append(v.ComputerToPhone, transportVector{Plaintext: hex.EncodeToString(plain), Ciphertext: hex.EncodeToString(ct)})
	}
	relayPublic, _ := curve25519.X25519(fixed(0x55), curve25519.Basepoint)
	nonce := bytes.Repeat([]byte{0x66}, 24)
	proof, err := relayProof(fixed(0x11), relayPublic, nonce, computer.Public())
	if err != nil {
		t.Fatal(err)
	}
	v.RelayProof = relayProofVector{
		RelayPrivate: hex.EncodeToString(fixed(0x55)), RelayPublic: hex.EncodeToString(relayPublic),
		Nonce: hex.EncodeToString(nonce), Proof: hex.EncodeToString(proof),
	}
	v.ProtocolConstants = expectedProtocolConstants()
	return v
}

func expectedProtocolConstants() protocolConstants {
	return protocolConstants{
		MaxMessageBytes:      relayMaxMessage,
		MaxControlBytes:      relayMaxControlBytes,
		MaxNoiseMessageBytes: maxNoiseMessage,
		RelayProofLabel:      relayProofLabel,
		RelayCloseCodes: relayCloseCodes{
			HostOffline: 4404,
			HostSilent:  4408,
			TooLarge:    4413,
			RateLimited: 4429,
		},
		SessionCloseCodes: sessionCloseCodes{
			Normal:   closeNormal,
			Protocol: closeProtocol,
			Refused:  closeRefused,
			Idle:     closeIdle,
		},
		FrameTypes: frameTypeCodes{
			Request:  byte(frameRequest),
			Data:     byte(frameData),
			End:      byte(frameEnd),
			Response: byte(frameResponse),
			Reset:    byte(frameReset),
			Socket:   byte(frameSocket),
			Text:     byte(frameText),
			Control:  byte(frameControl),
			Window:   byte(frameWindow),
		},
	}
}

func checkGatewayProtocolConstants(got protocolConstants) error {
	want := expectedProtocolConstants()
	var mismatches []string
	checkInt := func(name string, actual, expected int) {
		if actual != expected {
			mismatches = append(mismatches, fmt.Sprintf("%s: vector=%d gateway=%d", name, actual, expected))
		}
	}
	checkInt("max_message_bytes", got.MaxMessageBytes, want.MaxMessageBytes)
	checkInt("max_control_bytes", got.MaxControlBytes, want.MaxControlBytes)
	checkInt("max_noise_message_bytes", got.MaxNoiseMessageBytes, want.MaxNoiseMessageBytes)
	if got.MaxMessageBytes <= got.MaxNoiseMessageBytes {
		mismatches = append(mismatches, fmt.Sprintf("max_message_bytes (%d) must exceed max_noise_message_bytes (%d)", got.MaxMessageBytes, got.MaxNoiseMessageBytes))
	}
	if got.RelayProofLabel != want.RelayProofLabel {
		mismatches = append(mismatches, fmt.Sprintf("relay_proof_label: vector=%q gateway=%q", got.RelayProofLabel, want.RelayProofLabel))
	}
	checkInt("relay_close_codes.host_offline", got.RelayCloseCodes.HostOffline, want.RelayCloseCodes.HostOffline)
	checkInt("relay_close_codes.host_silent", got.RelayCloseCodes.HostSilent, want.RelayCloseCodes.HostSilent)
	checkInt("relay_close_codes.too_large", got.RelayCloseCodes.TooLarge, want.RelayCloseCodes.TooLarge)
	checkInt("relay_close_codes.rate_limited", got.RelayCloseCodes.RateLimited, want.RelayCloseCodes.RateLimited)
	checkInt("session_close_codes.normal", got.SessionCloseCodes.Normal, want.SessionCloseCodes.Normal)
	checkInt("session_close_codes.protocol", got.SessionCloseCodes.Protocol, want.SessionCloseCodes.Protocol)
	checkInt("session_close_codes.refused", got.SessionCloseCodes.Refused, want.SessionCloseCodes.Refused)
	checkInt("session_close_codes.idle", got.SessionCloseCodes.Idle, want.SessionCloseCodes.Idle)
	checkInt("frame_types.request", int(got.FrameTypes.Request), int(want.FrameTypes.Request))
	checkInt("frame_types.data", int(got.FrameTypes.Data), int(want.FrameTypes.Data))
	checkInt("frame_types.end", int(got.FrameTypes.End), int(want.FrameTypes.End))
	checkInt("frame_types.response", int(got.FrameTypes.Response), int(want.FrameTypes.Response))
	checkInt("frame_types.reset", int(got.FrameTypes.Reset), int(want.FrameTypes.Reset))
	checkInt("frame_types.socket", int(got.FrameTypes.Socket), int(want.FrameTypes.Socket))
	checkInt("frame_types.text", int(got.FrameTypes.Text), int(want.FrameTypes.Text))
	checkInt("frame_types.control", int(got.FrameTypes.Control), int(want.FrameTypes.Control))
	checkInt("frame_types.window", int(got.FrameTypes.Window), int(want.FrameTypes.Window))
	if len(mismatches) > 0 {
		return fmt.Errorf("mobile protocol constants mismatch:\n%s", strings.Join(mismatches, "\n"))
	}
	return nil
}

func mustFrame(t *testing.T, kind frameType, stream uint32, payload []byte) []byte {
	t.Helper()
	encoded, err := encodeFrame(kind, stream, payload)
	if err != nil {
		t.Fatal(err)
	}
	return encoded
}

func normalizeJSONLineEndings(raw []byte) []byte {
	return bytes.ReplaceAll(raw, []byte("\r\n"), []byte("\n"))
}

func TestSessionVectorsAreCurrent(t *testing.T) {
	got := buildVectors(t)
	encoded, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	encoded = append(encoded, '\n')
	if os.Getenv("LINGER_UPDATE_MOBILE_VECTORS") == "1" {
		if err := os.WriteFile(vectorsPath, encoded, 0o644); err != nil {
			t.Fatal(err)
		}
		return
	}
	want, err := os.ReadFile(vectorsPath)
	if err != nil {
		t.Fatalf("read %s: %v (regenerate with LINGER_UPDATE_MOBILE_VECTORS=1)", vectorsPath, err)
	}
	// Normalize Windows CRLF checkouts without weakening byte-exact JSON vector comparison.
	if !bytes.Equal(normalizeJSONLineEndings(want), encoded) {
		t.Fatalf("%s is stale; the protocol changed. Regenerate it with LINGER_UPDATE_MOBILE_VECTORS=1 on purpose", vectorsPath)
	}
}

func TestNormalizeJSONLineEndingsPreservesVectorParity(t *testing.T) {
	got := buildVectors(t)
	encoded, err := json.MarshalIndent(got, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	encoded = append(encoded, '\n')
	crlf := bytes.ReplaceAll(encoded, []byte("\n"), []byte("\r\n"))
	if !bytes.Equal(normalizeJSONLineEndings(crlf), encoded) {
		t.Fatal("CRLF-encoded vectors did not normalize back to canonical LF bytes")
	}
	mutated := bytes.Replace(crlf, []byte(`"host_id": "`), []byte(`"host_id": "0`), 1)
	if bytes.Equal(normalizeJSONLineEndings(mutated), encoded) {
		t.Fatal("mutated CRLF vectors unexpectedly matched canonical bytes")
	}
}

func TestProtocolConstantsParity(t *testing.T) {
	raw, err := os.ReadFile(vectorsPath)
	if err != nil {
		t.Fatalf("read %s: %v", vectorsPath, err)
	}
	var vectors sessionVectors
	if err := json.Unmarshal(raw, &vectors); err != nil {
		t.Fatalf("parse %s: %v", vectorsPath, err)
	}
	if err := checkGatewayProtocolConstants(vectors.ProtocolConstants); err != nil {
		t.Fatal(err)
	}
}

func TestProtocolConstantsParityCatchesDrift(t *testing.T) {
	base := expectedProtocolConstants()
	mutations := map[string]func(*protocolConstants){
		"max_message_bytes": func(c *protocolConstants) { c.MaxMessageBytes = 65536 },
		"max_control_bytes": func(c *protocolConstants) { c.MaxControlBytes = 2048 },
		"session_close":     func(c *protocolConstants) { c.SessionCloseCodes.Refused = 4401 },
		"relay_close":       func(c *protocolConstants) { c.RelayCloseCodes.TooLarge = 1009 },
		"frame_type":        func(c *protocolConstants) { c.FrameTypes.Window = 10 },
	}
	for name, mutate := range mutations {
		drifted := base
		mutate(&drifted)
		if err := checkGatewayProtocolConstants(drifted); err == nil {
			t.Fatalf("%s drift was not reported", name)
		}
	}
}
