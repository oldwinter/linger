package sandbox

import (
	"encoding/base64"
	"encoding/json"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"pgregory.net/rapid"
)

func propGenCleanAbsPath(t *rapid.T) string {
	n := rapid.IntRange(1, 4).Draw(t, "segCount")
	segs := make([]string, 0, n)
	for range n {
		seg := rapid.StringMatching(`^[a-zA-Z0-9._-]{1,12}$`).Draw(t, "seg")
		if seg == "." || seg == ".." {
			seg = "dir"
		}
		segs = append(segs, seg)
	}
	return filepath.Join(append([]string{string(filepath.Separator)}, segs...)...)
}

func propGenInvalidPolicyPath(t *rapid.T) string {
	return rapid.OneOf(
		rapid.SampledFrom([]string{
			"",
			" ",
			"\t",
			"relative/path",
			"./local",
			"../escape",
			"/tmp/has\x00nul",
			"/tmp/has\rcr",
			"/tmp/has\nlf",
		}),
		rapid.StringMatching(`^[a-z]{1,6}/[a-z]{1,6}$`),
		rapid.Custom(func(t *rapid.T) string {
			base := propGenCleanAbsPath(t)
			bad := rapid.SampledFrom([]string{"\x00", "\r", "\n"}).Draw(t, "badCtrl")
			return base + bad + "x"
		}),
	).Draw(t, "invalidPath")
}

// TestPropertyDefaultSensitivePathsKeychainExclusion verifies commit 56858db3a
// (sandbox-default-sensitive-paths-keychain-exclusion) and bdee29b37.
func TestPropertyDefaultSensitivePathsKeychainExclusion(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", "")

	requiredRel := []string{
		".ssh",
		".aws",
		".gnupg",
		".kube",
		".docker",
		".netrc",
		filepath.Join(".config", "magpie"),
	}

	rapid.Check(t, func(t *rapid.T) {
		isAbs := rapid.Bool().Draw(t, "isAbs")
		if !isAbs {
			badHome := rapid.OneOf(
				rapid.SampledFrom([]string{"", "   ", "\t", "relative/home", "./home", "../home"}),
				rapid.StringMatching(`^[a-z0-9_.-]{1,10}(/[a-z0-9_.-]{1,10}){0,2}$`),
			).Draw(t, "nonAbsHome")
			if got := DefaultSensitivePaths(badHome); got != nil {
				t.Fatalf("DefaultSensitivePaths(%q) = %v, want nil", badHome, got)
			}
			return
		}

		home := propGenCleanAbsPath(t)
		// Optionally add harmless leading/trailing spaces or trailing slash.
		rawHome := rapid.SampledFrom([]string{home, " " + home + " ", home + string(filepath.Separator)}).Draw(t, "rawHome")
		cleanHome := filepath.Clean(strings.TrimSpace(rawHome))

		paths := DefaultSensitivePaths(rawHome)
		if len(paths) == 0 {
			t.Fatalf("DefaultSensitivePaths(%q) returned empty slice", rawHome)
		}
		for _, rel := range requiredRel {
			want := filepath.Join(cleanHome, rel)
			if !slices.Contains(paths, want) {
				t.Fatalf("DefaultSensitivePaths(%q) missing required path %q (got %v)", rawHome, want, paths)
			}
		}
		for _, p := range paths {
			if p != filepath.Clean(p) {
				t.Fatalf("DefaultSensitivePaths returned uncleaned path %q", p)
			}
			rel, err := filepath.Rel(cleanHome, p)
			if err != nil || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) {
				t.Fatalf("DefaultSensitivePaths returned path %q outside home %q", p, cleanHome)
			}
			if strings.Contains(filepath.ToSlash(p), "Library/Keychains") {
				t.Fatalf("DefaultSensitivePaths must never deny Library/Keychains, got %q", p)
			}
		}
	})
}

