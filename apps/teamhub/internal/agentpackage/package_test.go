package agentpackage

import (
	"archive/zip"
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"io/fs"
	"strings"
	"testing"
	"time"
	"unicode/utf8"
)

func int32Ptr(v int32) *int32 { return &v }

func sampleCleanExportSource() ExportSource {
	return ExportSource{
		ExportedAt:  time.Date(2026, 12, 4, 12, 0, 0, 0, time.UTC),
		Name:        "Release Guardian",
		Description: "Checks release readiness and summarizes open blockers.",
		AvatarKey:   "avatar-03",
		SuggestedRuntime: &ManifestSuggestedRuntime{
			RuntimeType: "claude",
			Model:       "claude-sonnet-4-5",
		},
		SoulMarkdown:   "# Release Guardian\n\nVerify CI status and draft release readiness reports before tagging.",
		IncludeMemory:  true,
		MemoryMarkdown: "## Release Policy\n\nNever tag a release while integration tests are red.",
		MemoryFiles: []MemoryFile{
			{Path: "memory/checklist.md", Content: "- Confirm changelog\n- Confirm green CI"},
		},
		IncludeSkills: true,
		Skills: []SkillEntry{
			{
				Name: "release-check",
				Files: map[string][]byte{
					"SKILL.md": []byte("---\nname: release-check\ndescription: Verify release checklist\n---\n\nCheck CI and tag history.\n"),
				},
			},
		},
		IncludeSchedules: true,
		Schedules: []RawScheduleInput{
			{
				ID:          "rem_01",
				Name:        "Weekday release readiness",
				CadenceKind: "weekly",
				Timezone:    "UTC",
				Hour:        int32Ptr(9),
				Minute:      int32Ptr(0),
				Weekdays:    []string{"monday", "tuesday", "wednesday", "thursday", "friday"},
				Instruction: "Summarize release readiness for open PRs.",
				Enabled:     true, // Must be forced false on export!
				HasPrecheck: true, // Must be stripped and recorded!
			},
		},
		IncludeMCPServers: true,
		MCPServers: []RawMCPServer{
			{
				Name:             "docs-mcp",
				Transport:        "streamable_http",
				URL:              "https://mcp.example.com/docs",
				HasSecretHeaders: true, // Secrets stripped; AuthRequired becomes true
			},
			{
				Name:         "local-shell-mcp",
				Transport:    "stdio", // Must be completely stripped!
				HasSecretEnv: true,
			},
		},
		RequiredConnectors:      []string{"github"},
		StrippedWebhooks:        []string{"github-releases"},
		StrippedOAuthConnectors: []string{"github"},
		HasImportNotes:          true,
	}
}

func TestBuildArchiveAndRoundTripImport(t *testing.T) {
	t.Parallel()

	res, err := BuildArchive(sampleCleanExportSource())
	if err != nil {
		t.Fatalf("BuildArchive failed: %v", err)
	}
	if res.Blocked {
		t.Fatalf("expected clean export not blocked, got findings: %+v", res.Findings)
	}
	if len(res.Archive) == 0 || res.SHA256 == "" {
		t.Fatalf("expected non-empty archive and sha256")
	}
	if res.Filename != "release-guardian.linger-agent.zip" {
		t.Fatalf("unexpected filename: %q", res.Filename)
	}

	// Verify determinism: rebuilding produces identical bytes & SHA256.
	res2, err := BuildArchive(sampleCleanExportSource())
	if err != nil {
		t.Fatalf("second BuildArchive failed: %v", err)
	}
	if res.SHA256 != res2.SHA256 || !bytes.Equal(res.Archive, res2.Archive) {
		t.Fatalf("expected deterministic archive bytes")
	}

	// Verify schedules forced enabled=false and stdio MCP stripped inside ZIP.
	parsed, err := ParseAndValidateArchive(res.Archive, DefaultLimits())
	if err != nil {
		t.Fatalf("ParseAndValidateArchive failed: %v", err)
	}
	if parsed.Blocked {
		t.Fatalf("expected clean archive not blocked on import: %+v", parsed.Findings)
	}
	if len(parsed.Schedules) != 1 || parsed.Schedules[0].Enabled {
		t.Fatalf("expected 1 disabled schedule, got %+v", parsed.Schedules)
	}
	if len(parsed.MCPServers) != 1 || parsed.MCPServers[0].Name != "docs-mcp" || !parsed.MCPServers[0].AuthRequired {
		t.Fatalf("expected only non-secret HTTP MCP server, got %+v", parsed.MCPServers)
	}
	if len(parsed.Skills) != 1 || parsed.Skills[0].Name != "release-check" {
		t.Fatalf("expected 1 skill, got %+v", parsed.Skills)
	}
	if len(parsed.MemoryFiles) != 1 || parsed.MemoryFiles[0].Path != "memory/checklist.md" {
		t.Fatalf("expected memory topic file, got %+v", parsed.MemoryFiles)
	}
	if len(parsed.Plan.Comes) < 5 {
		t.Fatalf("expected detailed import plan comes items, got %+v", parsed.Plan.Comes)
	}
	if len(parsed.Plan.Stripped) < 5 {
		t.Fatalf("expected stripped audit entries (stdio MCP, secrets, webhook, oauth, schedule_enabled, precheck, import_note), got %+v", parsed.Plan.Stripped)
	}
	if len(parsed.Plan.RequiredConnectors) != 1 || parsed.Plan.RequiredConnectors[0] != "github" {
		t.Fatalf("expected required_connectors=[github], got %+v", parsed.Plan.RequiredConnectors)
	}
}

