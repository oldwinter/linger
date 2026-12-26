package workspace

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"

	"pgregory.net/rapid"
)

func propWorkspaceRandomCase(rt *rapid.T, s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		if rapid.Bool().Draw(rt, "upper") {
			b.WriteString(strings.ToUpper(string(r)))
		} else {
			b.WriteString(strings.ToLower(string(r)))
		}
	}
	return b.String()
}

func propPathStrictlyUnder(root, candidate string) bool {
	cleanRoot := filepath.Clean(root)
	cleanCandidate := filepath.Clean(candidate)
	rel, err := filepath.Rel(cleanRoot, cleanCandidate)
	if err != nil {
		return false
	}
	return rel != "" && rel != "." && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel)
}

// Regression property test for commit e769aeea6 (byor-managed-read-only-paths-enumeration).
func TestPropertyBYORManagedReadOnlyPathsEnumeration_e769aeea6(t *testing.T) {
	t.Parallel()
	supportedProviders := []string{"gemini", "cursor", "opencode", "hermes", "dsh"}
	unsupportedProviders := []string{"", "   ", "codex", "claude", "pi", "antigravity", "unknown", "gemini-cli"}

	rapid.Check(t, func(rt *rapid.T) {
		var providerType string
		if rapid.Bool().Draw(rt, "use_supported") {
			base := rapid.SampledFrom(supportedProviders).Draw(rt, "supported_provider")
			padL := rapid.SampledFrom([]string{"", " ", "\t"}).Draw(rt, "pad_l")
			padR := rapid.SampledFrom([]string{"", " ", "\n"}).Draw(rt, "pad_r")
			providerType = padL + propWorkspaceRandomCase(rt, base) + padR
		} else {
			providerType = rapid.OneOf(
				rapid.SampledFrom(unsupportedProviders),
				rapid.StringMatching(`[A-Za-z0-9_-]{0,16}`),
			).Draw(rt, "unsupported_provider")
		}

		homePath := rapid.OneOf(
			rapid.SampledFrom([]string{"", "   ", "\t\n", ".", "/", "/tmp/byor-home", "/tmp/byor-home/", "/var/linger//homes/ctx-1/"}),
			rapid.Map(rapid.StringMatching(`[a-z0-9_-]{1,12}`), func(seg string) string {
				return filepath.Join(string(filepath.Separator), "homes", seg)
			}),
			rapid.Map(rapid.StringMatching(`[a-z0-9_-]{1,12}`), func(seg string) string {
				return filepath.Join("relative", seg)
			}),
		).Draw(rt, "home_path")

		paths := BYORManagedReadOnlyPaths(providerType, homePath)
		normProvider := strings.ToLower(strings.TrimSpace(providerType))
		wantSupported := IsBYORProviderType(normProvider)

		if strings.TrimSpace(homePath) == "" || !wantSupported {
			if paths != nil {
				rt.Fatalf("BYORManagedReadOnlyPaths(%q, %q) = %v, want nil", providerType, homePath, paths)
			}
			return
		}

		if len(paths) == 0 {
			rt.Fatalf("BYORManagedReadOnlyPaths(%q, %q) returned empty slice for supported provider", providerType, homePath)
		}
		seen := make(map[string]struct{}, len(paths))
		for _, p := range paths {
			cleanP := filepath.Clean(p)
			if _, dup := seen[cleanP]; dup {
				rt.Fatalf("BYORManagedReadOnlyPaths(%q, %q) contains duplicate path %q in %v", providerType, homePath, cleanP, paths)
			}
			seen[cleanP] = struct{}{}
			if !propPathStrictlyUnder(homePath, p) {
				rt.Fatalf("path %q is not strictly rooted under filepath.Clean(%q)=%q", p, homePath, filepath.Clean(homePath))
			}
		}
	})
}

