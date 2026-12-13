package license

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"
)

func sampleValidPayload(base time.Time) Payload {
	return Payload{
		Schema:            PayloadSchemaV1,
		LicenseID:         "lic_2026_acme_001",
		CustomerName:      "Acme Corp",
		CustomerOrgID:     "org_acme_01",
		Edition:           EditionAirgapEnterprise,
		SeatCap:           50,
		MaxInferenceNodes: 4,
		IssuedAt:          base.Add(-24 * time.Hour),
		NotBefore:         base,
		ExpiresAt:         base.Add(365 * 24 * time.Hour),
		GracePeriodDays:   14,
		Modules:           AllModules(),
	}
}

func TestSignAndVerifyValidLicense(t *testing.T) {
	t.Parallel()

	pub, priv, err := GenerateKeyPair()
	if err != nil {
		t.Fatalf("GenerateKeyPair: %v", err)
	}
	ring, err := NewCustomKeyRing(map[string]ed25519.PublicKey{"test-k1": pub})
	if err != nil {
		t.Fatalf("NewCustomKeyRing: %v", err)
	}

	base := time.Date(2026, 6, 1, 0, 0, 0, 0, time.UTC)
	payload := sampleValidPayload(base)
	payload.DeploymentFingerprint = "cluster-airgap-east-01"

	env, raw, err := SignPayload("test-k1", priv, payload)
	if err != nil {
		t.Fatalf("SignPayload: %v", err)
	}
	if env.EnvelopeVersion != EnvelopeVersionV1 || env.KeyID != "test-k1" {
		t.Fatalf("unexpected envelope header: %+v", env)
	}

	verified, err := VerifyEnvelope(raw, ring, "cluster-airgap-east-01")
	if err != nil {
		t.Fatalf("VerifyEnvelope: %v", err)
	}
	if verified.Payload.LicenseID != payload.LicenseID || verified.Payload.SeatCap != 50 {
		t.Fatalf("unexpected verified payload: %+v", verified.Payload)
	}
	if len(verified.PayloadSHA256) != 64 {
		t.Fatalf("PayloadSHA256 length = %d, want 64", len(verified.PayloadSHA256))
	}

	decision, err := Evaluate(&verified, EvaluateOptions{Now: base.Add(10 * 24 * time.Hour)})
	if err != nil {
		t.Fatalf("Evaluate: %v", err)
	}
	if decision.State != StateActive {
		t.Fatalf("state = %q, want %q", decision.State, StateActive)
	}
	if decision.EffectiveSeatCap != 50 || decision.EffectiveMaxNodes != 4 {
		t.Fatalf("unexpected caps: seats=%d nodes=%d", decision.EffectiveSeatCap, decision.EffectiveMaxNodes)
	}
	if !decision.AllowHistoricalRead || !decision.AllowAdminWrite || !decision.AllowSharedInference || !decision.AllowAuditExport || !decision.EnforceSecurityPolicyLock {
		t.Fatalf("expected all permissions active, got %+v", decision)
	}
	if len(decision.Warnings) != 0 {
		t.Fatalf("unexpected warnings on active license: %v", decision.Warnings)
	}
}