func TestBuildArchiveHardBlocksSecretsAcrossFiles(t *testing.T) {
	t.Parallel()

	syntheticKey := "sk" + "-ant-" + strings.Repeat("Ab9x2Z", 4)
	syntheticCredURL := "https://svc:" + "p4ssw0rdSecret99@mcp.example.com/sse"

	t.Run("secret in SOUL.md refuses archive", func(t *testing.T) {
		t.Parallel()
		src := sampleCleanExportSource()
		src.SoulMarkdown += "\nDo not share " + syntheticKey
		res, err := BuildArchive(src)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if !res.Blocked {
			t.Fatalf("expected Blocked=true when SOUL.md contains secret")
		}
		if res.Archive != nil {
			t.Fatalf("expected Archive=nil when blocked, got %d bytes", len(res.Archive))
		}
		if len(res.Findings) == 0 || res.Findings[0].File != SoulFilename {
			t.Fatalf("expected SOUL.md finding, got %+v", res.Findings)
		}
		if strings.Contains(res.Findings[0].MaskedLocation, syntheticKey) {
			t.Fatalf("masked location leaked secret")
		}
	})

	t.Run("secret in MEMORY.md refuses archive", func(t *testing.T) {
		t.Parallel()
		src := sampleCleanExportSource()
		src.MemoryMarkdown += "\nRemember " + syntheticKey
		res, err := BuildArchive(src)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if !res.Blocked || res.Archive != nil {
			t.Fatalf("expected Blocked=true and nil archive for MEMORY.md secret")
		}
		if len(res.Findings) == 0 || res.Findings[0].File != MemoryFilename {
			t.Fatalf("expected MEMORY.md finding, got %+v", res.Findings)
		}
	})

	t.Run("credential-bearing MCP URL refuses archive", func(t *testing.T) {
		t.Parallel()
		src := sampleCleanExportSource()
		src.MCPServers = []RawMCPServer{
			{Name: "bad-mcp", Transport: "sse", URL: syntheticCredURL},
		}
		res, err := BuildArchive(src)
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if !res.Blocked || res.Archive != nil {
			t.Fatalf("expected Blocked=true and nil archive for credential-bearing MCP URL")
		}
		if len(res.Findings) == 0 || res.Findings[0].File != MCPServersFilename {
			t.Fatalf("expected mcp_servers.json finding, got %+v", res.Findings)
		}
	})
}

