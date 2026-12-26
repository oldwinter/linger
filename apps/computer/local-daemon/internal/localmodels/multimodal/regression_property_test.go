package multimodal

import (
	"bytes"
	"context"
	"errors"
	"math"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"pgregory.net/rapid"
)

func propMMRandCase(t *rapid.T, s, label string) string {
	var b strings.Builder
	b.Grow(len(s))
	for i := range len(s) {
		ch := s[i]
		if ch >= 'a' && ch <= 'z' && rapid.Bool().Draw(t, label+"_u_"+strconv.Itoa(i)) {
			ch -= 'a' - 'A'
		} else if ch >= 'A' && ch <= 'Z' && rapid.Bool().Draw(t, label+"_l_"+strconv.Itoa(i)) {
			ch += 'a' - 'A'
		}
		b.WriteByte(ch)
	}
	return b.String()
}

func propMMHasFlag(args []string, flag string) bool {
	for _, a := range args {
		if a == flag || strings.HasPrefix(a, flag+"=") {
			return true
		}
	}
	return false
}

func propMMFlagValue(args []string, flag string) (string, bool) {
	for i := 0; i < len(args); i++ {
		if args[i] == flag && i+1 < len(args) {
			return args[i+1], true
		}
	}
	return "", false
}

// Regression property test for commit ff9acb78f (bug class: multimodal-cli-env-and-path-sanitization).
func TestPropertyMultimodalFf9acb78fCLIEnvAndPathSanitization(t *testing.T) {
	t.Run("DedupeCleanDirsAndExtractPathDirs", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			n := rapid.IntRange(0, 12).Draw(t, "n")
			dirs := make([]string, n)
			for i := range n {
				dirs[i] = rapid.SampledFrom([]string{
					"", "   ", "\t",
					"/usr/bin", "/usr/bin/", "/usr/./bin",
					"/opt/homebrew/bin", " /opt/homebrew/bin/ ",
					"/tmp/a/../b", "/tmp/b", "rel/dir", "rel/./dir",
				}).Draw(t, "d_"+strconv.Itoa(i))
			}
			got := dedupeCleanDirs(dirs)
			// Idempotent.
			if !slices.Equal(dedupeCleanDirs(got), got) {
				t.Fatalf("dedupeCleanDirs is not idempotent: %v vs %v", got, dedupeCleanDirs(got))
			}
			// No blanks, every entry cleaned, unique, preserving first-seen order.
			seen := make(map[string]struct{}, len(got))
			var want []string
			for _, raw := range dirs {
				trimmed := strings.TrimSpace(raw)
				if trimmed == "" {
					continue
				}
				cleaned := filepath.Clean(trimmed)
				if _, ok := seen[cleaned]; ok {
					continue
				}
				seen[cleaned] = struct{}{}
				want = append(want, cleaned)
			}
			if !slices.Equal(got, want) {
				t.Fatalf("dedupeCleanDirs(%v) = %v, want %v", dirs, got, want)
			}

			// extractPathDirsFromEnv matches PATH case-insensitively and returns deduped clean dirs.
			pathKey := propMMRandCase(t, "PATH", "pk")
			nonEmpty := make([]string, 0, len(dirs))
			for _, d := range dirs {
				if strings.TrimSpace(d) != "" {
					nonEmpty = append(nonEmpty, strings.TrimSpace(d))
				}
			}
			env := []string{
				"HOME=/tmp/home",
				pathKey + "=" + strings.Join(nonEmpty, string(os.PathListSeparator)),
			}
			extracted := extractPathDirsFromEnv(env)
			if !slices.Equal(extracted, dedupeCleanDirs(filepath.SplitList(strings.Join(nonEmpty, string(os.PathListSeparator))))) {
				t.Fatalf("extractPathDirsFromEnv mismatch: got %v", extracted)
			}
		})
	})

	t.Run("BuildIsolatedCLIEnvMergesPathsAndStripsSecrets", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			secretKey := rapid.SampledFrom([]string{
				"OPENAI_API_KEY", "ANTHROPIC_API_KEY", "AWS_SECRET_ACCESS_KEY",
				"LINGER_TOKEN", "GITHUB_TOKEN", "PYTHONSTARTUP", "LD_PRELOAD", "HTTP_PROXY",
			}).Draw(t, "secretKey")
			secretVal := "secret-" + rapid.StringMatching(`[A-Za-z0-9]{8,16}`).Draw(t, "secretVal")
			hostEnv := []string{
				"PATH=/usr/bin" + string(os.PathListSeparator) + "/bin",
				"HOME=/tmp/prop-home",
				secretKey + "=" + secretVal,
			}
			extraEnv := []string{"CUSTOM_SAFE_FLAG=1"}
			binDir := filepath.Clean(rapid.SampledFrom([]string{"/opt/custom/bin", "/usr/local/mflux/bin", "."}).Draw(t, "binDir"))
			resolvedBin := filepath.Join(binDir, "mflux-generate-flux2")
			if binDir == "." {
				resolvedBin = "mflux-generate-flux2"
			}
			extraPathDirs := []string{"/tmp/extra-a/", "/tmp/extra-b/./", "/tmp/extra-a"}

			out := buildIsolatedCLIEnv(hostEnv, extraEnv, resolvedBin, extraPathDirs)

			pathEntries := 0
			var pathDirs []string
			for _, entry := range out {
				k, v, ok := strings.Cut(entry, "=")
				if !ok {
					t.Fatalf("malformed env entry %q", entry)
				}
				if strings.EqualFold(k, secretKey) || strings.Contains(v, secretVal) {
					t.Fatalf("secret %s leaked into isolated CLI env: %q", secretKey, entry)
				}
				if strings.EqualFold(k, "PATH") {
					pathEntries++
					pathDirs = filepath.SplitList(v)
				}
			}
			if pathEntries > 1 {
				t.Fatalf("expected at most 1 PATH entry, got %d in %v", pathEntries, out)
			}
			if binDir != "." && !slices.Contains(pathDirs, binDir) {
				t.Fatalf("resolved bin dir %q missing from PATH %v", binDir, pathDirs)
			}
			for _, d := range dedupeCleanDirs(extraPathDirs) {
				if !slices.Contains(pathDirs, d) {
					t.Fatalf("extraPathDir %q missing from PATH %v", d, pathDirs)
				}
			}
			for _, d := range DefaultUserBinDirs() {
				if !slices.Contains(pathDirs, d) {
					t.Fatalf("default user bin dir %q missing from PATH %v", d, pathDirs)
				}
			}
			if !slices.Equal(dedupeCleanDirs(pathDirs), pathDirs) {
				t.Fatalf("merged PATH dirs not deduplicated/clean: %v", pathDirs)
			}
		})
	})

	t.Run("BuildIsolatedCLIEnvSingleCaseInsensitivePathWithMixedCaseInput", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			k1 := propMMRandCase(t, "PATH", "k1")
			k2 := propMMRandCase(t, "PATH", "k2")
			hostEnv := []string{k1 + "=/usr/bin", k2 + "=/bin"}
			extraEnv := []string{propMMRandCase(t, "PATH", "k3") + "=/tmp/custom"}
			out := buildIsolatedCLIEnv(hostEnv, extraEnv, "/opt/tool/bin/cli", []string{"/tmp/extra"})
			pathCount := 0
			for _, entry := range out {
				if k, _, ok := strings.Cut(entry, "="); ok && strings.EqualFold(k, "PATH") {
					pathCount++
				}
			}
			if pathCount > 1 {
				t.Fatalf("buildIsolatedCLIEnv produced %d case-insensitive PATH entries: %v", pathCount, out)
			}
		})
	})

	t.Run("LookPathWithFallbackIgnoresFallbackOnBlankOrSlashes", func(t *testing.T) {
		fallbackDir := t.TempDir()
		binName := "prop-fake-tool"
		if runtime.GOOS == "windows" {
			binName += ".exe"
		}
		binPath := filepath.Join(fallbackDir, binName)
		if err := os.WriteFile(binPath, []byte("#!/bin/sh\n"), 0o700); err != nil {
			t.Fatal(err)
		}

		rapid.Check(t, func(t *rapid.T) {
			// Bare name resolves from fallbackDir.
			if got, err := LookPathWithFallback("prop-fake-tool", []string{fallbackDir}); err != nil || got != binPath {
				t.Fatalf("bare lookup failed: got (%q, %v) want %q", got, err, binPath)
			}

			// Blank names always fail.
			blank := rapid.SampledFrom([]string{"", " ", "\t", "\n", "   "}).Draw(t, "blank")
			if _, err := LookPathWithFallback(blank, []string{fallbackDir}); err == nil {
				t.Fatalf("blank executable %q unexpectedly resolved", blank)
			}

			// Any name containing '/' or '\' (pointing to non-existent relative/abs path) must NOT search fallbackDir.
			sep := rapid.SampledFrom([]string{"/", `\`}).Draw(t, "sep")
			prefix := rapid.StringMatching(`[a-z]{1,6}`).Draw(t, "prefix")
			withSlash := prefix + sep + "prop-fake-tool"
			if got, err := LookPathWithFallback(withSlash, []string{fallbackDir}); err == nil {
				t.Fatalf("path with separator %q unexpectedly searched fallback and resolved to %q", withSlash, got)
			}
		})
	})
}

// Regression property test for commit ff9acb78f (bug class: multimodal-bounded-output-and-diagnostic-sanitizer).
func TestPropertyMultimodalFf9acb78fBoundedOutputAndDiagnostics(t *testing.T) {
	t.Parallel()
	ansiCSIPattern := regexp.MustCompile(`\x1b\[[0-?]*[ -/]*[@-~]`)

	t.Run("BoundedOutputBufferInvariants", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			limit := rapid.IntRange(1, 256).Draw(t, "limit")
			buf := newBoundedOutputBuffer(limit)
			nChunks := rapid.IntRange(0, 16).Draw(t, "nChunks")
			totalWritten := 0
			var rawAll bytes.Buffer
			for i := range nChunks {
				chunk := rapid.SliceOfN(rapid.ByteRange(0x20, 0x7e), 0, 64).Draw(t, "c_"+strconv.Itoa(i))
				n, err := buf.Write(chunk)
				if err != nil || n != len(chunk) {
					t.Fatalf("Write returned (%d, %v), want (%d, nil)", n, err, len(chunk))
				}
				totalWritten += len(chunk)
				rawAll.Write(chunk)
				if buf.buf.Len() > limit {
					t.Fatalf("buffered bytes %d exceeded limit %d", buf.buf.Len(), limit)
				}
			}

			gotStr := buf.String()
			trimmedPrefix := strings.TrimSpace(string(rawAll.Bytes()[:min(totalWritten, limit)]))
			wantTruncated := totalWritten > limit && trimmedPrefix != ""
			if strings.HasSuffix(gotStr, " [truncated]") != wantTruncated {
				t.Fatalf("String()=%q truncated suffix=%v want %v (totalWritten=%d limit=%d)",
					gotStr, strings.HasSuffix(gotStr, " [truncated]"), wantTruncated, totalWritten, limit)
			}
		})
	})

	t.Run("SanitizeCLIDiagnosticInvariants", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			nParts := rapid.IntRange(0, 12).Draw(t, "nParts")
			var raw strings.Builder
			for i := range nParts {
				part := rapid.OneOf(
					rapid.SampledFrom([]string{
						"\x1b[96m", "\x1b[0m", "\x1b[38;5;208m", "\x1b[2K", "\x1b[1;31m",
						"\r", "\n", "\t", "\x00", "\x07", "\x1b", "\x7f", "   ",
					}),
					rapid.StringOfN(rapid.RuneFrom([]rune("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.:/_- ")), 1, 80, -1),
				).Draw(t, "p_"+strconv.Itoa(i))
				raw.WriteString(part)
			}
			got := sanitizeCLIDiagnostic(raw.String())
			if len(got) > 512 {
				t.Fatalf("len(sanitizeCLIDiagnostic)=%d > 512", len(got))
			}
			for i := range len(got) {
				if got[i] < 0x20 || got[i] == 0x7f {
					t.Fatalf("control byte 0x%02x remained in %q", got[i], got)
				}
			}
			if ansiCSIPattern.MatchString(got) {
				t.Fatalf("ANSI CSI sequence remained in %q", got)
			}
			if got != strings.TrimSpace(got) {
				t.Fatalf("leading/trailing whitespace remained in %q", got)
			}
			if strings.Contains(got, "  ") {
				t.Fatalf("double space remained in %q", got)
			}
		})
	})

	t.Run("ReadVerifiedOutputFileInvariants", func(t *testing.T) {
		dir := t.TempDir()
		subDir := filepath.Join(dir, "subdir")
		if err := os.MkdirAll(subDir, 0o700); err != nil {
			t.Fatal(err)
		}
		target := filepath.Join(dir, "target.bin")
		if err := os.WriteFile(target, []byte("ok"), 0o600); err != nil {
			t.Fatal(err)
		}
		sym := filepath.Join(dir, "sym.bin")
		hasSymlink := os.Symlink(target, sym) == nil
		sentinel := errors.New("sentinel output error")

		var seq atomic.Int64
		rapid.Check(t, func(t *rapid.T) {
			maxBytes := rapid.Int64Range(1, 256).Draw(t, "maxBytes")
			size := rapid.IntRange(0, 320).Draw(t, "size")
			payload := rapid.SliceOfN(rapid.Byte(), size, size).Draw(t, "payload")

			p := filepath.Join(dir, "out-"+strconv.FormatInt(seq.Add(1), 10)+".bin")
			if err := os.WriteFile(p, payload, 0o600); err != nil {
				t.Fatalf("write: %v", err)
			}
			defer func() { _ = os.Remove(p) }()

			got, err := readVerifiedOutputFile(p, maxBytes, sentinel)
			if size == 0 || int64(size) > maxBytes {
				if !errors.Is(err, sentinel) {
					t.Fatalf("size=%d max=%d: expected wrapped sentinel error, got %v", size, maxBytes, err)
				}
			} else {
				if err != nil || !bytes.Equal(got, payload) {
					t.Fatalf("size=%d max=%d: expected exact payload, got err=%v", size, maxBytes, err)
				}
			}

			// Missing, directory, and symlink all wrap sentinel.
			if _, err := readVerifiedOutputFile(filepath.Join(dir, "missing"), maxBytes, sentinel); !errors.Is(err, sentinel) {
				t.Fatalf("missing file did not wrap sentinel: %v", err)
			}
			if _, err := readVerifiedOutputFile(subDir, maxBytes, sentinel); !errors.Is(err, sentinel) {
				t.Fatalf("directory did not wrap sentinel: %v", err)
			}
			if hasSymlink {
				if _, err := readVerifiedOutputFile(sym, maxBytes, sentinel); !errors.Is(err, sentinel) {
					t.Fatalf("symlink did not wrap sentinel: %v", err)
				}
			}
		})
	})
}

// Regression property test for commit ff9acb78f (bug class: mflux-cli-arg-guardrails-and-preset-resolution).
func TestPropertyMFluxFf9acb78fCLIArgGuardrailsAndPresetResolution(t *testing.T) {
	t.Parallel()
	t.Run("BuildMFluxCLIArgsGuardrails", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			preset := rapid.SampledFrom(BuiltinImagePresets()).Draw(t, "preset")
			hasGuidance := rapid.Bool().Draw(t, "hasGuidance")
			var guidancePtr *float64
			if hasGuidance {
				g := rapid.SampledFrom([]float64{0.0, 0.5, 1.0, 3.5, 7.5, 15.0}).Draw(t, "guidance")
				guidancePtr = &g
			}
			hasSeed := rapid.Bool().Draw(t, "hasSeed")
			var seedPtr *int64
			if hasSeed {
				s := rapid.Int64Range(0, 1<<30).Draw(t, "seed")
				seedPtr = &s
			}
			refPath := rapid.SampledFrom([]string{"", "/tmp/ref.png"}).Draw(t, "refPath")
			prompt := rapid.SampledFrom([]string{
				"a clean architectural sketch",
				"-minimalist",
				"--help",
				"---",
				"-q",
				"-\u8d5b\u535a\u670b\u514b",
			}).Draw(t, "prompt")
			req := ImageGenerateRequest{
				Model:          preset.ID,
				Prompt:         prompt,
				NegativePrompt: rapid.SampledFrom([]string{"", "blurry, watermark", "-blurry"}).Draw(t, "negPrompt"),
				Width:          1024,
				Height:         1024,
				Steps:          preset.DefaultSteps,
				Guidance:       guidancePtr,
				Seed:           seedPtr,
			}
			args := buildMFluxCLIArgs(preset, req, "/tmp/out.png", refPath, nil)

			if !slices.Contains(args, "--prompt="+prompt) || slices.Contains(args, "--prompt") {
				t.Fatalf("buildMFluxCLIArgs must emit single-token --prompt=<value>, got %v", args)
			}

			if propMMHasFlag(args, "--negative-prompt") {
				t.Fatalf("buildMFluxCLIArgs emitted forbidden --negative-prompt for preset %s: %v", preset.ID, args)
			}
			switch preset.ID {
			case PresetFlux2Klein4BID:
				hasImgPaths := propMMHasFlag(args, "--image-paths")
				if hasImgPaths != (refPath != "") {
					t.Fatalf("flux2 --image-paths=%v want %v", hasImgPaths, refPath != "")
				}
				hasGuide := propMMHasFlag(args, "--guidance")
				wantGuide := guidancePtr != nil && *guidancePtr == 1.0
				if hasGuide != wantGuide {
					t.Fatalf("flux2 --guidance=%v want %v (guidance=%v)", hasGuide, wantGuide, guidancePtr)
				}
			case PresetZImageTurboID:
				for _, forbidden := range []string{"--model", "--image-paths", "--negative-prompt", "--guidance"} {
					if propMMHasFlag(args, forbidden) {
						t.Fatalf("z-image-turbo emitted forbidden flag %s: %v", forbidden, args)
					}
				}
			}
		})
	})

	t.Run("ResolveBinaryForPresetAndValidateBlockedFlags", func(t *testing.T) {
		blocked := []string{
			"--model-dir", "--output-path", "--image-paths", "--prompt",
			"--prompt-file", "--negative-prompt", "--guidance", "--guide-scale",
		}
		rapid.Check(t, func(t *rapid.T) {
			var lookedUp string
			adapter, err := NewMFluxAdapter(MFluxConfig{
				LookPath: func(file string) (string, error) {
					lookedUp = file
					return "/usr/local/bin/" + file, nil
				},
			})
			if err != nil {
				t.Fatalf("NewMFluxAdapter: %v", err)
			}

			// Unknown preset rejected with ErrUnknownImagePreset.
			unknown := "unknown-preset-" + rapid.StringMatching(`[a-z0-9]{1,8}`).Draw(t, "unknown")
			if _, err := adapter.ResolveBinaryForPreset(unknown, rapid.Bool().Draw(t, "isEditUnk")); !errors.Is(err, ErrUnknownImagePreset) {
				t.Fatalf("expected ErrUnknownImagePreset for %q, got %v", unknown, err)
			}

			// Edit on non-edit preset rejected with ErrInvalidImageRequest.
			if _, err := adapter.ResolveBinaryForPreset(PresetZImageTurboID, true); !errors.Is(err, ErrInvalidImageRequest) {
				t.Fatalf("expected ErrInvalidImageRequest for edit on %s, got %v", PresetZImageTurboID, err)
			}

			// Valid preset resolves to upstreamMFluxBinaryForPreset.
			isEdit := rapid.Bool().Draw(t, "isEditFlux")
			wantBin := upstreamMFluxBinaryForPreset(PresetFlux2Klein4BID, isEdit)
			if _, err := adapter.ResolveBinaryForPreset(PresetFlux2Klein4BID, isEdit); err != nil || lookedUp != wantBin {
				t.Fatalf("ResolveBinaryForPreset(flux2, %v) looked up %q err=%v, want %q", isEdit, lookedUp, err, wantBin)
			}

			// MFluxConfig.Validate rejects blocked ExtraArgs in --flag or --flag=val form.
			flag := propMMRandCase(t, rapid.SampledFrom(blocked).Draw(t, "blocked"), "b")
			if rapid.Bool().Draw(t, "withVal") {
				flag += "=" + rapid.StringMatching(`[a-z0-9._/-]{0,10}`).Draw(t, "val")
			}
			if err := (MFluxConfig{ExtraArgs: []string{flag}}).Validate(); !errors.Is(err, ErrInvalidMFluxConfig) {
				t.Fatalf("MFluxConfig.Validate accepted blocked ExtraArg %q (err=%v)", flag, err)
			}
		})
	})
}

// Regression property test for commit ff9acb78f (bug class: wan-video-frame-cadence-and-model-dir-validation).
func TestPropertyWanFf9acb78fFrameCadenceAndModelDirValidation(t *testing.T) {
	t.Parallel()
	t.Run("NormalizeVideoRequestFrameCadence4nPlus1", func(t *testing.T) {
		maxFrames := MaxVideoDurationSeconds*MaxVideoFPS + 1
		rapid.Check(t, func(t *rapid.T) {
			numFrames := rapid.IntRange(-10, maxFrames+20).Draw(t, "numFrames")
			req := VideoGenerateRequest{
				Model:     PresetWan21T2V13BID,
				Prompt:    "ocean waves at sunrise",
				NumFrames: numFrames,
			}
			norm, _, err := normalizeVideoRequest(req)
			if numFrames == 0 {
				if err != nil {
					t.Fatalf("default numFrames=0 failed: %v", err)
				}
				if norm.NumFrames < 5 || norm.NumFrames > maxFrames || (norm.NumFrames-1)%4 != 0 {
					t.Fatalf("derived numFrames=%d violates 4n+1 in [5, %d]", norm.NumFrames, maxFrames)
				}
				return
			}
			wantValid := numFrames >= 5 && numFrames <= maxFrames && (numFrames-1)%4 == 0
			if wantValid && err != nil {
				t.Fatalf("valid numFrames=%d rejected: %v", numFrames, err)
			}
			if !wantValid && !errors.Is(err, ErrInvalidVideoRequest) {
				t.Fatalf("invalid numFrames=%d expected ErrInvalidVideoRequest, got err=%v", numFrames, err)
			}
		})
	})

	t.Run("ValidateModelDirPathShellDashAndSlashTraversal", func(t *testing.T) {
		shellChars := []string{"\x00", "\r", "\n", ";", "|", "&", "$", "`", "<", ">"}
		rapid.Check(t, func(t *rapid.T) {
			kind := rapid.IntRange(0, 2).Draw(t, "kind")
			var badDir string
			switch kind {
			case 0:
				bad := rapid.SampledFrom(shellChars).Draw(t, "bad")
				badDir = "/tmp/wan" + bad + "dir"
			case 1:
				badDir = "-" + rapid.StringMatching(`[a-zA-Z0-9_-]{0,10}`).Draw(t, "dash")
			case 2:
				badDir = rapid.SampledFrom([]string{"..", "../models", "models/../secret", "/tmp/a/../b"}).Draw(t, "trav")
			}
			if err := validateModelDirPath(badDir); err == nil {
				t.Fatalf("validateModelDirPath(%q) returned nil", badDir)
			}
			if err := (WanVideoConfig{ModelDir: badDir}).Validate(); !errors.Is(err, ErrInvalidWanConfig) {
				t.Fatalf("WanVideoConfig.Validate accepted bad ModelDir %q (err=%v)", badDir, err)
			}
		})
	})

	t.Run("ValidateModelDirPathBackslashTraversal", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			prefix := rapid.StringMatching(`[a-z0-9_-]{1,6}`).Draw(t, "prefix")
			suffix := rapid.StringMatching(`[a-z0-9_-]{1,6}`).Draw(t, "suffix")
			badDir := prefix + `\..\` + suffix
			if err := validateModelDirPath(badDir); err == nil {
				t.Fatalf("validateModelDirPath(%q) did not reject backslash traversal segment '..'", badDir)
			}
		})
	})

	t.Run("BuildWanCLIArgsContract", func(t *testing.T) {
		preset := BuiltinVideoPresets()[0]
		rapid.Check(t, func(t *rapid.T) {
			modelDir := rapid.SampledFrom([]string{"", "   ", "/tmp/wan-weights"}).Draw(t, "modelDir")
			prompt := rapid.SampledFrom([]string{
				"a drone flying over misty peaks",
				"-minimalist",
				"--help",
				"---",
				"-q",
				"-\u8d5b\u535a\u670b\u514b",
			}).Draw(t, "prompt")
			negPrompt := rapid.SampledFrom([]string{"", "blurry", "-blurry"}).Draw(t, "negPrompt")
			var guidePtr *float64
			if rapid.Bool().Draw(t, "hasGuide") {
				g := rapid.Float64Range(0, 15).Draw(t, "g")
				guidePtr = &g
			}
			var seedPtr *int64
			if rapid.Bool().Draw(t, "hasSeed") {
				s := rapid.Int64Range(0, 1<<30).Draw(t, "s")
				seedPtr = &s
			}
			req := VideoGenerateRequest{
				Model:          preset.ID,
				Prompt:         prompt,
				NegativePrompt: negPrompt,
				Width:          832,
				Height:         480,
				FPS:            16,
				NumFrames:      49,
				Steps:          30,
				Guidance:       guidePtr,
				Seed:           seedPtr,
			}
			args := buildWanCLIArgs(preset, req, modelDir, "/tmp/out.mp4", nil)

			if !slices.Contains(args, "--prompt="+prompt) || slices.Contains(args, "--prompt") {
				t.Fatalf("buildWanCLIArgs must emit single-token --prompt=<value>, got %v", args)
			}
			if negPrompt != "" {
				if !slices.Contains(args, "--negative-prompt="+negPrompt) || slices.Contains(args, "--negative-prompt") {
					t.Fatalf("buildWanCLIArgs must emit single-token --negative-prompt=<value>, got %v", args)
				}
			}

			if propMMHasFlag(args, "--fps") {
				t.Fatalf("buildWanCLIArgs emitted unsupported --fps: %v", args)
			}
			if tilingVal, ok := propMMFlagValue(args, "--tiling"); !ok || tilingVal != "auto" {
				t.Fatalf("expected --tiling auto, got ok=%v val=%q", ok, tilingVal)
			}
			gotModelDir, ok := propMMFlagValue(args, "--model-dir")
			wantModelDir := modelDir
			if strings.TrimSpace(wantModelDir) == "" {
				wantModelDir = preset.UpstreamModel
			}
			if !ok || gotModelDir != wantModelDir {
				t.Fatalf("--model-dir=%q (ok=%v), want %q", gotModelDir, ok, wantModelDir)
			}
			if propMMHasFlag(args, "--negative-prompt") != (negPrompt != "") {
				t.Fatalf("--negative-prompt presence mismatch")
			}
			if propMMHasFlag(args, "--guide-scale") != (guidePtr != nil) {
				t.Fatalf("--guide-scale presence mismatch")
			}
			if propMMHasFlag(args, "--seed") != (seedPtr != nil) {
				t.Fatalf("--seed presence mismatch")
			}
		})
	})
}

// Regression property test for commit 3f68fbe16 (bug class: multimodal-sidecar-arg-and-env-isolation).
func TestPropertyMultimodal3f68fbe16SidecarArgAndEnvIsolation(t *testing.T) {
	t.Parallel()
	shellChars := []string{"\x00", "\r", "\n", ";", "|", "&", "$", "`", "<", ">"}
	forbiddenKeys := make([]string, 0, len(forbiddenSidecarEnvKeys))
	for k := range forbiddenSidecarEnvKeys {
		forbiddenKeys = append(forbiddenKeys, k)
	}
	slices.Sort(forbiddenKeys)

	t.Run("ValidateSidecarExtraArgsAndEnv", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			// Forbidden shell/control chars (embedded so TrimSpace doesn't strip \r/\n).
			badCh := rapid.SampledFrom(shellChars).Draw(t, "badCh")
			if err := validateSidecarExtraArgs([]string{"--opt" + badCh + "x"}); err == nil {
				t.Fatalf("validateSidecarExtraArgs accepted shell/control char %q", badCh)
			}
			// Blocked long flags (case-insensitive exact or =).
			longFlag := propMMRandCase(t, rapid.SampledFrom(blockedSidecarLongFlags).Draw(t, "longFlag"), "lf")
			if rapid.Bool().Draw(t, "lfEq") {
				longFlag += "=123"
			}
			if err := validateSidecarExtraArgs([]string{longFlag}); err == nil {
				t.Fatalf("validateSidecarExtraArgs accepted blocked long flag %q", longFlag)
			}
			// Blocked short flags (exact or =).
			shortFlag := rapid.SampledFrom(blockedSidecarShortFlags).Draw(t, "shortFlag")
			if rapid.Bool().Draw(t, "sfEq") {
				shortFlag += "=123"
			}
			if err := validateSidecarExtraArgs([]string{shortFlag}); err == nil {
				t.Fatalf("validateSidecarExtraArgs accepted blocked short flag %q", shortFlag)
			}

			// validateSidecarExtraEnv rejects control chars, non-KEY=VALUE, and forbidden keys (case-insensitive).
			ctrlEnv := rapid.SampledFrom([]string{"A=b\x00c", "A=b\rc", "A=b\nc", "NOEQUALS", "=novalue", "   =blankkey"}).Draw(t, "ctrlEnv")
			if err := validateSidecarExtraEnv([]string{ctrlEnv}); err == nil {
				t.Fatalf("validateSidecarExtraEnv accepted malformed entry %q", ctrlEnv)
			}
			forbKey := propMMRandCase(t, rapid.SampledFrom(forbiddenKeys).Draw(t, "forbKey"), "fk")
			if err := validateSidecarExtraEnv([]string{forbKey + "=evil"}); err == nil {
				t.Fatalf("validateSidecarExtraEnv accepted forbidden key %q", forbKey)
			}
		})
	})

	t.Run("BuildIsolatedSidecarEnvAndValidateExecutableToken", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			forbKey := propMMRandCase(t, rapid.SampledFrom(forbiddenKeys).Draw(t, "forbKey"), "fk")
			disallowedHost := rapid.SampledFrom([]string{"OPENAI_API_KEY", "SECRET_TOKEN", "AWS_ACCESS_KEY_ID", "GITHUB_TOKEN"}).Draw(t, "disHost")
			hostEnv := []string{
				"PATH=/usr/bin",
				"HOME=/tmp/home",
				forbKey + "=bad1",
				disallowedHost + "=secret-val",
			}
			extraEnv := []string{
				forbKey + "=bad2",
				"SAFE_EXTRA=ok",
			}
			out := buildIsolatedSidecarEnv(hostEnv, extraEnv)

			if !slices.IsSorted(out) {
				t.Fatalf("buildIsolatedSidecarEnv output not sorted: %v", out)
			}
			seen := make(map[string]struct{}, len(out))
			hasNoProxyUpper := false
			hasNoProxyLower := false
			for _, entry := range out {
				k, v, ok := strings.Cut(entry, "=")
				if !ok || k == "" {
					t.Fatalf("invalid env entry %q", entry)
				}
				if _, dup := seen[k]; dup {
					t.Fatalf("duplicate key %q in %v", k, out)
				}
				seen[k] = struct{}{}
				upper := strings.ToUpper(k)
				if _, isForb := forbiddenSidecarEnvKeys[upper]; isForb {
					t.Fatalf("forbidden key %q leaked into %v", k, out)
				}
				if upper == disallowedHost {
					t.Fatalf("disallowed host key %q leaked into %v", k, out)
				}
				if k == "NO_PROXY" && v == "127.0.0.1,localhost,::1" {
					hasNoProxyUpper = true
				}
				if k == "no_proxy" && v == "127.0.0.1,localhost,::1" {
					hasNoProxyLower = true
				}
			}
			if !hasNoProxyUpper || !hasNoProxyLower {
				t.Fatalf("missing NO_PROXY/no_proxy loopback entries in %v", out)
			}

			// validateExecutableToken rejects relative leading '-', shell/control chars, '..' segments, and '.'.
			badBin := rapid.OneOf(
				rapid.Custom(func(t *rapid.T) string {
					return "-" + rapid.StringMatching(`[a-z0-9_-]{0,8}`).Draw(t, "dash")
				}),
				rapid.Custom(func(t *rapid.T) string {
					return "bin" + rapid.SampledFrom(shellChars).Draw(t, "sc") + "x"
				}),
				rapid.SampledFrom([]string{".", "..", "../bin", "a/../b", "/usr/../bin/mflux"}),
			).Draw(t, "badBin")
			if err := validateExecutableToken(badBin); err == nil {
				t.Fatalf("validateExecutableToken accepted unsafe token %q", badBin)
			}
		})
	})
}