// TestPropertySandboxPolicyValidationAndConstructors verifies commit bdee29b37
// (sandbox-policy-validation-and-constructors).
func TestPropertySandboxPolicyValidationAndConstructors(t *testing.T) {
	t.Setenv("XDG_CONFIG_HOME", "")

	rapid.Check(t, func(t *rapid.T) {
		mkPaths := func(label string) []string {
			n := rapid.IntRange(0, 4).Draw(t, label+"Len")
			out := make([]string, 0, n)
			for range n {
				out = append(out, propGenCleanAbsPath(t))
			}
			return out
		}

		validPolicy := Policy{
			ReadOnlySweep: rapid.Bool().Draw(t, "roSweep"),
			ReadOnlyPaths: mkPaths("ro"),
			ReadablePaths: mkPaths("readable"),
			WritablePaths: mkPaths("writable"),
			DeniedPaths:   mkPaths("denied"),
		}
		if err := validPolicy.Validate(); err != nil {
			t.Fatalf("expected valid Policy %+v to validate, got %v", validPolicy, err)
		}

		// Inject an invalid path into any of the four lists and assert Validate fails.
		badPath := propGenInvalidPolicyPath(t)
		field := rapid.IntRange(0, 3).Draw(t, "corruptField")
		badPolicy := validPolicy
		switch field {
		case 0:
			badPolicy.ReadOnlyPaths = append(slices.Clone(validPolicy.ReadOnlyPaths), badPath)
		case 1:
			badPolicy.ReadablePaths = append(slices.Clone(validPolicy.ReadablePaths), badPath)
		case 2:
			badPolicy.WritablePaths = append(slices.Clone(validPolicy.WritablePaths), badPath)
		case 3:
			badPolicy.DeniedPaths = append(slices.Clone(validPolicy.DeniedPaths), badPath)
		}
		if err := badPolicy.Validate(); err == nil {
			t.Fatalf("expected Policy with invalid path %q in field %d to fail Validate", badPath, field)
		}

		// Check StandardPolicy and ReadOnlySweepPolicy constructors.
		home := propGenCleanAbsPath(t)
		ws := rapid.OneOf(rapid.Just(""), rapid.Just("  "), rapid.Custom(propGenCleanAbsPath)).Draw(t, "ws")
		opTmp := rapid.OneOf(rapid.Just(""), rapid.Just("\t"), rapid.Custom(propGenCleanAbsPath)).Draw(t, "opTmp")
		managed := mkPaths("managed")

		std := StandardPolicy(home, ws, opTmp, managed...)
		if std.ReadOnlySweep {
			t.Fatalf("StandardPolicy set ReadOnlySweep=true")
		}
		if strings.TrimSpace(ws) != "" && !slices.Contains(std.WritablePaths, ws) {
			t.Fatalf("StandardPolicy missing workspace %q in WritablePaths: %v", ws, std.WritablePaths)
		}
		if strings.TrimSpace(opTmp) != "" && !slices.Contains(std.WritablePaths, opTmp) {
			t.Fatalf("StandardPolicy missing opTemp %q in WritablePaths: %v", opTmp, std.WritablePaths)
		}
		if !slices.Equal(std.ReadOnlyPaths, managed) {
			t.Fatalf("StandardPolicy ReadOnlyPaths=%v want %v", std.ReadOnlyPaths, managed)
		}

		sweep := ReadOnlySweepPolicy(home, ws, opTmp, managed...)
		if !sweep.ReadOnlySweep {
			t.Fatalf("ReadOnlySweepPolicy set ReadOnlySweep=false")
		}
		if strings.TrimSpace(ws) != "" {
			if !slices.Contains(sweep.ReadOnlyPaths, ws) {
				t.Fatalf("ReadOnlySweepPolicy missing workspace %q in ReadOnlyPaths: %v", ws, sweep.ReadOnlyPaths)
			}
			if slices.Contains(sweep.WritablePaths, ws) && ws != opTmp {
				t.Fatalf("ReadOnlySweepPolicy leaked workspace %q into WritablePaths: %v", ws, sweep.WritablePaths)
			}
		}
		if strings.TrimSpace(opTmp) != "" {
			if !slices.Equal(sweep.WritablePaths, []string{opTmp}) {
				t.Fatalf("ReadOnlySweepPolicy WritablePaths=%v want [%q]", sweep.WritablePaths, opTmp)
			}
		} else if len(sweep.WritablePaths) != 0 {
			t.Fatalf("ReadOnlySweepPolicy expected empty WritablePaths when opTmp blank, got %v", sweep.WritablePaths)
		}
	})
}