func TestParseAndValidateArchiveSecurityGuards(t *testing.T) {
	t.Parallel()

	makeZip := func(entries []struct {
		name string
		mode fs.FileMode
		body []byte
	}) []byte {
		var buf bytes.Buffer
		zw := zip.NewWriter(&buf)
		for _, e := range entries {
			hdr := &zip.FileHeader{Name: e.name, Method: zip.Deflate}
			if e.mode != 0 {
				hdr.SetMode(e.mode)
			} else {
				hdr.SetMode(0o644)
			}
			w, err := zw.CreateHeader(hdr)
			if err != nil {
				t.Fatal(err)
			}
			if _, err := w.Write(e.body); err != nil {
				t.Fatal(err)
			}
		}
		if err := zw.Close(); err != nil {
			t.Fatal(err)
		}
		return buf.Bytes()
	}

	validManifest, _ := json.Marshal(Manifest{
		SchemaVersion: SchemaVersion,
		PackageKind:   PackageKind,
		Agent:         ManifestAgent{Name: "Safe Bot", Description: "Clean"},
	})

	t.Run("rejects zip-slip traversal", func(t *testing.T) {
		t.Parallel()
		data := makeZip([]struct {
			name string
			mode fs.FileMode
			body []byte
		}{
			{name: "../evil.md", body: []byte("oops")},
			{name: ManifestFilename, body: validManifest},
			{name: SoulFilename, body: []byte("Be helpful.")},
		})
		if _, err := ParseAndValidateArchive(data, DefaultLimits()); !errors.Is(err, ErrUnsafeArchivePath) {
			t.Fatalf("expected ErrUnsafeArchivePath, got %v", err)
		}
	})

	t.Run("rejects absolute path", func(t *testing.T) {
		t.Parallel()
		data := makeZip([]struct {
			name string
			mode fs.FileMode
			body []byte
		}{
			{name: "/etc/passwd", body: []byte("root:x:0:0")},
		})
		if _, err := ParseAndValidateArchive(data, DefaultLimits()); !errors.Is(err, ErrUnsafeArchivePath) {
			t.Fatalf("expected ErrUnsafeArchivePath, got %v", err)
		}
	})

	t.Run("rejects symlink entry", func(t *testing.T) {
		t.Parallel()
		data := makeZip([]struct {
			name string
			mode fs.FileMode
			body []byte
		}{
			{name: SoulFilename, mode: fs.ModeSymlink | 0o777, body: []byte("/etc/hosts")},
		})
		if _, err := ParseAndValidateArchive(data, DefaultLimits()); !errors.Is(err, ErrUnsafeArchivePath) {
			t.Fatalf("expected ErrUnsafeArchivePath for symlink, got %v", err)
		}
	})

	t.Run("rejects zip bomb exceeding uncompressed limit", func(t *testing.T) {
		t.Parallel()
		huge := bytes.Repeat([]byte("A"), 200*1024)
		data := makeZip([]struct {
			name string
			mode fs.FileMode
			body []byte
		}{
			{name: ManifestFilename, body: validManifest},
			{name: SoulFilename, body: huge},
		})
		limits := DefaultLimits()
		limits.MaxUncompressedBytes = 64 * 1024
		limits.MaxFileBytes = 64 * 1024
		if _, err := ParseAndValidateArchive(data, limits); !errors.Is(err, ErrArchiveTooLarge) {
			t.Fatalf("expected ErrArchiveTooLarge, got %v", err)
		}
	})

	t.Run("rejects unknown schema version", func(t *testing.T) {
		t.Parallel()
		badManifest, _ := json.Marshal(Manifest{
			SchemaVersion: "9.9",
			PackageKind:   PackageKind,
			Agent:         ManifestAgent{Name: "Future Bot"},
		})
		data := makeZip([]struct {
			name string
			mode fs.FileMode
			body []byte
		}{
			{name: ManifestFilename, body: badManifest},
			{name: SoulFilename, body: []byte("Be helpful.")},
		})
		if _, err := ParseAndValidateArchive(data, DefaultLimits()); !errors.Is(err, ErrUnsupportedSchemaVersion) {
			t.Fatalf("expected ErrUnsupportedSchemaVersion, got %v", err)
		}
	})

	t.Run("rejects secret-bearing fields in mcp_servers.json", func(t *testing.T) {
		t.Parallel()
		badMCP := []byte(`[{"name":"x","transport":"streamable_http","url":"https://mcp.example.com","headers":{"Authorization":"abc"}}]`)
		data := makeZip([]struct {
			name string
			mode fs.FileMode
			body []byte
		}{
			{name: ManifestFilename, body: validManifest},
			{name: SoulFilename, body: []byte("Be helpful.")},
			{name: MCPServersFilename, body: badMCP},
		})
		if _, err := ParseAndValidateArchive(data, DefaultLimits()); !errors.Is(err, ErrSecretBearingField) {
			t.Fatalf("expected ErrSecretBearingField, got %v", err)
		}
	})

	t.Run("blocks archive containing embedded secret on import", func(t *testing.T) {
		t.Parallel()
		syntheticGH := "gh" + "p_" + strings.Repeat("Z9yX2w", 6)
		data := makeZip([]struct {
			name string
			mode fs.FileMode
			body []byte
		}{
			{name: ManifestFilename, body: validManifest},
			{name: SoulFilename, body: []byte("Token: " + syntheticGH)},
		})
		parsed, err := ParseAndValidateArchive(data, DefaultLimits())
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if !parsed.Blocked || len(parsed.Findings) == 0 {
			t.Fatalf("expected Blocked=true on archive with embedded secret")
		}
	})

	t.Run("forces enabled schedules to false on import", func(t *testing.T) {
		t.Parallel()
		scheds := []byte(`[{"id":"s1","name":"Daily","cadence_kind":"daily","timezone":"UTC","hour":9,"minute":0,"instruction":"Check status","enabled":true}]`)
		data := makeZip([]struct {
			name string
			mode fs.FileMode
			body []byte
		}{
			{name: ManifestFilename, body: validManifest},
			{name: SoulFilename, body: []byte("Be helpful.")},
			{name: SchedulesFilename, body: scheds},
		})
		parsed, err := ParseAndValidateArchive(data, DefaultLimits())
		if err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if len(parsed.Schedules) != 1 || parsed.Schedules[0].Enabled {
			t.Fatalf("expected schedule enabled forced false, got %+v", parsed.Schedules)
		}
	})

	t.Run("rejects spoofed central-directory uncompressed size zip bomb", func(t *testing.T) {
		t.Parallel()
		// Highly compressible 40 KiB of 'A' compresses to < 100 bytes (>400:1 ratio).
		huge := bytes.Repeat([]byte("A"), 40*1024)
		data := makeZip([]struct {
			name string
			mode fs.FileMode
			body []byte
		}{
			{name: ManifestFilename, body: validManifest},
			{name: SoulFilename, body: huge},
		})
		// Patch SOUL.md central directory header uncompressed size (offset +24
		// from PK\x01\x02 signature) to a spoofed 16 bytes so header-only ratio
		// checks would be bypassed.
		patched := append([]byte(nil), data...)
		cdSig := []byte{'P', 'K', 1, 2}
		search := patched
		offset := 0
		patchedCount := 0
		for {
			idx := bytes.Index(search, cdSig)
			if idx < 0 {
				break
			}
			pos := offset + idx
			nameLen := int(binary.LittleEndian.Uint16(patched[pos+28 : pos+30]))
			entryName := string(patched[pos+46 : pos+46+nameLen])
			if entryName == SoulFilename {
				binary.LittleEndian.PutUint32(patched[pos+24:pos+28], 16)
				patchedCount++
			}
			offset = pos + 4
			search = patched[offset:]
		}
		if patchedCount != 1 {
			t.Fatalf("expected to patch 1 central directory entry, patched %d", patchedCount)
		}
		limits := DefaultLimits()
		limits.MaxCompressionRatio = 50
		if _, err := ParseAndValidateArchive(patched, limits); !errors.Is(err, ErrArchiveTooLarge) {
			t.Fatalf("expected ErrArchiveTooLarge for spoofed zip bomb, got %v", err)
		}
	})

	t.Run("rejects adversarial unicode, control, backslash, ADS, and trailing dot/space paths", func(t *testing.T) {
		t.Parallel()
		badNames := []string{
			"skills/demo/bad\x00name.md",
			"skills/demo/bad\x07bell.md",
			"skills/demo/SOUL\u202emd",
			`skills\demo\SKILL.md`,
			"C:evil.md",
			"skills/demo/SKILL.md:Zone.Identifier",
			"skills/demo/.env ",
			"skills/demo/key.pem.",
			"skills/demo/ leading.md",
		}
		for _, badName := range badNames {
			data := makeZip([]struct {
				name string
				mode fs.FileMode
				body []byte
			}{
				{name: ManifestFilename, body: validManifest},
				{name: SoulFilename, body: []byte("Be helpful.")},
				{name: badName, body: []byte("payload")},
			})
			if _, err := ParseAndValidateArchive(data, DefaultLimits()); !errors.Is(err, ErrUnsafeArchivePath) {
				t.Fatalf("path %q: expected ErrUnsafeArchivePath, got %v", badName, err)
			}
		}
	})

	t.Run("rejects sensitive directory entries and invalid zip magic cross-combinations", func(t *testing.T) {
		t.Parallel()
		data := makeZip([]struct {
			name string
			mode fs.FileMode
			body []byte
		}{
			{name: ManifestFilename, body: validManifest},
			{name: SoulFilename, body: []byte("Be helpful.")},
			{name: "skills/demo/.ssh/", mode: fs.ModeDir | 0o755, body: nil},
		})
		if _, err := ParseAndValidateArchive(data, DefaultLimits()); !errors.Is(err, ErrUnsafeArchivePath) {
			t.Fatalf("expected ErrUnsafeArchivePath for sensitive directory entry, got %v", err)
		}
		for _, badMagic := range [][]byte{{'P', 'K', 3, 6, 0, 0}, {'P', 'K', 5, 4, 0, 0}} {
			if looksLikeZIP(badMagic) {
				t.Fatalf("looksLikeZIP accepted invalid magic %v", badMagic)
			}
		}
	})

	t.Run("rejects camelCase and kebab-case secret-bearing JSON keys", func(t *testing.T) {
		t.Parallel()
		for _, badMCP := range [][]byte{
			[]byte(`[{"name":"x","transport":"streamable_http","url":"https://mcp.example.com","secretHeaders":{"X-Key":"abc"}}]`),
			[]byte(`[{"name":"x","transport":"streamable_http","url":"https://mcp.example.com","apiKey":"abc"}]`),
			[]byte(`[{"name":"x","transport":"streamable_http","url":"https://mcp.example.com","auth-token":"abc"}]`),
		} {
			data := makeZip([]struct {
				name string
				mode fs.FileMode
				body []byte
			}{
				{name: ManifestFilename, body: validManifest},
				{name: SoulFilename, body: []byte("Be helpful.")},
				{name: MCPServersFilename, body: badMCP},
			})
			if _, err := ParseAndValidateArchive(data, DefaultLimits()); !errors.Is(err, ErrSecretBearingField) {
				t.Fatalf("payload %s: expected ErrSecretBearingField, got %v", string(badMCP), err)
			}
		}
	})
}

