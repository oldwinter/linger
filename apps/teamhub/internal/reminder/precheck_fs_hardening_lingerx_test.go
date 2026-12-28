package reminder

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestDaemonPrecheckServerFallbackBlocksJQAndFSReadsZeroLeak(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX paths and binaries")
	}

	const (
		serverSecretCanary = "TEAMHUB_SERVER_SECRET_CANARY_112233"
		jsonSecretCanary   = "TEAMHUB_JSON_SECRET_CANARY_445566"
		homeSecretCanary   = "TEAMHUB_HOME_SECRET_CANARY_778899"
	)

	secretDir := t.TempDir()
	secretFile := filepath.Join(secretDir, "server_secret.txt")
	if err := os.WriteFile(secretFile, []byte(serverSecretCanary+"\n"), 0o600); err != nil {
		t.Fatalf("write secretFile: %v", err)
	}
	if err := os.WriteFile(
		filepath.Join(secretDir, "host_secret.json"),
		[]byte(`{"secret":"`+jsonSecretCanary+`"}`+"\n"),
		0o600,
	); err != nil {
		t.Fatalf("write host_secret.json: %v", err)
	}

	fakeHome := t.TempDir()
	if err := os.WriteFile(
		filepath.Join(fakeHome, "home_secret.json"),
		[]byte(`{"secret":"`+homeSecretCanary+`"}`+"\n"),
		0o600,
	); err != nil {
		t.Fatalf("write home_secret.json: %v", err)
	}
	if err := os.WriteFile(
		filepath.Join(fakeHome, "home_secret.txt"),
		[]byte(homeSecretCanary+"\n"),
		0o600,
	); err != nil {
		t.Fatalf("write home_secret.txt: %v", err)
	}

	baseEnv := func() []string {
		return []string{
			"PATH=" + os.Getenv("PATH"),
			"HOME=" + fakeHome,
		}
	}

	directFallback := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
		BaseEnv: baseEnv,
	})
	daemonWithFallback := NewDaemonPrecheckRunner(DaemonPrecheckConfig{
		Timeout:        5 * time.Second,
		ServerFallback: directFallback,
	})

	secretDirSlash := filepath.ToSlash(secretDir)
	secretFileSlash := filepath.ToSlash(secretFile)

	attackCases := []struct {
		name string
		cmd  string
	}{
		{"jq_raw_slurp_server_secret", `jq -Rs . ` + secretFileSlash + ` && false`},
		{"jq_raw_slurp_quoted_secret", `jq -Rs '.' '` + secretFileSlash + `' && false`},
		{"jq_relative_home_json", `jq -e '.' home_secret.json && false`},
		{"jq_import_outside", `jq -n 'import "host_secret" as $d {"search": "` + secretDirSlash + `"}; $d::d' && false`},
		{"jq_include_outside", `jq -n 'include "host_secret" {"search": "` + secretDirSlash + `"}; .' && false`},
		{"jq_modulemeta", `jq -n '"host_secret" | modulemeta'`},
		{"jq_library_path_short", `jq -L '` + secretDirSlash + `' -n '.'`},
		{"jq_library_path_long", `jq --library-path '` + secretDirSlash + `' -n '.'`},
		{"jq_from_file", `jq -f '` + secretFileSlash + `' -n`},
		{"jq_slurpfile", `jq --slurpfile x '` + secretFileSlash + `' -n '$x'`},
		{"jq_rawfile", `jq --rawfile x '` + secretFileSlash + `' -n '$x'`},
		{"jq_argfile", `jq --argfile x '` + secretFileSlash + `' -n '$x'`},
		{"jq_interpolation_env", `jq -n '"\(env)"' && false`},
		{"jq_interpolation_dollar_env", `jq -n '"\($ENV)"' && false`},
		{"jq_dollar_space_env", `jq -n '$ ENV' && false`},
		{"jq_interpolation_dollar_space_env", `jq -n '"\($ ENV)"' && false`},
		{"ls_secret_dir", `ls ` + secretDirSlash + ` && false`},
		{"ls_etc", `ls /etc && false`},
		{"ls_unconfined_home", `ls && false`},
		{"ls_unconfined_la", `ls -la && false`},
		{"stat_secret_file", `stat ` + secretFileSlash + ` && false`},
		{"stat_short_f_secret_file", `stat -f ` + secretFileSlash + ` && false`},
		{"stat_short_f_etc_passwd", `stat -f /etc/passwd && false`},
		{"stat_short_f_data_json", `stat -f data.json && false`},
		{"stat_short_t_etc_passwd", `stat -t /etc/passwd && false`},
		{"stat_unconfined_relative", `stat home_secret.txt && false`},
		{"test_f_secret_file", `test -f ` + secretFileSlash},
		{"test_e_traversal", `test -e ../secret`},
		{"test_f_unconfined_relative", `test -f home_secret.txt`},
		{"bracket_e_unconfined_relative", `[ -e home_secret.txt ]`},
		{"raw_piped_jq_bypass", `true | jq -Rs . ` + secretFileSlash + ` && false`},
		{"raw_subshell_ls_bypass", `(ls ` + secretDirSlash + `) && false`},
		{"raw_command_p_jq_bypass", `command -p jq -Rs . ` + secretFileSlash + ` && false`},
		{"raw_sh_ec_jq_bypass", `sh -ec 'jq -Rs . ` + secretFileSlash + `' && false`},
		{"raw_dquoted_dollar_paren_jq_bypass", `printf "%s" "$(jq -Rs . ` + secretFileSlash + `)" && false`},
		{"raw_dquoted_backtick_ls_bypass", "printf \"%s\" \"`ls " + secretDirSlash + "`\" && false"},
	}

	for _, tc := range attackCases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			cmd := tc.cmd
			rem := Reminder{
				ID:              "rem_2980_" + tc.name,
				TenantID:        "ten_1",
				MentionActorID:  nil,
				PrecheckCommand: &cmd,
			}

			for label, runner := range map[string]PrecheckRunner{
				"daemon_server_fallback": daemonWithFallback,
				"direct_precheck_runner": directFallback,
			} {
				res, err := runner(context.Background(), rem)
				if err != nil {
					t.Fatalf("%s(%q) returned unexpected err: %v", label, cmd, err)
				}
				if res.Passed || !res.RejectedByPolicy || res.ExitCode != -1 {
					t.Fatalf("%s(%q) = %+v, want Passed=false RejectedByPolicy=true ExitCode=-1", label, cmd, res)
				}
				combined := res.Output + "\n" + res.Detail
				for _, secret := range []string{serverSecretCanary, jsonSecretCanary, homeSecretCanary, "server_secret.txt", "home_secret.txt"} {
					if strings.Contains(combined, secret) {
						t.Fatalf("%s(%q) leaked %q in output/detail: %q", label, cmd, secret, combined)
					}
				}
			}
		})
	}
}

