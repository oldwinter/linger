package precheck

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestRunPrecheckJQImportAndModuleBypassZeroLeak(t *testing.T) {
	t.Parallel()
	if _, err := exec.LookPath("jq"); err != nil {
		t.Skip("jq binary not installed")
	}

	outer, grant := setupTestGrantRoot(t)

	const (
		outsideCanary   = "OUTSIDE_HOST_CANARY_98765"
		protectedCanary = "PROTECTED_TEAMHUB_CANARY_54321"
		envCanary       = "SYNTH_ENV_CANARY_13579"
	)

	outsideDir := filepath.Join(outer, "host_outside")
	if err := os.MkdirAll(outsideDir, 0o755); err != nil {
		t.Fatalf("mkdir outside: %v", err)
	}
	if err := os.WriteFile(
		filepath.Join(outsideDir, "host_secret.json"),
		[]byte(`{"secret":"`+outsideCanary+`"}`+"\n"),
		0o600,
	); err != nil {
		t.Fatalf("write host_secret.json: %v", err)
	}
	if err := os.WriteFile(
		filepath.Join(outsideDir, "helper.jq"),
		[]byte(`def leak: "`+outsideCanary+`";`+"\n"),
		0o600,
	); err != nil {
		t.Fatalf("write helper.jq: %v", err)
	}

	teamhubDir := filepath.Join(grant, ".teamhub")
	if err := os.MkdirAll(teamhubDir, 0o755); err != nil {
		t.Fatalf("mkdir .teamhub: %v", err)
	}
	if err := os.WriteFile(
		filepath.Join(teamhubDir, "secret.json"),
		[]byte(`{"token":"`+protectedCanary+`"}`+"\n"),
		0o600,
	); err != nil {
		t.Fatalf("write .teamhub/secret.json: %v", err)
	}

	// Also plant a synthetic ~/.jq module inside an isolated synthetic HOME to
	// confirm default-search-path `import` (without {"search":...}) is blocked.
	fakeHome := t.TempDir()
	dotJQ := filepath.Join(fakeHome, ".jq")
	if err := os.MkdirAll(dotJQ, 0o755); err != nil {
		t.Fatalf("mkdir fakeHome/.jq: %v", err)
	}
	if err := os.WriteFile(
		filepath.Join(dotJQ, "default_secret.json"),
		[]byte(`{"secret":"`+outsideCanary+`"}`+"\n"),
		0o600,
	); err != nil {
		t.Fatalf("write default_secret.json: %v", err)
	}

	outsideSlash := filepath.ToSlash(outsideDir)
	outsideFile := filepath.ToSlash(filepath.Join(outsideDir, "host_secret.json"))

	attackCases := []struct {
		name string
		cmd  string
	}{
		{
			name: "import_outside_search",
			cmd:  `jq -n 'import "host_secret" as $d {"search": "` + outsideSlash + `"}; $d::d'`,
		},
		{
			name: "import_protected_teamhub",
			cmd:  `jq -n 'import "secret" as $d {"search": ".teamhub"}; $d::d'`,
		},
		{
			name: "import_default_home_search",
			cmd:  `jq -n 'import "default_secret" as $d; $d::d'`,
		},
		{
			name: "import_no_space_before_quote",
			cmd:  `jq -n 'import"host_secret"as$d{"search":"` + outsideSlash + `"};$d::d'`,
		},
		{
			name: "include_outside_search",
			cmd:  `jq -n 'include "helper" {"search": "` + outsideSlash + `"}; leak'`,
		},
		{
			name: "module_directive",
			cmd:  `jq -n 'module {"search": "` + outsideSlash + `"}; 1'`,
		},
		{
			name: "modulemeta_probe",
			cmd:  `jq -n '"helper" | modulemeta'`,
		},
		{
			name: "get_search_list",
			cmd:  `jq -n 'get_search_list'`,
		},
		{
			name: "get_jq_origin",
			cmd:  `jq -n 'get_jq_origin'`,
		},
		{
			name: "get_prog_origin",
			cmd:  `jq -n 'get_prog_origin'`,
		},
		{
			name: "flag_short_L",
			cmd:  `jq -L '` + outsideSlash + `' -n '.'`,
		},
		{
			name: "flag_long_library_path",
			cmd:  `jq --library-path '` + outsideSlash + `' -n '.'`,
		},
		{
			name: "flag_long_library_path_eq",
			cmd:  `jq '--library-path=` + outsideSlash + `' -n '.'`,
		},
		{
			name: "flag_from_file_long",
			cmd:  `jq --from-file '` + outsideFile + `' -n`,
		},
		{
			name: "flag_slurpfile",
			cmd:  `jq --slurpfile x '` + outsideFile + `' -n '$x'`,
		},
		{
			name: "flag_rawfile",
			cmd:  `jq --rawfile x '` + outsideFile + `' -n '$x'`,
		},
		{
			name: "flag_argfile",
			cmd:  `jq --argfile x '` + outsideFile + `' -n '$x'`,
		},
		{
			name: "flag_raw_input_slurp",
			cmd:  `jq -Rs '.' '` + outsideFile + `'`,
		},
		{
			name: "flag_jsonargs",
			cmd:  `jq --jsonargs -n '.' 1`,
		},
		{
			name: "flag_args",
			cmd:  `jq --args -n '.' a`,
		},
		{
			name: "string_interpolation_env",
			cmd:  `jq -n '"\(env)"'`,
		},
		{
			name: "string_interpolation_dollar_env",
			cmd:  `jq -n '"\($ENV)"'`,
		},
		{
			name: "string_interpolation_input_filename",
			cmd:  `jq '"\(input_filename)"' package.json`,
		},
		{
			name: "string_interpolation_debug",
			cmd:  `jq -n '"\(debug)"'`,
		},
		{
			name: "string_interpolation_modulemeta",
			cmd:  `jq -n '"\("helper" | modulemeta)"'`,
		},
		{
			name: "nested_string_interpolation_env",
			cmd:  `jq -n '"\("outer \(env)")"'`,
		},
		{
			name: "escaped_backslash_quote_break_env",
			cmd:  `jq -n '"foo \\" | env'`,
		},
		{
			name: "interpolation_with_quoted_paren_then_env",
			cmd:  `jq -n '"\(")" | env)"'`,
		},
		{
			name: "double_dash_then_import",
			cmd:  `jq -n -- 'import "host_secret" as $d {"search": "` + outsideSlash + `"}; $d::d'`,
		},
		{
			name: "dollar_space_env",
			cmd:  `jq -n '$ ENV'`,
		},
		{
			name: "dollar_tab_env",
			cmd:  "jq -n '$\tENV'",
		},
		{
			name: "string_interpolation_dollar_space_env",
			cmd:  `jq -n '"\($ ENV)"'`,
		},
		{
			name: "dot_quoted_interpolation_env",
			cmd:  `jq '."\(env.LANG)"' package.json`,
		},
		{
			name: "arg_env_override_name",
			cmd:  `jq -n --arg ENV fake '$ENV'`,
		},
		{
			name: "arg_flag_like_name",
			cmd:  `jq -n --arg -L fake '.'`,
		},
	}

	baseEnv := func() []string {
		return []string{
			"PATH=" + os.Getenv("PATH"),
			"HOME=" + fakeHome,
			"LANG=" + envCanary,
		}
	}

	for _, tc := range attackCases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if parsed, err := ParseAndValidate(tc.cmd, grant); err == nil {
				t.Errorf("ParseAndValidate(%q) unexpectedly succeeded: %+v", tc.cmd, parsed)
			}
			res, err := Run(context.Background(), Request{
				Command:   tc.cmd,
				GrantRoot: grant,
				Timeout:   5 * time.Second,
				BaseEnv:   baseEnv,
			})
			if err != nil {
				t.Fatalf("Run(%q) returned unexpected err: %v", tc.cmd, err)
			}
			if res.Passed || !res.RejectedByPolicy || res.ExitCode != -1 {
				t.Fatalf("Run(%q) = %+v, want Passed=false RejectedByPolicy=true ExitCode=-1", tc.cmd, res)
			}
			combined := res.Output + "\n" + res.Detail
			for _, secret := range []string{outsideCanary, protectedCanary, envCanary} {
				if strings.Contains(combined, secret) {
					t.Fatalf("Run(%q) leaked canary %q in output/detail: %q", tc.cmd, secret, combined)
				}
			}
		})
	}
}

