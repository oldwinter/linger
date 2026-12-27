package relaytransport

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

type contractVectors struct {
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

func mustHex(t *testing.T, raw string) []byte {
	t.Helper()
	b, err := hex.DecodeString(raw)
	if err != nil {
		t.Fatalf("decode hex %q: %v", raw, err)
	}
	return b
}

func TestContractSessionVectorsMatchByteForByte(t *testing.T) {
	t.Parallel()
	path := filepath.Join("..", "..", "..", "contracts", "mobile-session", "vectors.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read vectors %s: %v", path, err)
	}
	var v contractVectors
	if err := json.Unmarshal(raw, &v); err != nil {
		t.Fatalf("parse vectors: %v", err)
	}

	computerPriv := mustHex(t, v.ComputerStatic)
	computerKey, err := KeyPairFromPrivate(computerPriv)
	if err != nil {
		t.Fatalf("derive computer key: %v", err)
	}
	wantComputerPub := mustHex(t, v.ComputerPublic)
	if !bytes.Equal(computerKey.Public, wantComputerPub) {
		t.Fatalf("computer public key mismatch: got %x want %x", computerKey.Public, wantComputerPub)
	}
	if gotID := HostIDOf(computerKey.Public); gotID != v.HostID {
		t.Fatalf("host_id mismatch: got %q want %q", gotID, v.HostID)
	}
	if gotPrologue := Prologue(computerKey.Public); !bytes.Equal(gotPrologue, mustHex(t, v.Prologue)) {
		t.Fatalf("prologue mismatch: got %x want %s", gotPrologue, v.Prologue)
	}

	phoneKey, err := KeyPairFromPrivate(mustHex(t, v.PhoneStatic))
	if err != nil {
		t.Fatalf("derive phone key: %v", err)
	}
	initiator, err := NewInitiator(phoneKey, computerKey.Public, bytes.NewReader(mustHex(t, v.PhoneEphemeral)))
	if err != nil {
		t.Fatalf("NewInitiator: %v", err)
	}

	first, err := initiator.WriteFirst()
	if err != nil {
		t.Fatalf("WriteFirst: %v", err)
	}
	if !bytes.Equal(first, mustHex(t, v.FirstMessage)) {
		t.Fatalf("first message mismatch:\ngot  %x\nwant %s", first, v.FirstMessage)
	}

	if err := initiator.ReadSecond(mustHex(t, v.SecondMessage)); err != nil {
		t.Fatalf("ReadSecond: %v", err)
	}

	third, sendCipher, recvCipher, err := initiator.WriteThird(mustHex(t, v.HelloPayload))
	if err != nil {
		t.Fatalf("WriteThird: %v", err)
	}
	if !bytes.Equal(third, mustHex(t, v.ThirdMessage)) {
		t.Fatalf("third message mismatch:\ngot  %x\nwant %s", third, v.ThirdMessage)
	}

	welcomePlain, err := recvCipher.Decrypt(nil, nil, mustHex(t, v.WelcomeMessage))
	if err != nil {
		t.Fatalf("decrypt welcome: %v", err)
	}
	if !bytes.Equal(welcomePlain, mustHex(t, v.WelcomePayload)) {
		t.Fatalf("welcome payload mismatch: got %q want %q", welcomePlain, mustHex(t, v.WelcomePayload))
	}

	for idx, tv := range v.PhoneToComputer {
		plain := mustHex(t, tv.Plaintext)
		ct, err := sendCipher.Encrypt(nil, nil, plain)
		if err != nil {
			t.Fatalf("phone_to_computer[%d] encrypt: %v", idx, err)
		}
		if !bytes.Equal(ct, mustHex(t, tv.Ciphertext)) {
			t.Fatalf("phone_to_computer[%d] ciphertext mismatch:\ngot  %x\nwant %s", idx, ct, tv.Ciphertext)
		}
		// Verify our frame decoder parses the vector plaintext cleanly.
		f, err := DecodeFrame(plain)
		if err != nil {
			t.Fatalf("phone_to_computer[%d] decode frame: %v", idx, err)
		}
		reencoded, err := EncodeFrame(f.Kind, f.Stream, f.Payload)
		if err != nil || !bytes.Equal(reencoded, plain) {
			t.Fatalf("phone_to_computer[%d] frame roundtrip mismatch", idx)
		}
	}

	for idx, tv := range v.ComputerToPhone {
		ct := mustHex(t, tv.Ciphertext)
		plain, err := recvCipher.Decrypt(nil, nil, ct)
		if err != nil {
			t.Fatalf("computer_to_phone[%d] decrypt: %v", idx, err)
		}
		if !bytes.Equal(plain, mustHex(t, tv.Plaintext)) {
			t.Fatalf("computer_to_phone[%d] plaintext mismatch:\ngot  %x\nwant %s", idx, plain, tv.Plaintext)
		}
		f, err := DecodeFrame(plain)
		if err != nil {
			t.Fatalf("computer_to_phone[%d] decode frame: %v", idx, err)
		}
		reencoded, err := EncodeFrame(f.Kind, f.Stream, f.Payload)
		if err != nil || !bytes.Equal(reencoded, plain) {
			t.Fatalf("computer_to_phone[%d] frame roundtrip mismatch", idx)
		}
	}

	proof, err := RelayHostProof(
		computerPriv,
		mustHex(t, v.RelayProof.RelayPublic),
		mustHex(t, v.RelayProof.Nonce),
		computerKey.Public,
	)
	if err != nil {
		t.Fatalf("RelayHostProof: %v", err)
	}
	if !bytes.Equal(proof, mustHex(t, v.RelayProof.Proof)) {
		t.Fatalf("relay proof mismatch:\ngot  %x\nwant %s", proof, v.RelayProof.Proof)
	}
}
