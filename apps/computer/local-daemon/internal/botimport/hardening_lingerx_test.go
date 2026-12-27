package botimport

import (
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"unicode/utf8"
)

func TestHardeningLingerX_PathConfinementAndSensitivePathEdgeCases(t *testing.T) {
	mustBlockPaths := []struct {
		name string
		path string
	}{
		{name: "final_segment_ssh", path: ".ssh"},
		{name: "trailing_slash_ssh", path: ".ssh/"},
		{name: "final_segment_git", path: ".git"},
		{name: "trailing_slash_git", path: ".git/"},
		{name: "trailing_slash_aws", path: ".aws/"},
		{name: "final_segment_gnupg", path: ".gnupg"},
		{name: "final_segment_kube", path: ".kube"},
		{name: "final_segment_vault", path: "vault"},
		{name: "nested_trailing_slash_vault", path: "sub/vault/"},
		{name: "docker_config_dir", path: ".docker/config.json"},
		{name: "azure_config_dir", path: ".azure/profile.json"},
		{name: "gcloud_config_dir", path: ".gcloud/properties"},
		{name: "backslash_parent_traversal", path: `..\SOUL.md`},
		{name: "backslash_ssh_dir", path: `.ssh\SOUL.md`},
		{name: "backslash_credentials_dir", path: `credentials\notes.md`},
		{name: "backslash_git_dir", path: `.git\HEAD`},
		{name: "windows_drive_abs", path: `C:\Users\alice\SOUL.md`},
		{name: "windows_drive_rel", path: `C:SOUL.md`},
		{name: "windows_unc_path", path: `\\server\share\SOUL.md`},
		{name: "ntfs_trailing_dot_pem", path: "cert.pem."},
		{name: "ntfs_trailing_dot_sqlite", path: "state.sqlite."},
		{name: "ntfs_trailing_dot_netrc", path: ".netrc."},
		{name: "ntfs_trailing_dot_ssh_dir", path: ".ssh./SOUL.md"},
		{name: "ntfs_ads_env", path: ".env::$DATA"},
		{name: "ntfs_ads_pem", path: "cert.pem::$DATA"},
		{name: "ntfs_ads_db", path: "state.db:stream"},
		{name: "ntfs_ads_benign_name", path: "SOUL.md:hidden"},
		{name: "ntfs_ads_dir_segment", path: "skills:evil/SOUL.md"},
		{name: "ntfs_ads_default_stream_benign", path: "SOUL.md::$DATA"},
		{name: "windows_reserved_con", path: "CON.md"},
		{name: "windows_reserved_prn", path: "PRN.md"},
		{name: "windows_reserved_aux", path: "AUX.md"},
		{name: "windows_reserved_nul", path: "NUL.md"},
		{name: "windows_reserved_com1", path: "skills/COM1.md"},
		{name: "windows_reserved_lpt1", path: "memory/LPT1.md"},
		{name: "nul_byte_in_env", path: ".env\x00.md"},
		{name: "nul_byte_in_soul", path: "SOUL.md\x00"},
		{name: "lf_control_char", path: "SOUL\n.md"},
		{name: "cr_control_char", path: "SOUL\r.md"},
		{name: "envrc_file", path: ".envrc"},
		{name: "env_dash_local", path: ".env-local"},
		{name: "env_underscore_prod", path: ".env_prod"},
		{name: "env_backup_tilde", path: ".env~"},
		{name: "pgpass_file", path: ".pgpass"},
		{name: "htpasswd_file", path: ".htpasswd"},
		{name: "my_cnf_file", path: ".my.cnf"},
		{name: "zwsp_env", path: ".\u200benv"},
		{name: "zwsp_secret", path: "se\u200bcret.md"},
		{name: "zwsp_ssh_dir", path: ".s\u200bsh/SOUL.md"},
		{name: "nfkc_kelvin_keychain", path: "\u212aeychain/SOUL.md"},
		{name: "nfkc_fullwidth_traversal", path: "\uff0e\uff0e/SOUL.md"},
		{name: "nfkc_fullwidth_env", path: "\uff0eenv"},
		{name: "turkish_dotted_i_id_rsa", path: "\u0130d_rsa"},
	}

	for _, tc := range mustBlockPaths {
		t.Run("IsSensitivePath_blocks_"+tc.name, func(t *testing.T) {
			if !IsSensitivePath(tc.path) {
				t.Errorf("IsSensitivePath(%q) = false, want true", tc.path)
			}
		})
	}

	mustAllowPaths := []string{
		"SOUL.md",
		"MEMORY.md",
		"bot.json",
		"skills/keyboard/SKILL.md",
		"skills/caf\u00e9.md",
		"memory/notes.md",
	}
	for _, benign := range mustAllowPaths {
		if IsSensitivePath(benign) {
			t.Errorf("IsSensitivePath(%q) = true, want false for benign path", benign)
		}
	}

	mustEscape := []string{
		`..\SOUL.md`,
		`\etc\passwd`,
		`C:\Windows\win.ini`,
		`C:SOUL.md`,
		`a/../../b`,
		"safe\x00path",
	}
	for _, rel := range mustEscape {
		if !escapesRoot(rel) {
			t.Errorf("escapesRoot(%q) = false, want true", rel)
		}
	}

	mustStayConfined := []string{
		"SOUL.md",
		".",
		"..alpha",
		"skills/guide.md",
	}
	for _, rel := range mustStayConfined {
		if escapesRoot(rel) {
			t.Errorf("escapesRoot(%q) = true, want false", rel)
		}
	}
}