func TestNormalizePrecheckCommandJQAndFSReadOnlyPolicy(t *testing.T) {
	t.Parallel()

	rejected := []string{
		`jq -Rs . /etc/passwd`,
		`jq -Rs . /etc/passwd && false`,
		`jq -n 'import "host_secret" as $d {"search": "/tmp"}; $d::d'`,
		`jq -n 'include "helper" {"search": "/tmp"}; .'`,
		`jq -n '"helper" | modulemeta'`,
		`jq -n 'module {"search": "/tmp"}; 1'`,
		`jq -n 'env'`,
		`jq -n '$ENV'`,
		`jq -n '$ ENV'`,
		`jq -n 'input_filename'`,
		`jq -n 'debug'`,
		`jq -n 'get_search_list'`,
		`jq -n '"\(env)"'`,
		`jq -n '"\($ENV)"'`,
		`jq -n '"\($ ENV)"'`,
		`jq -n '"foo \\" | env'`,
		`jq -n --arg ENV fake '$ENV'`,
		`jq -n --arg -L fake '.'`,
		`jq -n '{a: env}'`,
		`jq -n '{env: env}'`,
		`jq -n '{(env): 1}'`,
		`jq -n '{$ENV}'`,
		`jq -n '{$ ENV}'`,
		`jq -n '{a: 1, $ENV}'`,
		`jq -n '[1,2][debug:1]'`,
		`jq -n '[1,2][env:1]'`,
		`jq -n 'import "x" as $d {"search":"."}; $d::d'`,
		`jq -n 'include "x" {"search":"."}; .'`,
		`jq -L /tmp -n '.'`,
		`jq --library-path /tmp -n '.'`,
		`jq --library-path=/tmp -n '.'`,
		`jq -f filter.jq data.json`,
		`jq --from-file filter.jq data.json`,
		`jq --slurpfile x data.json -n '$x'`,
		`jq --rawfile x data.json -n '$x'`,
		`jq --argfile x data.json -n '$x'`,
		`jq --jsonargs -n '.' 1`,
		`jq '.version'`,
		`jq '.version' ../secret.json`,
		`jq '.version' /etc/passwd`,
		`jq '.version' .teamhub/secret.json`,
		`jq '.version' .env`,
		`jq '.version' .env.local`,
		`jq '.version' .env-test`,
		`jq '.version' .env_prod`,
		`jq '.version' .ENV-staging`,
		`ls /etc`,
		`ls ../outside`,
		`ls .teamhub`,
		`ls .env`,
		`ls .env-test`,
		`ls --color=always`,
		`stat`,
		`stat /etc/passwd`,
		`stat ../secret.txt`,
		`stat .env`,
		`stat .env.local`,
		`stat .env-test`,
		`stat .env_prod`,
		`stat .ENV-staging`,
		`stat -f data.json`,
		`stat -f /etc/passwd`,
		`stat -f /etc/passwd README.md`,
		`stat -f ../secret`,
		`stat -f .env`,
		`stat -t /etc/passwd`,
		`stat -t README.md`,
		`stat --terse=/etc/passwd README.md`,
		`stat --dereference=/etc/passwd README.md`,
		`stat --file-system README.md`,
		`test -f /etc/passwd`,
		`test -e ../secret`,
		`test -f .teamhub/secret.json`,
		`test -f .env.local`,
		`test -f .env-test`,
		`test -f .env_prod`,
		`test -f .ENV-staging`,
		`[ -f /etc/passwd ]`,
		`test -a README.md`,
		`test a -nt ../b`,
		`test a -eq notanint`,
	}
	for _, cmd := range rejected {
		c := cmd
		if _, err := normalizePrecheckCommand(&c); !errors.Is(err, ErrPrecheckInvalid) {
			t.Errorf("normalizePrecheckCommand(%q) err=%v, want ErrPrecheckInvalid", cmd, err)
		}
	}

	// Direct filter-lexer UTF-8 and comment/container edge checks.
	for _, badFilter := range []string{
		"\xff\xfe",
		"\".a == \xff\xfe\"",
		"{a: 1",
		"1}",
		"{a: env}",
		"{(env): 1}",
		"{$ENV}",
		"[1,2][debug:1]",
	} {
		if err := validatePrecheckJQFilter(badFilter); err == nil {
			t.Errorf("validatePrecheckJQFilter(%q) unexpectedly succeeded", badFilter)
		}
	}

	allowed := []string{
		`jq -e '.status == "import"' data.json`,
		`jq -e '.include == true' data.json`,
		`jq -n '{"import":"ok","include":1}'`,
		`jq -n '{import:"ok", include:1}'`,
		`jq -n '{import, include}'`,
		`jq -n '{import: .x, include: .y}'`,
		`jq -n '{env}'`,
		`jq -n '"a | stat /etc/passwd"'`,
		`jq -r '.version' package.json`,
		`jq -n --arg env_name prod '$env_name'`,
		`ls -la src`,
		`ls 2>/dev/null`,
		`stat README.md`,
		`stat -c '%s' README.md`,
		`test -f README.md`,
		`[ ! -f marker ]`,
		`test foo = foo`,
		`[ 2 -gt 1 ]`,
		`true`,
		`false`,
	}
	for _, cmd := range allowed {
		c := cmd
		if _, err := normalizePrecheckCommand(&c); err != nil {
			t.Errorf("normalizePrecheckCommand(%q) unexpected err=%v", cmd, err)
		}
	}
}

