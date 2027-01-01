package sandbox

import (
	"slices"
	"testing"
)

func TestWindowsPinnedParentAncestorsStandardClaudeLayout(t *testing.T) {
	writable := []string{
		`C:\Users\alice\AppData\Local\Linger\op-temp`,
		`C:\Users\alice\workspace`,
		`C:\Users\alice\AppData\Local\Linger\runtime-homes\scope-1`,
	}
	readOnly := []string{
		`C:\Program Files\nodejs\node.exe`,
		`C:\Users\alice\AppData\Local\Linger\runtime-homes\scope-1\.claude\settings.json`,
		`C:\Users\alice\AppData\Local\Linger\runtime-homes\scope-1\.claude\settings.local.json`,
		`C:\Users\alice\AppData\Local\Linger\runtime-homes\scope-1\settings.json`,
	}

	got := windowsPinnedParentAncestors(writable, readOnly)
	want := []string{
		`C:\Users\alice\AppData\Local\Linger\runtime-homes\scope-1\.claude`,
		`C:\Users\alice\AppData\Local\Linger\runtime-homes\scope-1`,
	}
	if !slices.Equal(got, want) {
		t.Fatalf("windowsPinnedParentAncestors() = %v, want %v", got, want)
	}
}

func TestWindowsPinnedParentAncestorsDeepNestingDedupAndReadOnlyDirExclusion(t *testing.T) {
	writable := []string{
		`C:\ws`,
		`C:\rh`,
	}
	readOnly := []string{
		// ReadOnly directory plus nested ReadOnly file inside it: neither the
		// ReadOnly directory nor its subdirectory may be downgraded to parent-pin,
		// while the strict writable ancestor C:\rh above it must be pinned.
		`C:\rh\rules`,
		`C:\rh\rules\nested\policy.json`,
		// Deep regular file inside C:\ws plus sibling directory under C:\ws\.teamhub.
		`C:\ws\a\b\c\locked.json`,
		`C:\ws\.teamhub\cli`,
		`C:\ws\.teamhub\cli\teamhub.exe`,
	}

	got := windowsPinnedParentAncestors(writable, readOnly)
	want := []string{
		`C:\ws\a\b\c`,
		`C:\ws\a\b`,
		`C:\ws\.teamhub`,
		`C:\ws\a`,
		`C:\rh`,
		`C:\ws`,
	}
	if !slices.Equal(got, want) {
		t.Fatalf("windowsPinnedParentAncestors() = %v, want %v", got, want)
	}
}