func TestVerifyRejectsTamperedSignaturePayloadAndKeyMismatch(t *testing.T) {
	t.Parallel()

	pub1, priv1, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	pub2, _, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}

	ring1, err := NewCustomKeyRing(map[string]ed25519.PublicKey{"k1": pub1})
	if err != nil {
		t.Fatal(err)
	}
	ringWrongKey, err := NewCustomKeyRing(map[string]ed25519.PublicKey{"k1": pub2})
	if err != nil {
		t.Fatal(err)
	}

	base := time.Date(2026, 6, 1, 0, 0, 0, 0, time.UTC)
	env, raw, err := SignPayload("k1", priv1, sampleValidPayload(base))
	if err != nil {
		t.Fatal(err)
	}

	t.Run("tampered signature single bit flip", func(t *testing.T) {
		sig, err := base64.StdEncoding.DecodeString(env.SignatureB64)
		if err != nil {
			t.Fatal(err)
		}
		sig[0] ^= 0x01
		tampered := env
		tampered.SignatureB64 = base64.StdEncoding.EncodeToString(sig)
		tamperedRaw, _ := json.Marshal(tampered)
		_, err = VerifyEnvelope(tamperedRaw, ring1, "")
		if !errors.Is(err, ErrInvalidSignature) {
			t.Fatalf("err = %v, want ErrInvalidSignature", err)
		}
	})

	t.Run("tampered payload byte", func(t *testing.T) {
		payloadBytes, err := base64.StdEncoding.DecodeString(env.PayloadB64)
		if err != nil {
			t.Fatal(err)
		}
		// Change seat_cap 50 -> 59 inside signed JSON bytes.
		var obj map[string]any
		if err := json.Unmarshal(payloadBytes, &obj); err != nil {
			t.Fatal(err)
		}
		obj["seat_cap"] = 999
		modifiedBytes, _ := json.Marshal(obj)
		tampered := env
		tampered.PayloadB64 = base64.StdEncoding.EncodeToString(modifiedBytes)
		tamperedRaw, _ := json.Marshal(tampered)
		_, err = VerifyEnvelope(tamperedRaw, ring1, "")
		if !errors.Is(err, ErrInvalidSignature) {
			t.Fatalf("err = %v, want ErrInvalidSignature", err)
		}
	})

	t.Run("wrong public key", func(t *testing.T) {
		_, err := VerifyEnvelope(raw, ringWrongKey, "")
		if !errors.Is(err, ErrInvalidSignature) {
			t.Fatalf("err = %v, want ErrInvalidSignature", err)
		}
	})

	t.Run("unknown key_id", func(t *testing.T) {
		ringOtherID, err := NewCustomKeyRing(map[string]ed25519.PublicKey{"k2": pub1})
		if err != nil {
			t.Fatal(err)
		}
		_, err = VerifyEnvelope(raw, ringOtherID, "")
		if !errors.Is(err, ErrUnknownKeyID) {
			t.Fatalf("err = %v, want ErrUnknownKeyID", err)
		}
	})

	t.Run("tampered key_id substituted to another trusted key", func(t *testing.T) {
		ringBoth, err := NewCustomKeyRing(map[string]ed25519.PublicKey{"k1": pub1, "k2": pub1})
		if err != nil {
			t.Fatal(err)
		}
		tampered := env
		tampered.KeyID = "k2"
		tamperedRaw, _ := json.Marshal(tampered)
		_, err = VerifyEnvelope(tamperedRaw, ringBoth, "")
		if !errors.Is(err, ErrInvalidSignature) {
			t.Fatalf("err = %v, want ErrInvalidSignature because key_id is signed", err)
		}
	})

	t.Run("fingerprint mismatch", func(t *testing.T) {
		p := sampleValidPayload(base)
		p.DeploymentFingerprint = "dc-prod-eu-1"
		_, fpRaw, err := SignPayload("k1", priv1, p)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := VerifyEnvelope(fpRaw, ring1, ""); !errors.Is(err, ErrFingerprintMismatch) {
			t.Fatalf("empty deployment fingerprint: err = %v, want ErrFingerprintMismatch", err)
		}
		if _, err := VerifyEnvelope(fpRaw, ring1, "dc-prod-us-2"); !errors.Is(err, ErrFingerprintMismatch) {
			t.Fatalf("wrong deployment fingerprint: err = %v, want ErrFingerprintMismatch", err)
		}
	})
}