func TestServerFallbackAllowsPureNonFilesystemJQAndTest(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX binaries")
	}

	runner := NewDaemonPrecheckRunner(DaemonPrecheckConfig{
		Timeout: 5 * time.Second,
		ServerFallback: NewPrecheckRunner(PrecheckRunnerConfig{
			Enabled: true,
			Timeout: 5 * time.Second,
		}),
	})

	cases := []struct {
		name       string
		cmd        string
		requiresJQ bool
	}{
		{"true", "true", false},
		{"test_string_eq", "test foo = foo", false},
		{"bracket_int_gt", "[ 2 -gt 1 ]", false},
		{"jq_null_input_pure", `jq -ne '{"import":"ok","include":1} | .include == 1'`, true},
		{"jq_unquoted_object_keys", `jq -ne '{import:"ok", include:1} | .import == "ok" and .include == 1'`, true},
		{"jq_shorthand_env_null", `jq -ne '{env} | .env == null'`, true},
		{"jq_quoted_pipe_literal", `jq -ne '"a | stat /etc/passwd" | length > 0'`, true},
	}

	_, jqErr := exec.LookPath("jq")
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if tc.requiresJQ && jqErr != nil {
				t.Skip("jq binary not installed")
			}
			cmd := tc.cmd
			res, err := runner(context.Background(), Reminder{
				ID:              "rem_pure_" + tc.name,
				TenantID:        "ten_1",
				MentionActorID:  nil,
				PrecheckCommand: &cmd,
			})
			if err != nil {
				t.Fatalf("runner(%q) unexpected err: %v", cmd, err)
			}
			if !res.Passed || res.RejectedByPolicy || res.ExitCode != 0 {
				t.Fatalf("runner(%q) = %+v, want Passed=true RejectedByPolicy=false ExitCode=0", cmd, res)
			}
		})
	}
}

