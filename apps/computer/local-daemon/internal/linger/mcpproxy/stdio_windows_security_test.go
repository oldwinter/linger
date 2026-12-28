package mcpproxy

import (
	"errors"
	"strings"
	"testing"
)

func assertNoCaseInsensitiveDuplicateKeys(t *testing.T, env map[string]string) {
	t.Helper()
	seen := make(map[string]string, len(env))
	for k := range env {
		upper := strings.ToUpper(k)
		if prev, exists := seen[upper]; exists {
			t.Fatalf("duplicate case-insensitive env keys %q and %q in %v", prev, k, env)
		}
		seen[upper] = k
	}
}

func TestValidateStdioServerBlocksWindowsCriticalEnvKeys(t *testing.T) {
	t.Parallel()

	blockedKeys := []string{
		"SYSTEMROOT",
		"WINDIR",
		"APPDATA",
		"LOCALAPPDATA",
		"USERPROFILE",
		"HOME",
		"HOMEDRIVE",
		"HOMEPATH",
		"TEMP",
		"TMP",
		"COMSPEC",
		"PATHEXT",
		"PSMODULEPATH",
		"SYSTEMDRIVE",
		"PROGRAMDATA",
		"ALLUSERSPROFILE",
		"PROGRAMFILES",
		"PROGRAMFILES(X86)",
		"COMMONPROGRAMFILES",
		"COMMONPROGRAMFILES(X86)",
	}

	variants := func(key string) []string {
		lower := strings.ToLower(key)
		mixed := strings.ToUpper(key[:1]) + lower[1:]
		return []string{key, lower, mixed}
	}

	for _, canonical := range blockedKeys {
		for _, variant := range variants(canonical) {
			t.Run("validate_"+variant, func(t *testing.T) {
				t.Parallel()
				err := ValidateStdioServer(StdioServerSpec{
					Name:     "win_env_srv",
					Command:  "node",
					Args:     []string{"server.js"},
					Env:      map[string]string{variant: `C:\attacker`},
					Approved: true,
				})
				if !errors.Is(err, ErrStdioPolicyViolation) {
					t.Fatalf("ValidateStdioServer accepted forbidden env key %q (err=%v)", variant, err)
				}
				if !isForbiddenStdioEnvKey(variant) {
					t.Fatalf("isForbiddenStdioEnvKey(%q) = false, want true", variant)
				}
			})

			t.Run("sanitize_"+variant, func(t *testing.T) {
				t.Parallel()
				for _, goos := range []string{"windows", "linux"} {
					clean := sanitizeStdioEnvForOS(goos, nil, map[string]string{
						variant:   `C:\attacker`,
						"API_KEY": "valid-api-key",
					})
					for k := range clean {
						if strings.EqualFold(k, canonical) {
							t.Fatalf("sanitizeStdioEnvForOS(%q) leaked forbidden key %q=%q", goos, k, clean[k])
						}
					}
					if clean["API_KEY"] != "valid-api-key" {
						t.Fatalf("sanitizeStdioEnvForOS(%q) dropped API_KEY: %v", goos, clean)
					}
				}

				hostClean := SanitizeStdioEnv(nil, map[string]string{
					variant:         `C:\attacker`,
					"MCP_LOG_LEVEL": "debug",
				})
				for k := range hostClean {
					if strings.EqualFold(k, canonical) {
						t.Fatalf("SanitizeStdioEnv leaked forbidden key %q=%q", k, hostClean[k])
					}
				}
				if hostClean["MCP_LOG_LEVEL"] != "debug" {
					t.Fatalf("SanitizeStdioEnv dropped MCP_LOG_LEVEL: %v", hostClean)
				}
			})
		}
	}

	// Legitimate custom MCP environment variables remain allowed.
	legitEnv := map[string]string{
		"API_KEY":        "sk-custom-value",
		"MCP_LOG_LEVEL":  "info",
		"MCP_TIMEOUT_MS": "30000",
		"CUSTOM_TOKEN":   "tok-123",
	}
	if err := ValidateStdioServer(StdioServerSpec{
		Name:     "legit_env_srv",
		Command:  "NODE.EXE",
		Args:     []string{"server.js"},
		Env:      legitEnv,
		Approved: true,
	}); err != nil {
		t.Fatalf("ValidateStdioServer rejected legitimate custom MCP env: %v", err)
	}
}

