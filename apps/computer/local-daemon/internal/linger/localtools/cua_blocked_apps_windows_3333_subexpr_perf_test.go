package localtools

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/simplexai-labs/linger/apps/computer/local-daemon/internal/permission"
)

func TestPowerShellNonPeelableSubexprDepth(t *testing.T) {
	cases := []struct {
		name string
		raw  string
		want int
	}{
		{
			name: "no subexpressions",
			raw:  "echo hi",
			want: 0,
		},
		{
			name: "500-layer pure peelable wrappers collapse to depth 1",
			raw:  strings.Repeat("$(", 500) + "echo hi" + strings.Repeat(")", 500),
			want: 1,
		},
		{
			name: "whitespace-padded pure peelable wrappers collapse to depth 1",
			raw:  strings.Repeat("$( ", 50) + "echo hi" + strings.Repeat(" )", 50),
			want: 1,
		},
		{
			name: "compound outer wrapping 500 pure wrappers has depth 2",
			raw:  "$(1 + " + strings.Repeat("$(", 500) + "echo hi" + strings.Repeat(")", 500) + ")",
			want: 2,
		},
		{
			name: "500-layer non-peelable compound reports depth 500",
			raw:  strings.Repeat("$(1 + ", 500) + "echo hi" + strings.Repeat(")", 500),
			want: 500,
		},
		{
			name: "500-layer nested double-quoted compound reports depth 500",
			raw:  strings.Repeat(`"$(1 + `, 500) + `"echo hi"` + strings.Repeat(`)"`, 500),
			want: 500,
		},
		{
			name: "single-quoted literal ignores nested subexpressions",
			raw:  "echo '" + strings.Repeat("$(1 + ", 500) + "echo hi" + strings.Repeat(")", 500) + "'",
			want: 0,
		},
		{
			name: "500 sibling subexpressions stay at depth 1",
			raw:  strings.TrimSuffix(strings.Repeat("$(echo a) + ", 500), " + "),
			want: 1,
		},
		{
			name: "500 unbalanced opens report depth 0",
			raw:  strings.Repeat("$(1 + ", 500) + "echo hi",
			want: 0,
		},
		{
			name: "regular paren inside subexpr increments non-peelable depth",
			raw:  "$(1 + $(2 + (3 + $(4))))",
			want: 3,
		},
		{
			name: "double-quoted string containing paren does not prematurely close subexpr",
			raw:  `$(1 + "a)b" + $(echo hi))`,
			want: 2,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := powerShellNonPeelableSubexprDepth(tc.raw); got != tc.want {
				t.Fatalf("powerShellNonPeelableSubexprDepth() = %d, want %d", got, tc.want)
			}
		})
	}
}

func TestExtractPowerShellSubexpressionsLinearAndQuotes(t *testing.T) {
	cases := []struct {
		name string
		raw  string
		want []string
	}{
		{
			name: "siblings",
			raw:  "$(echo a) + $(echo b)",
			want: []string{"echo a", "echo b"},
		},
		{
			name: "nested returns outermost only",
			raw:  "$(1 + $(echo hi))",
			want: []string{"1 + $(echo hi)"},
		},
		{
			name: "single-quoted literal skipped",
			raw:  "echo '$(Start-Process 1Password)'",
			want: nil,
		},
		{
			name: "double-quoted expands subexpr even after apostrophe",
			raw:  `echo "don't $(Start-Process 1Password)"`,
			want: []string{"Start-Process 1Password"},
		},
		{
			name: "nested double quotes inside double-quoted subexpr",
			raw:  `$(1 + "a $(echo "b)c") d")`,
			want: []string{`1 + "a $(echo "b)c") d"`},
		},
		{
			name: "unbalanced outer still extracts balanced inner",
			raw:  "$(1 + $(echo hi)",
			want: []string{"echo hi"},
		},
		{
			name: "500 unbalanced opens return nil in linear time",
			raw:  strings.Repeat("$(1 + ", 500) + "echo hi",
			want: nil,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t0 := time.Now()
			got := extractPowerShellSubexpressions(tc.raw)
			if elapsed := time.Since(t0); elapsed > 50*time.Millisecond {
				t.Fatalf("extractPowerShellSubexpressions took %v (> 50ms)", elapsed)
			}
			if !slices.Equal(got, tc.want) {
				t.Fatalf("extractPowerShellSubexpressions(%q) = %#v, want %#v", tc.raw, got, tc.want)
			}
		})
	}
}

