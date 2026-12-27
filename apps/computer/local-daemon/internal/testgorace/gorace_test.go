package testgorace

import (
	"runtime"
	"slices"
	"testing"
)

func TestEnvValue(t *testing.T) {
	t.Parallel()
	cases := []struct {
		name string
		base string
		want string
	}{
		{name: "empty", base: "", want: "atexit_sleep_ms=0"},
		{name: "whitespace", base: "   \t\n ", want: "atexit_sleep_ms=0"},
		{name: "already_zero", base: "atexit_sleep_ms=0", want: "atexit_sleep_ms=0"},
		{name: "explicit_override_preserved", base: "atexit_sleep_ms=250", want: "atexit_sleep_ms=250"},
		{name: "appends_to_other_options", base: "history_size=2 halt_on_error=1", want: "history_size=2 halt_on_error=1 atexit_sleep_ms=0"},
		{name: "preserves_space_delimited_atexit", base: "history_size=2 atexit_sleep_ms=100", want: "history_size=2 atexit_sleep_ms=100"},
		{name: "preserves_comma_delimited_atexit", base: "history_size=2,atexit_sleep_ms=100", want: "history_size=2,atexit_sleep_ms=100"},
		{name: "preserves_colon_delimited_atexit", base: "history_size=2:atexit_sleep_ms=100", want: "history_size=2:atexit_sleep_ms=100"},
		{name: "does_not_match_substring_in_log_path", base: "log_path=/tmp/atexit_sleep_ms=1/race.log", want: "log_path=/tmp/atexit_sleep_ms=1/race.log atexit_sleep_ms=0"},
		{name: "does_not_match_inside_double_quoted_log_path_space", base: `log_path="/tmp/race atexit_sleep_ms=1.log"`, want: `log_path="/tmp/race atexit_sleep_ms=1.log" atexit_sleep_ms=0`},
		{name: "does_not_match_inside_double_quoted_log_path_comma", base: `log_path="/tmp/race,atexit_sleep_ms=1.log"`, want: `log_path="/tmp/race,atexit_sleep_ms=1.log" atexit_sleep_ms=0`},
		{name: "does_not_match_inside_single_quoted_log_path_colon", base: `log_path='/tmp/race:atexit_sleep_ms=1.log'`, want: `log_path='/tmp/race:atexit_sleep_ms=1.log' atexit_sleep_ms=0`},
		{name: "does_not_match_mixed_quotes_in_log_path", base: `log_path="/tmp/a'b atexit_sleep_ms=1.log"`, want: `log_path="/tmp/a'b atexit_sleep_ms=1.log" atexit_sleep_ms=0`},
		{name: "unquoted_apostrophe_path_preserves_following_atexit", base: `log_path=/tmp/O'Neil.log atexit_sleep_ms=180`, want: `log_path=/tmp/O'Neil.log atexit_sleep_ms=180`},
		{name: "unquoted_double_quote_path_preserves_following_atexit", base: `log_path=/tmp/a"b.log atexit_sleep_ms=180`, want: `log_path=/tmp/a"b.log atexit_sleep_ms=180`},
		{name: "quoted_apostrophe_path_preserves_following_atexit", base: `log_path="/tmp/O'Neil.log" atexit_sleep_ms=180`, want: `log_path="/tmp/O'Neil.log" atexit_sleep_ms=180`},
		{name: "quoted_log_path_followed_by_real_atexit_override", base: `log_path="/tmp/race atexit_sleep_ms=1.log" atexit_sleep_ms=250`, want: `log_path="/tmp/race atexit_sleep_ms=1.log" atexit_sleep_ms=250`},
		{name: "quoted_log_path_comma_followed_by_real_atexit_override", base: `log_path="/tmp/race,atexit_sleep_ms=1.log",atexit_sleep_ms=250`, want: `log_path="/tmp/race,atexit_sleep_ms=1.log",atexit_sleep_ms=250`},
		{name: "adjacent_atexit_after_closing_quote_without_separator", base: `log_path="race"atexit_sleep_ms=180`, want: `log_path="race"atexit_sleep_ms=180`},
		{name: "adjacent_other_flag_after_closing_quote_appends_default", base: `log_path="race"history_size=3`, want: `log_path="race"history_size=3 atexit_sleep_ms=0`},
		{name: "does_not_match_prefixed_option_name", base: "foo_atexit_sleep_ms=1", want: "foo_atexit_sleep_ms=1 atexit_sleep_ms=0"},
		{name: "empty_atexit_value_appends_default", base: "atexit_sleep_ms=", want: "atexit_sleep_ms= atexit_sleep_ms=0"},
		{name: "empty_quoted_atexit_value_appends_default", base: `atexit_sleep_ms=""`, want: `atexit_sleep_ms="" atexit_sleep_ms=0`},
		{name: "quoted_non_empty_atexit_preserved", base: `atexit_sleep_ms="180"`, want: `atexit_sleep_ms="180"`},
		{name: "last_empty_atexit_appends_default", base: "atexit_sleep_ms=180 atexit_sleep_ms=", want: "atexit_sleep_ms=180 atexit_sleep_ms= atexit_sleep_ms=0"},
		{name: "last_non_empty_atexit_preserved", base: "atexit_sleep_ms= atexit_sleep_ms=180", want: "atexit_sleep_ms= atexit_sleep_ms=180"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got := EnvValue(tc.base); got != tc.want {
				t.Fatalf("EnvValue(%q) = %q, want %q", tc.base, got, tc.want)
			}
		})
	}
}