func TestBuildArchiveBlocksSecondQueryParamSecretInMCPURL(t *testing.T) {
	t.Parallel()
	src := sampleCleanExportSource()
	secretVal := "prod_mcp_tok_" + "9876543210abcdef"
	src.MCPServers = []RawMCPServer{
		{
			Name:      "query-secret-mcp",
			Transport: "streamable_http",
			URL:       "https://mcp.example.com/sse?org=acme&api_key=" + secretVal,
		},
	}
	res, err := BuildArchive(src)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !res.Blocked || res.Archive != nil {
		t.Fatalf("expected BuildArchive to block MCP URL with second query secret parameter")
	}
	for _, f := range res.Findings {
		if strings.Contains(f.MaskedLocation, secretVal) {
			t.Fatalf("finding leaked secret value: %q", f.MaskedLocation)
		}
	}
}

func TestComposeImportedMemoryPreservesUTF8Boundaries(t *testing.T) {
	t.Parallel()
	// 3-byte UTF-8 characters repeated past MaxMemoryBytes to ensure truncation
	// never splits a rune mid-sequence.
	chunk := strings.Repeat("\u2603", MaxMemoryBytes/3+50)
	out := composeImportedMemory(chunk, nil)
	if len(out) > MaxMemoryBytes {
		t.Fatalf("len(out)=%d exceeds MaxMemoryBytes=%d", len(out), MaxMemoryBytes)
	}
	if !utf8.ValidString(out) {
		t.Fatal("composeImportedMemory produced invalid UTF-8 after truncation")
	}
}