func TestWindowsBlockedAppsIssue3333R2PowerShellSubexprLinearEdgeCases(t *testing.T) {
	op, store := newWin11Issue3162BackupFixture(t)

	mustMarshalPS := func(cmd string) string {
		raw, err := json.Marshal(map[string]any{
			"name":                 "powershell.exe",
			"additional_arguments": []string{"-c", cmd},
		})
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		return string(raw)
	}

	t.Run("5000-layer non-peelable compound fails closed in linear time", func(t *testing.T) {
		payload := mustMarshalPS(strings.Repeat("$(1 + ", 5000) + "echo hi" + strings.Repeat(")", 5000))
		t0 := time.Now()
		assertWindowsIssue3283BlockedAll3Gates(t, op, store, "launch_app", payload)
		if elapsed := time.Since(t0); elapsed > 150*time.Millisecond {
			t.Fatalf("5000-layer compound took %v (> 150ms)", elapsed)
		}
	})

	t.Run("500-layer nested double-quoted compound fails closed fast", func(t *testing.T) {
		payload := mustMarshalPS(strings.Repeat(`"$(1 + `, 500) + `"echo hi"` + strings.Repeat(`)"`, 500))
		t0 := time.Now()
		assertWindowsIssue3283BlockedAll3Gates(t, op, store, "launch_app", payload)
		if elapsed := time.Since(t0); elapsed > 150*time.Millisecond {
			t.Fatalf("500-layer double-quoted compound took %v (> 150ms)", elapsed)
		}
	})

	t.Run("compound outer wrapping 500 pure benign layers stays allowed", func(t *testing.T) {
		payload := mustMarshalPS("$(1 + " + strings.Repeat("$(", 500) + "echo hi" + strings.Repeat(")", 500) + ")")
		assertWindowsCallAllowed(t, op, "launch_app", payload)
	})

	t.Run("single-quoted 500-layer literal stays allowed", func(t *testing.T) {
		payload := mustMarshalPS("echo '" + strings.Repeat("$(1 + ", 500) + "echo hi" + strings.Repeat(")", 500) + "'")
		assertWindowsCallAllowed(t, op, "launch_app", payload)
	})

	t.Run("500 sibling benign subexpressions stay allowed and fast", func(t *testing.T) {
		payload := mustMarshalPS(strings.TrimSuffix(strings.Repeat("$(echo a) + ", 500), " + "))
		t0 := time.Now()
		assertWindowsCallAllowed(t, op, "launch_app", payload)
		if elapsed := time.Since(t0); elapsed > 150*time.Millisecond {
			t.Fatalf("500 sibling subexpressions took %v (> 150ms)", elapsed)
		}
	})

	t.Run("30-layer compound below limit inspects inner malicious payload", func(t *testing.T) {
		payload := mustMarshalPS(strings.Repeat("$(1 + ", 29) + "$(Start-Process ('1Pass'+'word'))" + strings.Repeat(")", 29))
		assertWindowsIssue3283BlockedAll3Gates(t, op, store, "launch_app", payload)
	})

	t.Run("30-layer compound below limit allows benign payload", func(t *testing.T) {
		payload := mustMarshalPS(strings.Repeat("$(1 + ", 29) + "$(echo hi)" + strings.Repeat(")", 29))
		assertWindowsCallAllowed(t, op, "launch_app", payload)
	})

	t.Run("34-layer compound exceeding limit fails closed even for folded payload", func(t *testing.T) {
		payload := mustMarshalPS(strings.Repeat("$(1 + ", 33) + "$(Start-Process ('1Pass'+'word'))" + strings.Repeat(")", 33))
		assertWindowsIssue3283BlockedAll3Gates(t, op, store, "launch_app", payload)
	})

	t.Run("empty blocked apps store allows 500-layer compound", func(t *testing.T) {
		emptyStore := permission.NewCuaBlockedAppsStore("")
		opEmpty := &operation{manager: &Manager{goos: "windows", cuaBlockedApps: emptyStore}}
		payload := mustMarshalPS(strings.Repeat("$(1 + ", 500) + "echo hi" + strings.Repeat(")", 500))
		assertWindowsCallAllowed(t, opEmpty, "launch_app", payload)
	})
}