func TestHardeningLingerX_ApplyImportBoundaryRedactionBudgetAndEmptyID(t *testing.T) {
	t.Run("rejects_empty_candidate_id_even_if_preview_contains_empty_id", func(t *testing.T) {
		preview := ImportPreview{
			Candidates: []ImportCandidate{
				{ID: "", Source: SourceOrca, Name: "Malformed", CompiledInstructions: "Hi"},
			},
		}
		if _, err := ApplyImport(ApplyOptions{
			Preview:     preview,
			CandidateID: "   ",
			Confirm:     true,
		}); !errors.Is(err, ErrCandidateNotFound) {
			t.Fatalf("ApplyImport with empty CandidateID err = %v, want ErrCandidateNotFound", err)
		}
	})

	t.Run("re_redacts_untrusted_preview_fields_without_mutating_caller_preview", func(t *testing.T) {
		fakeGH := "ghp" + "_1234567890abcdefghij1234567890"
		fakeOpenAI := "sk" + "-proj-AbCdEfGhIjKlMnOpQrStUvWx1234"
		origName := "Bot " + fakeGH
		origDesc := "Desc " + fakeOpenAI
		origInst := "Run with OPENAI_API_KEY=`my_secret_apply_value_1234`"
		origMem := "Remember redis://:my_redis_apply_secret_99@db.internal:6379/0"

		preview := ImportPreview{
			Candidates: []ImportCandidate{
				{
					ID:                   "orca-deadbeef1234",
					Source:               SourceOrca,
					Name:                 origName,
					Description:          origDesc,
					CompiledInstructions: origInst,
					MemorySeed:           origMem,
					Warnings:             []string{"warn " + fakeGH},
				},
			},
		}

		res, err := ApplyImport(ApplyOptions{
			Preview:     preview,
			CandidateID: "orca-deadbeef1234",
			Confirm:     true,
		})
		if err != nil {
			t.Fatalf("ApplyImport = %v", err)
		}
		for _, leaked := range []string{fakeGH, fakeOpenAI, "my_secret_apply_value_1234", "my_redis_apply_secret_99"} {
			if strings.Contains(res.Name, leaked) ||
				strings.Contains(res.Description, leaked) ||
				strings.Contains(res.Instructions, leaked) ||
				strings.Contains(res.Memory, leaked) ||
				strings.Contains(strings.Join(res.Warnings, "\n"), leaked) {
				t.Errorf("ApplyImport leaked raw secret %q in result: %+v", leaked, res)
			}
		}
		if res.TotalRedactions < 4 {
			t.Errorf("TotalRedactions = %d, want >= 4", res.TotalRedactions)
		}
		// Must not mutate caller-owned Preview struct.
		if preview.Candidates[0].Name != origName || preview.Candidates[0].CompiledInstructions != origInst {
			t.Errorf("ApplyImport mutated caller-owned Preview")
		}
	})

	t.Run("create_path_enforces_maxMergedMemoryBytes", func(t *testing.T) {
		var lines []string
		for i := range 3200 {
			lines = append(lines, fmt.Sprintf("- unique memory line %04d: %s", i, strings.Repeat("m", 80)))
		}
		oversizedSeed := strings.Join(lines, "\n")
		if len(oversizedSeed) <= maxMergedMemoryBytes {
			t.Fatalf("test setup expected > %d bytes, got %d", maxMergedMemoryBytes, len(oversizedSeed))
		}
		preview := ImportPreview{
			Candidates: []ImportCandidate{
				{
					ID:                   "orca-memcap123456",
					Source:               SourceOrca,
					Name:                 "Big Memory Bot",
					CompiledInstructions: "Be concise.",
					MemorySeed:           oversizedSeed,
				},
			},
		}
		res, err := ApplyImport(ApplyOptions{
			Preview:     preview,
			CandidateID: "orca-memcap123456",
			Confirm:     true,
		})
		if err != nil {
			t.Fatalf("ApplyImport = %v", err)
		}
		if len(res.Memory) > maxMergedMemoryBytes {
			t.Errorf("create-path ApplyResult.Memory = %d bytes > maxMergedMemoryBytes (%d)", len(res.Memory), maxMergedMemoryBytes)
		}
		if res.Memory == "" {
			t.Errorf("create-path ApplyResult.Memory unexpectedly empty")
		}
	})
}

