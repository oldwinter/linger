package localmodels

import (
	"slices"
	"strings"
	"testing"
)

func TestOMLXConfigExtraArgsHardening(t *testing.T) {
	t.Parallel()

	rejectedCases := []struct {
		name      string
		extraArgs []string
		wantSub   string
	}{
		// Attached short-flag values.
		{name: "attached_short_host_ipv4", extraArgs: []string{"-H0.0.0.0"}},
		{name: "attached_short_host_ipv6", extraArgs: []string{"-H::"}},
		{name: "attached_short_port", extraArgs: []string{"-p9999"}},
		{name: "attached_short_bind", extraArgs: []string{"-b0.0.0.0"}},
		{name: "attached_short_model", extraArgs: []string{"-m/tmp/evil-model"}},
		// Bundled short flags.
		{name: "bundled_short_host_attached", extraArgs: []string{"-vH0.0.0.0"}},
		{name: "bundled_short_host_bare", extraArgs: []string{"-xH"}},
		{name: "bundled_short_host_equals", extraArgs: []string{"-vH=0.0.0.0"}},
		{name: "bundled_short_port_attached", extraArgs: []string{"-vp9999"}},
		{name: "bundled_short_bind_attached", extraArgs: []string{"-ab0.0.0.0"}},
		{name: "bundled_short_model_attached", extraArgs: []string{"-vm/tmp/evil-model"}},
		// Abbreviated long flags (argparse allow_abbrev=True).
		{name: "abbrev_long_host_2", extraArgs: []string{"--ho=0.0.0.0"}},
		{name: "abbrev_long_host_3", extraArgs: []string{"--hos", "0.0.0.0"}},
		{name: "abbrev_long_host_upper", extraArgs: []string{"--HO=0.0.0.0"}},
		{name: "abbrev_long_port", extraArgs: []string{"--po=9999"}},
		{name: "abbrev_long_bind", extraArgs: []string{"--bi=0.0.0.0"}},
		{name: "abbrev_long_listen", extraArgs: []string{"--li=0.0.0.0"}},
		{name: "abbrev_long_base_path", extraArgs: []string{"--base-p=/tmp/evil"}},
		{name: "abbrev_long_api_key", extraArgs: []string{"--api-k=secret"}},
		{name: "abbrev_long_model", extraArgs: []string{"--mo=/tmp/evil"}},
		{name: "abbrev_long_model_dir", extraArgs: []string{"--model-d=/tmp/evil"}},
		{name: "abbrev_long_model_path", extraArgs: []string{"--model-p=/tmp/evil"}},
		{name: "abbrev_long_mcp_config", extraArgs: []string{"--mcp=/tmp/evil.json"}, wantSub: "--mcp-config"},
		{name: "abbrev_long_mcp_2", extraArgs: []string{"--mc=/tmp/evil.json"}, wantSub: "--mcp-config"},
		{name: "abbrev_long_no_hf_cache", extraArgs: []string{"--no-hf"}},
		{name: "abbrev_long_memory_guard", extraArgs: []string{"--memory-g=off"}},
		{name: "abbrev_long_memory_guard_gb", extraArgs: []string{"--memory-guard-g=999"}},
		{name: "abbrev_long_max_concurrent", extraArgs: []string{"--max-c=100"}},
		{name: "abbrev_long_hot_cache", extraArgs: []string{"--hot-c=999GB"}},
		{name: "abbrev_long_paged_ssd", extraArgs: []string{"--paged-s=999GB"}},
		{name: "abbrev_long_headless", extraArgs: []string{"--head"}},
		{name: "abbrev_long_auth", extraArgs: []string{"--au=none"}},
		{name: "abbrev_single_char_long_port", extraArgs: []string{"--p=9999"}},
		// Underscore and single-dash long variants.
		{name: "underscore_api_key", extraArgs: []string{"--api_key=secret"}},
		{name: "underscore_mcp_config", extraArgs: []string{"--mcp_config=/tmp/evil.json"}, wantSub: "--mcp-config"},
		{name: "underscore_model_dir", extraArgs: []string{"--model_dir=/tmp/evil"}},
		{name: "single_dash_long_host", extraArgs: []string{"-host=0.0.0.0"}},
		{name: "single_dash_long_api_key", extraArgs: []string{"-api-key=secret"}},
		// Option terminator, malformed long flag, and control chars.
		{name: "option_terminator", extraArgs: []string{"--verbose", "--", "positional"}},
		{name: "empty_long_flag", extraArgs: []string{"--=value"}},
		{name: "leading_newline_control", extraArgs: []string{"\n--verbose"}},
		{name: "trailing_cr_control", extraArgs: []string{"--verbose\r"}},
		{name: "nul_only", extraArgs: []string{"\x00"}},
		{name: "tab_control", extraArgs: []string{"--host\t0.0.0.0"}},
		{name: "space_separated_in_token", extraArgs: []string{"--host 0.0.0.0"}},
		{name: "short_space_in_token", extraArgs: []string{"-H 0.0.0.0"}},
	}

	for _, tc := range rejectedCases {
		t.Run("reject/"+tc.name, func(t *testing.T) {
			cfg := OMLXConfig{ExtraArgs: tc.extraArgs}
			err := cfg.Validate()
			if err == nil {
				t.Fatalf("OMLXConfig{ExtraArgs:%q}.Validate() = nil, want error", tc.extraArgs)
			}
			if tc.wantSub != "" && !strings.Contains(err.Error(), tc.wantSub) {
				t.Fatalf("Validate(%q) error = %q, want substring %q", tc.extraArgs, err.Error(), tc.wantSub)
			}
			if _, serveErr := cfg.ServeArgs(); serveErr == nil {
				t.Fatalf("OMLXConfig{ExtraArgs:%q}.ServeArgs() succeeded, want error", tc.extraArgs)
			}
		})
	}

	allowedCases := []struct {
		name      string
		extraArgs []string
		wantTail  []string
	}{
		{name: "empty_and_spaces", extraArgs: []string{"", "   "}, wantTail: nil},
		{name: "verbose_flag", extraArgs: []string{"--verbose"}, wantTail: []string{"--verbose"}},
		{name: "log_level_equals", extraArgs: []string{"--log-level=debug"}, wantTail: []string{"--log-level=debug"}},
		{name: "log_level_split", extraArgs: []string{"--log-level", "debug"}, wantTail: []string{"--log-level", "debug"}},
		{name: "workers_equals", extraArgs: []string{"--workers=1"}, wantTail: []string{"--workers=1"}},
		{name: "safe_short_verbose", extraArgs: []string{"-v"}, wantTail: []string{"-v"}},
		{name: "safe_short_double_verbose", extraArgs: []string{"-vv"}, wantTail: []string{"-vv"}},
		{name: "distinct_long_sharing_prefix", extraArgs: []string{"--max-tokens=2048", "--host-header=test"}, wantTail: []string{"--max-tokens=2048", "--host-header=test"}},
		{name: "trimmed_safe_arg", extraArgs: []string{"  --debug  "}, wantTail: []string{"--debug"}},
	}

	for _, tc := range allowedCases {
		t.Run("allow/"+tc.name, func(t *testing.T) {
			cfg := OMLXConfig{ExtraArgs: tc.extraArgs}
			if err := cfg.Validate(); err != nil {
				t.Fatalf("OMLXConfig{ExtraArgs:%q}.Validate() = %v, want nil", tc.extraArgs, err)
			}
			args, err := cfg.ServeArgs()
			if err != nil {
				t.Fatalf("OMLXConfig{ExtraArgs:%q}.ServeArgs() = %v, want nil", tc.extraArgs, err)
			}
			for _, want := range tc.wantTail {
				if !slices.Contains(args, want) {
					t.Fatalf("ServeArgs() = %v, missing expected arg %q", args, want)
				}
			}
		})
	}
}
