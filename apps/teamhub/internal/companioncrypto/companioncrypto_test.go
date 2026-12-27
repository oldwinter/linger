package companioncrypto

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"strings"
	"testing"
	"time"
)

func TestBIP39WordlistMatchesCanonicalSHA256(t *testing.T) {
	t.Parallel()
	const canonicalSHA256 = "2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda"
	joined := strings.Join(EnglishWordlist[:], "\n") + "\n"
	sum := sha256.Sum256([]byte(joined))
	if got := hex.EncodeToString(sum[:]); got != canonicalSHA256 {
		t.Fatalf("BIP-39 English wordlist sha256 = %s, want %s", got, canonicalSHA256)
	}
}

func TestBIP39Official24WordVectors(t *testing.T) {
	t.Parallel()
	// Official BIP-39 256-bit test vectors from bitcoin/bips & trezor/python-mnemonic.
	vectors := []struct {
		entropyHex string
		mnemonic   string
	}{
		{
			entropyHex: "0000000000000000000000000000000000000000000000000000000000000000",
			mnemonic:   "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art",
		},
		{
			entropyHex: "7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f7f",
			mnemonic:   "legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth useful legal winner thank year wave sausage worth title",
		},
		{
			entropyHex: "8080808080808080808080808080808080808080808080808080808080808080",
			mnemonic:   "letter advice cage absurd amount doctor acoustic avoid letter advice cage absurd amount doctor acoustic avoid letter advice cage absurd amount doctor acoustic bless",
		},
		{
			entropyHex: "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff",
			mnemonic:   "zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo zoo vote",
		},
		{
			entropyHex: "f585c11aec520db57dd353c69554b21a89b20fb0650966fa0a9d6f74fd989d8f",
			mnemonic:   "void come effort suffer camp survey warrior heavy shoot primary clutch crush open amazing screen patrol group space point ten exist slush involve unfold",
		},
	}

	for _, vec := range vectors {
		entropy, err := hex.DecodeString(vec.entropyHex)
		if err != nil {
			t.Fatal(err)
		}
		gotMnemonic, err := EntropyToMnemonic24(entropy)
		if err != nil {
			t.Fatalf("EntropyToMnemonic24(%s): %v", vec.entropyHex, err)
		}
		if gotMnemonic != vec.mnemonic {
			t.Fatalf("EntropyToMnemonic24 mismatch:\ngot:  %s\nwant: %s", gotMnemonic, vec.mnemonic)
		}
		roundTrip, err := MnemonicToEntropy24("  " + strings.ToUpper(vec.mnemonic) + "  ")
		if err != nil {
			t.Fatalf("MnemonicToEntropy24: %v", err)
		}
		if !bytes.Equal(roundTrip, entropy) {
			t.Fatalf("entropy round-trip mismatch: got %x want %x", roundTrip, entropy)
		}
	}
}

func TestBIP39GenerateAndValidationRejectsTampering(t *testing.T) {
	t.Parallel()
	phrase, err := GenerateMnemonic24()
	if err != nil {
		t.Fatalf("GenerateMnemonic24: %v", err)
	}
	words := strings.Split(phrase, " ")
	if len(words) != 24 {
		t.Fatalf("word count = %d, want 24", len(words))
	}
	if err := ValidateMnemonic24(phrase); err != nil {
		t.Fatalf("ValidateMnemonic24 valid phrase failed: %v", err)
	}

	// Wrong word count.
	if err := ValidateMnemonic24(strings.Join(words[:12], " ")); !errors.Is(err, ErrInvalidMnemonicWordCount) {
		t.Fatalf("12-word phrase err = %v, want ErrInvalidMnemonicWordCount", err)
	}
	// Unknown word.
	badWords := append([]string(nil), words...)
	badWords[5] = "notabip39word"
	if err := ValidateMnemonic24(strings.Join(badWords, " ")); !errors.Is(err, ErrUnknownMnemonicWord) {
		t.Fatalf("unknown word err = %v, want ErrUnknownMnemonicWord", err)
	}
	// Bad checksum (flip LSB of word 23 so the 256-bit entropy is unchanged while the 8-bit checksum always differs).
	badChecksum := append([]string(nil), words...)
	badChecksum[23] = EnglishWordlist[englishWordIndex()[words[23]]^1]
	if err := ValidateMnemonic24(strings.Join(badChecksum, " ")); !errors.Is(err, ErrInvalidMnemonicChecksum) {
		t.Fatalf("bad checksum err = %v, want ErrInvalidMnemonicChecksum", err)
	}
}