func TestHardeningLingerX_DiscoverBudgetHygieneAndConcurrentRace(t *testing.T) {
	t.Run("rejects_file_as_home_dir", func(t *testing.T) {
		dir := t.TempDir()
		filePath := filepath.Join(dir, "not-a-dir")
		if err := os.WriteFile(filePath, []byte("hello"), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := DiscoverAndPreview(PreviewOptions{HomeDir: filePath}); err == nil {
			t.Fatalf("DiscoverAndPreview on regular file HomeDir = nil, want error")
		}
	})

	t.Run("deduplicates_sources_in_scanned_roots", func(t *testing.T) {
		home := t.TempDir()
		preview, err := DiscoverAndPreview(PreviewOptions{
			HomeDir: home,
			Sources: []SourceKind{SourceOpenClaw, SourceOpenClaw, SourceOrca, SourceOrca},
		})
		if err != nil {
			t.Fatalf("DiscoverAndPreview = %v", err)
		}
		// OpenClaw has 3 roots (.openclaw, .clawdbot, .moltbot) and Orca has 1 (.orca/bots) = 4 total.
		if len(preview.ScannedRoots) != 4 {
			t.Errorf("ScannedRoots = %d (%+v), want 4 after source deduplication", len(preview.ScannedRoots), preview.ScannedRoots)
		}
	})

	t.Run("candidate_cap_emits_single_warning_across_multiple_roots", func(t *testing.T) {
		home := t.TempDir()
		for i := range maxCandidatesPerRun + 2 {
			botDir := filepath.Join(home, ".openclaw", "agents", fmt.Sprintf("bot-%03d", i))
			writeFixtureFile(t, filepath.Join(botDir, "SOUL.md"), "Agent instructions.\n")
		}
		writeFixtureFile(t, filepath.Join(home, ".hermes", "profiles", "extra", "SOUL.md"), "Hermes extra.\n")
		writeFixtureFile(t, filepath.Join(home, ".orca", "bots", "extra", "SOUL.md"), "Orca extra.\n")

		preview, err := DiscoverAndPreview(PreviewOptions{HomeDir: home})
		if err != nil {
			t.Fatalf("DiscoverAndPreview = %v", err)
		}
		if len(preview.Candidates) != maxCandidatesPerRun {
			t.Fatalf("Candidates = %d, want %d", len(preview.Candidates), maxCandidatesPerRun)
		}
		limitWarnings := 0
		for _, w := range preview.Warnings {
			if strings.Contains(w, "candidate limit reached") {
				limitWarnings++
			}
		}
		if limitWarnings != 1 {
			t.Errorf("candidate limit warning count = %d, want 1 (warnings=%v)", limitWarnings, preview.Warnings)
		}
	})

	t.Run("concurrent_discover_apply_and_redact_are_race_free", func(t *testing.T) {
		home := t.TempDir()
		botDir := filepath.Join(home, ".orca", "bots", "concurrent-bot")
		fakeGH := "ghp" + "_1234567890abcdefghij1234567890"
		writeFixtureFile(t, filepath.Join(botDir, "SOUL.md"), "Concurrent helper using "+fakeGH+"\n")
		writeFixtureFile(t, filepath.Join(botDir, "MEMORY.md"), "- Shared memory rule.\n")

		sharedPreview, err := DiscoverAndPreview(PreviewOptions{HomeDir: home, Sources: []SourceKind{SourceOrca}})
		if err != nil || len(sharedPreview.Candidates) != 1 {
			t.Fatalf("seed DiscoverAndPreview = %+v, err=%v", sharedPreview, err)
		}
		candID := sharedPreview.Candidates[0].ID

		const workers = 16
		var wg sync.WaitGroup
		errCh := make(chan error, workers)
		for range workers {
			wg.Add(1)
			go func() {
				defer wg.Done()
				p, err := DiscoverAndPreview(PreviewOptions{HomeDir: home, Sources: []SourceKind{SourceOrca}})
				if err != nil || len(p.Candidates) != 1 {
					errCh <- fmt.Errorf("concurrent discover: len=%d err=%w", len(p.Candidates), err)
					return
				}
				applied, err := ApplyImport(ApplyOptions{
					Preview:     sharedPreview,
					CandidateID: candID,
					Confirm:     true,
				})
				if err != nil || strings.Contains(applied.Instructions, fakeGH) {
					errCh <- fmt.Errorf("concurrent apply failed or leaked: err=%w", err)
					return
				}
				if !IsSensitivePath(".ssh/id_rsa") {
					errCh <- errors.New("IsSensitivePath missed .ssh/id_rsa")
					return
				}
				if r := RedactSecrets("Bearer super_secret_token_9999"); r.Count != 1 {
					errCh <- fmt.Errorf("RedactSecrets count=%d", r.Count)
				}
			}()
		}
		wg.Wait()
		close(errCh)
		for err := range errCh {
			t.Error(err)
		}
	})
}

func TestHardeningLingerX_FilenameTokenRedactionAcrossPreviewPlanAndApply(t *testing.T) {
	home := t.TempDir()
	botDir := filepath.Join(home, ".orca", "bots", "path-redaction-probe")
	fakeGH := "ghp" + "_1234567890abcdefghij1234567890"
	fakeOpenAI := "sk" + "-proj-AbCdEfGhIjKlMnOpQrStUvWx1234"

	writeFixtureFile(t, filepath.Join(botDir, "SOUL.md"), "Safe instructions.\n")
	writeFixtureFile(t, filepath.Join(botDir, "skills", fakeGH+".md"), "Skill instructions.\n")
	writeFixtureFile(t, filepath.Join(botDir, "memory", fakeOpenAI+".md"), "- Safe memory note.\n")
	writeFixtureFile(t, filepath.Join(botDir, fakeOpenAI+".env"), "DUMMY=1\n")

	preview, err := DiscoverAndPreview(PreviewOptions{
		HomeDir: home,
		Sources: []SourceKind{SourceOrca},
	})
	if err != nil || len(preview.Candidates) != 1 {
		t.Fatalf("DiscoverAndPreview = %+v, err=%v", preview, err)
	}
	cand := preview.Candidates[0]

	for _, f := range cand.Files {
		if strings.Contains(f.RelativePath, fakeGH) || strings.Contains(f.RelativePath, fakeOpenAI) {
			t.Errorf("ImportedFilePreview.RelativePath leaked raw token: %q", f.RelativePath)
		}
	}
	for _, skipped := range cand.SkippedSensitiveFiles {
		if strings.Contains(skipped, fakeOpenAI) || strings.Contains(skipped, fakeGH) {
			t.Errorf("SkippedSensitiveFiles leaked raw token: %q", skipped)
		}
	}
	plan := BuildImportPlan(cand, nil)
	for _, item := range plan.Comes {
		if strings.Contains(item, fakeGH) || strings.Contains(item, fakeOpenAI) {
			t.Errorf("BuildImportPlan.Comes leaked raw token: %q", item)
		}
	}

	// Untrusted ImportPreview with raw tokens in ID and Files passed to ApplyImport.
	taintedID := "orca-" + fakeGH
	taintedPreview := ImportPreview{
		Candidates: []ImportCandidate{
			{
				ID:                   taintedID,
				Source:               SourceOrca,
				Name:                 "Probe Bot",
				CompiledInstructions: "Safe body.",
				Files: []ImportedFilePreview{
					{RelativePath: "skills/" + fakeOpenAI + ".md", Kind: "skill"},
				},
			},
		},
	}
	applied, err := ApplyImport(ApplyOptions{
		Preview:     taintedPreview,
		CandidateID: taintedID,
		Confirm:     true,
	})
	if err != nil {
		t.Fatalf("ApplyImport = %v", err)
	}
	if strings.Contains(applied.CandidateID, fakeGH) {
		t.Errorf("ApplyResult.CandidateID leaked raw token: %q", applied.CandidateID)
	}
	for _, item := range applied.Plan.Comes {
		if strings.Contains(item, fakeOpenAI) || strings.Contains(item, fakeGH) {
			t.Errorf("ApplyResult.Plan.Comes leaked raw token: %q", item)
		}
	}
	// Missing candidate error must not echo a raw secret token.
	_, missErr := ApplyImport(ApplyOptions{
		Preview:     taintedPreview,
		CandidateID: "missing-" + fakeGH,
		Confirm:     true,
	})
	if !errors.Is(missErr, ErrCandidateNotFound) {
		t.Fatalf("missing CandidateID err = %v, want ErrCandidateNotFound", missErr)
	}
	if strings.Contains(missErr.Error(), fakeGH) {
		t.Errorf("ErrCandidateNotFound echoed raw token: %q", missErr.Error())
	}
}

func TestHardeningLingerX_MaxInt64LimitNoOverflow(t *testing.T) {
	botDir := filepath.Join(t.TempDir(), "bot")
	soulPath := filepath.Join(botDir, "SOUL.md")
	const body = "Safe instructions within MaxInt64 bound.\n"
	writeFixtureFile(t, soulPath, body)

	got, err := SafeReadWithinRoot(botDir, soulPath, math.MaxInt64)
	if err != nil {
		t.Fatalf("SafeReadWithinRoot(..., math.MaxInt64) err = %v", err)
	}
	if string(got) != body {
		t.Fatalf("SafeReadWithinRoot(..., math.MaxInt64) = %q, want %q", string(got), body)
	}
}

func TestHardeningLingerX_ApplyImportMaliciousPreviewBoundaryCleaning(t *testing.T) {
	badUTF8 := "bad\xff\xfeutf8"
	preview := ImportPreview{
		Candidates: []ImportCandidate{
			{
				ID:                   "orca-clean\x00" + badUTF8,
				Source:               SourceOrca,
				Name:                 "Bot\x00Name" + badUTF8,
				Description:          "Desc\x00" + badUTF8,
				CompiledInstructions: "Inst\x00" + badUTF8,
				MemorySeed:           "- Mem\x00" + badUTF8,
				Warnings:             []string{"Warn\x00" + badUTF8},
				Files: []ImportedFilePreview{
					{RelativePath: "../../etc/passwd", Kind: "skill"},
					{RelativePath: "/etc/passwd", Kind: "skill"},
					{RelativePath: `C:\Windows\win.ini`, Kind: "skill"},
					{RelativePath: "skills/../../evil.md", Kind: "skill"},
					{RelativePath: "skills/nul\x00.md", Kind: "skill"},
					{RelativePath: "skills/good.md", Kind: "skill"},
				},
			},
		},
	}

	res, err := ApplyImport(ApplyOptions{
		Preview:     preview,
		CandidateID: "orca-clean\x00" + badUTF8,
		Confirm:     true,
	})
	if err != nil {
		t.Fatalf("ApplyImport = %v", err)
	}

	allStrings := []string{
		res.CandidateID,
		res.Name,
		res.Description,
		res.Instructions,
		res.Memory,
	}
	allStrings = append(allStrings, res.Warnings...)
	allStrings = append(allStrings, res.Plan.Comes...)

	for _, s := range allStrings {
		if strings.IndexByte(s, 0) >= 0 {
			t.Errorf("ApplyResult leaked NUL byte in %q", s)
		}
		if !utf8.ValidString(s) {
			t.Errorf("ApplyResult leaked invalid UTF-8 in %q", s)
		}
	}

	hasGoodSkill := false
	for _, item := range res.Plan.Comes {
		if strings.Contains(item, "..") || strings.Contains(item, "/etc/passwd") || strings.Contains(item, `C:\Windows`) {
			t.Errorf("ApplyResult.Plan.Comes retained unsafe traversal/absolute path: %q", item)
		}
		if item == "skill:skills/good.md" {
			hasGoodSkill = true
		}
	}
	if !hasGoodSkill {
		t.Errorf("expected legitimate skill:skills/good.md in Plan.Comes, got %v", res.Plan.Comes)
	}
}

func TestHardeningLingerX_R3NULAdjacentTokenRedactionAndSourceClean(t *testing.T) {
	fakeGH := "ghp" + "_1234567890abcdefghij1234567890"
	fakeOpenAI := "sk" + "-proj-AbCdEfGhIjKlMnOpQrStUvWx1234"
	splitGH := "ghp_\x001234567890abcdefghij1234567890"

	t.Run("nul_and_invalid_utf8_adjacent_tokens_redacted_across_apply_plan_and_errors", func(t *testing.T) {
		candID := "id\x00" + fakeGH
		preview := ImportPreview{
			Candidates: []ImportCandidate{
				{
					ID:                   candID,
					Source:               SourceKind("orca\x00" + fakeGH),
					Name:                 "foo\x00" + fakeGH,
					Description:          "a\x00" + fakeOpenAI + "\x00b",
					CompiledInstructions: "id\xff" + fakeGH + "\xfesuffix",
					MemorySeed:           "- split " + splitGH,
					Warnings:             []string{"warn\x00" + fakeOpenAI},
				},
			},
		}

		res, err := ApplyImport(ApplyOptions{
			Preview:     preview,
			CandidateID: candID,
			Confirm:     true,
		})
		if err != nil {
			t.Fatalf("ApplyImport = %v", err)
		}

		fields := []string{
			res.CandidateID,
			string(res.Source),
			res.Name,
			res.Description,
			res.Instructions,
			res.Memory,
		}
		fields = append(fields, res.Warnings...)
		fields = append(fields, res.Plan.Comes...)

		for _, v := range fields {
			if strings.Contains(v, fakeGH) || strings.Contains(v, fakeOpenAI) {
				t.Errorf("NUL/invalid-UTF8-adjacent token leaked in ApplyResult field: %q", v)
			}
			if strings.IndexByte(v, 0) >= 0 || !utf8.ValidString(v) {
				t.Errorf("NUL or invalid UTF-8 survived in ApplyResult field: %q", v)
			}
		}

		// sanitizePathSegments with NUL-adjacent token must redact before stripping NUL.
		sanitizedPath := sanitizePathSegments("skills/foo\x00" + fakeGH + ".md")
		if strings.Contains(sanitizedPath, fakeGH) || strings.IndexByte(sanitizedPath, 0) >= 0 {
			t.Errorf("sanitizePathSegments leaked NUL-adjacent token: %q", sanitizedPath)
		}

		// ErrCandidateNotFound must not leak NUL-adjacent token.
		_, missErr := ApplyImport(ApplyOptions{
			Preview:     preview,
			CandidateID: "missing\x00" + fakeGH,
			Confirm:     true,
		})
		if !errors.Is(missErr, ErrCandidateNotFound) {
			t.Fatalf("err = %v, want ErrCandidateNotFound", missErr)
		}
		if strings.Contains(missErr.Error(), fakeGH) || strings.IndexByte(missErr.Error(), 0) >= 0 {
			t.Errorf("ErrCandidateNotFound leaked NUL-adjacent token: %q", missErr.Error())
		}
	})

	t.Run("pure_nul_candidate_id_rejected_fail_closed", func(t *testing.T) {
		preview := ImportPreview{
			Candidates: []ImportCandidate{
				{
					ID:                   "\x00\x00",
					Source:               SourceOrca,
					Name:                 "Null ID Bot",
					CompiledInstructions: "Hi",
				},
			},
		}
		if _, err := ApplyImport(ApplyOptions{
			Preview:     preview,
			CandidateID: "\x00\x00",
			Confirm:     true,
		}); !errors.Is(err, ErrCandidateNotFound) {
			t.Fatalf("ApplyImport with pure-NUL CandidateID err = %v, want ErrCandidateNotFound", err)
		}
	})
}

func TestHardeningLingerX_Issue2611WindowsReservedDeviceNames(t *testing.T) {
	mustBlockDeviceNames := []string{
		"con.md",
		"con .md",
		"NUL  .txt",
		"com1 .json",
		"CON   ",
		"aux..txt",
		"aux ..txt",
		"lpt1 .md",
		"PRN . .md",
		"COM9   .tar.gz",
		"LPT9 .",
		"COM\u00b9.md",
		"COM\u00b2 .txt",
		"COM\u00b3",
		"LPT\u00b9 .md",
		"LPT\u00b2.md",
		"LPT\u00b3..txt",
		"con :$DATA",
	}
	for _, name := range mustBlockDeviceNames {
		t.Run("isWindowsReservedDeviceName_blocks_"+name, func(t *testing.T) {
			if !isWindowsReservedDeviceName(name) {
				t.Errorf("isWindowsReservedDeviceName(%q) = false, want true", name)
			}
			if !IsSensitivePath(name) {
				t.Errorf("IsSensitivePath(%q) = false, want true", name)
			}
		})
	}

	for _, relPath := range []string{"skills/con .md", "memory/NUL  .txt", "con .d/SOUL.md", "skills/com1 .json"} {
		if !IsSensitivePath(relPath) {
			t.Errorf("IsSensitivePath(%q) = false, want true", relPath)
		}
	}

	mustAllowNames := []string{
		"console.md",
		"config.json",
		"context.md",
		"auxiliary.md",
		"nullify.md",
		"com10.md",
		"SOUL.md",
	}
	for _, name := range mustAllowNames {
		if isWindowsReservedDeviceName(name) {
			t.Errorf("isWindowsReservedDeviceName(%q) = true, want false", name)
		}
		if IsSensitivePath(name) {
			t.Errorf("IsSensitivePath(%q) = true, want false", name)
		}
	}
}
