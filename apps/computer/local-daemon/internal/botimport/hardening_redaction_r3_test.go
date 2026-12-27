package botimport

import (
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
)

func TestHardeningRedaction_SecretInsideMarkdownLinkRedactedEndToEnd(t *testing.T) {
	sec := "AbCdEfGh" + "1234567890" + "SecretValue"
	shortSec := "AbCdEfGh" + "1234567890"
	mustRedact := []struct {
		name   string
		input  string
		needle string
	}{
		{name: "token_non_url_dest", input: "token: [" + sec + "](not-a-url)", needle: sec},
		{name: "token_url_dest", input: "token: [" + sec + "](https://example.org/docs)", needle: sec},
		{name: "token_ref_link", input: "token: [" + sec + "][docs]", needle: sec},
		{name: "token_collapsed_ref", input: "token: [" + sec + "][]", needle: sec},
		{name: "prose_token_url_dest", input: "See token: [" + shortSec + "](https://example.com)", needle: shortSec},
		{name: "github_token_url_dest", input: "GITHUB_TOKEN: [" + sec + "](https://example.org/docs)", needle: sec},
		{name: "quoted_token_ref_link", input: `"token": [` + sec + `][docs]`, needle: sec},
		{name: "api_key_non_url_dest", input: "api_key: [" + sec + "](not-a-url)", needle: sec},
		{name: "apiKey_non_url_dest", input: "apiKey: [" + sec + "](not-a-url)", needle: sec},
		{name: "hex_secret_md_link", input: "token: [" + "0123456789abcdef" + "0123456789abcdef" + "](not-a-url)", needle: "0123456789abcdef" + "0123456789abcdef"},
		{name: "quoted_secret_md_link", input: `token: ["` + sec + `"](not-a-url)`, needle: sec},
	}
	for _, tc := range mustRedact {
		t.Run("RedactSecrets_"+tc.name, func(t *testing.T) {
			res := RedactSecrets(tc.input)
			if res.Count < 1 || strings.Contains(res.Text, tc.needle) {
				t.Errorf("secret inside Markdown link leaked:\ninput: %q\ngot:   %q (count=%d)", tc.input, res.Text, res.Count)
			}
			if again := RedactSecrets(res.Text); again.Count != 0 || again.Text != res.Text {
				t.Errorf("RedactSecrets not idempotent: first=%+v second=%+v", res, again)
			}
		})
	}

	benignLinks := []string{
		"See token: [reference][docs]",
		"See GITHUB_TOKEN: [reference](https://example.org/docs)",
		`See "token": [reference](https://example.org/docs)`,
		"See token: [reference][]",
		"See 'api_key': [reference](https://example.org/docs)",
		"See token: [docs][ref]",
		"See api_key: [API key docs](https://example.org)",
	}
	for _, link := range benignLinks {
		if res := RedactSecrets(link); res.Count != 0 || res.Text != link {
			t.Errorf("benign Markdown link corrupted: %q -> %+v", link, res)
		}
	}

	home := t.TempDir()
	botDir := filepath.Join(home, ".orca", "bots", "md-link-e2e")
	soulBody := strings.Join(append(benignLinks,
		"token: ["+sec+"](not-a-url)",
		"token: ["+sec+"](https://example.org/docs)",
		"token: ["+sec+"][docs]",
	), "\n")
	writeFixtureFile(t, filepath.Join(botDir, "SOUL.md"), soulBody)

	preview, err := DiscoverAndPreview(PreviewOptions{HomeDir: home, Sources: []SourceKind{SourceOrca}})
	if err != nil || len(preview.Candidates) != 1 {
		t.Fatalf("DiscoverAndPreview = %+v, err=%v", preview, err)
	}
	cand := preview.Candidates[0]
	if cand.TotalRedactions < 3 || strings.Contains(cand.CompiledInstructions, sec) {
		t.Fatalf("DiscoverAndPreview leaked Markdown-link secret (count=%d):\n%s", cand.TotalRedactions, cand.CompiledInstructions)
	}
	for _, link := range benignLinks {
		if !strings.Contains(cand.CompiledInstructions, link) {
			t.Errorf("DiscoverAndPreview corrupted benign link %q:\n%s", link, cand.CompiledInstructions)
		}
	}

	applied, err := ApplyImport(ApplyOptions{Preview: preview, CandidateID: cand.ID, Confirm: true})
	if err != nil {
		t.Fatalf("ApplyImport = %v", err)
	}
	if applied.TotalRedactions < 3 || strings.Contains(applied.Instructions, sec) {
		t.Fatalf("ApplyImport leaked Markdown-link secret (count=%d):\n%s", applied.TotalRedactions, applied.Instructions)
	}
	for _, link := range benignLinks {
		if !strings.Contains(applied.Instructions, link) {
			t.Errorf("ApplyImport corrupted benign link %q:\n%s", link, applied.Instructions)
		}
	}
}