func TestKeyRingOverridesAndEncoding(t *testing.T) {
	t.Parallel()

	pub1, priv1, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	pub2, _, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}

	base := time.Date(2026, 6, 1, 0, 0, 0, 0, time.UTC)
	_, raw, err := SignPayload("customer-self-signed", priv1, sampleValidPayload(base))
	if err != nil {
		t.Fatal(err)
	}

	t.Run("builtin keyring exposes primary and secondary keys", func(t *testing.T) {
		ring, err := NewKeyRing("")
		if err != nil {
			t.Fatal(err)
		}
		ids := ring.KeyIDs()
		if !slices.Contains(ids, BuiltinKeyIDPrimary) || !slices.Contains(ids, BuiltinKeyIDSecondary) {
			t.Fatalf("unexpected builtin key ids: %v", ids)
		}
	})

	t.Run("bare base64 override pins single key", func(t *testing.T) {
		ring, err := NewKeyRing(EncodePublicKey(pub1))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := VerifyEnvelope(raw, ring, ""); err != nil {
			t.Fatalf("bare override verification failed: %v", err)
		}
		wrongRing, err := NewKeyRing(EncodePublicKey(pub2))
		if err != nil {
			t.Fatal(err)
		}
		if _, err := VerifyEnvelope(raw, wrongRing, ""); !errors.Is(err, ErrInvalidSignature) {
			t.Fatalf("wrong bare override err = %v, want ErrInvalidSignature", err)
		}
	})

	t.Run("multi key_id override with hex and base64 replaces built-in keys", func(t *testing.T) {
		spec := "customer-self-signed=" + hex.EncodeToString(pub1) + ", standby=" + EncodePublicKey(pub2)
		ring, err := NewKeyRing(spec)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := VerifyEnvelope(raw, ring, ""); err != nil {
			t.Fatalf("multi override verification failed: %v", err)
		}
		if _, ok := ring.Lookup("standby"); !ok {
			t.Fatal("multi key_id override should include standby key")
		}
		if _, ok := ring.Lookup(BuiltinKeyIDPrimary); ok {
			t.Fatal("multi key_id override must replace built-in keys rather than keeping them trusted")
		}
		if _, ok := ring.Lookup(BuiltinKeyIDSecondary); ok {
			t.Fatal("multi key_id override must replace built-in secondary key")
		}
	})

	t.Run("forged legacy seed-derived root keys are rejected by default and custom keyrings", func(t *testing.T) {
		defaultRing, err := NewKeyRing("")
		if err != nil {
			t.Fatal(err)
		}
		customRing, err := NewKeyRing("ops-custom-2026=" + EncodePublicKey(pub1))
		if err != nil {
			t.Fatal(err)
		}
		for _, tc := range []struct {
			kid   string
			label string
		}{
			{BuiltinKeyIDPrimary, "lingerx.enterprise.license.public-root.2026.v1"},
			{BuiltinKeyIDSecondary, "lingerx.enterprise.license.public-root.2026.v2"},
		} {
			seed := sha256.Sum256([]byte(tc.label))
			forgedPriv := ed25519.NewKeyFromSeed(seed[:])
			p := sampleValidPayload(base)
			p.SeatCap = 99999
			p.ExpiresAt = time.Date(2099, 12, 31, 0, 0, 0, 0, time.UTC)
			p.Modules = AllModules()
			_, forgedRaw, err := SignPayload(tc.kid, forgedPriv, p)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := VerifyEnvelope(forgedRaw, defaultRing, ""); !errors.Is(err, ErrInvalidSignature) {
				t.Fatalf("defaultRing accepted forged %s license: err=%v, want ErrInvalidSignature", tc.kid, err)
			}
			if _, err := VerifyEnvelope(forgedRaw, customRing, ""); !errors.Is(err, ErrUnknownKeyID) {
				t.Fatalf("customRing accepted %s despite operator override: err=%v, want ErrUnknownKeyID", tc.kid, err)
			}
		}
	})

	t.Run("invalid override rejected", func(t *testing.T) {
		for _, bad := range []string{"not-valid-key", "k1=short", "=AAAA"} {
			if _, err := NewKeyRing(bad); !errors.Is(err, ErrInvalidPublicKey) {
				t.Fatalf("NewKeyRing(%q) err = %v, want ErrInvalidPublicKey", bad, err)
			}
		}
	})

	t.Run("seed private key decoding", func(t *testing.T) {
		seedHex := hex.EncodeToString(priv1.Seed())
		decoded, err := DecodePrivateKey(seedHex)
		if err != nil {
			t.Fatalf("DecodePrivateKey(seed): %v", err)
		}
		if !decoded.Equal(priv1) {
			t.Fatal("decoded seed private key did not match original")
		}
	})
}

