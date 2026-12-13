package audit

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/simplexai-labs/linger/apps/web-installer/internal/manifest"
	"github.com/simplexai-labs/linger/apps/web-installer/internal/mirror"
)

func TestBuildAndFormatTransparentPlan(t *testing.T) {
	verified := &manifest.Verified{
		Schema:               3,
		Version:              "0.5.0",
		Channel:              "stable",
		PublicKeyFingerprint: strings.Repeat("f", 64),
		UsesBuiltInKey:       true,
	}
	comps := []manifest.ResolvedComponent{
		{
			ID:        "core",
			Label:     "LingerX Core",
			Mode:      manifest.ModeSimple,
			Required:  true,
			Version:   "0.5.0",
			Format:    "tar.zst",
			URL:       "https://cdn.example.com/linger/core.tar.zst",
			Mirrors:   []string{"https://cn.example.cn/linger/core.tar.zst"},
			SizeBytes: 5 * 1024 * 1024,
			SHA256:    strings.Repeat("a", 64),
			ExtractTo: ".",
			Target:    "darwin-arm64",
		},
	}
	plan := BuildPlan(
		"https://github.com/oldwinter/linger/releases/latest/download/manifest.json",
		verified,
		manifest.ModeSimple,
		mirror.ModeAuto,
		"darwin-arm64",
		"/Applications/LingerX.app",
		comps,
		nil,
	)

	rendered := FormatPlan(plan)
	for _, needle := range []string{
		"Ed25519 OK",
		"cdn.example.com",
		"https://cdn.example.com/linger/core.tar.zst",
		"https://cn.example.cn/linger/core.tar.zst",
		"5.00 MiB",
		strings.Repeat("a", 64),
		"Only the URLs listed above will be contacted",
	} {
		if !strings.Contains(rendered, needle) {
			t.Errorf("rendered transparent plan missing %q:\n%s", needle, rendered)
		}
	}
}

func TestRecorderPersistsAuditFile(t *testing.T) {
	rec := NewRecorder("0.1.0", "linux-x64", manifest.ModeSimple, mirror.ModeAuto, "/tmp/lingerx")
	rec.RecordManifest(ManifestAudit{
		URL:                  "https://github.com/oldwinter/linger/releases/latest/download/manifest.json",
		SignatureURL:         "https://github.com/oldwinter/linger/releases/latest/download/manifest.json.sig",
		Domain:               "github.com",
		Schema:               2,
		Version:              "0.5.0",
		Channel:              "stable",
		SHA256:               strings.Repeat("1", 64),
		Ed25519Verified:      true,
		PublicKeyFingerprint: strings.Repeat("2", 64),
		UsesBuiltInKey:       true,
	})
	rec.RecordNetworkEvent("https://github.com/oldwinter/linger/releases/latest/download/manifest.json", "manifest", "complete", 64, 512, true)
	rec.RecordComponent(ComponentAudit{
		ID:             "core",
		Label:          "LingerX Core",
		Mode:           manifest.ModeSimple,
		Required:       true,
		Version:        "0.5.0",
		URL:            "https://github.com/oldwinter/linger/releases/download/v0.5.0/core.tar.zst",
		Domain:         "github.com",
		SizeBytes:      1024,
		ExpectedSHA256: strings.Repeat("3", 64),
		ActualSHA256:   strings.Repeat("3", 64),
		SHA256Verified: true,
		Status:         "installed",
	})

	finalRec := rec.Finalize("installed", nil)
	auditPath := filepath.Join(t.TempDir(), "installer", "install-audit.json")
	if err := WriteFile(auditPath, finalRec); err != nil {
		t.Fatalf("WriteFile failed: %v", err)
	}
	raw, err := os.ReadFile(auditPath)
	if err != nil {
		t.Fatal(err)
	}
	var parsed Record
	if err := json.Unmarshal(raw, &parsed); err != nil {
		t.Fatalf("unmarshal audit record failed: %v", err)
	}
	if parsed.Schema != AuditSchema || parsed.Status != "installed" || !parsed.Manifest.Ed25519Verified {
		t.Fatalf("unexpected persisted audit record: %+v", parsed)
	}
	if len(parsed.NetworkEvents) != 1 || parsed.NetworkEvents[0].Source != "web-installer" {
		t.Fatalf("unexpected network events: %+v", parsed.NetworkEvents)
	}
}