func TestTwoLayerKeyEnvelopeAndSubkeySeparation(t *testing.T) {
	t.Parallel()
	mnemonic := "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon art"
	salt := bytes.Repeat([]byte{0x42}, SaltBytes)

	wk1, err := DeriveWrappingKey(mnemonic, salt)
	if err != nil {
		t.Fatalf("DeriveWrappingKey: %v", err)
	}
	wk2, err := DeriveWrappingKey(strings.ToUpper(mnemonic), salt)
	if err != nil {
		t.Fatalf("DeriveWrappingKey normalized: %v", err)
	}
	if !bytes.Equal(wk1, wk2) {
		t.Fatal("Argon2id wrapping key is not deterministic across case normalization")
	}

	masterKey, err := NewMasterKey()
	if err != nil {
		t.Fatal(err)
	}
	aad := []byte("lingerx-companion/v1/vault-header:vault_123")
	wrapped, err := WrapMasterKey(masterKey, wk1, aad)
	if err != nil {
		t.Fatalf("WrapMasterKey: %v", err)
	}
	unwrapped, err := UnwrapMasterKey(wrapped, wk1, aad)
	if err != nil {
		t.Fatalf("UnwrapMasterKey: %v", err)
	}
	if !bytes.Equal(masterKey, unwrapped) {
		t.Fatal("unwrapped master key does not match original")
	}

	// Wrong AAD must fail decryption.
	if _, err := UnwrapMasterKey(wrapped, wk1, []byte("lingerx-companion/v1/vault-header:vault_999")); !errors.Is(err, ErrDecryptFailed) {
		t.Fatalf("wrong AAD err = %v, want ErrDecryptFailed", err)
	}
	// Empty AAD must fail.
	if _, err := WrapMasterKey(masterKey, wk1, nil); !errors.Is(err, ErrEmptyAAD) {
		t.Fatalf("empty AAD wrap err = %v, want ErrEmptyAAD", err)
	}
	// Tampered ciphertext must fail.
	tampered := append([]byte(nil), wrapped...)
	tampered[len(tampered)-1] ^= 0xff
	if _, err := UnwrapMasterKey(tampered, wk1, aad); !errors.Is(err, ErrDecryptFailed) {
		t.Fatalf("tampered unwrap err = %v, want ErrDecryptFailed", err)
	}

	// Derive 5 domain-separated subkeys and verify all are distinct.
	ks, err := DeriveKeySet(masterKey)
	if err != nil {
		t.Fatalf("DeriveKeySet: %v", err)
	}
	subkeys := [][MasterKeyBytes]byte{ks.BlobEnc, ks.ChunkMAC, ks.MetaEnc, ks.SyncVerify, ks.RelayBackup}
	for i := 0; i < len(subkeys); i++ {
		if bytes.Equal(subkeys[i][:], make([]byte, MasterKeyBytes)) {
			t.Fatalf("subkey %d is all zero", i)
		}
		for j := i + 1; j < len(subkeys); j++ {
			if subkeys[i] == subkeys[j] {
				t.Fatalf("subkey %d collides with subkey %d", i, j)
			}
		}
	}

	// XChaCha20-Poly1305 random 192-bit nonce produces distinct ciphertexts for identical plaintext.
	plain := []byte("sensitive agent memory chunk")
	blobAAD := []byte("blob:vault_123:abc")
	c1, err := SealXChaCha(ks.BlobEnc, plain, blobAAD)
	if err != nil {
		t.Fatal(err)
	}
	c2, err := SealXChaCha(ks.BlobEnc, plain, blobAAD)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Equal(c1, c2) {
		t.Fatal("SealXChaCha produced identical ciphertexts; nonce must be random 192-bit")
	}
	p1, err := OpenXChaCha(ks.BlobEnc, c1, blobAAD)
	if err != nil || !bytes.Equal(p1, plain) {
		t.Fatalf("OpenXChaCha failed: %v", err)
	}

	// Convergent ChunkID and VerifyTag.
	idA := ChunkID(ks.ChunkMAC, plain)
	idB := ChunkID(ks.ChunkMAC, plain)
	if len(idA) != 64 || idA != idB {
		t.Fatalf("ChunkID not deterministic 64-hex: %q vs %q", idA, idB)
	}
	if idA == ChunkID(ks.MetaEnc, plain) {
		t.Fatal("ChunkID did not bind to key")
	}
	tag1 := VerifyTag(ks.SyncVerify, "vault_123")
	tag2 := VerifyTag(ks.SyncVerify, "vault_456")
	if len(tag1) != 64 || tag1 == tag2 {
		t.Fatalf("VerifyTag failed domain binding: %q vs %q", tag1, tag2)
	}

	ks.Zeroize()
	if !bytes.Equal(ks.BlobEnc[:], make([]byte, MasterKeyBytes)) {
		t.Fatal("Zeroize did not clear key material")
	}
}

