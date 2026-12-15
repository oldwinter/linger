package manifest

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"net/netip"
	"strings"
	"testing"
)

func generateTestKeypair(t *testing.T) (string, ed25519.PrivateKey) {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate ed25519 key: %v", err)
	}
	der, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		t.Fatalf("marshal spki: %v", err)
	}
	pubPEM := string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der}))
	return pubPEM, priv
}

func signBytes(priv ed25519.PrivateKey, data []byte) string {
	return base64.StdEncoding.EncodeToString(ed25519.Sign(priv, data)) + "\n"
}

func TestDefaultPublicKeyParses(t *testing.T) {
	pub, err := ParseEd25519PublicKeyPEM(DefaultPublicKeyPEM)
	if err != nil {
		t.Fatalf("DefaultPublicKeyPEM failed to parse: %v", err)
	}
	fp := PublicKeyFingerprint(pub)
	if len(fp) != 64 {
		t.Fatalf("expected 64-char hex fingerprint, got %q", fp)
	}
}

func TestEd25519SignatureVerification(t *testing.T) {
	pubPEM, priv := generateTestKeypair(t)
	otherPubPEM, _ := generateTestKeypair(t)

	doc := ManifestV2{
		Schema:  2,
		Version: "0.5.0",
		Packages: map[string]PackageV2{
			"darwin-arm64": {
				File:   "LingerX-0.5.0-macos-arm64.app.tar.gz",
				SHA256: strings.Repeat("a", 64),
				Size:   1024,
			},
		},
	}
	raw, err := json.MarshalIndent(doc, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	sig := signBytes(priv, raw)

	verified, err := VerifyAndParse(raw, sig, VerifyOptions{PublicKeyPEM: pubPEM})
	if err != nil {
		t.Fatalf("expected valid signature to pass, got: %v", err)
	}
	if verified.Schema != 2 || verified.Version != "0.5.0" {
		t.Fatalf("unexpected verified metadata: %+v", verified)
	}

	// Tampered manifest bytes must be rejected.
	tampered := append([]byte(nil), raw...)
	tampered = []byte(strings.Replace(string(tampered), "0.5.0", "0.5.1", 1))
	if _, err := VerifyAndParse(tampered, sig, VerifyOptions{PublicKeyPEM: pubPEM}); err == nil {
		t.Fatal("expected tampered manifest to fail verification")
	}

	// Wrong public key must be rejected.
	if _, err := VerifyAndParse(raw, sig, VerifyOptions{PublicKeyPEM: otherPubPEM}); err == nil {
		t.Fatal("expected wrong public key to fail verification")
	}

	// Malformed base64 signature must be rejected.
	if _, err := VerifyAndParse(raw, "not-valid-base64!!!", VerifyOptions{PublicKeyPEM: pubPEM}); err == nil {
		t.Fatal("expected malformed signature to fail verification")
	}

	// Forbidden prototype pollution key must be rejected even if validly signed.
	badJSON := []byte(`{"schema":2,"version":"0.5.0","__proto__":{"polluted":true},"packages":{"darwin-arm64":{"file":"a.tar.gz","sha256":"` + strings.Repeat("a", 64) + `","size":10}}}`)
	badSig := signBytes(priv, badJSON)
	if _, err := VerifyAndParse(badJSON, badSig, VerifyOptions{PublicKeyPEM: pubPEM}); err == nil {
		t.Fatal("expected forbidden __proto__ key to be rejected")
	}
}

func TestSchema2PrefersWindowsPortableArchive(t *testing.T) {
	pubPEM, priv := generateTestKeypair(t)
	doc := ManifestV2{
		Schema:  2,
		Version: "0.5.0",
		Packages: map[string]PackageV2{
			"win32-x64": {
				File:   "LingerX-0.5.0-windows-x64-setup.exe",
				SHA256: strings.Repeat("1", 64),
				Size:   2048,
			},
			"win32-x64-archive": {
				File:   "LingerX-0.5.0-windows-x64-portable.zip",
				SHA256: strings.Repeat("2", 64),
				Size:   4096,
			},
		},
	}
	raw, _ := json.Marshal(doc)
	verified, err := VerifyAndParse(raw, signBytes(priv, raw), VerifyOptions{PublicKeyPEM: pubPEM})
	if err != nil {
		t.Fatalf("verify failed: %v", err)
	}
	comps, err := verified.AvailableComponents("win32-x64", "https://github.com/oldwinter/linger/releases/", false)
	if err != nil {
		t.Fatalf("AvailableComponents failed: %v", err)
	}
	if len(comps) != 1 || comps[0].Format != "zip" || !strings.HasSuffix(comps[0].URL, "LingerX-0.5.0-windows-x64-portable.zip") {
		t.Fatalf("expected win32-x64-archive zip to be preferred, got %+v", comps)
	}
}

func TestSchema2PrefersZstPackagesAndFallsBackToLegacy(t *testing.T) {
	pubPEM, priv := generateTestKeypair(t)
	shaGz := strings.Repeat("a", 64)
	shaZst := strings.Repeat("b", 64)
	shaWin := strings.Repeat("c", 64)

	doc := ManifestV2{
		Schema:  2,
		Version: "0.6.0",
		Packages: map[string]PackageV2{
			"darwin-arm64": {
				File:   "LingerX-0.6.0-macos-arm64.app.tar.gz",
				SHA256: shaGz,
				Size:   200_000_000,
			},
			"darwin-arm64-zst": {
				File:   "LingerX-0.6.0-macos-arm64.app.tar.zst",
				SHA256: shaZst,
				Size:   140_000_000,
			},
			"linux-x64": {
				File:   "LingerX-0.6.0-linux-x64.tar.gz",
				SHA256: shaGz,
				Size:   190_000_000,
			},
			"linux-x64-zst": {
				File:   "LingerX-0.6.0-linux-x64.tar.zst",
				SHA256: shaZst,
				Size:   130_000_000,
			},
			"win32-x64": {
				File:   "LingerX-0.6.0-windows-x64-setup.exe",
				SHA256: shaWin,
				Size:   210_000_000,
			},
		},
	}
	raw, _ := json.Marshal(doc)
	verified, err := VerifyAndParse(raw, signBytes(priv, raw), VerifyOptions{PublicKeyPEM: pubPEM})
	if err != nil {
		t.Fatalf("verify failed: %v", err)
	}
	feed := "https://github.com/oldwinter/linger/releases/"

	macComps, err := verified.AvailableComponents("darwin-arm64", feed, false)
	if err != nil {
		t.Fatalf("darwin-arm64 AvailableComponents failed: %v", err)
	}
	if len(macComps) != 1 || macComps[0].Format != "tar.zst" || macComps[0].SHA256 != shaZst || !strings.HasSuffix(macComps[0].URL, "LingerX-0.6.0-macos-arm64.app.tar.zst") {
		t.Fatalf("expected darwin-arm64-zst preferred, got %+v", macComps)
	}

	linuxComps, err := verified.AvailableComponents("linux-x64", feed, false)
	if err != nil {
		t.Fatalf("linux-x64 AvailableComponents failed: %v", err)
	}
	if len(linuxComps) != 1 || linuxComps[0].Format != "tar.zst" || linuxComps[0].SHA256 != shaZst || !strings.HasSuffix(linuxComps[0].URL, "LingerX-0.6.0-linux-x64.tar.zst") {
		t.Fatalf("expected linux-x64-zst preferred, got %+v", linuxComps)
	}

	// Windows without -zst or -archive falls back cleanly to legacy win32-x64 setup.exe.
	winComps, err := verified.AvailableComponents("win32-x64", feed, false)
	if err != nil {
		t.Fatalf("win32-x64 AvailableComponents failed: %v", err)
	}
	if len(winComps) != 1 || winComps[0].Format != "exe" || !strings.HasSuffix(winComps[0].URL, "LingerX-0.6.0-windows-x64-setup.exe") {
		t.Fatalf("expected legacy win32-x64 fallback, got %+v", winComps)
	}

	// Legacy manifest without any *-zst entries falls back to traditional .tar.gz keys.
	legacyDoc := ManifestV2{
		Schema:  2,
		Version: "0.5.0",
		Packages: map[string]PackageV2{
			"darwin-arm64": {
				File:   "LingerX-0.5.0-macos-arm64.app.tar.gz",
				SHA256: shaGz,
				Size:   200_000_000,
			},
			"linux-x64": {
				File:   "LingerX-0.5.0-linux-x64.tar.gz",
				SHA256: shaGz,
				Size:   190_000_000,
			},
		},
	}
	legacyRaw, _ := json.Marshal(legacyDoc)
	legacyVerified, err := VerifyAndParse(legacyRaw, signBytes(priv, legacyRaw), VerifyOptions{PublicKeyPEM: pubPEM})
	if err != nil {
		t.Fatalf("verify legacy failed: %v", err)
	}
	for target, suffix := range map[string]string{
		"darwin-arm64": "LingerX-0.5.0-macos-arm64.app.tar.gz",
		"linux-x64":    "LingerX-0.5.0-linux-x64.tar.gz",
	} {
		comps, err := legacyVerified.AvailableComponents(target, feed, false)
		if err != nil {
			t.Fatalf("legacy %s AvailableComponents failed: %v", target, err)
		}
		if len(comps) != 1 || comps[0].Format != "tar.gz" || !strings.HasSuffix(comps[0].URL, suffix) {
			t.Fatalf("expected legacy %s fallback to %s, got %+v", target, suffix, comps)
		}
	}
}

func TestSchema2SynthesizesZstCoreWhenComponentsContainOnlyOptionalPacks(t *testing.T) {
	pubPEM, priv := generateTestKeypair(t)
	shaCore := strings.Repeat("1", 64)
	shaVoice := strings.Repeat("2", 64)
	shaShell := strings.Repeat("3", 64)
	optFalse := false

	doc := ManifestV2{
		Schema:  2,
		Version: "0.6.0",
		Packages: map[string]PackageV2{
			"darwin-arm64": {
				File:   "LingerX-0.6.0-macos-arm64.app.tar.gz",
				SHA256: strings.Repeat("9", 64),
				Size:   180_000_000,
			},
			"darwin-arm64-zst": {
				File:   "LingerX-0.6.0-macos-arm64.app.tar.zst",
				SHA256: shaCore,
				Size:   120_000_000,
			},
		},
		Components: []ComponentSpec{
			{
				ID:              "voice",
				Label:           "Voice Calls & Meeting Recorder",
				Mode:            ModeExpert,
				Required:        false,
				DefaultSelected: &optFalse,
				Platforms:       []string{"darwin-arm64", "linux-x64", "win32-x64"},
				Targets: map[string]ComponentTarget{
					"darwin-arm64": {
						URL:       "download/v0.6.0/LingerX-0.6.0-optional-voice-darwin-arm64.tar.zst",
						SizeBytes: 42_000_000,
						SHA256:    shaVoice,
						Format:    "tar.zst",
						ExtractTo: "extensions/voice",
					},
				},
			},
			{
				ID:              "windows-shell",
				Label:           "Windows Expert Shell Pack",
				Mode:            ModeExpert,
				Required:        false,
				DefaultSelected: &optFalse,
				Platforms:       []string{"win32-x64"},
				Targets: map[string]ComponentTarget{
					"win32-x64": {
						URL:       "download/v0.6.0/LingerX-0.6.0-optional-windows-shell-win32-x64.tar.zst",
						SizeBytes: 60_000_000,
						SHA256:    shaShell,
						Format:    "tar.zst",
						ExtractTo: "extensions/windows-shell",
					},
				},
			},
		},
	}
	raw, _ := json.Marshal(doc)
	verified, err := VerifyAndParse(raw, signBytes(priv, raw), VerifyOptions{PublicKeyPEM: pubPEM})
	if err != nil {
		t.Fatalf("verify failed: %v", err)
	}
	avail, err := verified.AvailableComponents("darwin-arm64", "https://github.com/oldwinter/linger/releases/", false)
	if err != nil {
		t.Fatalf("AvailableComponents failed: %v", err)
	}
	if len(avail) != 2 || avail[0].ID != "core" || avail[0].Format != "tar.zst" || avail[1].ID != "voice" {
		t.Fatalf("expected [core(tar.zst), voice], got %+v", avail)
	}
	simpleSel, err := SelectComponents(avail, ModeSimple, nil)
	if err != nil {
		t.Fatalf("SelectComponents(simple) failed: %v", err)
	}
	if len(simpleSel) != 1 || simpleSel[0].ID != "core" || !strings.HasSuffix(simpleSel[0].URL, ".app.tar.zst") {
		t.Fatalf("expected simple mode to install zst core only, got %+v", simpleSel)
	}
	expertSel, err := SelectComponents(avail, ModeExpert, nil)
	if err != nil {
		t.Fatalf("SelectComponents(expert) failed: %v", err)
	}
	if len(expertSel) != 2 || expertSel[0].ID != "core" || expertSel[1].ID != "voice" {
		t.Fatalf("expected expert mode to install core + voice, got %+v", expertSel)
	}
}

func TestLegacySchema3WithoutComponentsBackwardCompat(t *testing.T) {
	pubPEM, priv := generateTestKeypair(t)
	sha := strings.Repeat("b", 64)
	doc := AppManifestV3{
		Schema:      3,
		Channel:     "stable",
		ReleaseID:   "0.5.0-20261213",
		AppVersion:  "0.5.0",
		PublishedAt: "2026-12-13T00:00:00Z",
		Rollout:     RolloutV3{Percent: 100},
		Compat: CompatV3{
			MinShellVersion:       "0.5.0",
			MinNativeDepsHash:     "sha256:deadbeef",
			RunnerGatewayProtocol: 1,
			DBSchemaEpoch:         12,
			RollbackSafe:          true,
		},
		Shell: &ShellSectionV3{
			Version: "0.5.0",
			Packages: map[string]ShellPackageV3{
				"darwin-arm64": {
					File:   "LingerX-0.5.0-macos-arm64.app.tar.gz",
					URL:    "https://cdn.example.com/linger/shell/LingerX-0.5.0-macos-arm64.app.tar.gz",
					SHA256: sha,
					Size:   10000,
				},
			},
		},
		Bundles: BundlesV3{
			Web: NoarchBundleEntry{
				Arch:             "noarch",
				OriginAppVersion: "0.5.0",
				InputHash:        sha,
				Artifact: ArtifactRef{
					ArtifactID: "web-abc123",
					Format:     "tar.zst",
					URL:        "bundles/web/web-abc123.tar.zst",
					SHA256:     sha,
					Size:       2000,
				},
			},
			Backend: PlatformBundleEntry{
				Arch:             "per-target",
				OriginAppVersion: "0.5.0",
				InputHash:        sha,
				Targets: map[string]ArtifactRef{
					"darwin-arm64": {
						ArtifactID: "backend-darwin-arm64-abc123",
						Format:     "tar.zst",
						URL:        "bundles/backend/backend-darwin-arm64-abc123.tar.zst",
						SHA256:     sha,
						Size:       3000,
					},
				},
			},
			NodeNativeDeps: PlatformBundleEntry{
				Arch:             "per-target",
				OriginAppVersion: "0.5.0",
				InputHash:        sha,
				Targets: map[string]ArtifactRef{
					"darwin-arm64": {
						ArtifactID: "node-native-deps-darwin-arm64-abc123",
						Format:     "tar.zst",
						URL:        "bundles/node-native-deps/node-native-deps-darwin-arm64-abc123.tar.zst",
						SHA256:     sha,
						Size:       4000,
					},
				},
			},
		},
	}
	raw, _ := json.Marshal(doc)
	verified, err := VerifyAndParse(raw, signBytes(priv, raw), VerifyOptions{PublicKeyPEM: pubPEM})
	if err != nil {
		t.Fatalf("verify legacy schema 3 failed: %v", err)
	}
	avail, err := verified.AvailableComponents("darwin-arm64", "https://cdn.example.com/linger/", false)
	if err != nil {
		t.Fatalf("AvailableComponents failed: %v", err)
	}
	if len(avail) != 4 {
		t.Fatalf("expected 4 synthesized core items (shell + 3 bundles), got %d: %+v", len(avail), avail)
	}
	simpleSel, err := SelectComponents(avail, ModeSimple, nil)
	if err != nil {
		t.Fatalf("SelectComponents(simple) failed: %v", err)
	}
	if len(simpleSel) != 4 {
		t.Fatalf("expected legacy schema 3 simple mode to include full core, got %d", len(simpleSel))
	}
}

func TestSchema3WithSimpleAndExpertComponents(t *testing.T) {
	pubPEM, priv := generateTestKeypair(t)
	sha := strings.Repeat("c", 64)
	optFalse := false
	optTrue := true

	doc := AppManifestV3{
		Schema:      3,
		Channel:     "stable",
		ReleaseID:   "0.6.0-20261213",
		AppVersion:  "0.6.0",
		PublishedAt: "2026-12-13T00:00:00Z",
		Rollout:     RolloutV3{Percent: 100},
		Compat: CompatV3{
			MinShellVersion:       "0.6.0",
			MinNativeDepsHash:     "sha256:beef",
			RunnerGatewayProtocol: 1,
			DBSchemaEpoch:         12,
			RollbackSafe:          true,
		},
		Bundles: BundlesV3{
			Web: NoarchBundleEntry{
				Arch:             "noarch",
				OriginAppVersion: "0.6.0",
				InputHash:        sha,
				Artifact: ArtifactRef{
					ArtifactID: "web-1",
					Format:     "tar.zst",
					URL:        "bundles/web/web-1.tar.zst",
					SHA256:     sha,
					Size:       100,
				},
			},
			Backend: PlatformBundleEntry{
				Arch:             "per-target",
				OriginAppVersion: "0.6.0",
				InputHash:        sha,
				Targets:          map[string]ArtifactRef{},
			},
			NodeNativeDeps: PlatformBundleEntry{
				Arch:             "per-target",
				OriginAppVersion: "0.6.0",
				InputHash:        sha,
				Targets:          map[string]ArtifactRef{},
			},
		},
		Components: []ComponentSpec{
			{
				ID:              "core",
				Label:           "LingerX Core",
				Mode:            ModeSimple,
				Required:        true,
				DefaultSelected: &optTrue,
				Targets: map[string]ComponentTarget{
					"linux-x64": {
						URL:       "bundles/core/core-linux-x64.tar.zst",
						SizeBytes: 5000,
						SHA256:    sha,
						ExtractTo: ".",
					},
				},
			},
			{
				ID:              "voice",
				Label:           "Voice Extension",
				Mode:            ModeExpert,
				Required:        false,
				DefaultSelected: &optFalse,
				Targets: map[string]ComponentTarget{
					"linux-x64": {
						URL:       "bundles/voice/voice-linux-x64.tar.zst",
						SizeBytes: 2500,
						SHA256:    sha,
						ExtractTo: "extensions/voice",
					},
				},
			},
			{
				ID:              "computer-use",
				Label:           "Computer-Use Toolkit",
				Mode:            ModeExpert,
				Required:        false,
				DefaultSelected: &optFalse,
				Targets: map[string]ComponentTarget{
					"linux-x64": {
						URL:       "bundles/cua/cua-linux-x64.tar.zst",
						SizeBytes: 3000,
						SHA256:    sha,
						ExtractTo: "extensions/computer-use",
					},
				},
			},
		},
	}

	raw, _ := json.Marshal(doc)
	verified, err := VerifyAndParse(raw, signBytes(priv, raw), VerifyOptions{PublicKeyPEM: pubPEM})
	if err != nil {
		t.Fatalf("verify failed: %v", err)
	}
	avail, err := verified.AvailableComponents("linux-x64", "https://cdn.example.com/linger/", false)
	if err != nil {
		t.Fatalf("AvailableComponents failed: %v", err)
	}
	if len(avail) != 3 {
		t.Fatalf("expected 3 components, got %d", len(avail))
	}

	// Simple mode selects ONLY required core.
	simpleSel, err := SelectComponents(avail, ModeSimple, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(simpleSel) != 1 || simpleSel[0].ID != "core" {
		t.Fatalf("expected only core in simple mode, got %+v", simpleSel)
	}

	// Expert mode selects core + optional expert extensions.
	expertSel, err := SelectComponents(avail, ModeExpert, nil)
	if err != nil {
		t.Fatal(err)
	}
	if len(expertSel) != 3 {
		t.Fatalf("expected 3 components in expert mode, got %+v", expertSel)
	}

	// Explicit --components voice still keeps required core + voice only.
	customSel, err := SelectComponents(avail, ModeSimple, []string{"voice"})
	if err != nil {
		t.Fatal(err)
	}
	if len(customSel) != 2 || customSel[0].ID != "core" || customSel[1].ID != "voice" {
		t.Fatalf("expected [core, voice], got %+v", customSel)
	}

	// Unknown component ID returns clear error.
	if _, err := SelectComponents(avail, ModeSimple, []string{"nonexistent"}); err == nil {
		t.Fatal("expected error for unknown component id")
	}
}

func TestCompareVersions(t *testing.T) {
	cases := []struct {
		a, b string
		want int
	}{
		{"0.5.0", "0.5.0", 0},
		{"0.5.1", "0.5.0", 1},
		{"0.5.0", "0.5.1", -1},
		{"0.10.0", "0.9.9", 1},
		{"0.5.0", "0.5.0-rc.1", 1},
		{"0.5.0-rc.1", "0.5.0-rc.2", -1},
		{"0.5.0-rc.10", "0.5.0-rc.2", 1},
	}
	for _, tc := range cases {
		got := CompareVersions(tc.a, tc.b)
		if (tc.want < 0 && got >= 0) || (tc.want > 0 && got <= 0) || (tc.want == 0 && got != 0) {
			t.Errorf("CompareVersions(%q, %q) = %d, want sign %d", tc.a, tc.b, got, tc.want)
		}
	}
}

func TestSafePathsAndURLs(t *testing.T) {
	for _, bad := range []string{"../escape", "/abs/path", `sub\win`, "C:drive", "a/../b"} {
		if _, err := ValidateSafeExtractPath(bad); err == nil {
			t.Errorf("expected ValidateSafeExtractPath(%q) to fail", bad)
		}
	}
	for _, good := range []string{"", ".", "extensions/voice", "bundles/web"} {
		if _, err := ValidateSafeExtractPath(good); err != nil {
			t.Errorf("expected ValidateSafeExtractPath(%q) to pass, got %v", good, err)
		}
	}
	if _, err := ResolveArtifactURL("https://cdn.example.com/", "http://evil.example.com/a.tar.zst", false); err == nil {
		t.Error("expected plain HTTP public artifact URL to be rejected")
	}
	if _, err := ResolveArtifactURL("https://cdn.example.com/", "https://user:pass@cdn.example.com/a.tar.zst", false); err == nil {
		t.Error("expected URL with credentials to be rejected")
	}
}

func TestIsRestrictedAddrAndHostIPv6AndMetadataParity(t *testing.T) {
	restrictedAddrs := []string{
		"127.0.0.1",
		"0.0.0.1",
		"10.0.0.1",
		"100.64.0.1",
		"100.100.100.200",
		"169.254.169.254",
		"192.0.0.1",
		"192.0.2.1",
		"198.18.0.1",
		"240.0.0.1",
		"255.255.255.255",
		"::1",
		"::ffff:127.0.0.1",
		"::ffff:0:127.0.0.1",
		"::127.0.0.1",
		"64:ff9b::7f00:1",
		"64:ff9b::a9fe:a9fe",
		"64:ff9b:1::1",
		"2001::1",
		"2001:db8::1",
		"2002:7f00:1::",
		"2002:a9fe:a9fe::",
		"fec0::1",
		"fd00:ec2::254",
		"fe80::1%en0",
		"2606:4700:4700::1111%en0",
	}
	for _, raw := range restrictedAddrs {
		addr := netip.MustParseAddr(raw)
		if !IsRestrictedAddr(addr) {
			t.Errorf("IsRestrictedAddr(%q) = false, want true", raw)
		}
		if !IsRestrictedNetworkHost(raw) {
			t.Errorf("IsRestrictedNetworkHost(%q) = false, want true", raw)
		}
	}
	if !IsRestrictedAddr(netip.Addr{}) {
		t.Error("IsRestrictedAddr(invalid zero Addr) = false, want true")
	}

	restrictedHosts := []string{
		"",
		"localhost",
		"sub.localhost",
		"service.local",
		"internal.internal",
		"router.home.arpa",
		"metadata",
		"metadata.google.internal",
		"metadata.goog",
		"metadata.google.internal.",
		"instance-data",
		"instance-data.ec2.internal",
		"metadata.azure.internal",
		"metadata.aws.internal",
		"[64:ff9b::7f00:1]",
		"[2002:7f00:1::]",
		"[fec0::1]",
		"[::ffff:0:127.0.0.1]",
		"[fe80::1%25en0]",
		"2130706433",
		"0x7f000001",
		"0177.0.0.1",
		"127.1",
	}
	for _, host := range restrictedHosts {
		if !IsRestrictedNetworkHost(host) {
			t.Errorf("IsRestrictedNetworkHost(%q) = false, want true", host)
		}
	}

	publicAddrs := []string{
		"1.1.1.1",
		"8.8.8.8",
		"140.82.121.4",
		"2606:4700:4700::1111",
		"2001:4860:4860::8888",
	}
	for _, raw := range publicAddrs {
		addr := netip.MustParseAddr(raw)
		if IsRestrictedAddr(addr) {
			t.Errorf("IsRestrictedAddr(%q) = true, want false", raw)
		}
		if IsRestrictedNetworkHost(raw) {
			t.Errorf("IsRestrictedNetworkHost(%q) = true, want false", raw)
		}
	}
	for _, host := range []string{"github.com", "objects.githubusercontent.com", "releases.lingerx.dev"} {
		if IsRestrictedNetworkHost(host) {
			t.Errorf("IsRestrictedNetworkHost(%q) = true, want false", host)
		}
	}
}

func TestPlanACrossTagManifestResolutionAndDirectURL(t *testing.T) {
	pubPEM, priv := generateTestKeypair(t)
	shaGz := strings.Repeat("a", 64)
	shaZst := strings.Repeat("b", 64)
	shaWin := strings.Repeat("c", 64)
	shaVoice := strings.Repeat("d", 64)
	shaCua := strings.Repeat("e", 64)
	shaShell := strings.Repeat("f", 64)
	optFalse := false
	optTrue := true

	// Plan A manifest: `packages` contains ONLY assets hosted on `v0.9.0`
	// (no `*-zst` keys so older v0.6.0-v0.8.0 desktop updaters fall back to `.tar.gz`),
	// while `components[]` points macOS/Linux core `.tar.zst` and optional packs to `packs-v0.9.0`.
	doc := ManifestV2{
		Schema:  2,
		Version: "0.9.0",
		Packages: map[string]PackageV2{
			"darwin-arm64": {
				File:   "LingerX-0.9.0-macos-arm64.app.tar.gz",
				SHA256: shaGz,
				Size:   200_000_000,
			},
			"linux-x64": {
				File:   "LingerX-0.9.0-linux-x64.tar.gz",
				SHA256: shaGz,
				Size:   190_000_000,
			},
			"win32-x64": {
				File:   "LingerX-0.9.0-windows-x64-setup.exe",
				SHA256: shaWin,
				Size:   210_000_000,
			},
			"win32-x64-archive": {
				File:   "LingerX-0.9.0-windows-x64-portable.zip",
				SHA256: shaWin,
				Size:   220_000_000,
			},
		},
		Components: []ComponentSpec{
			{
				ID:              "core",
				Label:           "LingerX Core",
				Mode:            ModeSimple,
				Required:        true,
				DefaultSelected: &optTrue,
				ExtractTo:       ".",
				Targets: map[string]ComponentTarget{
					"darwin-arm64": {
						URL:       "download/packs-v0.9.0/LingerX-0.9.0-macos-arm64.app.tar.zst",
						SizeBytes: 140_000_000,
						SHA256:    shaZst,
						Format:    "tar.zst",
						ExtractTo: ".",
					},
					"linux-x64": {
						URL:       "download/packs-v0.9.0/LingerX-0.9.0-linux-x64.tar.zst",
						SizeBytes: 130_000_000,
						SHA256:    shaZst,
						Format:    "tar.zst",
						ExtractTo: ".",
					},
					"win32-x64": {
						URL:       "download/v0.9.0/LingerX-0.9.0-windows-x64-portable.zip",
						SizeBytes: 220_000_000,
						SHA256:    shaWin,
						Format:    "zip",
						ExtractTo: ".",
					},
				},
			},
			{
				ID:              "voice",
				Label:           "Voice Calls & Meeting Recorder",
				Mode:            ModeExpert,
				Required:        false,
				DefaultSelected: &optFalse,
				ExtractTo:       "extensions/voice",
				Targets: map[string]ComponentTarget{
					"darwin-arm64": {
						URL:       "download/packs-v0.9.0/LingerX-0.9.0-optional-voice-darwin-arm64.tar.zst",
						SizeBytes: 20_000_000,
						SHA256:    shaVoice,
						Format:    "tar.zst",
						ExtractTo: "extensions/voice",
					},
					"win32-x64": {
						URL:       "download/packs-v0.9.0/LingerX-0.9.0-optional-voice-win32-x64.tar.zst",
						SizeBytes: 20_000_000,
						SHA256:    shaVoice,
						Format:    "tar.zst",
						ExtractTo: "extensions/voice",
					},
				},
			},
			{
				ID:              "computer-use",
				Label:           "Computer-Use & Browser Agent",
				Mode:            ModeExpert,
				Required:        false,
				DefaultSelected: &optFalse,
				ExtractTo:       "extensions/computer-use",
				Targets: map[string]ComponentTarget{
					"darwin-arm64": {
						URL:       "download/packs-v0.9.0/LingerX-0.9.0-optional-computer-use-darwin-arm64.tar.zst",
						SizeBytes: 30_000_000,
						SHA256:    shaCua,
						Format:    "tar.zst",
						ExtractTo: "extensions/computer-use",
					},
				},
			},
			{
				ID:              "windows-shell",
				Label:           "Windows Expert Shell Pack",
				Mode:            ModeExpert,
				Required:        false,
				DefaultSelected: &optFalse,
				ExtractTo:       "extensions/windows-shell",
				Targets: map[string]ComponentTarget{
					"win32-x64": {
						URL:       "download/packs-v0.9.0/LingerX-0.9.0-optional-windows-shell-win32-x64.tar.zst",
						SizeBytes: 40_000_000,
						SHA256:    shaShell,
						Format:    "tar.zst",
						ExtractTo: "extensions/windows-shell",
					},
				},
			},
		},
	}

	raw, err := json.Marshal(doc)
	if err != nil {
		t.Fatal(err)
	}
	verified, err := VerifyAndParse(raw, signBytes(priv, raw), VerifyOptions{PublicKeyPEM: pubPEM})
	if err != nil {
		t.Fatalf("VerifyAndParse failed: %v", err)
	}

	// Direct --manifest-url pointing at a versioned tag recovers the `/releases/` feed root.
	direct, err := ResolveDirectManifestURLs(
		"https://github.com/oldwinter/linger/releases/download/v0.9.0/manifest.json",
		"",
		"",
	)
	if err != nil {
		t.Fatalf("ResolveDirectManifestURLs failed: %v", err)
	}
	if direct.FeedBase != "https://github.com/oldwinter/linger/releases/" {
		t.Fatalf("expected FeedBase https://github.com/oldwinter/linger/releases/, got %q", direct.FeedBase)
	}

	macAvailable, err := verified.AvailableComponents("darwin-arm64", direct.FeedBase, false)
	if err != nil {
		t.Fatalf("mac AvailableComponents failed: %v", err)
	}
	macExpert, err := SelectComponents(macAvailable, ModeExpert, nil)
	if err != nil {
		t.Fatalf("mac SelectComponents failed: %v", err)
	}
	if len(macExpert) != 3 {
		t.Fatalf("expected 3 mac expert components, got %d", len(macExpert))
	}
	wantMacURLs := map[string]string{
		"core":         "https://github.com/oldwinter/linger/releases/download/packs-v0.9.0/LingerX-0.9.0-macos-arm64.app.tar.zst",
		"voice":        "https://github.com/oldwinter/linger/releases/download/packs-v0.9.0/LingerX-0.9.0-optional-voice-darwin-arm64.tar.zst",
		"computer-use": "https://github.com/oldwinter/linger/releases/download/packs-v0.9.0/LingerX-0.9.0-optional-computer-use-darwin-arm64.tar.zst",
	}
	for _, c := range macExpert {
		if want := wantMacURLs[c.ID]; c.URL != want {
			t.Fatalf("mac component %s URL = %q, want %q", c.ID, c.URL, want)
		}
	}

	winAvailable, err := verified.AvailableComponents("win32-x64", direct.FeedBase, false)
	if err != nil {
		t.Fatalf("win AvailableComponents failed: %v", err)
	}
	winExpert, err := SelectComponents(winAvailable, ModeExpert, nil)
	if err != nil {
		t.Fatalf("win SelectComponents failed: %v", err)
	}
	wantWinURLs := map[string]string{
		"core":          "https://github.com/oldwinter/linger/releases/download/v0.9.0/LingerX-0.9.0-windows-x64-portable.zip",
		"voice":         "https://github.com/oldwinter/linger/releases/download/packs-v0.9.0/LingerX-0.9.0-optional-voice-win32-x64.tar.zst",
		"windows-shell": "https://github.com/oldwinter/linger/releases/download/packs-v0.9.0/LingerX-0.9.0-optional-windows-shell-win32-x64.tar.zst",
	}
	for _, c := range winExpert {
		if want := wantWinURLs[c.ID]; c.URL != want {
			t.Fatalf("win component %s URL = %q, want %q", c.ID, c.URL, want)
		}
	}
}