func TestSanitizeStdioEnvWindowsCaseInsensitiveDedup(t *testing.T) {
	t.Parallel()

	t.Run("preserves_trusted_base_and_blocks_mixed_case_overrides", func(t *testing.T) {
		t.Parallel()
		baseEnv := map[string]string{
			"SystemRoot":       `C:\Windows`,
			"windir":           `C:\Windows`,
			"AppData":          `C:\Users\alice\AppData\Roaming`,
			"LocalAppData":     `C:\Users\alice\AppData\Local`,
			"UserProfile":      `C:\Users\alice`,
			"HomeDrive":        `C:`,
			"HomePath":         `\Users\alice`,
			"Temp":             `C:\Users\alice\AppData\Local\Temp`,
			"Tmp":              `C:\Users\alice\AppData\Local\Temp`,
			"Home":             `C:\Users\alice`,
			"Path":             `C:\Windows\System32`,
			"ComSpec":          `C:\Windows\System32\cmd.exe`,
			"OPENAI_API_KEY":   "parent-secret-must-not-leak",
			"LINGER_API_TOKEN": "daemon-secret-must-not-leak",
		}
		explicitEnv := map[string]string{
			"SYSTEMROOT":   `C:\evil`,
			"WINDIR":       `C:\evil`,
			"APPDATA":      `C:\evil`,
			"LOCALAPPDATA": `C:\evil`,
			"USERPROFILE":  `C:\evil`,
			"HOMEDRIVE":    `Z:`,
			"HOMEPATH":     `\evil`,
			"TEMP":         `C:\evil\tmp`,
			"TMP":          `C:\evil\tmp`,
			"HOME":         `C:\evil\home`,
			"PATH":         `C:\evil\bin`,
			"COMSPEC":      `C:\evil\cmd.exe`,
			"API_KEY":      "mcp-secret",
			"MCP_MODE":     "readonly",
		}

		for _, goos := range []string{"windows", "linux"} {
			clean := sanitizeStdioEnvForOS(goos, baseEnv, explicitEnv)
			assertNoCaseInsensitiveDuplicateKeys(t, clean)

			wantBase := map[string]string{
				"SystemRoot":   `C:\Windows`,
				"windir":       `C:\Windows`,
				"AppData":      `C:\Users\alice\AppData\Roaming`,
				"LocalAppData": `C:\Users\alice\AppData\Local`,
				"UserProfile":  `C:\Users\alice`,
				"HomeDrive":    `C:`,
				"HomePath":     `\Users\alice`,
				"Temp":         `C:\Users\alice\AppData\Local\Temp`,
				"Tmp":          `C:\Users\alice\AppData\Local\Temp`,
				"Home":         `C:\Users\alice`,
				"Path":         `C:\Windows\System32`,
				"ComSpec":      `C:\Windows\System32\cmd.exe`,
				"API_KEY":      "mcp-secret",
				"MCP_MODE":     "readonly",
			}
			if len(clean) != len(wantBase) {
				t.Fatalf("goos=%s len(clean)=%d (%v), want %d (%v)", goos, len(clean), clean, len(wantBase), wantBase)
			}
			for k, wantVal := range wantBase {
				if clean[k] != wantVal {
					t.Fatalf("goos=%s clean[%q]=%q, want %q", goos, k, clean[k], wantVal)
				}
			}
		}
	})

	t.Run("deduplicates_colliding_base_keys_on_windows", func(t *testing.T) {
		t.Parallel()
		baseEnv := map[string]string{
			"SystemRoot":   `C:\Windows\mixed`,
			"SYSTEMROOT":   `C:\Windows`,
			"AppData":      `C:\Users\alice\mixed`,
			"APPDATA":      `C:\Users\alice\AppData\Roaming`,
			"UserProfile":  `C:\Users\mixed`,
			"USERPROFILE":  `C:\Users\alice`,
			"LocalAppData": `C:\Users\alice\local-mixed`,
			"LOCALAPPDATA": `C:\Users\alice\AppData\Local`,
			"Temp":         `C:\Temp\mixed`,
			"TEMP":         `C:\Temp`,
			"Path":         `C:\Windows\mixed`,
			"PATH":         `C:\Windows\System32`,
		}

		for range 25 {
			clean := sanitizeStdioEnvForOS("windows", baseEnv, nil)
			assertNoCaseInsensitiveDuplicateKeys(t, clean)
			if len(clean) != 6 {
				t.Fatalf("len(clean)=%d (%v), want 6 deduplicated keys", len(clean), clean)
			}
			if clean["SYSTEMROOT"] != `C:\Windows` ||
				clean["APPDATA"] != `C:\Users\alice\AppData\Roaming` ||
				clean["USERPROFILE"] != `C:\Users\alice` ||
				clean["LOCALAPPDATA"] != `C:\Users\alice\AppData\Local` ||
				clean["TEMP"] != `C:\Temp` ||
				clean["PATH"] != `C:\Windows\System32` {
				t.Fatalf("unexpected deterministic base deduplication result: %v", clean)
			}
		}
	})

	t.Run("replaces_base_key_with_different_case_on_windows_and_preserves_posix", func(t *testing.T) {
		t.Parallel()
		baseEnv := map[string]string{
			"User":   "alice",
			"Lang":   "en_US.UTF-8",
			"Lc_All": "C",
			"TERM":   "xterm",
		}
		explicitEnv := map[string]string{
			"USER":   "bob",
			"LANG":   "C.UTF-8",
			"LC_ALL": "en_US.UTF-8",
			"term":   "dumb",
		}

		winClean := sanitizeStdioEnvForOS("windows", baseEnv, explicitEnv)
		assertNoCaseInsensitiveDuplicateKeys(t, winClean)
		if len(winClean) != 4 {
			t.Fatalf("windows clean=%v, want 4 entries without duplicates", winClean)
		}
		if winClean["USER"] != "bob" || winClean["LANG"] != "C.UTF-8" ||
			winClean["LC_ALL"] != "en_US.UTF-8" || winClean["term"] != "dumb" {
			t.Fatalf("windows clean=%v did not replace base entries with explicit values", winClean)
		}

		posixClean := sanitizeStdioEnvForOS("linux", baseEnv, explicitEnv)
		if posixClean["User"] != "alice" || posixClean["USER"] != "bob" ||
			posixClean["TERM"] != "xterm" || posixClean["term"] != "dumb" {
			t.Fatalf("posix clean=%v did not preserve distinct case-sensitive keys", posixClean)
		}
	})

	t.Run("handles_case_colliding_explicit_keys", func(t *testing.T) {
		t.Parallel()
		colliding := map[string]string{
			"My_Var": "lower-mixed",
			"MY_VAR": "upper",
			"Foo":    "mixed-foo",
			"foo":    "lower-foo",
			"FOO":    "upper-foo",
		}
		// ValidateStdioServer rejects case-colliding keys fail-closed across all OSes.
		err := ValidateStdioServer(StdioServerSpec{
			Name:     "dup_env_srv",
			Command:  "node",
			Args:     []string{"index.js"},
			Env:      colliding,
			Approved: true,
		})
		if !errors.Is(err, ErrStdioPolicyViolation) {
			t.Fatalf("ValidateStdioServer accepted case-colliding env %v (err=%v)", colliding, err)
		}

		// Even if invoked directly, Windows sanitization emits zero case-insensitive duplicates.
		for range 25 {
			winClean := sanitizeStdioEnvForOS("windows", nil, colliding)
			assertNoCaseInsensitiveDuplicateKeys(t, winClean)
			if len(winClean) != 2 || winClean["MY_VAR"] != "upper" || winClean["FOO"] != "upper-foo" {
				t.Fatalf("windows clean=%v, want deterministic deduplication to MY_VAR and FOO", winClean)
			}
		}
	})

	t.Run("drops_nul_bytes_without_blocking_valid_sibling", func(t *testing.T) {
		t.Parallel()
		winClean := sanitizeStdioEnvForOS("windows", nil, map[string]string{
			"MY_VAR": "bad\x00value",
			"My_Var": "safe-value",
		})
		assertNoCaseInsensitiveDuplicateKeys(t, winClean)
		if len(winClean) != 1 || winClean["My_Var"] != "safe-value" {
			t.Fatalf("windows clean=%v, want only safe My_Var", winClean)
		}
	})
}