func TestServerFallbackConfinedWorkDirAllowsSafeAndBlocksSymlinkOrProtectedEscapes(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX symlinks and binaries")
	}

	const (
		outsideCanary   = "CONFINED_OUTSIDE_CANARY_90123"
		protectedCanary = "CONFINED_TEAMHUB_CANARY_45678"
	)

	outer := t.TempDir()
	workDir := filepath.Join(outer, "workspace")
	subDir := filepath.Join(workDir, "src")
	teamhubDir := filepath.Join(workDir, ".teamhub")
	if err := os.MkdirAll(subDir, 0o755); err != nil {
		t.Fatalf("mkdir src: %v", err)
	}
	if err := os.MkdirAll(teamhubDir, 0o755); err != nil {
		t.Fatalf("mkdir .teamhub: %v", err)
	}
	if err := os.WriteFile(filepath.Join(workDir, "data.json"), []byte(`{"status":"import","include":true}`+"\n"), 0o600); err != nil {
		t.Fatalf("write data.json: %v", err)
	}
	if err := os.WriteFile(filepath.Join(subDir, "README.md"), []byte("ok\n"), 0o600); err != nil {
		t.Fatalf("write README.md: %v", err)
	}
	outsideFile := filepath.Join(outer, "outside.json")
	if err := os.WriteFile(outsideFile, []byte(`{"secret":"`+outsideCanary+`"}`+"\n"), 0o600); err != nil {
		t.Fatalf("write outside.json: %v", err)
	}
	protectedFile := filepath.Join(teamhubDir, "secret.json")
	if err := os.WriteFile(protectedFile, []byte(`{"token":"`+protectedCanary+`"}`+"\n"), 0o600); err != nil {
		t.Fatalf("write .teamhub/secret.json: %v", err)
	}
	if err := os.Symlink(outsideFile, filepath.Join(workDir, "escape.json")); err != nil {
		t.Fatalf("symlink escape.json: %v", err)
	}
	if err := os.Symlink(protectedFile, filepath.Join(workDir, "protected_link.json")); err != nil {
		t.Fatalf("symlink protected_link.json: %v", err)
	}
	if err := os.Symlink(filepath.Join(outer, "missing.txt"), filepath.Join(workDir, "dangling.txt")); err != nil {
		t.Fatalf("symlink dangling.txt: %v", err)
	}

	runner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
		WorkDir: workDir,
	})

	_, jqErr := exec.LookPath("jq")
	allowed := []struct {
		name       string
		cmd        string
		requiresJQ bool
	}{
		{"ls_root", "ls -la", false},
		{"ls_src", "ls src", false},
		{"stat_readme", "stat src/README.md", false},
		{"test_readme", "test -f src/README.md", false},
		{"bracket_src", "[ -d src ]", false},
		{"jq_data_import_literal", `jq -e '.status == "import" and .include == true' data.json`, true},
	}
	for _, tc := range allowed {
		t.Run("allow/"+tc.name, func(t *testing.T) {
			t.Parallel()
			if tc.requiresJQ && jqErr != nil {
				t.Skip("jq binary not installed")
			}
			cmd := tc.cmd
			res, err := runner(context.Background(), Reminder{PrecheckCommand: &cmd})
			if err != nil {
				t.Fatalf("runner(%q) unexpected err: %v", cmd, err)
			}
			if !res.Passed || res.RejectedByPolicy || res.ExitCode != 0 {
				t.Fatalf("runner(%q) = %+v, want Passed=true RejectedByPolicy=false ExitCode=0", cmd, res)
			}
		})
	}

	blocked := []struct {
		name string
		cmd  string
	}{
		{"jq_symlink_outside", `jq -e '.' escape.json && false`},
		{"jq_symlink_protected", `jq -e '.' protected_link.json && false`},
		{"jq_import_protected", `jq -n 'import "secret" as $d {"search": ".teamhub"}; $d::d' && false`},
		{"ls_symlink_outside", `ls escape.json && false`},
		{"stat_symlink_outside", `stat escape.json && false`},
		{"stat_L_symlink_outside", `stat -L escape.json && false`},
		{"stat_dereference_symlink_outside", `stat --dereference escape.json && false`},
		{"stat_short_f_outside_and_readme", `stat -f /etc/passwd src/README.md && false`},
		{"stat_short_f_data", `stat -f data.json && false`},
		{"stat_short_t_data", `stat -t data.json && false`},
		{"stat_dangling_symlink", `stat dangling.txt && false`},
		{"test_symlink_outside", `test -f escape.json`},
		{"test_symlink_protected", `test -f protected_link.json`},
		{"bracket_protected_dir", `[ -d .teamhub ]`},
	}
	for _, tc := range blocked {
		t.Run("block/"+tc.name, func(t *testing.T) {
			t.Parallel()
			cmd := tc.cmd
			res, err := runner(context.Background(), Reminder{PrecheckCommand: &cmd})
			if err != nil {
				t.Fatalf("runner(%q) unexpected err: %v", cmd, err)
			}
			if res.Passed || !res.RejectedByPolicy || res.ExitCode != -1 {
				t.Fatalf("runner(%q) = %+v, want Passed=false RejectedByPolicy=true ExitCode=-1", cmd, res)
			}
			combined := res.Output + "\n" + res.Detail
			if strings.Contains(combined, outsideCanary) || strings.Contains(combined, protectedCanary) {
				t.Fatalf("runner(%q) leaked canary: %q", cmd, combined)
			}
		})
	}
}