func TestParseAndBuildArchiveWave15BHardening(t *testing.T) {
	t.Parallel()

	makeZip := func(entries []struct {
		name string
		mode fs.FileMode
		body []byte
	}) []byte {
		var buf bytes.Buffer
		zw := zip.NewWriter(&buf)
		for _, e := range entries {
			hdr := &zip.FileHeader{Name: e.name, Method: zip.Deflate}
			if e.mode != 0 {
				hdr.SetMode(e.mode)
			} else {
				hdr.SetMode(0o644)
			}
			w, err := zw.CreateHeader(hdr)
			if err != nil {
				t.Fatalf("CreateHeader(%s): %v", e.name, err)
			}
			if _, err := w.Write(e.body); err != nil {
				t.Fatalf("Write(%s): %v", e.name, err)
			}
		}
		if err := zw.Close(); err != nil {
			t.Fatalf("zip.Close: %v", err)
		}
		return buf.Bytes()
	}

	validManifest := []byte(`{"schema_version":"1.0","package_kind":"` + PackageKind + `","exported_at":"2026-12-04T12:00:00Z","agent":{"name":"Safe Agent"}}`)

	t.Run("rejects spoofed CompressedSize64 larger than archive bytes", func(t *testing.T) {
		t.Parallel()
		data := makeZip([]struct {
			name string
			mode fs.FileMode
			body []byte
		}{
			{name: ManifestFilename, body: validManifest},
			{name: SoulFilename, body: bytes.Repeat([]byte("A"), 1024)},
		})
		patched := append([]byte(nil), data...)
		cdSig := []byte{'P', 'K', 1, 2}
		search := patched
		offset := 0
		for {
			idx := bytes.Index(search, cdSig)
			if idx < 0 {
				break
			}
			pos := offset + idx
			nameLen := int(binary.LittleEndian.Uint16(patched[pos+28 : pos+30]))
			if string(patched[pos+46:pos+46+nameLen]) == SoulFilename {
				// Central directory CompressedSize is at offset +20.
				binary.LittleEndian.PutUint32(patched[pos+20:pos+24], uint32(len(patched)+4096))
				break
			}
			offset = pos + 4
			search = patched[offset:]
		}
		if _, err := ParseAndValidateArchive(patched, DefaultLimits()); !errors.Is(err, ErrInvalidArchive) {
			t.Fatalf("expected ErrInvalidArchive for spoofed CompressedSize64 > archive size, got %v", err)
		}
	})

	t.Run("rejects excessive path nesting depth", func(t *testing.T) {
		t.Parallel()
		deepPath := "skills/demo/" + strings.Repeat("d/", maxArchivePathDepth) + "note.md"
		data := makeZip([]struct {
			name string
			mode fs.FileMode
			body []byte
		}{
			{name: ManifestFilename, body: validManifest},
			{name: SoulFilename, body: []byte("Be helpful.")},
			{name: "skills/demo/SKILL.md", body: []byte("# Demo")},
			{name: deepPath, body: []byte("deep")},
		})
		if _, err := ParseAndValidateArchive(data, DefaultLimits()); !errors.Is(err, ErrUnsafeArchivePath) {
			t.Fatalf("expected ErrUnsafeArchivePath for deep path, got %v", err)
		}
	})

	t.Run("rejects aggregate archive compression bomb even with small individual files", func(t *testing.T) {
		t.Parallel()
		// Each file is 20 KiB of 'A' (compresses ~400:1); patch CompressedSize64
		// to 1000 so per-entry ratio looks like 20:1, while aggregate totalBytes
		// (80 KiB) vs actual archive bytes (<1 KiB) exceeds MaxCompressionRatio=50.
		entries := []struct {
			name string
			mode fs.FileMode
			body []byte
		}{
			{name: ManifestFilename, body: validManifest},
			{name: SoulFilename, body: []byte("Be helpful.")},
			{name: "memory/a.md", body: bytes.Repeat([]byte("A"), 20*1024)},
			{name: "memory/b.md", body: bytes.Repeat([]byte("A"), 20*1024)},
			{name: "memory/c.md", body: bytes.Repeat([]byte("A"), 20*1024)},
			{name: "memory/d.md", body: bytes.Repeat([]byte("A"), 20*1024)},
		}
		data := makeZip(entries)
		patched := append([]byte(nil), data...)
		cdSig := []byte{'P', 'K', 1, 2}
		search := patched
		offset := 0
		for {
			idx := bytes.Index(search, cdSig)
			if idx < 0 {
				break
			}
			pos := offset + idx
			nameLen := int(binary.LittleEndian.Uint16(patched[pos+28 : pos+30]))
			name := string(patched[pos+46 : pos+46+nameLen])
			if strings.HasPrefix(name, "memory/") {
				binary.LittleEndian.PutUint32(patched[pos+20:pos+24], uint32(len(patched)-1))
			}
			offset = pos + 4
			search = patched[offset:]
		}
		limits := DefaultLimits()
		limits.MaxCompressionRatio = 50
		if _, err := ParseAndValidateArchive(patched, limits); !errors.Is(err, ErrArchiveTooLarge) {
			t.Fatalf("expected ErrArchiveTooLarge for aggregate compression bomb, got %v", err)
		}
	})

	t.Run("rejects SSRF, non-HTTPS, and fragment MCP URLs on import", func(t *testing.T) {
		t.Parallel()
		badURLs := []string{
			"http://mcp.example.com/docs",
			"https://127.0.0.1/internal",
			"https://169.254.169.254/latest/meta-data/",
			"https://10.0.0.4/mcp",
			"https://service.internal/mcp",
			"https://mcp.example.com/docs#access_token=abc",
		}
		for _, badURL := range badURLs {
			mcpJSON, _ := json.Marshal([]MCPServerDescriptor{{
				Name:      "bad-mcp",
				Transport: "streamable_http",
				URL:       badURL,
			}})
			data := makeZip([]struct {
				name string
				mode fs.FileMode
				body []byte
			}{
				{name: ManifestFilename, body: validManifest},
				{name: SoulFilename, body: []byte("Be helpful.")},
				{name: MCPServersFilename, body: mcpJSON},
			})
			if _, err := ParseAndValidateArchive(data, DefaultLimits()); !errors.Is(err, ErrInvalidArchive) {
				t.Errorf("URL %q: expected ErrInvalidArchive, got %v", badURL, err)
			}
		}
	})

	t.Run("strips non-portable private/http MCP URLs and orphan skill files on export", func(t *testing.T) {
		t.Parallel()
		src := sampleCleanExportSource()
		src.MCPServers = append(src.MCPServers,
			RawMCPServer{Name: "local-http-mcp", Transport: "streamable_http", URL: "http://127.0.0.1:9000/mcp"},
			RawMCPServer{Name: "metadata-mcp", Transport: "sse", URL: "https://169.254.169.254/latest/meta-data/"},
		)
		src.Skills = append(src.Skills, SkillEntry{
			Name: "orphan-skill",
			Files: map[string][]byte{
				"helper.md": []byte("Should not be written without SKILL.md"),
			},
		})
		res, err := BuildArchive(src)
		if err != nil {
			t.Fatalf("BuildArchive: %v", err)
		}
		if res.Blocked {
			t.Fatalf("expected non-secret non-portable URLs stripped cleanly, got blocked: %+v", res.Findings)
		}
		parsed, err := ParseAndValidateArchive(res.Archive, DefaultLimits())
		if err != nil {
			t.Fatalf("ParseAndValidateArchive: %v", err)
		}
		if len(parsed.MCPServers) != 2 || parsed.MCPServers[0].Name != "docs-mcp" ||
			parsed.MCPServers[1].Name != "local-http-mcp" || parsed.MCPServers[1].Locality != "local_or_private" ||
			(parsed.MCPServers[1].Enabled != nil && *parsed.MCPServers[1].Enabled) {
			t.Fatalf("expected public docs-mcp + disabled local-http-mcp (and metadata-mcp stripped), got %+v", parsed.MCPServers)
		}
		if len(parsed.Skills) != 1 || parsed.Skills[0].Name != "release-check" {
			t.Fatalf("expected orphan skill omitted, got %+v", parsed.Skills)
		}
	})

	t.Run("rejects expanded forbidden JSON secret keys", func(t *testing.T) {
		t.Parallel()
		for _, payload := range [][]byte{
			[]byte(`[{"name":"s","transport":"sse","url":"https://mcp.example.com","clientSecret":"x"}]`),
			[]byte(`[{"name":"s","transport":"sse","url":"https://mcp.example.com","bot.token":"x"}]`),
			[]byte(`[{"name":"s","transport":"sse","url":"https://mcp.example.com","x-api-key":"x"}]`),
			[]byte(`[{"name":"s","transport":"sse","url":"https://mcp.example.com","cookie":"session=1"}]`),
		} {
			data := makeZip([]struct {
				name string
				mode fs.FileMode
				body []byte
			}{
				{name: ManifestFilename, body: validManifest},
				{name: SoulFilename, body: []byte("Be helpful.")},
				{name: MCPServersFilename, body: payload},
			})
			if _, err := ParseAndValidateArchive(data, DefaultLimits()); !errors.Is(err, ErrSecretBearingField) {
				t.Errorf("payload %s: expected ErrSecretBearingField, got %v", string(payload), err)
			}
		}
	})
}