func TestWithMapInheritsPreservesAndDoesNotMutate(t *testing.T) {
	t.Run("inherits_parent_options_and_appends_atexit_sleep", func(t *testing.T) {
		t.Setenv(EnvKey, "history_size=3")
		orig := map[string]string{"HOME": "/tmp/home"}
		got := WithMap(orig)
		if got["HOME"] != "/tmp/home" {
			t.Fatalf("HOME = %q, want /tmp/home", got["HOME"])
		}
		if got[EnvKey] != "history_size=3 atexit_sleep_ms=0" {
			t.Fatalf("GORACE = %q, want %q", got[EnvKey], "history_size=3 atexit_sleep_ms=0")
		}
		if _, mutated := orig[EnvKey]; mutated {
			t.Fatal("WithMap mutated caller map")
		}
	})

	t.Run("respects_explicit_parent_atexit_sleep", func(t *testing.T) {
		t.Setenv(EnvKey, "halt_on_error=1 atexit_sleep_ms=50")
		got := WithMap(nil)
		if got[EnvKey] != "halt_on_error=1 atexit_sleep_ms=50" {
			t.Fatalf("GORACE = %q, want explicit parent preserved", got[EnvKey])
		}
	})

	t.Run("defaults_when_parent_unset", func(t *testing.T) {
		t.Setenv(EnvKey, "")
		got := WithMap(map[string]string{"A": "1"})
		if got[EnvKey] != DefaultOption {
			t.Fatalf("GORACE = %q, want %q", got[EnvKey], DefaultOption)
		}
	})

	t.Run("unix_preserves_non_exact_keys_byte_for_byte", func(t *testing.T) {
		t.Setenv(EnvKey, "history_size=7")
		got := withMap(map[string]string{
			"gorace":   "unrelated",
			"GoRace":   "also-unrelated",
			" GORACE ": "padded",
			"A":        "1",
		}, false)
		if got["gorace"] != "unrelated" || got["GoRace"] != "also-unrelated" || got[" GORACE "] != "padded" || got["A"] != "1" {
			t.Fatalf("Unix withMap altered non-exact keys: %+v", got)
		}
		if got[EnvKey] != "history_size=7 atexit_sleep_ms=0" {
			t.Fatalf("GORACE = %q, want %q", got[EnvKey], "history_size=7 atexit_sleep_ms=0")
		}
	})

	t.Run("unix_exact_child_entry_overrides_parent", func(t *testing.T) {
		t.Setenv(EnvKey, "history_size=7")
		got := withMap(map[string]string{EnvKey: "exitcode=66", "gorace": "unrelated"}, false)
		if got["gorace"] != "unrelated" {
			t.Fatalf("lowercase gorace altered on Unix: %+v", got)
		}
		if got[EnvKey] != "exitcode=66 atexit_sleep_ms=0" {
			t.Fatalf("GORACE = %q, want %q", got[EnvKey], "exitcode=66 atexit_sleep_ms=0")
		}
	})

	t.Run("windows_canonicalizes_aliases_deterministically_and_preserves_whitespace_keys", func(t *testing.T) {
		t.Setenv(EnvKey, "history_size=7")
		// Without canonical GORACE, sorted alias keys ["GoRace", "gorace"] pick
		// the lexicographically last non-empty alias ("gorace") deterministically.
		in := map[string]string{
			"GoRace":   "history_size=1",
			"gorace":   "exitcode=66",
			" GORACE ": "padded",
			"A":        "1",
		}
		for range 100 {
			got := withMap(in, true)
			if _, hasLower := got["gorace"]; hasLower {
				t.Fatalf("lowercase gorace key leaked on Windows: %+v", got)
			}
			if _, hasMixed := got["GoRace"]; hasMixed {
				t.Fatalf("mixed-case GoRace key leaked on Windows: %+v", got)
			}
			if got[" GORACE "] != "padded" {
				t.Fatalf("whitespace-padded key altered on Windows: %+v", got)
			}
			if got[EnvKey] != "exitcode=66 atexit_sleep_ms=0" {
				t.Fatalf("GORACE = %q, want deterministic %q", got[EnvKey], "exitcode=66 atexit_sleep_ms=0")
			}
		}

		// Canonical non-empty GORACE takes precedence over any alias.
		withCanonical := map[string]string{
			EnvKey:   "halt_on_error=1",
			"gorace": "exitcode=66",
			"GoRace": "history_size=1",
		}
		for range 100 {
			got := withMap(withCanonical, true)
			if _, hasLower := got["gorace"]; hasLower {
				t.Fatalf("lowercase gorace key leaked when canonical present: %+v", got)
			}
			if got[EnvKey] != "halt_on_error=1 atexit_sleep_ms=0" {
				t.Fatalf("GORACE = %q, want canonical %q", got[EnvKey], "halt_on_error=1 atexit_sleep_ms=0")
			}
		}
	})

	t.Run("empty_child_entry_falls_back_to_parent", func(t *testing.T) {
		t.Setenv(EnvKey, "history_size=4")
		got := WithMap(map[string]string{EnvKey: "  "})
		if got[EnvKey] != "history_size=4 atexit_sleep_ms=0" {
			t.Fatalf("GORACE = %q, want %q", got[EnvKey], "history_size=4 atexit_sleep_ms=0")
		}
	})

	t.Run("host_platform_matches_runtime_case_sensitivity", func(t *testing.T) {
		t.Setenv(EnvKey, "")
		got := WithMap(map[string]string{"gorace": "exitcode=66"})
		if runtime.GOOS == "windows" {
			if _, leaked := got["gorace"]; leaked || got[EnvKey] != "exitcode=66 atexit_sleep_ms=0" {
				t.Fatalf("Windows host WithMap = %+v", got)
			}
			return
		}
		if got["gorace"] != "exitcode=66" || got[EnvKey] != DefaultOption {
			t.Fatalf("Unix host WithMap = %+v, want gorace preserved and GORACE=%q", got, DefaultOption)
		}
	})
}