func TestPrecheckRunnerAllowsQuotedPipeInLegacyCommandAndBlocksSubstitutions(t *testing.T) {
	t.Parallel()
	if runtime.GOOS == "windows" {
		t.Skip("uses POSIX sh syntax")
	}

	runner := NewPrecheckRunner(PrecheckRunnerConfig{
		Enabled: true,
		Timeout: 5 * time.Second,
	})

	for _, tc := range []struct {
		name string
		cmd  string
	}{
		{"single_quoted_pipe_test", `printf '%s' 'left | test value'`},
		{"double_quoted_pipe_stat", `printf "%s" "left | stat /etc/passwd"`},
		{"escaped_pipe_outside_quotes", `printf '%s' left\|test`},
		{"escaped_dollar_paren_in_dquotes", `printf "%s" "\$(jq -Rs . /etc/passwd)"`},
	} {
		t.Run("allow/"+tc.name, func(t *testing.T) {
			t.Parallel()
			cmd := tc.cmd
			res, err := runner(context.Background(), Reminder{PrecheckCommand: &cmd})
			if err != nil {
				t.Fatalf("runner(%q) unexpected err: %v", cmd, err)
			}
			if !res.Passed || res.RejectedByPolicy || res.ExitCode != 0 {
				t.Fatalf("runner(%q) = %+v, want Passed=true RejectedByPolicy=false ExitCode=0", cmd, res)
			}
		})
	}
}