// TestPropertySandboxApplyAndRunHelperFailClosed verifies commit e769aeea6
// (sandbox-apply-and-run-helper-fail-closed).
func TestPropertySandboxApplyAndRunHelperFailClosed(t *testing.T) {
	t.Run("ApplyRejectsNilCmdAndInvalidPolicyWithoutMutation", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			badPath := propGenInvalidPolicyPath(t)
			badPolicy := Policy{
				ReadOnlySweep: rapid.Bool().Draw(t, "sweep"),
				DeniedPaths:   []string{badPath},
			}
			validPolicy := Policy{
				ReadOnlySweep: rapid.Bool().Draw(t, "sweepValid"),
				WritablePaths: []string{propGenCleanAbsPath(t)},
			}
			opts := ApplyOptions{RequireEnforcement: rapid.Bool().Draw(t, "require")}

			if _, err := Apply(nil, validPolicy, opts); err == nil {
				t.Fatalf("Apply(nil, ...) unexpectedly succeeded")
			}

			origPath := "/bin/echo"
			origArgs := []string{"/bin/echo", "hello", rapid.StringMatching(`^[a-z0-9]{1,8}$`).Draw(t, "arg")}
			cmd := exec.Command(origPath, origArgs[1:]...)
			cmd.Path = origPath
			cmd.Args = slices.Clone(origArgs)

			if _, err := Apply(cmd, badPolicy, opts); err == nil {
				t.Fatalf("Apply with invalid policy (%q) unexpectedly succeeded", badPath)
			}
			if cmd.Path != origPath || !slices.Equal(cmd.Args, origArgs) {
				t.Fatalf("Apply mutated cmd on validation failure: path=%q args=%v", cmd.Path, cmd.Args)
			}
		})
	})

	t.Run("RunHelperRejectsMalformedArgumentsAndPolicies", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			kind := rapid.IntRange(0, 6).Draw(t, "badArgKind")
			var argv []string
			switch kind {
			case 0:
				// Unknown flag before --
				flag := "--unknown-" + rapid.StringMatching(`^[a-z]{1,8}$`).Draw(t, "uflag")
				argv = []string{flag, "--", "/usr/bin/true"}
			case 1:
				// Missing --policy-json value
				argv = []string{"--policy-json"}
			case 2:
				// Missing target after --
				raw, _ := json.Marshal(Policy{})
				argv = []string{"--policy-json", base64.RawURLEncoding.EncodeToString(raw), "--"}
			case 3:
				// Missing -- altogether
				raw, _ := json.Marshal(Policy{})
				argv = []string{"--policy-json", base64.RawURLEncoding.EncodeToString(raw)}
			case 4:
				// Invalid base64url encoding
				argv = []string{"--policy-json", "!!!not-base64!!!", "--", "/usr/bin/true"}
			case 5:
				// Valid base64url, malformed JSON
				badJSON := rapid.SampledFrom([]string{"{", "not-json", `{"ReadOnlySweep": "nope"}`}).Draw(t, "badJSON")
				argv = []string{"--policy-json", base64.RawURLEncoding.EncodeToString([]byte(badJSON)), "--", "/usr/bin/true"}
			case 6:
				// Valid JSON, invalid Policy (fails Validate)
				raw, _ := json.Marshal(Policy{WritablePaths: []string{propGenInvalidPolicyPath(t)}})
				argv = []string{"--policy-json", base64.RawURLEncoding.EncodeToString(raw), "--", "/usr/bin/true"}
			}

			if code := RunHelper(argv); code != 2 {
				t.Fatalf("RunHelper(%q) = %d, want 2", argv, code)
			}
		})
	})
}