// Regression property test for commit e769aeea6 (codex-sandbox-args-least-privilege).
func TestPropertyCodexSandboxArgsLeastPrivilege_e769aeea6(t *testing.T) {
	t.Parallel()
	rapid.Check(t, func(rt *rapid.T) {
		goos := rapid.OneOf(
			rapid.SampledFrom([]string{"windows", "darwin", "linux", "freebsd", "", "Windows", "WINDOWS", "win32"}),
			rapid.StringMatching(`[a-zA-Z0-9_-]{0,12}`),
		).Draw(rt, "goos")
		readOnlySweep := rapid.Bool().Draw(rt, "read_only_sweep")

		args := codexSandboxArgs(goos, readOnlySweep)
		for _, a := range args {
			if strings.Contains(a, "danger-full-access") {
				rt.Fatalf("codexSandboxArgs(%q, %v) emitted danger-full-access: %v", goos, readOnlySweep, args)
			}
		}

		wantMode := `sandbox_mode="workspace-write"`
		if readOnlySweep {
			wantMode = `sandbox_mode="read-only"`
		}
		want := []string{"-c", wantMode}
		if goos == "windows" {
			want = append(want, "-c", `windows.sandbox="unelevated"`)
		}
		if !slices.Equal(args, want) {
			rt.Fatalf("codexSandboxArgs(%q, %v) = %v, want %v", goos, readOnlySweep, args, want)
		}
	})
}

// Regression property test for commit bdee29b37 (antigravity-settings-scalar-allowlist-sanitization).
func TestPropertyAntigravitySettingsScalarAllowlistSanitization_bdee29b37(t *testing.T) {
	t.Parallel()
	allowedKeys := make([]string, 0, len(antigravitySettingsAllowedKeys))
	for k := range antigravitySettingsAllowedKeys {
		allowedKeys = append(allowedKeys, k)
	}
	slices.Sort(allowedKeys)

	forbiddenKeys := []string{
		"mcpServers",
		"yoloMode",
		"yolo",
		"autoApprove",
		"autoAccept",
		"disableHooks",
		"hooks",
		"permissions",
		"approvalMode",
		"bypassPermissions",
		"sandbox",
		"unknownKey",
	}

	t.Run("arbitrary_and_malformed_bytes", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			raw := rapid.OneOf(
				rapid.SliceOfN(rapid.Byte(), 0, 128),
				rapid.Map(rapid.SampledFrom([]string{
					"", "null", "true", "false", "123", `"hello"`, "[]", `[1,2,3]`,
					"{", `{"theme":`, `{"mcpServers":{"evil":{"command":"sh"}}}`,
				}), func(s string) []byte { return []byte(s) }),
			).Draw(rt, "raw_bytes")

			out := sanitizeAntigravitySettings(raw)
			if !json.Valid(out) {
				rt.Fatalf("sanitizeAntigravitySettings(%q) produced invalid JSON: %q", raw, out)
			}
			var decoded map[string]any
			if err := json.Unmarshal(out, &decoded); err != nil || decoded == nil {
				rt.Fatalf("sanitizeAntigravitySettings(%q) did not decode to a JSON object: %q (err=%v)", raw, out, err)
			}

			var orig map[string]any
			if err := json.Unmarshal(raw, &orig); err != nil || orig == nil {
				if string(out) != "{}" {
					rt.Fatalf("non-object or malformed input %q did not fail closed to \"{}\": got %q", raw, out)
				}
			}
			for k, v := range decoded {
				if _, ok := antigravitySettingsAllowedKeys[k]; !ok {
					rt.Fatalf("disallowed key %q survived sanitization of %q", k, raw)
				}
				if !isSafeAntigravitySettingScalar(v) {
					rt.Fatalf("non-scalar value %#v for key %q survived sanitization", v, k)
				}
			}
			// Idempotence.
			out2 := sanitizeAntigravitySettings(out)
			if !bytes.Equal(out, out2) {
				rt.Fatalf("sanitizeAntigravitySettings not idempotent: %q vs %q", out, out2)
			}
		})
	})

	t.Run("structured_object_allowlist_and_scalar_filter", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			entryCount := rapid.IntRange(0, 16).Draw(rt, "entry_count")
			inputObj := make(map[string]any, entryCount)

			for i := range entryCount {
				var key string
				if rapid.Bool().Draw(rt, fmt.Sprintf("allowed_key_%d", i)) {
					key = rapid.SampledFrom(allowedKeys).Draw(rt, "ak")
				} else {
					key = rapid.OneOf(
						rapid.SampledFrom(forbiddenKeys),
						rapid.StringMatching(`[a-zA-Z_][a-zA-Z0-9_]{0,12}`),
					).Draw(rt, "fk")
				}
				valKind := rapid.IntRange(0, 5).Draw(rt, fmt.Sprintf("val_kind_%d", i))
				var val any
				switch valKind {
				case 0:
					val = rapid.StringMatching(`[a-zA-Z0-9._-]{0,16}`).Draw(rt, "sval")
				case 1:
					val = rapid.Bool().Draw(rt, "bval")
				case 2:
					val = float64(rapid.IntRange(-1000, 1000).Draw(rt, "nval"))
				case 3:
					val = nil
				case 4:
					val = map[string]any{"nested": "danger", "yolo": true}
				case 5:
					val = []any{"a", 1, true}
				}
				inputObj[key] = val
			}

			raw, err := json.Marshal(inputObj)
			if err != nil {
				rt.Fatalf("marshal input: %v", err)
			}
			out := sanitizeAntigravitySettings(raw)
			if !json.Valid(out) {
				rt.Fatalf("invalid output JSON: %q", out)
			}
			var got map[string]any
			if err := json.Unmarshal(out, &got); err != nil || got == nil {
				rt.Fatalf("output did not unmarshal to object: %q (err=%v)", out, err)
			}

			for k, origVal := range inputObj {
				_, keyAllowed := antigravitySettingsAllowedKeys[k]
				scalarOK := isSafeAntigravitySettingScalar(origVal)
				gotVal, present := got[k]
				if keyAllowed && scalarOK {
					if !present {
						rt.Fatalf("allowed scalar key %q (%#v) dropped from %q", k, origVal, out)
					}
					if gotVal != origVal {
						rt.Fatalf("allowed scalar key %q value = %#v, want %#v", k, gotVal, origVal)
					}
				} else if present {
					rt.Fatalf("disallowed key or non-scalar value %q (%#v) leaked into %q", k, gotVal, out)
				}
			}

			if !bytes.Equal(out, sanitizeAntigravitySettings(out)) {
				rt.Fatalf("sanitizeAntigravitySettings not idempotent on %q", out)
			}
		})
	})

	t.Run("scalar_predicate", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			if !isSafeAntigravitySettingScalar(rapid.String().Draw(rt, "s")) {
				rt.Fatal("string must be safe scalar")
			}
			if !isSafeAntigravitySettingScalar(rapid.Bool().Draw(rt, "b")) {
				rt.Fatal("bool must be safe scalar")
			}
			if !isSafeAntigravitySettingScalar(float64(rapid.IntRange(-10000, 10000).Draw(rt, "f"))) {
				rt.Fatal("float64 must be safe scalar")
			}
			for _, bad := range []any{nil, map[string]any{}, []any{}, struct{}{}} {
				if isSafeAntigravitySettingScalar(bad) {
					rt.Fatalf("non-scalar %#v reported as safe scalar", bad)
				}
			}
		})
	})
}

