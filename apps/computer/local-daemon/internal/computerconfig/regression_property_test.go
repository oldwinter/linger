package computerconfig

import (
	"strings"
	"testing"

	"pgregory.net/rapid"
)

func propGenEnvName(t *rapid.T) string {
	return rapid.OneOf(
		rapid.SampledFrom([]string{
			"PATH", "HOME", "TMPDIR", "USER", "SHELL", "LANG", "TZ", "TERM",
			"HTTP_PROXY", "HTTPS_PROXY", "SSL_CERT_FILE",
			"CODEX_HOME", "CLAUDE_CONFIG_DIR", "PI_CODING_AGENT_DIR",
			"LC_ALL", "LC_CTYPE", "lc_messages", "Lc_Time",
			"OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY",
			"CURSOR_API_KEY", "OPENCODE_API_KEY", "HERMES_API_KEY",
			"AWS_SECRET_ACCESS_KEY", "GITHUB_TOKEN", "NPM_TOKEN", "DATABASE_URL",
			"LINGER_TOKEN", "linger_secret", "RUNNER_GATEWAY_TOKEN", "runner_gateway_url",
			"MIRROR_SECRET", "mirror_key", "TEAMHUB_API_KEY", "teamhub_token",
			"SERVICE_TOKEN", "service_token", "CUSTOM_SAFE_VAR", "my_app_flag_2",
		}),
		rapid.StringMatching(`^[A-Za-z_][A-Za-z0-9_]{0,20}$`),
	).Draw(t, "envName")
}

func propGenInvalidEnvPassthroughEntry(t *rapid.T) string {
	return rapid.OneOf(
		rapid.SampledFrom([]string{
			"",
			" ",
			"\t",
			" FOO",
			"FOO ",
			"FOO\n",
			"1ABC",
			"FOO-BAR",
			"FOO.BAR",
			"FOO=BAR",
			"FOO BAR",
			"LINGER_SECRET",
			"linger_api_key",
			"RUNNER_GATEWAY_SECRET",
			"runner_gateway_auth",
			"MIRROR_TOKEN",
			"mirror_endpoint",
			"TEAMHUB_TOKEN",
			"teamhub_url",
			"SERVICE_TOKEN",
			"service_token",
		}),
		rapid.StringMatching(`^[0-9][A-Za-z0-9_]{0,8}$`),
		rapid.StringMatching(`^[A-Za-z_][A-Za-z0-9_]{0,6}[-.= ][A-Za-z0-9_]{1,6}$`),
		rapid.Custom(func(t *rapid.T) string {
			prefix := rapid.SampledFrom([]string{
				"LINGER_", "linger_", "LiNgEr_",
				"RUNNER_GATEWAY_", "runner_gateway_",
				"MIRROR_", "mirror_",
				"TEAMHUB_", "teamhub_",
			}).Draw(t, "cpPrefix")
			suffix := rapid.StringMatching(`^[A-Za-z0-9_]{1,10}$`).Draw(t, "cpSuffix")
			return prefix + suffix
		}),
	).Draw(t, "invalidEntry")
}