// Regression property test for commit 3f68fbe16 (bug class: multimodal-image-validation-and-loopback-client).
func TestPropertyMultimodal3f68fbe16ImageValidationAndLoopbackClient(t *testing.T) {
	t.Parallel()
	t.Run("NormalizeImageRequestRejectsBadUTF8NULAndBadGuidance", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			invalidUTF8 := string([]byte{0xff, 0xfe, 'a'})
			if utf8.ValidString(invalidUTF8) {
				t.Fatalf("expected invalid UTF-8 test string")
			}

			badPrompt := rapid.SampledFrom([]string{
				"", "   ", "hello\x00world", invalidUTF8, strings.Repeat("a", MaxPromptLength+1),
			}).Draw(t, "badPrompt")
			if _, _, err := normalizeImageRequest(ImageGenerateRequest{Prompt: badPrompt}); !errors.Is(err, ErrInvalidImageRequest) {
				t.Fatalf("expected ErrInvalidImageRequest for bad Prompt (len=%d), got %v", len(badPrompt), err)
			}

			badNeg := rapid.SampledFrom([]string{
				"bad\x00neg", invalidUTF8, strings.Repeat("n", MaxPromptLength+1),
			}).Draw(t, "badNeg")
			if _, _, err := normalizeImageRequest(ImageGenerateRequest{Prompt: "valid prompt", NegativePrompt: badNeg}); !errors.Is(err, ErrInvalidImageRequest) {
				t.Fatalf("expected ErrInvalidImageRequest for bad NegativePrompt, got %v", err)
			}

			badGuide := rapid.OneOf(
				rapid.Just(math.NaN()),
				rapid.Just(math.Inf(1)),
				rapid.Just(math.Inf(-1)),
				rapid.Float64Range(-1000, -0.0001),
				rapid.Float64Range(30.0001, 1000),
			).Draw(t, "badGuide")
			if _, _, err := normalizeImageRequest(ImageGenerateRequest{Prompt: "valid prompt", Guidance: &badGuide}); !errors.Is(err, ErrInvalidImageRequest) {
				t.Fatalf("expected ErrInvalidImageRequest for Guidance=%v, got %v", badGuide, err)
			}
		})
	})

	t.Run("DialLoopbackOnlyAndWrapLoopbackHTTPClient", func(t *testing.T) {
		rapid.Check(t, func(t *rapid.T) {
			nonLoop := rapid.SampledFrom([]string{
				"", "localhost", "127.0.0.1", "example.com:80", "169.254.169.254:80",
				"10.0.0.1:8080", "192.168.1.5:8080", "8.8.8.8:443", "[2606:4700::1]:443", "0.0.0.0:8000",
			}).Draw(t, "nonLoop")
			if conn, err := dialLoopbackOnly(context.Background(), "tcp", nonLoop); err == nil {
				_ = conn.Close()
				t.Fatalf("dialLoopbackOnly accepted non-loopback address %q", nonLoop)
			}

			var base *http.Client
			switch rapid.IntRange(0, 2).Draw(t, "clientKind") {
			case 0:
				base = nil
			case 1:
				base = &http.Client{}
			case 2:
				base = &http.Client{
					Transport: &http.Transport{
						Proxy: http.ProxyURL(&url.URL{Scheme: "http", Host: "proxy.invalid:3128"}),
					},
					CheckRedirect: func(*http.Request, []*http.Request) error { return nil },
				}
			}
			wrapped := wrapLoopbackHTTPClient(base, 2*time.Second)
			if wrapped == nil || wrapped.CheckRedirect == nil || !errors.Is(wrapped.CheckRedirect(nil, nil), http.ErrUseLastResponse) {
				t.Fatalf("wrapLoopbackHTTPClient did not enforce http.ErrUseLastResponse")
			}
			if tr, ok := wrapped.Transport.(*http.Transport); !ok || tr.Proxy != nil {
				t.Fatalf("wrapLoopbackHTTPClient did not clear Transport.Proxy")
			}
		})
	})
}