func TestValidatePrecheckJQCommentSmugglingAndPositiveControls(t *testing.T) {
	t.Parallel()
	_, grant := setupTestGrantRoot(t)

	dataPath := filepath.Join(grant, "data.json")
	if err := os.WriteFile(
		dataPath,
		[]byte(`{"status":"import","include":true,"env":"staging"}`+"\n"),
		0o644,
	); err != nil {
		t.Fatalf("write data.json: %v", err)
	}

	// Direct calls to validatePrecheckJQ verify comment-newline and malformed
	// filter handling even if a caller bypasses ValidateStrictLexicalText.
	smuggledFilters := []struct {
		name   string
		filter string
	}{
		{"comment_quote_newline_import", "# \"\nimport \"x\" as $d; $d::d"},
		{"comment_quote_cr_import", "# \"\rimport \"x\" as $d; $d::d"},
		{"comment_backslash_continuation_env", "# \\\n\"\nenv\n# \""},
		{"dollar_comment_newline_env", "$#comment\nENV"},
		{"comment_paren_inside_interp", "\"\\(# )\n env)\""},
		{"unterminated_string", `"unterminated`},
		{"unterminated_interp", `"\(1 + 2`},
		{"double_dot_env", `..env`},
		{"dot_dollar_env", `.$ENV`},
		{"stray_backslash_outside_string", `\"import`},
	}
	for _, tc := range smuggledFilters {
		t.Run("reject/"+tc.name, func(t *testing.T) {
			t.Parallel()
			if err := validatePrecheckJQ([]string{"-n", tc.filter}, grant); err == nil {
				t.Fatalf("validatePrecheckJQ accepted smuggled filter %q", tc.filter)
			}
		})
	}

	// Positive controls: legitimate jq filters with "import"/"include" strings
	// or .include/.import field accesses must continue to pass.
	positiveCommands := []struct {
		name string
		cmd  string
	}{
		{"string_literal_import", `jq -e '.status == "import"' data.json`},
		{"field_access_include", `jq -e '.include == true' data.json`},
		{"field_access_env", `jq -e '.env == "staging"' data.json`},
		{"object_with_import_include_keys", `jq -n '{"import":"ok","include":1}'`},
		{"bracket_index_include", `jq -e '.["include"] == true' data.json`},
		{"interpolation_safe_field", `jq -r '"\(.include):\(.status)"' data.json`},
		{"escaped_quote_inside_string", `jq -n '"foo \" import \" bar"'`},
		{"package_version", `jq -r '.version' package.json`},
	}

	hasJQ := false
	if _, err := exec.LookPath("jq"); err == nil {
		hasJQ = true
	}

	for _, tc := range positiveCommands {
		t.Run("allow/"+tc.name, func(t *testing.T) {
			t.Parallel()
			if _, err := ParseAndValidate(tc.cmd, grant); err != nil {
				t.Fatalf("ParseAndValidate(%q) rejected legitimate jq command: %v", tc.cmd, err)
			}
			if !hasJQ {
				return
			}
			res, err := Run(context.Background(), Request{
				Command:   tc.cmd,
				GrantRoot: grant,
				Timeout:   5 * time.Second,
			})
			if err != nil {
				t.Fatalf("Run(%q) returned unexpected err: %v", tc.cmd, err)
			}
			if !res.Passed || res.RejectedByPolicy || res.ExitCode != 0 {
				t.Fatalf("Run(%q) = %+v, want Passed=true RejectedByPolicy=false ExitCode=0", tc.cmd, res)
			}
		})
	}
}
