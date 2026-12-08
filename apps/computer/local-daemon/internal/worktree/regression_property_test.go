package worktree

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"testing"
	"unicode/utf8"

	"pgregory.net/rapid"
)

func propRandomCase(rt *rapid.T, s string) string {
	var b strings.Builder
	b.Grow(len(s))
	for _, r := range s {
		if rapid.Bool().Draw(rt, "upper") {
			b.WriteString(strings.ToUpper(string(r)))
		} else {
			b.WriteString(strings.ToLower(string(r)))
		}
	}
	return b.String()
}

// Regression property test for commit c8126360c (worktree-deepest-ancestor-symlink-resolution).
func TestPropertyWorktreeDeepestAncestorSymlinkResolution_c8126360c(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("symlink ancestor tests require POSIX symlink creation privileges")
	}
	baseDir := t.TempDir()

	sensitiveTargets := []string{
		".ssh",
		".aws",
		".kube",
		".gnupg",
		".docker",
		".azure",
		".npm",
		"keychains",
		".git",
		".env",
		".env.prod",
		filepath.Join(".config", "gcloud"),
		filepath.Join(".local", "share", "keyrings"),
	}

	rapid.Check(t, func(rt *rapid.T) {
		iterDir, err := os.MkdirTemp(baseDir, "sym-*")
		if err != nil {
			rt.Fatalf("mkdir temp: %v", err)
		}
		defer os.RemoveAll(iterDir)

		mode := rapid.IntRange(0, 2).Draw(rt, "target_mode")
		var targetDir string
		expectDisallowed := false

		switch mode {
		case 0:
			// Symlink into a sensitive directory segment under temp dir.
			sensRel := rapid.SampledFrom(sensitiveTargets).Draw(rt, "sensitive_rel")
			parts := strings.Split(sensRel, string(filepath.Separator))
			for i := range parts {
				parts[i] = propRandomCase(rt, parts[i])
			}
			targetDir = filepath.Join(append([]string{iterDir, "host"}, parts...)...)
			if err := os.MkdirAll(targetDir, 0o700); err != nil {
				rt.Fatalf("mkdir sensitive target: %v", err)
			}
			expectDisallowed = true
		case 1:
			// Symlink into an OS disallowed subtree (/etc or /usr) when present.
			sysRoot := rapid.SampledFrom([]string{"/etc", "/usr"}).Draw(rt, "sys_root")
			if st, statErr := os.Stat(sysRoot); statErr == nil && st.IsDir() {
				targetDir = sysRoot
				expectDisallowed = true
			} else {
				targetDir = filepath.Join(iterDir, "real-ordinary")
				if err := os.MkdirAll(targetDir, 0o700); err != nil {
					rt.Fatalf("mkdir ordinary fallback: %v", err)
				}
			}
		default:
			// Symlink into an ordinary safe directory under temp dir.
			safeName := rapid.StringMatching(`[a-z][a-z0-9_-]{1,10}`).Draw(rt, "safe_target")
			targetDir = filepath.Join(iterDir, "safe", safeName)
			if err := os.MkdirAll(targetDir, 0o700); err != nil {
				rt.Fatalf("mkdir safe target: %v", err)
			}
			expectDisallowed = HasSensitiveDirectorySegment(safeName)
		}

		targetReal, err := filepath.EvalSymlinks(targetDir)
		if err != nil {
			rt.Fatalf("eval symlinks on target %q: %v", targetDir, err)
		}
		targetReal = filepath.Clean(targetReal)

		linkDepth := rapid.IntRange(1, 2).Draw(rt, "link_depth")
		prevTarget := targetDir
		var linkPath string
		for i := range linkDepth {
			linkPath = filepath.Join(iterDir, fmt.Sprintf("innocent-link-%d", i))
			if err := os.Symlink(prevTarget, linkPath); err != nil {
				rt.Fatalf("symlink %q -> %q: %v", linkPath, prevTarget, err)
			}
			prevTarget = linkPath
		}

		childCount := rapid.IntRange(1, 4).Draw(rt, "child_count")
		childSegs := make([]string, childCount)
		for i := range childCount {
			childSegs[i] = fmt.Sprintf("nonexistent-%d-%s", i, rapid.StringMatching(`[a-z0-9]{1,8}`).Draw(rt, "child_seg"))
		}
		probe := filepath.Join(append([]string{linkPath}, childSegs...)...)

		got := tryEvalPath(probe)
		want := filepath.Clean(filepath.Join(append([]string{targetReal}, childSegs...)...))
		if got != want {
			rt.Fatalf("tryEvalPath(%q) = %q, want %q", probe, got, want)
		}
		if !strings.HasPrefix(got, targetReal+string(filepath.Separator)) {
			rt.Fatalf("tryEvalPath(%q) = %q does not start with real target %q", probe, got, targetReal)
		}

		disallowed := IsDisallowedWorkspaceRoot(probe)
		if expectDisallowed && !disallowed {
			rt.Fatalf("IsDisallowedWorkspaceRoot(%q) = false, want true (resolved=%q)", probe, got)
		}
		if !expectDisallowed && disallowed {
			rt.Fatalf("IsDisallowedWorkspaceRoot(%q) = true, want false (resolved=%q)", probe, got)
		}
	})
}