// Regression property test for commit 3f68fbe16 (bug class: multimodal-wan-video-request-validation).
func TestPropertyWan3f68fbe16VideoRequestValidation(t *testing.T) {
	t.Parallel()
	forbiddenEnvKeys := make([]string, 0, len(forbiddenSidecarEnvKeys))
	for k := range forbiddenSidecarEnvKeys {
		forbiddenEnvKeys = append(forbiddenEnvKeys, k)
	}
	slices.Sort(forbiddenEnvKeys)

	rapid.Check(t, func(t *rapid.T) {
		invalidUTF8 := string([]byte{0xff, 0xfe, 'v'})

		badPrompt := rapid.SampledFrom([]string{
			"", "  \t\n ", "video\x00prompt", invalidUTF8, strings.Repeat("p", MaxPromptLength+1),
		}).Draw(t, "badPrompt")
		if _, _, err := normalizeVideoRequest(VideoGenerateRequest{Prompt: badPrompt}); !errors.Is(err, ErrInvalidVideoRequest) {
			t.Fatalf("expected ErrInvalidVideoRequest for bad Prompt (len=%d), got %v", len(badPrompt), err)
		}

		badNeg := rapid.SampledFrom([]string{
			"neg\x00prompt", invalidUTF8, strings.Repeat("q", MaxPromptLength+1),
		}).Draw(t, "badNeg")
		if _, _, err := normalizeVideoRequest(VideoGenerateRequest{Prompt: "valid video prompt", NegativePrompt: badNeg}); !errors.Is(err, ErrInvalidVideoRequest) {
			t.Fatalf("expected ErrInvalidVideoRequest for bad NegativePrompt, got %v", err)
		}

		badGuide := rapid.OneOf(
			rapid.Just(math.NaN()),
			rapid.Just(math.Inf(1)),
			rapid.Just(math.Inf(-1)),
			rapid.Float64Range(-500, -0.0001),
			rapid.Float64Range(30.0001, 500),
		).Draw(t, "badGuide")
		if _, _, err := normalizeVideoRequest(VideoGenerateRequest{Prompt: "valid video prompt", Guidance: &badGuide}); !errors.Is(err, ErrInvalidVideoRequest) {
			t.Fatalf("expected ErrInvalidVideoRequest for Guidance=%v, got %v", badGuide, err)
		}

		// WanVideoConfig.Validate rejects forbidden ExtraArgs and forbidden/malformed Env entries.
		badFlag := propMMRandCase(t, rapid.SampledFrom(blockedSidecarLongFlags).Draw(t, "badFlag"), "bf")
		if err := (WanVideoConfig{ExtraArgs: []string{badFlag}}).Validate(); !errors.Is(err, ErrInvalidWanConfig) {
			t.Fatalf("WanVideoConfig.Validate accepted forbidden ExtraArg %q (err=%v)", badFlag, err)
		}
		badEnv := rapid.OneOf(
			rapid.SampledFrom([]string{"NO_EQUALS", "=emptykey", "A=b\x00c", "A=b\nc"}),
			rapid.Custom(func(t *rapid.T) string {
				return propMMRandCase(t, rapid.SampledFrom(forbiddenEnvKeys).Draw(t, "fk"), "fk") + "=1"
			}),
		).Draw(t, "badEnv")
		if err := (WanVideoConfig{Env: []string{badEnv}}).Validate(); !errors.Is(err, ErrInvalidWanConfig) {
			t.Fatalf("WanVideoConfig.Validate accepted bad Env %q (err=%v)", badEnv, err)
		}
	})
}