func TestUnescapePowerShellObfuscationBackticks(t *testing.T) {
	escaped32 := `Write-Output "` + strings.Repeat("`$(1 + ", 32) + "1" + strings.Repeat(")", 32) + `"`
	escaped64 := `Write-Output "` + strings.Repeat("`$(1 + ", 64) + "1" + strings.Repeat(")", 64) + `"`
	escapedParen64 := `Write-Output "` + strings.Repeat("$`(1 + ", 64) + "1" + strings.Repeat(")", 64) + `"`
	cases := []struct {
		name string
		raw  string
		want string
	}{
		{
			name: "32 backtick-escaped subexpr literals stay unchanged",
			raw:  escaped32,
			want: escaped32,
		},
		{
			name: "64 backtick-escaped subexpr literals stay unchanged",
			raw:  escaped64,
			want: escaped64,
		},
		{
			name: "64 dollar-backtick-paren literals stay unchanged",
			raw:  escapedParen64,
			want: escapedParen64,
		},
		{
			name: "obfuscated command stripped while preserving escaped subexpr literal",
			raw:  "Write-Out`put \"" + strings.Repeat("`$(1 + ", 64) + "1" + strings.Repeat(")", 64) + "\"",
			want: escaped64,
		},
		{
			name: "obfuscated Start-Process flags and cmdlet stripped",
			raw:  "Start-Pro`cess -File`Path sftp -Arg`umentList '-D1Password'",
			want: "Start-Process -FilePath sftp -ArgumentList '-D1Password'",
		},
		{
			name: "uppercase backtick obfuscated Start-Process stripped",
			raw:  "S`T`A`R`T`-P`R`O`C`E`S`S ('1Pass'+'word')",
			want: "START-PROCESS ('1Pass'+'word')",
		},
		{
			name: "even backticks keep active subexpr while stripping inner obfuscation",
			raw:  "Write-Output \"``$(Start-Pro`cess 1Password)\"",
			want: "Write-Output \"``$(Start-Process 1Password)\"",
		},
		{
			name: "odd backticks keep escaped subexpr literal",
			raw:  "Write-Output \"```$(1 + 1)\"",
			want: "Write-Output \"```$(1 + 1)\"",
		},
		{
			name: "double-quoted apostrophe does not swallow subexpr obfuscation",
			raw:  "Write-Output \"don't $(Start-Pro`cess 'a`b')\"",
			want: "Write-Output \"don't $(Start-Process 'a`b')\"",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := unescapePowerShellObfuscationBackticks(tc.raw); got != tc.want {
				t.Fatalf("unescapePowerShellObfuscationBackticks(%q) = %q, want %q", tc.raw, got, tc.want)
			}
		})
	}
}