func TestOfflineEd25519EntitlementFiveStatesAndKeyRotation(t *testing.T) {
	t.Parallel()
	pubV1, privV1, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	pubV2, privV2, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}
	pubSelf, privSelf, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}

	verifier := NewEntitlementVerifier()
	if err := verifier.AddPublicKey("test-k1", pubV1); err != nil {
		t.Fatal(err)
	}
	if err := verifier.AddPublicKey("test-k2", pubV2); err != nil {
		t.Fatal(err)
	}
	if err := verifier.AddEncodedPublicKey("self-k1:" + base64.RawURLEncoding.EncodeToString(pubSelf)); err != nil {
		t.Fatal(err)
	}

	baseTime := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)

	// 1. Free state (no token, not self-hosted).
	freeEval, err := verifier.Evaluate("", false, baseTime)
	if err != nil || freeEval.State != EntitlementStateFree || !freeEval.LocalFeaturesFree || freeEval.HasFeature(FeatureE2EESync) {
		t.Fatalf("free eval = %+v, err = %v", freeEval, err)
	}

	// 2. Self-hosted state without token.
	selfNoTokenEval, err := verifier.Evaluate("", true, baseTime)
	if err != nil || selfNoTokenEval.State != EntitlementStateSelfHosted || !selfNoTokenEval.HasFeature(FeatureE2EESync) || !selfNoTokenEval.HasFeature(FeatureCustomDomain) {
		t.Fatalf("self-hosted no-token eval = %+v, err = %v", selfNoTokenEval, err)
	}

	// 3. Self-hosted signed token with custom public key.
	selfToken, err := SignEntitlement(EntitlementClaims{
		Version:  1,
		KeyID:    "self-k1",
		Issuer:   "self-hosted-companion",
		Subject:  "acct_1",
		Plan:     PlanSelfHosted,
		Features: []string{FeatureE2EESync, FeatureZeroConfigRelay, FeaturePublicGardenHost, FeatureCustomDomain},
		Quotas:   EntitlementQuotas{SyncStorageBytes: 100 << 30, MaxDevices: 20, MaxGardens: 10, SnapshotRetentionDays: 365},
		IssuedAt: baseTime.Add(-time.Hour).Unix(),
		TokenID:  "jti_self_1",
	}, privSelf)
	if err != nil {
		t.Fatalf("SignEntitlement self: %v", err)
	}
	selfEval, err := verifier.Evaluate(selfToken, false, baseTime)
	if err != nil || selfEval.State != EntitlementStateSelfHosted || !selfEval.HasFeature(FeaturePublicGardenHost) {
		t.Fatalf("self token eval = %+v, err = %v", selfEval, err)
	}

	// 4. Active -> Grace Period -> Expired transitions with multi-kid key rotation.
	proClaims := EntitlementClaims{
		Version:    1,
		KeyID:      "test-k2",
		Issuer:     "lingerx-companion-cloud",
		Subject:    "acct_pro",
		Plan:       PlanCompanionPro,
		Features:   []string{FeatureE2EESync, FeatureZeroConfigRelay, FeaturePublicGardenHost, FeatureCustomDomain},
		Quotas:     EntitlementQuotas{SyncStorageBytes: 10 << 30, MaxDevices: 10, MaxGardens: 5, SnapshotRetentionDays: 90},
		IssuedAt:   baseTime.Add(-24 * time.Hour).Unix(),
		ExpiresAt:  baseTime.Add(24 * time.Hour).Unix(),
		GraceUntil: baseTime.Add(72 * time.Hour).Unix(),
		TokenID:    "jti_pro_1",
	}
	proToken, err := SignEntitlement(proClaims, privV2)
	if err != nil {
		t.Fatalf("SignEntitlement pro: %v", err)
	}
	if !strings.HasPrefix(proToken, "LGRENT1.") {
		t.Fatalf("token missing LGRENT1 prefix: %s", proToken)
	}

	activeEval, err := verifier.Evaluate(proToken, false, baseTime)
	if err != nil || activeEval.State != EntitlementStateActive || !activeEval.HasFeature(FeatureE2EESync) {
		t.Fatalf("active eval = %+v, err = %v", activeEval, err)
	}
	graceEval, err := verifier.Evaluate(proToken, false, baseTime.Add(36*time.Hour))
	if err != nil || graceEval.State != EntitlementStateGracePeriod || !graceEval.HasFeature(FeatureE2EESync) {
		t.Fatalf("grace eval = %+v, err = %v", graceEval, err)
	}
	expiredEval, err := verifier.Evaluate(proToken, false, baseTime.Add(96*time.Hour))
	if err != nil || expiredEval.State != EntitlementStateExpired || expiredEval.HasFeature(FeatureE2EESync) || !expiredEval.LocalFeaturesFree {
		t.Fatalf("expired eval = %+v, err = %v", expiredEval, err)
	}

	// Verify key-v1 rotation works simultaneously.
	syncClaims := proClaims
	syncClaims.KeyID = "test-k1"
	syncClaims.Plan = PlanCompanionSync
	syncToken, err := SignEntitlement(syncClaims, privV1)
	if err != nil {
		t.Fatal(err)
	}
	syncEval, err := verifier.Evaluate(syncToken, false, baseTime)
	if err != nil || syncEval.State != EntitlementStateActive || syncEval.Plan != PlanCompanionSync {
		t.Fatalf("rotated k1 eval = %+v, err = %v", syncEval, err)
	}

	// Tampered payload must fail signature verification.
	parts := strings.Split(proToken, ".")
	tamperedPayload := base64.RawURLEncoding.EncodeToString([]byte(`{"v":1,"kid":"test-k2","sub":"evil","plan":"companion_pro"}`))
	if _, err := verifier.Evaluate(parts[0]+"."+tamperedPayload+"."+parts[2], false, baseTime); !errors.Is(err, ErrInvalidEntitlementSignature) {
		t.Fatalf("tampered payload err = %v, want ErrInvalidEntitlementSignature", err)
	}

	// Unknown kid must fail.
	unknownClaims := proClaims
	unknownClaims.KeyID = "unknown-kid"
	unknownToken, err := SignEntitlement(unknownClaims, privV2)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := verifier.Evaluate(unknownToken, false, baseTime); !errors.Is(err, ErrUnknownEntitlementKey) {
		t.Fatalf("unknown kid err = %v, want ErrUnknownEntitlementKey", err)
	}
}