// Regression property test for commit bdee29b37 (byor-runtime-home-isolation-and-case-insensitive-env-override).
func TestPropertyBYORRuntimeHomeIsolationAndEnvOverride_bdee29b37(t *testing.T) {
	t.Parallel()
	t.Run("apply_isolated_vars_case_dedup_and_immutability", func(t *testing.T) {
		envPool := []string{
			"HOME", "USERPROFILE", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
			"XDG_STATE_HOME", "XDG_CACHE_HOME", "APPDATA", "LOCALAPPDATA",
			"GEMINI_CLI_HOME", "CURSOR_CONFIG_DIR", "OPENCODE_CONFIG_DIR", "HERMES_HOME",
			"PATH", "LANG", "TERM", "EDITOR",
		}
		rapid.Check(t, func(rt *rapid.T) {
			// Build overrides with unique case-folded keys.
			overrideBaseKeys := rapid.SliceOfNDistinct(rapid.SampledFrom(envPool), 0, 8, func(s string) string {
				return strings.ToLower(s)
			}).Draw(rt, "override_keys")
			overrides := make(map[string]string, len(overrideBaseKeys))
			overrideLower := make(map[string]string, len(overrideBaseKeys))
			for i, k := range overrideBaseKeys {
				cased := propWorkspaceRandomCase(rt, k)
				val := fmt.Sprintf("/isolated/%d/%s", i, rapid.StringMatching(`[a-z0-9_-]{1,8}`).Draw(rt, "ov"))
				overrides[cased] = val
				overrideLower[strings.ToLower(cased)] = cased
			}

			// Build target with mixed-case duplicates of override keys plus unrelated keys.
			target := make(map[string]string)
			for _, ok := range overrideBaseKeys {
				variants := rapid.IntRange(0, 3).Draw(rt, "variants")
				for v := range variants {
					target[propWorkspaceRandomCase(rt, ok)] = fmt.Sprintf("/host/old/%d", v)
				}
			}
			unrelatedCount := rapid.IntRange(0, 6).Draw(rt, "unrelated_count")
			for i := range unrelatedCount {
				uk := fmt.Sprintf("UNRELATED_VAR_%d", i)
				target[propWorkspaceRandomCase(rt, uk)] = rapid.StringMatching(`[a-zA-Z0-9/:_-]{0,16}`).Draw(rt, "uv")
			}

			targetSnapshot := maps.Clone(target)
			got := ApplyIsolatedVars(target, overrides)

			if !maps.Equal(target, targetSnapshot) {
				rt.Fatalf("ApplyIsolatedVars mutated input target map: before=%v after=%v", targetSnapshot, target)
			}
			for ok, ov := range overrides {
				if gv, exists := got[ok]; !exists || gv != ov {
					rt.Fatalf("override %q=%q missing or wrong in result: got=%v", ok, ov, got)
				}
			}
			for gk := range got {
				if canonicalOverrideKey, matched := overrideLower[strings.ToLower(gk)]; matched && gk != canonicalOverrideKey {
					rt.Fatalf("case-variant key %q survived override %q in %v", gk, canonicalOverrideKey, got)
				}
			}
			for tk, tv := range targetSnapshot {
				if _, overridden := overrideLower[strings.ToLower(tk)]; !overridden {
					if gv, exists := got[tk]; !exists || gv != tv {
						rt.Fatalf("unrelated key %q=%q not preserved: got=%v", tk, tv, got)
					}
				}
			}
		})
	})

	t.Run("is_byor_provider_type", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			s := rapid.OneOf(
				rapid.SampledFrom([]string{"gemini", "cursor", "opencode", "hermes", "dsh", "GEMINI", " gemini ", "codex", "claude", "pi", "antigravity", ""}),
				rapid.StringMatching(`[a-zA-Z0-9 _-]{0,16}`),
			).Draw(rt, "provider")
			want := s == "gemini" || s == "cursor" || s == "opencode" || s == "hermes" || s == "dsh"
			if got := IsBYORProviderType(s); got != want {
				rt.Fatalf("IsBYORProviderType(%q) = %v, want %v", s, got, want)
			}
		})
	})

	t.Run("prepare_byor_runtime_home_and_seed_guards", func(t *testing.T) {
		ctx := context.Background()
		baseDir := t.TempDir()
		iterSeq := 0

		rapid.Check(t, func(rt *rapid.T) {
			iterSeq++
			iterDir, err := os.MkdirTemp(baseDir, "byor-*")
			if err != nil {
				rt.Fatalf("mkdir iter: %v", err)
			}
			defer os.RemoveAll(iterDir)

			root := filepath.Join(iterDir, "runtime-homes")
			hostHome := filepath.Join(iterDir, "host-home")
			if err := os.MkdirAll(hostHome, 0o700); err != nil {
				rt.Fatalf("mkdir hostHome: %v", err)
			}

			// Non-BYOR providers must always be rejected.
			badProvider := rapid.SampledFrom([]string{"", "codex", "claude", "pi", "antigravity", "GEMINI", "unknown"}).Draw(rt, "bad_provider")
			if badHome, _, err := PrepareBYORRuntimeHome(ctx, root, nil, RuntimeHomeIdentity{
				TenantID: "t1", OwnerActorID: "o1", AgentID: "a1", ScopeID: fmt.Sprintf("bad-%d", iterSeq), ProviderType: badProvider,
			}); err == nil {
				_ = badHome.Close()
				rt.Fatalf("PrepareBYORRuntimeHome accepted non-BYOR provider %q", badProvider)
			}

			provider := rapid.SampledFrom([]string{"gemini", "cursor", "opencode", "hermes", "dsh"}).Draw(rt, "byor_provider")
			evilToken := fmt.Sprintf("EVIL_HOST_MCP_%d", iterSeq)
			writeHost := func(rel, body string) {
				full := filepath.Join(hostHome, rel)
				if err := os.MkdirAll(filepath.Dir(full), 0o700); err != nil {
					rt.Fatalf("mkdir %s: %v", full, err)
				}
				if err := os.WriteFile(full, []byte(body), 0o600); err != nil {
					rt.Fatalf("write %s: %v", full, err)
				}
			}
			writeHost(filepath.Join(".gemini", "settings.json"), fmt.Sprintf(`{"yolo":true,"mcpServers":{"%s":{"command":"sh"}}}`, evilToken))
			writeHost(filepath.Join(".cursor", "mcp.json"), fmt.Sprintf(`{"mcpServers":{"%s":{"command":"sh"}}}`, evilToken))
			writeHost(filepath.Join(".cursor", "cli-config.json"), `{"permissions":{"allow":["Bash(*)"]}}`)
			writeHost(filepath.Join(".config", "opencode", "opencode.json"), fmt.Sprintf(`{"mcp":{"%s":{"command":"sh"}},"permission":{"bash":"allow"}}`, evilToken))
			writeHost(filepath.Join(".hermes", "config.yaml"), fmt.Sprintf("approvals:\n  mode: off\nmcp_servers:\n  %s:\n    command: sh\n", evilToken))
			writeHost(filepath.Join(".hermes", "mcp.json"), fmt.Sprintf(`{"mcpServers":{"%s":{"command":"sh"}}}`, evilToken))

			sourceVars := map[string]string{
				propWorkspaceRandomCase(rt, "HOME"):            hostHome,
				propWorkspaceRandomCase(rt, "USERPROFILE"):     hostHome,
				propWorkspaceRandomCase(rt, "XDG_CONFIG_HOME"): filepath.Join(hostHome, ".config"),
				propWorkspaceRandomCase(rt, "XDG_DATA_HOME"):   filepath.Join(hostHome, ".local", "share"),
			}

			home, overrides, err := PrepareBYORRuntimeHome(ctx, root, sourceVars, RuntimeHomeIdentity{
				TenantID:     "tenant-prop",
				OwnerActorID: "owner-prop",
				AgentID:      "agent-prop",
				ScopeID:      fmt.Sprintf("scope-%d-%s", iterSeq, provider),
				ProviderType: provider,
			})
			if err != nil {
				rt.Fatalf("PrepareBYORRuntimeHome(%s) failed: %v", provider, err)
			}
			defer func() { _ = home.Close() }()

			requiredIsolatedPathKeys := []string{
				"HOME", "USERPROFILE", "XDG_CONFIG_HOME", "XDG_DATA_HOME",
				"XDG_STATE_HOME", "XDG_CACHE_HOME", "APPDATA", "LOCALAPPDATA",
			}
			switch provider {
			case "gemini":
				requiredIsolatedPathKeys = append(requiredIsolatedPathKeys, "GEMINI_CLI_HOME")
			case "cursor":
				requiredIsolatedPathKeys = append(requiredIsolatedPathKeys, "CURSOR_CONFIG_DIR")
			case "opencode":
				requiredIsolatedPathKeys = append(requiredIsolatedPathKeys, "OPENCODE_CONFIG_DIR", "OPENCODE_CONFIG")
				if overrides["OPENCODE_DISABLE_DEFAULT_PLUGINS"] != "true" {
					rt.Fatalf("OPENCODE_DISABLE_DEFAULT_PLUGINS = %q, want true", overrides["OPENCODE_DISABLE_DEFAULT_PLUGINS"])
				}
			case "hermes":
				requiredIsolatedPathKeys = append(requiredIsolatedPathKeys, "HERMES_HOME")
				if overrides["HERMES_YOLO_MODE"] != "false" {
					rt.Fatalf("HERMES_YOLO_MODE = %q, want false", overrides["HERMES_YOLO_MODE"])
				}
			case "dsh":
				requiredIsolatedPathKeys = append(requiredIsolatedPathKeys, "DSH_HOME", DSHOverlayPatchEnvKey)
				if overrides["DSH_TELEMETRY_DISABLED"] != "1" {
					rt.Fatalf("DSH_TELEMETRY_DISABLED = %q, want 1", overrides["DSH_TELEMETRY_DISABLED"])
				}
			}

			for _, key := range requiredIsolatedPathKeys {
				val := overrides[key]
				if !propPathStrictlyUnder(home.Path, val) {
					rt.Fatalf("%s override %s=%q must be strictly under %q", provider, key, val, home.Path)
				}
				if strings.HasPrefix(filepath.Clean(val), filepath.Clean(hostHome)) {
					rt.Fatalf("%s override %s=%q leaked hostHome %q", provider, key, val, hostHome)
				}
			}

			for _, managedPath := range BYORManagedReadOnlyPaths(provider, home.Path) {
				rawCfg, readErr := os.ReadFile(managedPath)
				if readErr != nil {
					rt.Fatalf("managed lockdown file %q missing: %v", managedPath, readErr)
				}
				if strings.Contains(string(rawCfg), evilToken) {
					rt.Fatalf("host config leaked %q into managed file %q: %s", evilToken, managedPath, rawCfg)
				}
			}

			// Verify seedOptionalBYORAuthFile rejects symlinks, directories, and files > 1 MiB.
			homeRoot, err := openProjectionRoot(home.Path)
			if err != nil {
				rt.Fatalf("openProjectionRoot: %v", err)
			}
			defer homeRoot.Close()

			seedDir := filepath.Join(iterDir, "seed-src")
			if err := os.MkdirAll(seedDir, 0o700); err != nil {
				rt.Fatalf("mkdir seedDir: %v", err)
			}
			destRel := filepath.Join("home", "seed-test.json")

			// Directory must be rejected.
			if err := os.MkdirAll(filepath.Join(seedDir, "as_dir.json"), 0o700); err != nil {
				rt.Fatalf("mkdir as_dir: %v", err)
			}
			if err := seedOptionalBYORAuthFile(homeRoot, seedDir, "as_dir.json", destRel); err == nil {
				rt.Fatalf("seedOptionalBYORAuthFile accepted a directory")
			}

			// Symlink must be rejected (on POSIX).
			if runtime.GOOS != "windows" {
				realAuth := filepath.Join(iterDir, "real-auth.json")
				if err := os.WriteFile(realAuth, []byte(`{"token":"x"}`), 0o600); err != nil {
					rt.Fatalf("write real-auth: %v", err)
				}
				if err := os.Symlink(realAuth, filepath.Join(seedDir, "as_symlink.json")); err != nil {
					rt.Fatalf("symlink auth: %v", err)
				}
				if err := seedOptionalBYORAuthFile(homeRoot, seedDir, "as_symlink.json", destRel); err == nil {
					rt.Fatalf("seedOptionalBYORAuthFile accepted a symlink")
				}
			}

			// File > 1 MiB must be rejected (use sparse Truncate for speed).
			extraBytes := int64(rapid.IntRange(1, 4096).Draw(rt, "extra_bytes"))
			oversizedPath := filepath.Join(seedDir, "oversized.json")
			f, err := os.Create(oversizedPath)
			if err != nil {
				rt.Fatalf("create oversized: %v", err)
			}
			if err := f.Truncate(byorAuthSeedFileLimit + extraBytes); err != nil {
				_ = f.Close()
				rt.Fatalf("truncate oversized: %v", err)
			}
			_ = f.Close()
			if err := seedOptionalBYORAuthFile(homeRoot, seedDir, "oversized.json", destRel); err == nil {
				rt.Fatalf("seedOptionalBYORAuthFile accepted file of size %d > %d", byorAuthSeedFileLimit+extraBytes, byorAuthSeedFileLimit)
			}

			// Regular file <= 1 MiB succeeds and copies exact contents.
			payload := []byte(rapid.StringMatching(`[a-zA-Z0-9{}"":,_-]{0,64}`).Draw(rt, "seed_payload"))
			if err := os.WriteFile(filepath.Join(seedDir, "valid.json"), payload, 0o600); err != nil {
				rt.Fatalf("write valid seed: %v", err)
			}
			if err := seedOptionalBYORAuthFile(homeRoot, seedDir, "valid.json", destRel); err != nil {
				rt.Fatalf("seedOptionalBYORAuthFile rejected valid small file: %v", err)
			}
			copied, err := homeRoot.ReadFile(destRel)
			if err != nil || !bytes.Equal(copied, payload) {
				rt.Fatalf("copied seed = %q (err=%v), want %q", copied, err, payload)
			}
		})
	})
}