func TestWindowsPinnedParentAncestorsNeverPinsVolumeRootsOrOutsideWritable(t *testing.T) {
	cases := []struct {
		name     string
		writable []string
		readOnly []string
		want     []string
	}{
		{
			name:     "drive volume root writable ignored",
			writable: []string{`C:\`, `\\?\D:\`},
			readOnly: []string{`C:\app\settings.json`, `D:\dir\sub\file.json`},
			want:     nil,
		},
		{
			name:     "UNC share volume root writable ignored",
			writable: []string{`\\server\share`, `\\server\share\`, `\\?\UNC\server\share\`},
			readOnly: []string{`\\server\share\app\settings.json`},
			want:     nil,
		},
		{
			name:     "readOnly outside writable never pins system or home dirs",
			writable: []string{`C:\Users\alice\rh`},
			readOnly: []string{
				`C:\Program Files\nodejs\node.exe`,
				`C:\Users\alice\bin\claude.exe`,
				`C:\Users\alice\rh-other\.claude\settings.json`,
			},
			want: nil,
		},
		{
			name:     "empty writable or empty readOnly",
			writable: nil,
			readOnly: []string{`C:\rh\.claude\settings.json`},
			want:     nil,
		},
		{
			name:     "empty readOnly",
			writable: []string{`C:\rh`},
			readOnly: nil,
			want:     nil,
		},
		{
			name:     "readOnly equals writable root excluded",
			writable: []string{`C:\rh`},
			readOnly: []string{`C:\rh`, `C:\rh\.claude\settings.json`},
			want:     nil,
		},
		{
			name:     "prefix boundary does not conflate sibling directories",
			writable: []string{`C:\rh`},
			readOnly: []string{
				`C:\rh\.claude`,
				`C:\rh\.claude-extra\settings.json`,
			},
			want: []string{
				`C:\rh\.claude-extra`,
				`C:\rh`,
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := windowsPinnedParentAncestors(tc.writable, tc.readOnly)
			if !slices.Equal(got, tc.want) {
				t.Fatalf("windowsPinnedParentAncestors(%v, %v) = %v, want %v", tc.writable, tc.readOnly, got, tc.want)
			}
		})
	}
}

func TestWindowsPinnedParentAncestorsReadOnlySweepMode(t *testing.T) {
	// In ReadOnlySweep mode, only operationTemp is writable while workspace and
	// runtimeHome are read-only; only read-only files strictly inside
	// operationTemp (such as a Git gateway auth header) need pinned parents.
	writable := []string{
		`C:\Users\alice\AppData\Local\Temp\linger-op-123`,
	}
	readOnly := []string{
		`C:\Users\alice\workspace`,
		`C:\Users\alice\AppData\Local\Linger\runtime-homes\scope-1`,
		`C:\Users\alice\AppData\Local\Programs\linger\claude.exe`,
		`C:\Users\alice\AppData\Local\Temp\linger-op-123\git\auth.header`,
	}

	got := windowsPinnedParentAncestors(writable, readOnly)
	want := []string{
		`C:\Users\alice\AppData\Local\Temp\linger-op-123\git`,
		`C:\Users\alice\AppData\Local\Temp\linger-op-123`,
	}
	if !slices.Equal(got, want) {
		t.Fatalf("windowsPinnedParentAncestors(ReadOnlySweep) = %v, want %v", got, want)
	}
}

func TestWindowsPinnedParentAncestorsNormalizationCaseSlashesUNCAndExtendedPrefix(t *testing.T) {
	t.Run("mixed case slashes extended prefix and dotdot", func(t *testing.T) {
		writable := []string{`//?/c:/Users/Alice/RH/`}
		readOnly := []string{
			`C:\users\alice\RH\.claude\..\.claude\settings.json`,
			`\\?\C:\USERS\ALICE\rh\.CLAUDE\settings.local.json`,
		}
		got := windowsPinnedParentAncestors(writable, readOnly)
		if len(got) != 2 {
			t.Fatalf("expected 2 deduplicated ancestors, got %v", got)
		}
		if got[0] != `C:\users\alice\RH\.claude` || got[1] != `C:\users\alice\RH` {
			t.Fatalf("unexpected ancestors = %v", got)
		}
	})

	t.Run("UNC paths with extended prefix", func(t *testing.T) {
		writable := []string{`\\?\UNC\FileSrv\ShareA\Homes\u1`}
		readOnly := []string{
			`//FileSrv/ShareA/Homes/u1/.claude/settings.json`,
		}
		got := windowsPinnedParentAncestors(writable, readOnly)
		want := []string{
			`\\FileSrv\ShareA\Homes\u1\.claude`,
			`\\FileSrv\ShareA\Homes\u1`,
		}
		if !slices.Equal(got, want) {
			t.Fatalf("windowsPinnedParentAncestors(UNC) = %v, want %v", got, want)
		}
	})

	t.Run("relative and POSIX paths are ignored cleanly", func(t *testing.T) {
		writable := []string{`/tmp/rh`, `relative\rh`, `C:relative`}
		readOnly := []string{`/tmp/rh/.claude/settings.json`, `relative\rh\a.json`}
		if got := windowsPinnedParentAncestors(writable, readOnly); got != nil {
			t.Fatalf("expected nil for non-Windows/relative paths, got %v", got)
		}
	})
}