func TestOfficialEntitlementKeysRejectLegacySeedDerivedForgery(t *testing.T) {
	t.Parallel()
	verifier := NewEntitlementVerifier()
	now := time.Date(2026, 12, 13, 12, 0, 0, 0, time.UTC)

	for _, tc := range []struct {
		kid   string
		label string
	}{
		{"lingerx-prod-2026-v1", "lingerx-companion-official-key-anchor-2026-v1"},
		{"lingerx-prod-2026-v2", "lingerx-companion-official-key-anchor-2026-v2"},
	} {
		seed := sha256.Sum256([]byte(tc.label))
		forgedPriv := ed25519.NewKeyFromSeed(seed[:])
		tok, err := SignEntitlement(EntitlementClaims{
			Version:    1,
			KeyID:      tc.kid,
			Issuer:     "lingerx-companion-cloud",
			Subject:    "attacker",
			Plan:       PlanCompanionPro,
			Features:   []string{FeatureE2EESync, FeatureZeroConfigRelay, FeaturePublicGardenHost, FeatureCustomDomain},
			IssuedAt:   now.Add(-time.Hour).Unix(),
			ExpiresAt:  time.Date(2099, 12, 31, 0, 0, 0, 0, time.UTC).Unix(),
			GraceUntil: time.Date(2099, 12, 31, 0, 0, 0, 0, time.UTC).Unix(),
			TokenID:    "forged-" + tc.kid,
		}, forgedPriv)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := verifier.Evaluate(tok, false, now); !errors.Is(err, ErrInvalidEntitlementSignature) {
			t.Fatalf("official verifier accepted forged %s token: err=%v, want ErrInvalidEntitlementSignature", tc.kid, err)
		}
	}
}