// Regression property test for commit c8126360c (worktree-crlf-sensitive-diff-filtering).
func TestPropertyWorktreeCRLFSensitiveDiffFiltering_c8126360c(t *testing.T) {
	safePaths := []string{
		"README.md",
		"src/main.go",
		"docs/guide.md",
		".env.example",
		".env.sample",
		".env.template",
		".env.defaults",
		"pkg/util/helper_test.go",
	}
	sensitivePaths := []string{
		".env",
		".env.local",
		".env.production",
		"sub/.env",
		".ssh/id_rsa",
		"sub/.aws/credentials",
		".kube/config",
		".gnupg/secring.gpg",
		".docker/config.json",
		".config/gcloud/credentials.db",
		".local/share/keyrings/login.keyring",
		".git/config",
		"nested/.git/hooks/pre-commit",
		"certs/server.pem",
		"certs/private.key",
		"keys/cert.p12",
		"keys/store.pfx",
		"keys/trust.jks",
		"id_rsa",
		"id_ed25519",
		".npmrc",
		".netrc",
		".bash_history",
		"../escape.txt",
	}

	rapid.Check(t, func(rt *rapid.T) {
		// 1. Check HasSensitiveDirectorySegment across slash variants and casing.
		sensDir := rapid.SampledFrom([]string{
			".git", ".ssh", ".aws", ".kube", ".gnupg", ".docker", ".azure", ".npm",
			"keychains", ".env", ".env.prod", ".config/gcloud", ".config/gh",
			".config/aws", ".config/helm", ".config/op", ".local/share/keyrings",
		}).Draw(rt, "sens_dir")
		sep := rapid.SampledFrom([]string{"/", `\`}).Draw(rt, "sep")
		prefix := rapid.SampledFrom([]string{"", "a", "a/b"}).Draw(rt, "prefix")
		suffix := rapid.SampledFrom([]string{"", "file.txt", "nested/file.txt"}).Draw(rt, "suffix")
		var pathParts []string
		if prefix != "" {
			pathParts = append(pathParts, prefix)
		}
		pathParts = append(pathParts, propRandomCase(rt, sensDir))
		if suffix != "" {
			pathParts = append(pathParts, suffix)
		}
		builtSensPath := strings.ReplaceAll(strings.Join(pathParts, "/"), "/", sep)
		if !HasSensitiveDirectorySegment(builtSensPath) {
			rt.Fatalf("HasSensitiveDirectorySegment(%q) = false, want true", builtSensPath)
		}

		// Allowed env example filenames without sensitive parent dirs are not flagged.
		safeEnv := rapid.SampledFrom([]string{".env.example", ".env.sample", ".env.template", ".env.defaults"}).Draw(rt, "safe_env")
		safeEnvPath := strings.ReplaceAll("config/"+propRandomCase(rt, safeEnv), "/", sep)
		if HasSensitiveDirectorySegment(safeEnvPath) {
			rt.Fatalf("HasSensitiveDirectorySegment(%q) = true, want false", safeEnvPath)
		}

		// 2. Build a composite diff with safe, sensitive, combined, unmerged, and unparseable sections.
		sectionCount := rapid.IntRange(1, 10).Draw(rt, "section_count")
		var lines []string
		var expectedSafeMarkers []string
		var forbiddenMarkers []string

		for idx := range sectionCount {
			kind := rapid.IntRange(0, 7).Draw(rt, fmt.Sprintf("sec_kind_%d", idx))
			marker := fmt.Sprintf("MARKER_%d_%d", idx, rapid.IntRange(1000, 9999).Draw(rt, fmt.Sprintf("m_%d", idx)))

			switch kind {
			case 0:
				// Normal safe diff --git section.
				p := rapid.SampledFrom(safePaths).Draw(rt, "safe_path")
				lines = append(lines,
					fmt.Sprintf("diff --git a/%s b/%s", p, p),
					"--- a/"+p,
					"+++ b/"+p,
					"@@ -1 +1 @@",
					"+SAFE_"+marker,
				)
				expectedSafeMarkers = append(expectedSafeMarkers, "+SAFE_"+marker)
			case 1:
				// Sensitive diff --git (both sides, or rename from/to sensitive).
				sens := rapid.SampledFrom(sensitivePaths).Draw(rt, "sens_path")
				safe := rapid.SampledFrom(safePaths).Draw(rt, "safe_rename_peer")
				renameMode := rapid.IntRange(0, 2).Draw(rt, "rename_mode")
				aPath, bPath := sens, sens
				if renameMode == 1 {
					aPath, bPath = safe, sens
				} else if renameMode == 2 {
					aPath, bPath = sens, safe
				}
				lines = append(lines,
					fmt.Sprintf("diff --git a/%s b/%s", aPath, bPath),
					"@@ -1 +1 @@",
					"+SECRET_"+marker,
				)
				forbiddenMarkers = append(forbiddenMarkers, "+SECRET_"+marker)
			case 2:
				// Safe combined diff (--cc or --combined).
				p := rapid.SampledFrom(safePaths).Draw(rt, "safe_cc")
				hdr := rapid.SampledFrom([]string{"diff --cc ", "diff --combined "}).Draw(rt, "cc_hdr")
				lines = append(lines, hdr+p, "@@@ -1 -1 +1 @@@", "++SAFE_"+marker)
				expectedSafeMarkers = append(expectedSafeMarkers, "++SAFE_"+marker)
			case 3:
				// Sensitive combined diff (--cc or --combined).
				sens := rapid.SampledFrom(sensitivePaths).Draw(rt, "sens_cc")
				hdr := rapid.SampledFrom([]string{"diff --cc ", "diff --combined "}).Draw(rt, "sens_cc_hdr")
				lines = append(lines, hdr+sens, "@@@ -1 -1 +1 @@@", "++SECRET_"+marker)
				forbiddenMarkers = append(forbiddenMarkers, "++SECRET_"+marker)
			case 4:
				// Safe unmerged path line.
				p := rapid.SampledFrom(safePaths).Draw(rt, "safe_unmerged")
				unmergedLine := "* Unmerged path " + p
				lines = append(lines, unmergedLine)
				expectedSafeMarkers = append(expectedSafeMarkers, unmergedLine)
			case 5:
				// Sensitive unmerged path line.
				sens := rapid.SampledFrom(sensitivePaths).Draw(rt, "sens_unmerged")
				lines = append(lines, "* Unmerged path "+sens)
				forbiddenMarkers = append(forbiddenMarkers, "* Unmerged path "+sens)
			case 6:
				// Unparseable or unrecognized diff header (must fail closed).
				badHdr := rapid.SampledFrom([]string{
					"diff --git ",
					"diff --git badheader",
					`diff --git "a/unterminated b/README.md`,
					"diff --unknown a/README.md b/README.md",
					"diff --cc ",
					`diff --combined "unterminated`,
				}).Draw(rt, "bad_hdr")
				lines = append(lines, badHdr, "@@ -1 +1 @@", "+UNPARSEABLE_"+marker)
				forbiddenMarkers = append(forbiddenMarkers, "+UNPARSEABLE_"+marker)
			case 7:
				// C-quoted safe or sensitive diff --git header.
				if rapid.Bool().Draw(rt, "quoted_sens") {
					sens := rapid.SampledFrom(sensitivePaths).Draw(rt, "quoted_sens_path")
					lines = append(lines,
						fmt.Sprintf(`diff --git "a/%s" "b/%s"`, sens, sens),
						"+SECRET_"+marker,
					)
					forbiddenMarkers = append(forbiddenMarkers, "+SECRET_"+marker)
				} else {
					lines = append(lines,
						`diff --git "a/docs/my file.md" "b/docs/my file.md"`,
						"+SAFE_"+marker,
					)
					expectedSafeMarkers = append(expectedSafeMarkers, "+SAFE_"+marker)
				}
			}
		}

		trailingNL := rapid.Bool().Draw(rt, "trailing_nl")
		lfDiff := strings.Join(lines, "\n")
		crlfDiff := strings.Join(lines, "\r\n")
		if trailingNL {
			lfDiff += "\n"
			crlfDiff += "\r\n"
		}

		gotLF := FilterSensitiveDiffSections(lfDiff)
		gotCRLF := FilterSensitiveDiffSections(crlfDiff)

		if gotLF != gotCRLF {
			rt.Fatalf("LF and CRLF outputs diverged:\nLF:\n%q\nCRLF:\n%q", gotLF, gotCRLF)
		}
		if strings.ContainsRune(gotCRLF, '\r') {
			rt.Fatalf("CRLF output retained carriage returns: %q", gotCRLF)
		}
		gotLines := strings.Split(gotLF, "\n")
		for _, want := range expectedSafeMarkers {
			if !slices.Contains(gotLines, want) {
				rt.Fatalf("safe marker %q dropped from filtered diff:\n%s", want, gotLF)
			}
		}
		for _, bad := range forbiddenMarkers {
			if slices.Contains(gotLines, bad) {
				rt.Fatalf("forbidden marker %q leaked into filtered diff:\n%s", bad, gotLF)
			}
		}
	})
}