func TestWindowsBlockedAppsIssue3333R3EscapedPowerShellSubexprLiterals(t *testing.T) {
	op, store := newWin11Issue3162BackupFixture(t)

	mustMarshalPS := func(cmd string) string {
		raw, err := json.Marshal(map[string]any{
			"name":                 "powershell.exe",
			"additional_arguments": []string{"-c", cmd},
		})
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		return string(raw)
	}

	t.Run("exact R2 repro 32 backtick-escaped subexpr literals allowed", func(t *testing.T) {
		cmd := `Write-Output "` + strings.Repeat("`$(1 + ", 32) + "1" + strings.Repeat(")", 32) + `"`
		assertWindowsCallAllowed(t, op, "launch_app", mustMarshalPS(cmd))
	})

	t.Run("64 backtick-escaped subexpr literals allowed", func(t *testing.T) {
		cmd := `Write-Output "` + strings.Repeat("`$(1 + ", 64) + "1" + strings.Repeat(")", 64) + `"`
		assertWindowsCallAllowed(t, op, "launch_app", mustMarshalPS(cmd))
	})

	t.Run("64 backtick-escaped subexpr literals with obfuscated Write-Output allowed", func(t *testing.T) {
		cmd := "Write-Out`put \"" + strings.Repeat("`$(1 + ", 64) + "1" + strings.Repeat(")", 64) + `"`
		assertWindowsCallAllowed(t, op, "launch_app", mustMarshalPS(cmd))
	})

	t.Run("64 dollar-backtick-paren literals allowed", func(t *testing.T) {
		cmd := `Write-Output "` + strings.Repeat("$`(1 + ", 64) + "1" + strings.Repeat(")", 64) + `"`
		assertWindowsCallAllowed(t, op, "launch_app", mustMarshalPS(cmd))
	})

	t.Run("64 triple-backtick-escaped subexpr literals allowed", func(t *testing.T) {
		cmd := `Write-Output "` + strings.Repeat("```$(1 + ", 64) + "1" + strings.Repeat(")", 64) + `"`
		assertWindowsCallAllowed(t, op, "launch_app", mustMarshalPS(cmd))
	})

	t.Run("32 genuine unescaped subexpr layers in Write-Output allowed", func(t *testing.T) {
		cmd := `Write-Output "` + strings.Repeat("$(1 + ", 32) + "1" + strings.Repeat(")", 32) + `"`
		assertWindowsCallAllowed(t, op, "launch_app", mustMarshalPS(cmd))
	})

	t.Run("33 genuine unescaped subexpr layers in Write-Output blocked", func(t *testing.T) {
		cmd := `Write-Output "` + strings.Repeat("$(1 + ", 33) + "1" + strings.Repeat(")", 33) + `"`
		assertWindowsIssue3283BlockedAll3Gates(t, op, store, "launch_app", mustMarshalPS(cmd))
	})

	t.Run("backtick-escaped dollar followed by genuine unescaped Start-Process blocked", func(t *testing.T) {
		cmd := `Write-Output "` + strings.Repeat("`$(1 + ", 64) + "1" + strings.Repeat(")", 64) + ` $(Start-Process 1Password)"`
		assertWindowsIssue3283BlockedAll3Gates(t, op, store, "launch_app", mustMarshalPS(cmd))
	})

	t.Run("backtick-escaped dollar followed by genuine unescaped obfuscated Start-Process blocked", func(t *testing.T) {
		cmd := "Write-Output \"`$(1 + 1) $(Start-Pro`cess ('1Pass'+'word'))\""
		assertWindowsIssue3283BlockedAll3Gates(t, op, store, "launch_app", mustMarshalPS(cmd))
	})

	t.Run("even backticks before active subexpr blocked", func(t *testing.T) {
		cmd := "Write-Output \"``$(Start-Process ('1Pass'+'word'))\""
		assertWindowsIssue3283BlockedAll3Gates(t, op, store, "launch_app", mustMarshalPS(cmd))
	})

	t.Run("obfuscated backtick command names remain blocked", func(t *testing.T) {
		blockedCmds := []string{
			"S`t`a`r`t`-P`r`o`c`e`s`s 1Password",
			"S`T`A`R`T`-P`R`O`C`E`S`S ('1Pass'+'word')",
			"Start-Pro`cess -File`Path ('1Pass'+'word')",
			"i`e`x \"`$(Start-Process ('1Pass'+'word'))\"",
		}
		for _, cmd := range blockedCmds {
			assertWindowsIssue3283BlockedAll3Gates(t, op, store, "launch_app", mustMarshalPS(cmd))
		}
	})

	t.Run("genuine 500-layer unescaped subexpr blocked in under 15ms", func(t *testing.T) {
		cmd := strings.Repeat("$(1 + ", 500) + "1" + strings.Repeat(")", 500)
		payload := mustMarshalPS(cmd)
		t0 := time.Now()
		assertWindowsIssue3283BlockedAll3Gates(t, op, store, "launch_app", payload)
		elapsed := time.Since(t0)
		t.Logf("R3 genuine 500-layer unescaped $(1 + ...) elapsed=%v", elapsed)
		if elapsed > 15*time.Millisecond {
			t.Fatalf("500-layer unescaped $(1 + ...) took %v (> 15ms)", elapsed)
		}
	})
}