// TestPropertySubprocessMinimalEnvironmentAllowlist verifies commit bdee29b37
// (subprocess-minimal-environment-allowlist).
func TestPropertySubprocessMinimalEnvironmentAllowlist(t *testing.T) {
	t.Run("ValidateEnvPassthrough", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			validCount := rapid.IntRange(0, 8).Draw(t, "validCount")
			valid := make([]string, 0, validCount)
			for range validCount {
				name := rapid.StringMatching(`^[A-Za-z_][A-Za-z0-9_]{0,16}$`).Draw(t, "validCandidate")
				if isControlPlaneKey(strings.ToUpper(name)) {
					name = "APP_" + name
				}
				valid = append(valid, name)
			}
			if err := ValidateEnvPassthrough(valid); err != nil {
				t.Fatalf("ValidateEnvPassthrough(%q) unexpectedly failed: %v", valid, err)
			}

			// Injecting any single invalid or control-plane entry must fail validation.
			bad := propGenInvalidEnvPassthroughEntry(t)
			pos := rapid.IntRange(0, len(valid)).Draw(t, "insertPos")
			withBad := make([]string, 0, len(valid)+1)
			withBad = append(withBad, valid[:pos]...)
			withBad = append(withBad, bad)
			withBad = append(withBad, valid[pos:]...)
			if err := ValidateEnvPassthrough(withBad); err == nil {
				t.Fatalf("ValidateEnvPassthrough(%q) succeeded with invalid entry %q", withBad, bad)
			}
		})
	})

	t.Run("RuntimeEnvironmentAndForRuntime", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			gatewayToken := rapid.OneOf(
				rapid.Just(""),
				rapid.StringMatching(`^gw-tok-[a-z0-9]{8,24}$`),
			).Draw(t, "gatewayToken")

			numEntries := rapid.IntRange(0, 24).Draw(t, "numEntries")
			source := make(map[string]string, numEntries)
			for range numEntries {
				k := propGenEnvName(t)
				var v string
				if gatewayToken != "" && rapid.Bool().Draw(t, "useGatewayTokenVal") {
					v = gatewayToken
				} else {
					v = rapid.StringMatching(`^[A-Za-z0-9_/:.,-]{0,24}$`).Draw(t, "envVal")
				}
				source[k] = v
			}

			// Check base RuntimeEnvironment allowlist & stripping invariants.
			base := RuntimeEnvironment(source, gatewayToken)
			for k, v := range source {
				upper := strings.ToUpper(k)
				expectedKeep := !isControlPlaneKey(upper) &&
					(gatewayToken == "" || v != gatewayToken) &&
					isAllowedBaseRuntimeKey(upper)
				got, ok := base[k]
				if ok != expectedKeep {
					t.Fatalf("RuntimeEnvironment key=%q upper=%q val=%q: got present=%v want %v", k, upper, v, ok, expectedKeep)
				}
				if ok && got != v {
					t.Fatalf("RuntimeEnvironment mutated value for %q: got %q want %q", k, got, v)
				}
			}
			for k, v := range base {
				if isControlPlaneKey(strings.ToUpper(k)) {
					t.Fatalf("RuntimeEnvironment leaked control-plane key %q", k)
				}
				if gatewayToken != "" && v == gatewayToken {
					t.Fatalf("RuntimeEnvironment leaked gatewayToken in key %q", k)
				}
			}

			// Check RuntimeEnvironmentForRuntime with arbitrary runtime type and explicit passthroughs.
			rtType := rapid.SampledFrom([]string{
				"", "codex", "CODEX", " claude ", "antigravity", "gemini",
				"cursor", "opencode", "hermes", "pi", "unknown-runtime",
			}).Draw(t, "runtimeType")
			passCount := rapid.IntRange(0, 8).Draw(t, "passCount")
			passthrough := make([]string, 0, passCount)
			for range passCount {
				entry := rapid.OneOf(
					rapid.Custom(propGenEnvName),
					rapid.Custom(propGenInvalidEnvPassthroughEntry),
				).Draw(t, "passthroughEntry")
				passthrough = append(passthrough, entry)
			}

			scoped := RuntimeEnvironmentForRuntime(source, gatewayToken, rtType, passthrough)

			// Compute expected allowed extra keys independently.
			expectedExtra := make(map[string]struct{})
			for _, k := range runtimeAuthKeyAllowlist[strings.ToLower(strings.TrimSpace(rtType))] {
				expectedExtra[strings.ToUpper(k)] = struct{}{}
			}
			for _, raw := range passthrough {
				trimmed := strings.TrimSpace(raw)
				if !isValidEnvVarName(trimmed) {
					continue
				}
				upper := strings.ToUpper(trimmed)
				if isControlPlaneKey(upper) {
					continue
				}
				expectedExtra[upper] = struct{}{}
			}

			for k, v := range source {
				upper := strings.ToUpper(k)
				forbidden := isControlPlaneKey(upper) || (gatewayToken != "" && v == gatewayToken)
				_, inExtra := expectedExtra[upper]
				wantPresent := !forbidden && (isAllowedBaseRuntimeKey(upper) || inExtra)
				got, ok := scoped[k]
				if ok != wantPresent {
					t.Fatalf("RuntimeEnvironmentForRuntime(rt=%q) key=%q: got present=%v want %v", rtType, k, ok, wantPresent)
				}
				if ok && got != v {
					t.Fatalf("RuntimeEnvironmentForRuntime mutated value for %q: got %q want %q", k, got, v)
				}
			}
			for k, v := range scoped {
				if isControlPlaneKey(strings.ToUpper(k)) {
					t.Fatalf("RuntimeEnvironmentForRuntime leaked control-plane key %q", k)
				}
				if gatewayToken != "" && v == gatewayToken {
					t.Fatalf("RuntimeEnvironmentForRuntime leaked gatewayToken in key %q", k)
				}
			}
		})
	})
}