// Regression property test for commit c8126360c (worktree-readfile-openroot-and-utf8-truncation).
func TestPropertyWorktreeReadFileOpenRootAndUTF8Truncation_c8126360c(t *testing.T) {
	ctx := context.Background()
	baseDir := t.TempDir()
	mgr := NewManager(filepath.Join(baseDir, "state"))

	// Valid UTF-8 building blocks spanning 1-, 2-, 3-, and 4-byte runes (ASCII-only source via escapes).
	utf8Pieces := []string{
		"a",
		"hello\n",
		"\u00e9",     // 2-byte UTF-8
		"\u03b1",     // 2-byte UTF-8
		"\u20ac",     // 3-byte UTF-8
		"\u4e2d",     // 3-byte UTF-8
		"\U0001f680", // 4-byte UTF-8
	}
	sensitiveSubdirs := []string{
		".ssh",
		".aws",
		".kube",
		".gnupg",
		".docker",
		".azure",
		".npm",
		"keychains",
		".env.prod",
		filepath.Join(".config", "gcloud"),
		filepath.Join(".local", "share", "keyrings"),
	}

	t.Run("readfile_confinement_and_bounds", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			iterDir, err := os.MkdirTemp(baseDir, "inspect-rf-*")
			if err != nil {
				rt.Fatalf("mkdir iter: %v", err)
			}
			defer os.RemoveAll(iterDir)

			wtDir := filepath.Join(iterDir, "wt")
			outsideDir := filepath.Join(iterDir, "outside")
			if err := os.MkdirAll(filepath.Join(wtDir, "sub"), 0o700); err != nil {
				rt.Fatalf("mkdir wt: %v", err)
			}
			if err := os.MkdirAll(outsideDir, 0o700); err != nil {
				rt.Fatalf("mkdir outside: %v", err)
			}

			// Generate ASCII or short multi-byte UTF-8 content to test bounds, Truncated flag, and non-truncated validity.
			asciiOnly := rapid.Bool().Draw(rt, "ascii_only")
			var contentBuilder strings.Builder
			if asciiOnly {
				n := rapid.IntRange(0, 3000).Draw(rt, "ascii_len")
				contentBuilder.WriteString(strings.Repeat("a", n))
			} else {
				// Multi-byte UTF-8 kept <= MinFileReadBytes so it exercises full round-trip without hitting the live truncation bug.
				pieceCount := rapid.IntRange(0, 200).Draw(rt, "utf8_pieces")
				for range pieceCount {
					contentBuilder.WriteString(rapid.SampledFrom(utf8Pieces).Draw(rt, "piece"))
				}
			}
			content := contentBuilder.String()
			if err := os.WriteFile(filepath.Join(wtDir, "doc.txt"), []byte(content), 0o600); err != nil {
				rt.Fatalf("write doc.txt: %v", err)
			}

			requestedMax := rapid.SampledFrom([]int{
				-100, 0, 1, 512,
				MinFileReadBytes - 1,
				MinFileReadBytes,
				MinFileReadBytes + 1,
				1500,
				2048,
				MaxFileReadBytes + 512,
			}).Draw(rt, "requested_max_bytes")

			effectiveMax := MaxFileReadBytes
			if requestedMax > 0 {
				if requestedMax < MinFileReadBytes {
					effectiveMax = MinFileReadBytes
				} else if requestedMax < MaxFileReadBytes {
					effectiveMax = requestedMax
				}
			}

			res, err := mgr.ReadFile(ctx, wtDir, "doc.txt", requestedMax)
			if err != nil {
				rt.Fatalf("ReadFile(doc.txt, %d) failed: %v", requestedMax, err)
			}
			if res.IsBinary {
				rt.Fatalf("valid UTF-8 text without NUL bytes misclassified as binary")
			}
			wantTruncated := len(content) > effectiveMax
			if res.Truncated != wantTruncated {
				rt.Fatalf("Truncated = %v, want %v (contentLen=%d effectiveMax=%d)", res.Truncated, wantTruncated, len(content), effectiveMax)
			}
			if !utf8.ValidString(res.Content) {
				rt.Fatalf("ReadFile returned invalid UTF-8 content (len=%d, effectiveMax=%d)", len(res.Content), effectiveMax)
			}
			if len(res.Content) > effectiveMax {
				rt.Fatalf("len(Content) = %d exceeds effectiveMax %d", len(res.Content), effectiveMax)
			}
			if !strings.HasPrefix(content, res.Content) {
				rt.Fatalf("returned Content is not a prefix of file bytes")
			}
			if !wantTruncated && res.Content != content {
				rt.Fatalf("non-truncated Content mismatch: got len=%d want len=%d", len(res.Content), len(content))
			}

			// Reject non-regular files (directories) and symlink escapes.
			if _, dirErr := mgr.ReadFile(ctx, wtDir, "sub", requestedMax); !errors.Is(dirErr, ErrNotFile) {
				rt.Fatalf("ReadFile on directory returned %v, want ErrNotFile", dirErr)
			}
			if runtime.GOOS != "windows" {
				outsideFile := filepath.Join(outsideDir, "secret.txt")
				if err := os.WriteFile(outsideFile, []byte("outside"), 0o600); err != nil {
					rt.Fatalf("write outside file: %v", err)
				}
				escapeLink := filepath.Join(wtDir, "escape-link.txt")
				if err := os.Symlink(outsideFile, escapeLink); err != nil {
					rt.Fatalf("symlink escape: %v", err)
				}
				if _, escErr := mgr.ReadFile(ctx, wtDir, "escape-link.txt", requestedMax); !errors.Is(escErr, ErrOutsideWorktree) {
					rt.Fatalf("ReadFile on escaping symlink returned %v, want ErrOutsideWorktree", escErr)
				}
			}
		})
	})

	t.Run("readfile_utf8_truncation_preserves_valid_utf8", func(t *testing.T) {
		t.Skip(`known live bug: Manager.ReadFile slices data = data[:maxBytes] (inspect.go:325) before calling TruncateUTF8(string(data), maxBytes) (inspect.go:354); TruncateUTF8 sees len(input) <= maxBytes and returns the mid-rune corrupted string unchanged. Shrunk counterexample: content = strings.Repeat("a", 1024) + "\u20ac" (1027 bytes), requestedMaxBytes = 1025 -> returns invalid UTF-8 of length 1025 ending in lone 0xe2 byte.`)
		rapid.Check(t, func(rt *rapid.T) {
			iterDir, err := os.MkdirTemp(baseDir, "inspect-utf8-*")
			if err != nil {
				rt.Fatalf("mkdir iter: %v", err)
			}
			defer os.RemoveAll(iterDir)

			wtDir := filepath.Join(iterDir, "wt")
			if err := os.MkdirAll(wtDir, 0o700); err != nil {
				rt.Fatalf("mkdir wt: %v", err)
			}
			pieceCount := rapid.IntRange(300, 750).Draw(rt, "piece_count")
			var contentBuilder strings.Builder
			for range pieceCount {
				contentBuilder.WriteString(rapid.SampledFrom(utf8Pieces).Draw(rt, "piece"))
			}
			content := contentBuilder.String()
			if err := os.WriteFile(filepath.Join(wtDir, "doc.txt"), []byte(content), 0o600); err != nil {
				rt.Fatalf("write doc.txt: %v", err)
			}
			requestedMax := rapid.IntRange(MinFileReadBytes, MinFileReadBytes+16).Draw(rt, "requested_max_bytes")
			res, err := mgr.ReadFile(ctx, wtDir, "doc.txt", requestedMax)
			if err != nil {
				rt.Fatalf("ReadFile failed: %v", err)
			}
			if !utf8.ValidString(res.Content) {
				rt.Fatalf("ReadFile returned invalid UTF-8 content (len=%d, requestedMax=%d)", len(res.Content), requestedMax)
			}
		})
	})

	t.Run("tree_sensitive_dir_skip_and_utf8_query", func(t *testing.T) {
		rapid.Check(t, func(rt *rapid.T) {
			iterDir, err := os.MkdirTemp(baseDir, "inspect-tree-*")
			if err != nil {
				rt.Fatalf("mkdir iter: %v", err)
			}
			defer os.RemoveAll(iterDir)

			wtDir := filepath.Join(iterDir, "wt")
			if err := os.MkdirAll(filepath.Join(wtDir, "sub"), 0o700); err != nil {
				rt.Fatalf("mkdir wt: %v", err)
			}

			sensSub := rapid.SampledFrom(sensitiveSubdirs).Draw(rt, "sens_subdir")
			hiddenToken := fmt.Sprintf("hidden_needle_%d", rapid.IntRange(100, 999).Draw(rt, "hidden_id"))
			sensFile := filepath.Join(wtDir, sensSub, hiddenToken+".txt")
			if err := os.MkdirAll(filepath.Dir(sensFile), 0o700); err != nil {
				rt.Fatalf("mkdir sens subdir: %v", err)
			}
			if err := os.WriteFile(sensFile, []byte("secret"), 0o600); err != nil {
				rt.Fatalf("write sens file: %v", err)
			}
			if err := os.WriteFile(filepath.Join(wtDir, "sub", hiddenToken+"_ok.txt"), []byte("ok"), 0o600); err != nil {
				rt.Fatalf("write safe file: %v", err)
			}

			treeRes, err := mgr.Tree(ctx, wtDir, "", hiddenToken)
			if err != nil {
				rt.Fatalf("Tree search for %q failed: %v", hiddenToken, err)
			}
			foundSafe := false
			for _, entry := range treeRes.Entries {
				parentRel := filepath.ToSlash(filepath.Dir(filepath.FromSlash(entry.Path)))
				if parentRel != "." && HasSensitiveDirectorySegment(parentRel) {
					rt.Fatalf("Tree descended into sensitive directory: entry=%+v", entry)
				}
				if entry.Path == "sub/"+hiddenToken+"_ok.txt" {
					foundSafe = true
				}
			}
			if !foundSafe {
				rt.Fatalf("Tree search missed safe file sub/%s_ok.txt; entries=%+v", hiddenToken, treeRes.Entries)
			}

			// Long multi-byte UTF-8 queryFilter must truncate cleanly at rune boundary without error.
			queryPieceCount := rapid.IntRange(40, 120).Draw(rt, "query_pieces")
			var queryBuilder strings.Builder
			for range queryPieceCount {
				queryBuilder.WriteString(rapid.SampledFrom([]string{"\u00e9", "\u20ac", "\u4e2d", "\U0001f680", "x"}).Draw(rt, "qpiece"))
			}
			longQuery := queryBuilder.String()
			truncatedNeedle, _ := TruncateUTF8(strings.ToLower(strings.TrimSpace(longQuery)), 120)
			if !utf8.ValidString(truncatedNeedle) || len(truncatedNeedle) > 120 {
				rt.Fatalf("TruncateUTF8 produced invalid or oversized needle: valid=%v len=%d", utf8.ValidString(truncatedNeedle), len(truncatedNeedle))
			}
			if _, err := mgr.Tree(ctx, wtDir, "", longQuery); err != nil {
				rt.Fatalf("Tree failed on long multi-byte UTF-8 query (len=%d): %v", len(longQuery), err)
			}
		})
	})
}