func TestWithSliceInheritsPreservesAndDoesNotMutate(t *testing.T) {
	t.Run("appends_inherited_when_absent", func(t *testing.T) {
		t.Setenv(EnvKey, "history_size=2")
		orig := []string{"FOO=bar"}
		got := WithSlice(orig)
		if !slices.Equal(orig, []string{"FOO=bar"}) {
			t.Fatalf("WithSlice mutated caller slice: %v", orig)
		}
		want := []string{"FOO=bar", "GORACE=history_size=2 atexit_sleep_ms=0"}
		if !slices.Equal(got, want) {
			t.Fatalf("WithSlice = %v, want %v", got, want)
		}
	})

	t.Run("unix_preserves_unrelated_case_and_whitespace_keys", func(t *testing.T) {
		t.Setenv(EnvKey, "")
		orig := []string{"A=1", "gorace=unrelated", " GORACE =padded", "B=2"}
		got := withSlice(orig, false)
		want := []string{"A=1", "gorace=unrelated", " GORACE =padded", "B=2", "GORACE=atexit_sleep_ms=0"}
		if !slices.Equal(got, want) {
			t.Fatalf("Unix withSlice = %v, want %v", got, want)
		}
	})

	t.Run("unix_folds_exact_GORACE_duplicates_last_non_empty_wins", func(t *testing.T) {
		t.Setenv(EnvKey, "history_size=9")
		got := withSlice([]string{"A=1", "gorace=unrelated", "GORACE=history_size=1", "B=2", "GORACE=halt_on_error=1", "GORACE="}, false)
		want := []string{"A=1", "gorace=unrelated", "B=2", "GORACE=halt_on_error=1 atexit_sleep_ms=0"}
		if !slices.Equal(got, want) {
			t.Fatalf("Unix withSlice = %v, want %v", got, want)
		}
	})

	t.Run("windows_folds_case_insensitive_duplicates_and_preserves_whitespace_keys", func(t *testing.T) {
		t.Setenv(EnvKey, "history_size=9")
		got := withSlice([]string{"A=1", "gorace=history_size=1", " GORACE =padded", "B=2", "GORACE=halt_on_error=1", "GoRace="}, true)
		want := []string{"A=1", " GORACE =padded", "B=2", "GORACE=halt_on_error=1 atexit_sleep_ms=0"}
		if !slices.Equal(got, want) {
			t.Fatalf("Windows withSlice = %v, want %v", got, want)
		}
	})

	t.Run("defaults_when_unset", func(t *testing.T) {
		t.Setenv(EnvKey, "")
		if got := EnvEntry(); got != "GORACE=atexit_sleep_ms=0" {
			t.Fatalf("EnvEntry() = %q", got)
		}
		got := WithSlice(nil)
		if !slices.Equal(got, []string{"GORACE=atexit_sleep_ms=0"}) {
			t.Fatalf("WithSlice(nil) = %v", got)
		}
	})
}
