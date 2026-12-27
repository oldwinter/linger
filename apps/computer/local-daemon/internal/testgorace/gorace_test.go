package testgorace

import (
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
		{name: "empty_atexit_value_appends_default", base: "atexit_sleep_ms=", want: "atexit_sleep_ms= atexit_sleep_ms=0"},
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

	t.Run("canonicalizes_explicit_child_entry_and_overrides_parent", func(t *testing.T) {
		t.Setenv(EnvKey, "history_size=7")
		got := WithMap(map[string]string{"gorace": "exitcode=66", "A": "1"})
		if _, hasLower := got["gorace"]; hasLower {
			t.Fatalf("lowercase gorace key leaked: %+v", got)
		}
		if got[EnvKey] != "exitcode=66 atexit_sleep_ms=0" {
			t.Fatalf("GORACE = %q, want %q", got[EnvKey], "exitcode=66 atexit_sleep_ms=0")
		}
	})

	t.Run("empty_child_entry_falls_back_to_parent", func(t *testing.T) {
		t.Setenv(EnvKey, "history_size=4")
		got := WithMap(map[string]string{EnvKey: "  "})
		if got[EnvKey] != "history_size=4 atexit_sleep_ms=0" {
			t.Fatalf("GORACE = %q, want %q", got[EnvKey], "history_size=4 atexit_sleep_ms=0")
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

	t.Run("folds_case_insensitive_duplicates_last_non_empty_wins", func(t *testing.T) {
		t.Setenv(EnvKey, "history_size=9")
		got := WithSlice([]string{"A=1", "gorace=history_size=1", "B=2", "GORACE=halt_on_error=1", "GORACE="})
		want := []string{"A=1", "B=2", "GORACE=halt_on_error=1 atexit_sleep_ms=0"}
		if !slices.Equal(got, want) {
			t.Fatalf("WithSlice = %v, want %v", got, want)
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