func TestHardeningRedaction_APIKeyAndAliasesBracketArrayGuardEndToEnd(t *testing.T) {
	sec := "AbCdEfGh" + "1234567890" + "SecretValue"
	benignLines := []string{
		"const apiKey = [cfg.auth.key];",
		"const api_key = [selectedIndex];",
		"const accessToken = [options.current];",
		"const secretKey = [env_var_name];",
		"const clientSecret = [state.auth.key];",
		"const authToken = [cfg.auth.key];",
		"const password = [options.current];",
		"const apiKey = items[0];",
		"const apiKey = config[selectedIndex];",
	}
	for _, line := range benignLines {
		if res := RedactSecrets(line); res.Count != 0 || res.Text != line {
			t.Errorf("benign alias array corrupted: %q -> %+v", line, res)
		}
	}
	secretLines := []string{
		"const apiKey = [" + sec + "];",
		"apiKey: [" + sec + "]",
		"const accessToken = [" + sec + "];",
		"const clientSecret = [" + sec + "];",
	}
	for _, line := range secretLines {
		res := RedactSecrets(line)
		if res.Count < 1 || strings.Contains(res.Text, sec) {
			t.Errorf("alias bracketed secret leaked: %q -> %+v", line, res)
		}
		if again := RedactSecrets(res.Text); again.Count != 0 || again.Text != res.Text {
			t.Errorf("RedactSecrets not idempotent: first=%+v second=%+v", res, again)
		}
	}

	home := t.TempDir()
	botDir := filepath.Join(home, ".orca", "bots", "apikey-array-e2e")
	soulBody := strings.Join(benignLines, "\n") + "\nconst apiKey = [" + sec + "];\napiKey: [" + sec + "]\n"
	writeFixtureFile(t, filepath.Join(botDir, "SOUL.md"), soulBody)

	preview, err := DiscoverAndPreview(PreviewOptions{HomeDir: home, Sources: []SourceKind{SourceOrca}})
	if err != nil || len(preview.Candidates) != 1 {
		t.Fatalf("DiscoverAndPreview = %+v, err=%v", preview, err)
	}
	cand := preview.Candidates[0]
	if cand.TotalRedactions < 2 || strings.Contains(cand.CompiledInstructions, sec) {
		t.Fatalf("DiscoverAndPreview leaked apiKey secret (count=%d):\n%s", cand.TotalRedactions, cand.CompiledInstructions)
	}
	for _, line := range benignLines {
		if !strings.Contains(cand.CompiledInstructions, line) {
			t.Errorf("DiscoverAndPreview corrupted benign line %q:\n%s", line, cand.CompiledInstructions)
		}
	}

	applied, err := ApplyImport(ApplyOptions{Preview: preview, CandidateID: cand.ID, Confirm: true})
	if err != nil {
		t.Fatalf("ApplyImport = %v", err)
	}
	if applied.TotalRedactions < 2 || strings.Contains(applied.Instructions, sec) {
		t.Fatalf("ApplyImport leaked apiKey secret (count=%d):\n%s", applied.TotalRedactions, applied.Instructions)
	}
	for _, line := range benignLines {
		if !strings.Contains(applied.Instructions, line) {
			t.Errorf("ApplyImport corrupted benign line %q:\n%s", line, applied.Instructions)
		}
	}
}

func TestHardeningRedaction_CleanPreviewJSONEmitsEmptyRedactionKindsArray(t *testing.T) {
	if res := RedactSecrets("Clean instructions only."); res.Kinds == nil || len(res.Kinds) != 0 {
		t.Fatalf("RedactSecrets clean Kinds = %#v, want non-nil empty slice", res.Kinds)
	}
	home := t.TempDir()
	botDir := filepath.Join(home, ".orca", "bots", "clean-json-bot")
	writeFixtureFile(t, filepath.Join(botDir, "SOUL.md"), "Clean instructions only.\n")
	writeFixtureFile(t, filepath.Join(botDir, "bot.json"), `{"name":"Clean Bot","description":"No secrets here."}`)

	preview, err := DiscoverAndPreview(PreviewOptions{HomeDir: home, Sources: []SourceKind{SourceOrca}})
	if err != nil || len(preview.Candidates) != 1 {
		t.Fatalf("DiscoverAndPreview = %+v, err=%v", preview, err)
	}
	raw, err := json.Marshal(preview)
	if err != nil {
		t.Fatalf("json.Marshal(preview) = %v", err)
	}
	jsonText := string(raw)
	if strings.Contains(jsonText, `"redaction_kinds":null`) {
		t.Fatalf("clean preview JSON emitted null redaction_kinds: %s", jsonText)
	}
	if strings.Count(jsonText, `"redaction_kinds":[]`) != 2 {
		t.Fatalf("expected 2 empty redaction_kinds arrays in clean preview JSON, got: %s", jsonText)
	}
}