func TestEvaluateLifecycleStatesAndGracefulDegradation(t *testing.T) {
	t.Parallel()

	pub, priv, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	ring, err := NewCustomKeyRing(map[string]ed25519.PublicKey{"k1": pub})
	if err != nil {
		t.Fatal(err)
	}

	start := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	p := sampleValidPayload(start)
	p.ExpiresAt = start.Add(30 * 24 * time.Hour)
	p.GracePeriodDays = 14
	p.SeatCap = 20
	p.MaxInferenceNodes = 2
	_, raw, err := SignPayload("k1", priv, p)
	if err != nil {
		t.Fatal(err)
	}
	verified, err := VerifyEnvelope(raw, ring, "")
	if err != nil {
		t.Fatal(err)
	}

	t.Run("unlicensed defaults to 5 community seats", func(t *testing.T) {
		d, err := Evaluate(nil, EvaluateOptions{Now: start})
		if err != nil {
			t.Fatal(err)
		}
		if d.State != StateUnlicensed || d.Edition != EditionCommunity || d.EffectiveSeatCap != 5 {
			t.Fatalf("unexpected unlicensed decision: %+v", d)
		}
		if err := d.CanAllocateSeats(5, 0); err != nil {
			t.Fatalf("at 5 seats with +0 should pass: %v", err)
		}
		if err := d.CanAllocateSeats(5, 1); !errors.Is(err, ErrSeatCapExceeded) {
			t.Fatalf("6th community seat err = %v, want ErrSeatCapExceeded", err)
		}
		if err := d.CheckAction(ActionSharedInference); !errors.Is(err, ErrModuleNotLicensed) {
			t.Fatalf("shared inference unlicensed err = %v, want ErrModuleNotLicensed", err)
		}
		if err := d.CheckAction(ActionAdminWrite); err != nil {
			t.Fatalf("community admin write should succeed: %v", err)
		}
	})

	t.Run("not yet valid before not_before", func(t *testing.T) {
		_, err := Evaluate(&verified, EvaluateOptions{Now: start.Add(-time.Minute)})
		if !errors.Is(err, ErrLicenseNotYetValid) {
			t.Fatalf("err = %v, want ErrLicenseNotYetValid", err)
		}
	})

	t.Run("grace period allows normal usage with warning", func(t *testing.T) {
		inGrace := p.ExpiresAt.Add(3*24*time.Hour + 2*time.Hour)
		d, err := Evaluate(&verified, EvaluateOptions{Now: inGrace})
		if err != nil {
			t.Fatal(err)
		}
		if d.State != StateGrace {
			t.Fatalf("state = %q, want %q", d.State, StateGrace)
		}
		if d.GraceDaysRemaining != 11 {
			t.Fatalf("GraceDaysRemaining = %d, want 11", d.GraceDaysRemaining)
		}
		if !slices.Contains(d.Warnings, WarningGracePeriod) {
			t.Fatalf("warnings = %v, want %q", d.Warnings, WarningGracePeriod)
		}
		if err := d.CheckAction(ActionAdminWrite); err != nil {
			t.Fatalf("grace should allow admin write: %v", err)
		}
		if err := d.CheckAction(ActionSharedInference); err != nil {
			t.Fatalf("grace should allow shared inference: %v", err)
		}
		if err := d.CanAllocateSeats(19, 1); err != nil {
			t.Fatalf("grace should allow seat within cap: %v", err)
		}
	})

	t.Run("expired_readonly preserves history policy lock and audit export while blocking writes and inference", func(t *testing.T) {
		afterGrace := p.ExpiresAt.Add(14 * 24 * time.Hour)
		d, err := Evaluate(&verified, EvaluateOptions{Now: afterGrace})
		if err != nil {
			t.Fatal(err)
		}
		if d.State != StateExpiredReadOnly {
			t.Fatalf("state = %q, want %q", d.State, StateExpiredReadOnly)
		}
		if !slices.Contains(d.Warnings, WarningExpiredReadOnly) {
			t.Fatalf("warnings = %v, want %q", d.Warnings, WarningExpiredReadOnly)
		}
		// Must NEVER lock historical data, policy locks, audit export, or license renewal.
		for _, allowed := range []Action{
			ActionHistoricalRead,
			ActionPolicyLockEnforcement,
			ActionAuditExport,
			ActionLicenseInstall,
		} {
			if err := d.CheckAction(allowed); err != nil {
				t.Fatalf("expired_readonly unexpectedly denied %s: %v", allowed, err)
			}
		}
		if !d.HasModule(ModulePolicyLock) || !d.HasModule(ModuleAuditExport) {
			t.Fatal("expired_readonly must keep policy_lock and audit_export active")
		}
		if d.HasModule(ModuleSharedInferencePool) {
			t.Fatal("expired_readonly must disable shared_inference_pool")
		}
		// Must refuse new admin writes, shared inference calls, and seat additions.
		if err := d.CheckAction(ActionAdminWrite); !errors.Is(err, ErrLicenseExpiredReadOnly) {
			t.Fatalf("admin write err = %v, want ErrLicenseExpiredReadOnly", err)
		}
		if err := d.CheckAction(ActionSharedInference); !errors.Is(err, ErrLicenseExpiredReadOnly) {
			t.Fatalf("shared inference err = %v, want ErrLicenseExpiredReadOnly", err)
		}
		if err := d.CanAllocateSeats(1, 1); !errors.Is(err, ErrLicenseExpiredReadOnly) {
			t.Fatalf("seat add err = %v, want ErrLicenseExpiredReadOnly", err)
		}
	})

	t.Run("seat cap and inference node cap enforcement", func(t *testing.T) {
		d, err := Evaluate(&verified, EvaluateOptions{Now: start.Add(24 * time.Hour)})
		if err != nil {
			t.Fatal(err)
		}
		if err := d.CanAllocateSeats(20, 1); !errors.Is(err, ErrSeatCapExceeded) {
			t.Fatalf("seat cap err = %v, want ErrSeatCapExceeded", err)
		}
		if err := d.CanAddInferenceNode(1); err != nil {
			t.Fatalf("node 2 of 2 should be allowed: %v", err)
		}
		if err := d.CanAddInferenceNode(2); !errors.Is(err, ErrInferenceNodeCapExceeded) {
			t.Fatalf("node 3 of 2 err = %v, want ErrInferenceNodeCapExceeded", err)
		}
	})
}