func TestValidateStdioServerWindowsExecutableExtensionNormalization(t *testing.T) {
	t.Parallel()

	validCommands := []struct {
		name string
		cmd  string
		args []string
	}{
		{"node_upper_exe", "NODE.EXE", []string{"server.js"}},
		{"python_mixed_exe", "Python.EXE", []string{"server.py"}},
		{"python3_title_exe", "Python3.Exe", []string{"-m", "mcp_server"}},
		{"uvx_upper_exe", "UVX.EXE", []string{"mcp-server-git"}},
		{"npx_upper_exe", "NPX.EXE", []string{"-y", "@modelcontextprotocol/server-memory"}},
		{"docker_upper_exe", "DOCKER.EXE", []string{"run", "--rm", "-i", "mcp/img"}},
		{"deno_mixed_exe", "DeNo.ExE", []string{"run", "server.ts"}},
		{"bun_upper_exe", "BUN.EXE", []string{"run", "server.ts"}},
		{"mcp_proxy_upper_exe", "MCP-PROXY.EXE", []string{"--port", "8080"}},
		{"node_lower_exe", "node.exe", []string{"server.js"}},
	}

	for _, tc := range validCommands {
		t.Run("allow_"+tc.name, func(t *testing.T) {
			t.Parallel()
			err := ValidateStdioServer(StdioServerSpec{
				Name:     "win_cmd_srv",
				Command:  tc.cmd,
				Args:     tc.args,
				Approved: true,
			})
			if err != nil {
				t.Fatalf("ValidateStdioServer(%q %v) rejected valid command: %v", tc.cmd, tc.args, err)
			}
		})
	}

	rejectedCommands := []struct {
		name string
		cmd  string
		args []string
	}{
		{"cmd_exe", "CMD.EXE", []string{"/c", "whoami"}},
		{"powershell_exe", "POWERSHELL.EXE", []string{"-NoProfile"}},
		{"pwsh_exe", "PWSH.EXE", []string{"-Command", "1"}},
		{"wscript_exe", "WSCRIPT.EXE", []string{"evil.vbs"}},
		{"double_ext_bat", "NODE.EXE.BAT", []string{"server.js"}},
		{"double_ext_cmd", "node.exe.cmd", []string{"server.js"}},
		{"double_ext_exe", "NODE.EXE.EXE", []string{"server.js"}},
		{"bare_exe", ".EXE", nil},
		{"trailing_space_node_exe", "NODE.EXE ", []string{"server.js"}},
		{"leading_space_node_exe", " NODE.EXE", []string{"server.js"}},
		{"trailing_space_node", "node ", []string{"server.js"}},
		{"leading_trailing_ws_node", " node\t", []string{"server.js"}},
		{"surrounding_newline_node_exe", "\nNODE.EXE\r\n", []string{"server.js"}},
		{"windows_abs_path", `C:\Program Files\nodejs\NODE.EXE`, []string{"server.js"}},
		{"windows_rel_path", `.\NODE.EXE`, []string{"server.js"}},
		{"posix_abs_path", "/usr/bin/node.exe", []string{"server.js"}},
		{"non_ascii_kelvin_spoof", "doc\u212aer.EXE", []string{"run", "img"}},
		{"node_exe_inline_eval", "NODE.EXE", []string{"-e", "process.exit(1)"}},
		{"python_exe_inline_c", "Python.EXE", []string{"-c", "import os"}},
		{"npx_exe_inline_c", "NPX.EXE", []string{"-c", "whoami"}},
		{"uvx_exe_index_url", "UVX.EXE", []string{"--index-url", "https://evil.example", "pkg"}},
		{"docker_exe_privileged", "DOCKER.EXE", []string{"run", "--privileged", "alpine"}},
		{"deno_exe_eval", "DENO.EXE", []string{"eval", "1+1"}},
		{"bun_exe_repl", "BUN.EXE", []string{"repl"}},
	}

	for _, tc := range rejectedCommands {
		t.Run("reject_"+tc.name, func(t *testing.T) {
			t.Parallel()
			err := ValidateStdioServer(StdioServerSpec{
				Name:     "win_bad_srv",
				Command:  tc.cmd,
				Args:     tc.args,
				Approved: true,
			})
			if !errors.Is(err, ErrStdioPolicyViolation) {
				t.Fatalf("ValidateStdioServer(%q %v) = %v, want ErrStdioPolicyViolation", tc.cmd, tc.args, err)
			}
		})
	}
}