func TestMonotonicClockRollbackDetection(t *testing.T) {
	t.Parallel()

	pub, priv, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	ring, err := NewCustomKeyRing(map[string]ed25519.PublicKey{"k1": pub})
	if err != nil {
		t.Fatal(err)
	}

	start := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC)
	p := sampleValidPayload(start)
	p.ExpiresAt = start.Add(60 * 24 * time.Hour)
	p.GracePeriodDays = 14
	_, raw, err := SignPayload("k1", priv, p)
	if err != nil {
		t.Fatal(err)
	}
	verified, err := VerifyEnvelope(raw, ring, "")
	if err != nil {
		t.Fatal(err)
	}

	t.Run("small drift under 24h stays silent and monotonic", func(t *testing.T) {
		hwm := start.Add(20 * 24 * time.Hour)
		now := hwm.Add(-2 * time.Hour)
		d, err := Evaluate(&verified, EvaluateOptions{Now: now, HighWaterMark: hwm})
		if err != nil {
			t.Fatal(err)
		}
		if d.ClockRollbackDetected {
			t.Fatal("2h drift must not raise rollback alarm")
		}
		if !d.NextHighWaterMark.Equal(hwm) {
			t.Fatalf("NextHighWaterMark = %s, want %s", d.NextHighWaterMark, hwm)
		}
		if d.State != StateActive {
			t.Fatalf("state = %q, want active", d.State)
		}
	})

	t.Run("rollback over 24h during active window raises audit warning without bricking airgap server", func(t *testing.T) {
		hwm := start.Add(30 * 24 * time.Hour)
		now := hwm.Add(-48 * time.Hour)
		d, err := Evaluate(&verified, EvaluateOptions{Now: now, HighWaterMark: hwm})
		if err != nil {
			t.Fatal(err)
		}
		if !d.ClockRollbackDetected || d.ClockRollbackSeconds != 48*3600 {
			t.Fatalf("expected rollback detection of 48h, got detected=%v seconds=%d", d.ClockRollbackDetected, d.ClockRollbackSeconds)
		}
		if !slices.Contains(d.Warnings, WarningClockRollbackDetected) {
			t.Fatalf("warnings = %v, want %q", d.Warnings, WarningClockRollbackDetected)
		}
		if d.State != StateActive || !d.AllowAdminWrite || !d.AllowSharedInference {
			t.Fatalf("air-gapped active deployment must not be bricked on clock drift: %+v", d)
		}
	})

	t.Run("rollback over 24h after expiry cannot cheat expired_readonly", func(t *testing.T) {
		hwm := p.ExpiresAt.Add(20 * 24 * time.Hour) // already past 14d grace
		now := start.Add(5 * 24 * time.Hour)        // attacker turns clock back into active window
		d, err := Evaluate(&verified, EvaluateOptions{Now: now, HighWaterMark: hwm})
		if err != nil {
			t.Fatal(err)
		}
		if !d.ClockRollbackDetected {
			t.Fatal("expected ClockRollbackDetected=true")
		}
		if d.State != StateExpiredReadOnly {
			t.Fatalf("state = %q, want expired_readonly (clock rollback must not bypass expiry)", d.State)
		}
		if !d.NextHighWaterMark.Equal(hwm) {
			t.Fatalf("NextHighWaterMark regressed: %s < %s", d.NextHighWaterMark, hwm)
		}
	})
}

func TestVerifyEnvelopeFile(t *testing.T) {
	t.Parallel()

	pub, priv, err := GenerateKeyPair()
	if err != nil {
		t.Fatal(err)
	}
	ring, err := NewCustomKeyRing(map[string]ed25519.PublicKey{"file-k1": pub})
	if err != nil {
		t.Fatal(err)
	}
	_, raw, err := SignPayload("file-k1", priv, sampleValidPayload(time.Date(2026, 6, 1, 0, 0, 0, 0, time.UTC)))
	if err != nil {
		t.Fatal(err)
	}
	filePath := filepath.Join(t.TempDir(), "test.lingerx-license")
	if err := os.WriteFile(filePath, raw, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := VerifyEnvelopeFile(filePath, ring, ""); err != nil {
		t.Fatalf("VerifyEnvelopeFile: %v", err)
	}
}
