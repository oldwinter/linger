package botimport

import (
	"path/filepath"
	"strings"
	"testing"
)

func build256KiBRepeatedDoc(line string) string {
	const targetBytes = 256 * 1024
	repeats := targetBytes / len(line)
	if repeats*len(line) < targetBytes {
		repeats++
	}
	return strings.Repeat(line, repeats)
}

func BenchmarkRedactSecrets_256KiBYAMLPlaceholders(b *testing.B) {
	cases := []struct {
		name string
		line string
	}{
		{name: "unbracketed_placeholder", line: "token: placeholder\n"},
		{name: "bracketed_placeholder", line: "token: [placeholder]\n"},
		{name: "bracketed_verification", line: "token: [verification]\n"},
		{name: "bracketed_pascal_placeholder", line: "token: [MySecretToken]\n"},
		{name: "mixed_yaml_placeholders", line: "token: [placeholder]\nsecret: [verification]\n  - token: MySecretToken\n"},
	}

	for _, tc := range cases {
		doc := build256KiBRepeatedDoc(tc.line)
		b.Run(tc.name, func(b *testing.B) {
			b.ReportAllocs()
			b.SetBytes(int64(len(doc)))
			b.ResetTimer()
			for range b.N {
				res := RedactSecrets(doc)
				if res.Count != 0 {
					b.Fatalf("expected 0 redactions on placeholder doc, got %d", res.Count)
				}
			}
		})
	}
}

func TestHardeningRedaction_MarkdownLinksPreservedVerbatim(t *testing.T) {
	samples := []struct {
		name  string
		input string
	}{
		{
			name:  "unquoted_token_reference_link",
			input: "See token: [reference][docs]\n\n[docs]: https://example.org/docs",
		},
		{
			name:  "unquoted_token_collapsed_reference_link",
			input: "See token: [reference][]\n\n[reference]: https://example.org/docs",
		},
		{
			name:  "unquoted_token_inline_link",
			input: "See token: [reference](https://example.org/docs)",
		},
		{
			name:  "unquoted_secret_reference_link",
			input: "See secret: [reference][docs]\n\n[docs]: https://example.org/docs",
		},
		{
			name:  "prefixed_github_token_inline_link",
			input: "See GITHUB_TOKEN: [reference](https://example.org/docs)",
		},
		{
			name:  "prefixed_github_token_reference_link",
			input: "See GITHUB_TOKEN: [reference][docs]\n\n[docs]: https://example.org/docs",
		},
		{
			name:  "prefixed_github_token_collapsed_reference_link",
			input: "See GITHUB_TOKEN: [reference][]\n\n[reference]: https://example.org/docs",
		},
		{
			name:  "quoted_token_inline_link",
			input: `See "token": [reference](https://example.org/docs)`,
		},
		{
			name:  "quoted_token_reference_link",
			input: "See \"token\": [reference][docs]\n\n[docs]: https://example.org/docs",
		},
		{
			name:  "quoted_token_collapsed_reference_link",
			input: "See \"token\": [reference][]\n\n[reference]: https://example.org/docs",
		},
		{
			name:  "single_quoted_secret_reference_link",
			input: "See 'secret': [reference][docs]\n\n[docs]: https://example.org/docs",
		},
		{
			name:  "api_key_inline_and_reference_links",
			input: "See api_key: [reference](https://example.org/docs) and api_key: [reference][docs] and api_key: [reference][]",
		},
		{
			name:  "line_start_markdown_links",
			input: "token: [reference](https://example.org/docs)\ntoken: [reference][docs]\nGITHUB_TOKEN: [reference][]\n",
		},
	}

	for _, tc := range samples {
		t.Run("RedactSecrets_"+tc.name, func(t *testing.T) {
			res := RedactSecrets(tc.input)
			if res.Count != 0 || res.Text != tc.input {
				t.Errorf("Markdown link corrupted:\ninput: %q\ngot:   %q (count=%d)", tc.input, res.Text, res.Count)
			}
		})
	}

	// Verify end-to-end preservation across DiscoverAndPreview and ApplyImport.
	home := t.TempDir()
	botDir := filepath.Join(home, ".orca", "bots", "markdown-link-bot")
	soulBody := strings.Join([]string{
		"# Docs",
		"See token: [reference][docs]",
		"See token: [reference][]",
		"See GITHUB_TOKEN: [reference](https://example.org/docs)",
		"See GITHUB_TOKEN: [reference][docs]",
		"See GITHUB_TOKEN: [reference][]",
		`See "token": [reference](https://example.org/docs)`,
		`See "token": [reference][docs]`,
		`See "token": [reference][]`,
		"",
		"[docs]: https://example.org/docs",
		"[reference]: https://example.org/ref",
	}, "\n")
	writeFixtureFile(t, filepath.Join(botDir, "SOUL.md"), soulBody)

	preview, err := DiscoverAndPreview(PreviewOptions{
		HomeDir: home,
		Sources: []SourceKind{SourceOrca},
	})
	if err != nil || len(preview.Candidates) != 1 {
		t.Fatalf("DiscoverAndPreview = %+v, err=%v", preview, err)
	}
	cand := preview.Candidates[0]
	if cand.TotalRedactions != 0 {
		t.Errorf("DiscoverAndPreview TotalRedactions = %d, want 0", cand.TotalRedactions)
	}
	if !strings.Contains(cand.CompiledInstructions, soulBody) {
		t.Errorf("DiscoverAndPreview corrupted Markdown links:\ngot:\n%s", cand.CompiledInstructions)
	}

	applied, err := ApplyImport(ApplyOptions{
		Preview:     preview,
		CandidateID: cand.ID,
		Confirm:     true,
	})
	if err != nil {
		t.Fatalf("ApplyImport = %v", err)
	}
	if applied.TotalRedactions != 0 {
		t.Errorf("ApplyImport TotalRedactions = %d, want 0", applied.TotalRedactions)
	}
	if !strings.Contains(applied.Instructions, soulBody) {
		t.Errorf("ApplyImport corrupted Markdown links:\ngot:\n%s", applied.Instructions)
	}
}

func TestHardeningRedaction_CodeArrayExpressionsPreservedAndRealBracketedSecretsRedacted(t *testing.T) {
	benignSamples := []struct {
		name  string
		input string
	}{
		{
			name:  "fenced_js_camel_case_array",
			input: "~~~js\nconst token = [selectedIndex];\n~~~",
		},
		{
			name:  "js_dotted_property_array",
			input: "const token = [options.current];",
		},
		{
			name:  "js_nested_dotted_property_array",
			input: "const secret = [state.auth.selectedIndex];",
		},
		{
			name:  "snake_case_identifier_array",
			input: "const token = [selected_index];",
		},
		{
			name:  "object_literal_camel_case_array",
			input: "const cfg = { token: [selectedIndex] };",
		},
		{
			name:  "object_literal_dotted_property_array",
			input: "const cfg = { token: [options.current] };",
		},
	}

	for _, tc := range benignSamples {
		t.Run("RedactSecrets_benign_"+tc.name, func(t *testing.T) {
			res := RedactSecrets(tc.input)
			if res.Count != 0 || res.Text != tc.input {
				t.Errorf("benign code array corrupted:\ninput: %q\ngot:   %q (count=%d)", tc.input, res.Text, res.Count)
			}
		})
	}

	secretSamples := []struct {
		name   string
		input  string
		needle string
	}{
		{
			name:   "bracketed_yaml_secret_value",
			input:  "token: [AbCdEfGh1234567890SecretValue]",
			needle: "AbCdEfGh1234567890SecretValue",
		},
		{
			name:   "bracketed_js_assign_real_secret",
			input:  "const token = [AbCdEfGh1234567890SecretValue];",
			needle: "AbCdEfGh1234567890SecretValue",
		},
		{
			name:   "bracketed_quoted_identifier_string",
			input:  `token: ["selectedIndex"]`,
			needle: "selectedIndex",
		},
		{
			name:   "bracketed_flat_lowercase_secret",
			input:  "token: [supersecretvalue]",
			needle: "supersecretvalue",
		},
		{
			name:   "bracketed_high_entropy_mixed_case_letters",
			input:  "token: [aBcDeFgHiJkLmNoPqR]",
			needle: "aBcDeFgHiJkLmNoPqR",
		},
		{
			name:   "bracketed_prefixed_env_secret",
			input:  "GITHUB_TOKEN=[AbCdEfGh1234567890SecretValue]",
			needle: "AbCdEfGh1234567890SecretValue",
		},
	}

	for _, tc := range secretSamples {
		t.Run("RedactSecrets_secret_"+tc.name, func(t *testing.T) {
			res := RedactSecrets(tc.input)
			if res.Count < 1 || strings.Contains(res.Text, tc.needle) {
				t.Errorf("real bracketed secret leaked:\ninput: %q\ngot:   %q (count=%d)", tc.input, res.Text, res.Count)
			}
			again := RedactSecrets(res.Text)
			if again.Count != 0 || again.Text != res.Text {
				t.Errorf("RedactSecrets not idempotent: first=%+v second=%+v", res, again)
			}
		})
	}

	// Verify end-to-end across DiscoverAndPreview and ApplyImport:
	// benign JS arrays are preserved while real bracketed secrets in the same file are redacted.
	home := t.TempDir()
	botDir := filepath.Join(home, ".orca", "bots", "code-array-bot")
	const realSecret = "AbCdEfGh1234567890SecretValue"
	benignBlock := "~~~js\nconst token = [selectedIndex];\nconst next = [options.current];\nconst token = [options.current];\n~~~"
	soulBody := benignBlock + "\n\ntoken: [" + realSecret + "]\n"
	writeFixtureFile(t, filepath.Join(botDir, "SOUL.md"), soulBody)

	preview, err := DiscoverAndPreview(PreviewOptions{
		HomeDir: home,
		Sources: []SourceKind{SourceOrca},
	})
	if err != nil || len(preview.Candidates) != 1 {
		t.Fatalf("DiscoverAndPreview = %+v, err=%v", preview, err)
	}
	cand := preview.Candidates[0]
	if cand.TotalRedactions < 1 {
		t.Errorf("DiscoverAndPreview TotalRedactions = %d, want >= 1", cand.TotalRedactions)
	}
	if !strings.Contains(cand.CompiledInstructions, benignBlock) {
		t.Errorf("DiscoverAndPreview corrupted benign code arrays:\ngot:\n%s", cand.CompiledInstructions)
	}
	if strings.Contains(cand.CompiledInstructions, realSecret) {
		t.Errorf("DiscoverAndPreview leaked real bracketed secret:\ngot:\n%s", cand.CompiledInstructions)
	}

	applied, err := ApplyImport(ApplyOptions{
		Preview:     preview,
		CandidateID: cand.ID,
		Confirm:     true,
	})
	if err != nil {
		t.Fatalf("ApplyImport = %v", err)
	}
	if !strings.Contains(applied.Instructions, benignBlock) {
		t.Errorf("ApplyImport corrupted benign code arrays:\ngot:\n%s", applied.Instructions)
	}
	if strings.Contains(applied.Instructions, realSecret) {
		t.Errorf("ApplyImport leaked real bracketed secret:\ngot:\n%s", applied.Instructions)
	}
}

func TestHardeningLingerX_SecretRedactionBypassGapsAndNoProseFalsePositives(t *testing.T) {
	pgpBegin := "-----BEGIN " + "PGP PRIVATE KEY BLOCK-----"
	rsaBegin := "-----BEGIN " + "RSA PRIVATE KEY-----"
	hfTok := "hf" + "_AbCdEfGhIjKlMnOpQrStUvWxYz123456"
	groqTok := "gsk" + "_AbCdEfGhIjKlMnOpQrStUvWxYz123456"
	pplxTok := "pplx" + "-AbCdEfGhIjKlMnOpQrStUvWxYz123456"
	npmTok := "npm" + "_AbCdEfGhIjKlMnOpQrStUvWxYz123456"
	pypiTok := "pypi" + "-AgEIcHlwaS5vcmcCJD1234567890abcdef"
	sgTok := "SG" + ".AbCdEfGhIjKlMnOpQrSt.UvWxYz1234567890AbCdEfGh"
	linearTok := "lin_api" + "_AbCdEfGhIjKlMnOpQrStUvWxYz123456"
	slackHook := "https://hooks.slack.com/services/T12345678/B12345678/" + "AbCdEfGhIjKlMnOpQrStUvWx"
	discordHook := "https://discord.com/api/webhooks/123456789012345678/" + "AbCdEfGhIjKlMnOpQrStUvWxYz1234567890"
	ageKey := "AGE-SECRET-KEY-" + "1QPZRY9X8GF2TVDW0S3JN54KHCE6MUA7LQPZRY9X8GF2TVDW0S3JN54KHCE"

	leakCases := []struct {
		name   string
		input  string
		needle string
	}{
		{
			name:   "unclosed_pgp_with_header_and_blank_line",
			input:  pgpBegin + "\nVersion: GnuPG v2\n\nmQENBFsecretPgpBody1234567890abcdef",
			needle: "mQENBFsecretPgpBody1234567890abcdef",
		},
		{
			name:   "unclosed_encrypted_rsa_pem_with_comma_and_blank_line",
			input:  rsaBegin + "\nProc-Type: 4,ENCRYPTED\nDEK-Info: AES-128-CBC,0123456789ABCDEF\n\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw",
			needle: "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw",
		},
		{
			name:   "json_escaped_newline_unclosed_pem",
			input:  `{"key":"` + rsaBegin + `\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj"}`,
			needle: "MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj",
		},
		{
			name:   "redis_empty_username_url",
			input:  "Connect to redis://:super_secret_redis_pass_99@cache.internal:6379/0",
			needle: "super_secret_redis_pass_99",
		},
		{
			name:   "rediss_empty_username_url",
			input:  "Connect to rediss://:super_secret_rediss_pass_88@cache.internal:6380/0",
			needle: "super_secret_rediss_pass_88",
		},
		{
			name:   "wss_url_credentials",
			input:  "Stream wss://botuser:super_secret_ws_pass_77@stream.internal/feed",
			needle: "super_secret_ws_pass_77",
		},
		{
			name:   "smtps_url_credentials",
			input:  "Relay smtps://mailer:super_secret_smtp_pass_66@mail.internal:465",
			needle: "super_secret_smtp_pass_66",
		},
		{
			name:   "sftp_url_credentials",
			input:  "Upload sftp://deploy:super_secret_sftp_pass_55@files.internal/drop",
			needle: "super_secret_sftp_pass_55",
		},
		{
			name:   "markdown_backtick_api_key",
			input:  "Set api_key=`my_markdown_backtick_secret_9999` in local config.",
			needle: "my_markdown_backtick_secret_9999",
		},
		{
			name:   "markdown_backtick_prefixed_env",
			input:  "OPENAI_API_KEY=`my_backtick_proxy_secret_8888`",
			needle: "my_backtick_proxy_secret_8888",
		},
		{
			name:   "prefixed_github_token_env",
			input:  "GITHUB_TOKEN=custom_enterprise_token_9999",
			needle: "custom_enterprise_token_9999",
		},
		{
			name:   "prefixed_jwt_secret_env",
			input:  "JWT_SECRET=my_hmac_signing_secret_9999",
			needle: "my_hmac_signing_secret_9999",
		},
		{
			name:   "encryption_key_env",
			input:  "ENCRYPTION_KEY=" + "my_aes256_" + "secret_val_9999",
			needle: "my_aes256_" + "secret_val_9999",
		},
		{
			name:   "signing_key_env",
			input:  "SIGNING_KEY=" + "my_ed25519_" + "signing_val_9999",
			needle: "my_ed25519_" + "signing_val_9999",
		},
		{
			name:   "master_key_env",
			input:  "MASTER_KEY=my_master_vault_val_9999",
			needle: "my_master_vault_val_9999",
		},
		{
			name:   "json_quoted_token",
			input:  `{"token": "my_opaque_service_token_9999"}`,
			needle: "my_opaque_service_token_9999",
		},
		{
			name:   "json_quoted_secret",
			input:  `{"secret": "my_opaque_service_secret_9999"}`,
			needle: "my_opaque_service_secret_9999",
		},
		{
			name:   "json_passphrase",
			input:  `{"passphrase": "my_ssh_key_passphrase_9999"}`,
			needle: "my_ssh_key_passphrase_9999",
		},
		{
			name:   "authorization_token_header",
			input:  "Authorization: Token my_drf_secret_token_123456",
			needle: "my_drf_secret_token_123456",
		},
		{
			name:   "authorization_apikey_header",
			input:  "Authorization: ApiKey my_header_apikey_123456",
			needle: "my_header_apikey_123456",
		},
		{
			name:   "huggingface_token",
			input:  "Model download uses " + hfTok,
			needle: hfTok,
		},
		{
			name:   "groq_api_key",
			input:  "Fast inference uses " + groqTok,
			needle: groqTok,
		},
		{
			name:   "perplexity_api_key",
			input:  "Search uses " + pplxTok,
			needle: pplxTok,
		},
		{
			name:   "npm_token",
			input:  "Publish with " + npmTok,
			needle: npmTok,
		},
		{
			name:   "pypi_token",
			input:  "Upload wheel with " + pypiTok,
			needle: pypiTok,
		},
		{
			name:   "sendgrid_api_key",
			input:  "Send mail with " + sgTok,
			needle: sgTok,
		},
		{
			name:   "linear_api_key",
			input:  "Sync issues with " + linearTok,
			needle: linearTok,
		},
		{
			name:   "slack_webhook_url",
			input:  "Notify " + slackHook,
			needle: "AbCdEfGhIjKlMnOpQrStUvWx",
		},
		{
			name:   "discord_webhook_url",
			input:  "Notify " + discordHook,
			needle: "AbCdEfGhIjKlMnOpQrStUvWxYz1234567890",
		},
		{
			name:   "age_secret_key",
			input:  "Decrypt with " + ageKey,
			needle: ageKey,
		},
	}

	for _, tc := range leakCases {
		t.Run(tc.name, func(t *testing.T) {
			res := RedactSecrets(tc.input)
			if res.Count < 1 {
				t.Errorf("RedactSecrets(%q) Count = %d, want >= 1", tc.input, res.Count)
			}
			if strings.Contains(res.Text, tc.needle) {
				t.Errorf("raw secret %q leaked in output %q", tc.needle, res.Text)
			}
			again := RedactSecrets(res.Text)
			if again.Count != 0 || again.Text != res.Text {
				t.Errorf("RedactSecrets not idempotent: first=%+v second=%+v", res, again)
			}
		})
	}

	benignProse := []string{
		"Keep it secret: confidentiality matters for every user.",
		"Here is a token: explanation of how tokenization works.",
		"max_tokens: 163840000",
		"Docs live at https://example.com:8080/docs?contact=help@example.com",
		"Status pass: verification_succeeded",
	}
	for _, prose := range benignProse {
		res := RedactSecrets(prose)
		if res.Count != 0 || res.Text != prose {
			t.Errorf("benign prose %q was falsely redacted: %+v", prose, res)
		}
	}

	// Secret embedded inside an allowed skill filename must not leak into CompiledInstructions.
	home := t.TempDir()
	botDir := filepath.Join(home, ".orca", "bots", "filename-probe")
	fakeGH := "ghp" + "_1234567890abcdefghij1234567890"
	writeFixtureFile(t, filepath.Join(botDir, "SOUL.md"), "Helper instructions.\n")
	writeFixtureFile(t, filepath.Join(botDir, "skills", fakeGH+".md"), "Benign skill body.\n")

	preview, err := DiscoverAndPreview(PreviewOptions{HomeDir: home, Sources: []SourceKind{SourceOrca}})
	if err != nil || len(preview.Candidates) != 1 {
		t.Fatalf("DiscoverAndPreview = %+v, err=%v", preview, err)
	}
	cand := preview.Candidates[0]
	if strings.Contains(cand.CompiledInstructions, fakeGH) {
		t.Errorf("secret embedded in skill filename leaked into CompiledInstructions:\n%s", cand.CompiledInstructions)
	}
}

func TestHardeningLingerX_YAMLSecretsAndZeroProseOrCodeFalsePositives(t *testing.T) {
	yamlSecrets := []struct {
		name   string
		input  string
		needle string
	}{
		{name: "yaml_top_level_token", input: "token: my_yaml_secret_token_1234", needle: "my_yaml_secret_token_1234"},
		{name: "yaml_top_level_secret", input: "secret: my_yaml_secret_value_5678", needle: "my_yaml_secret_value_5678"},
		{name: "yaml_indented_double_quoted_token", input: "  token: \"my_quoted_yaml_token_1234\"", needle: "my_quoted_yaml_token_1234"},
		{name: "yaml_indented_single_quoted_secret", input: "  secret: 'my_single_quoted_secret_99'", needle: "my_single_quoted_secret_99"},
		{name: "yaml_list_item_token", input: "  - token: s3cr3t-yaml-item-99", needle: "s3cr3t-yaml-item-99"},
		{name: "yaml_list_item_backtick_secret", input: "  - secret: `backtick_yaml_secret_42`", needle: "backtick_yaml_secret_42"},
		{name: "yaml_mixed_case_alnum_token", input: "  token: " + "aB3dE6fG" + "9hI2jK5l", needle: "aB3dE6fG" + "9hI2jK5l"},
		{name: "yaml_multiline_block", input: "auth:\n  token: yaml_block_tok_9988\n  secret: yaml_block_sec_7766\n", needle: "yaml_block_tok_9988"},
	}

	for _, tc := range yamlSecrets {
		t.Run(tc.name, func(t *testing.T) {
			res := RedactSecrets(tc.input)
			if res.Count < 1 {
				t.Errorf("RedactSecrets(%q) Count = %d, want >= 1", tc.input, res.Count)
			}
			if strings.Contains(res.Text, tc.needle) {
				t.Errorf("YAML secret %q leaked in %q", tc.needle, res.Text)
			}
			again := RedactSecrets(res.Text)
			if again.Count != 0 || again.Text != res.Text {
				t.Errorf("RedactSecrets not idempotent: first=%+v second=%+v", res, again)
			}
		})
	}

	benignTexts := []string{
		"Authorization: Token verification is required.",
		"Authorization: Token authentication failed.",
		"Authorization: ApiKey validation succeeded.",
		"token: verification is required",
		"token: placeholder",
		"secret: documentation",
		"const token = getAuthToken()",
		"const secret = process.env.APP_SECRET",
		"let token = loadConfig(ctx)",
		"token: string",
		"secret: required",
		"Keep it secret: confidentiality matters for every user.",
		"Here is a token: explanation of how tokenization works.",
	}
	for _, benign := range benignTexts {
		res := RedactSecrets(benign)
		if res.Count != 0 || res.Text != benign {
			t.Errorf("false positive on benign prose/code %q -> %+v", benign, res)
		}
	}
}

func TestHardeningLingerX_R3SecretRegressionAndPlaceholderGuards(t *testing.T) {
	mustRedact := []struct {
		name   string
		input  string
		needle string
	}{
		{name: "prefixed_pure_alpha_secret_token", input: "MY_SECRET_TOKEN=abcdefghijklmnop", needle: "abcdefghijklmnop"},
		{name: "github_token_pure_alpha", input: "GITHUB_TOKEN=supersecretvalueonlyletters", needle: "supersecretvalueonlyletters"},
		{name: "jwt_secret_pure_alpha", input: "JWT_SECRET=alllowercasejwtsecretvalue", needle: "alllowercasejwtsecretvalue"},
		{name: "encryption_key_pure_alpha", input: "ENCRYPTION_KEY=alllowercaseencryptionkey", needle: "alllowercaseencryptionkey"},
		{name: "quoted_passphrase_with_spaces", input: `passphrase="correct horse battery staple"`, needle: "correct horse battery staple"},
		{name: "yaml_pure_alpha_token", input: "token: supersecretvalue", needle: "supersecretvalue"},
		{name: "yaml_quoted_passphrase", input: `secret: "correct horse battery staple"`, needle: "correct horse battery staple"},
		{name: "json_quoted_pure_alpha_token", input: `{"token": "supersecrettoken"}`, needle: "supersecrettoken"},
		{name: "auth_header_long_alpha_token", input: "Authorization: Token abcdefghijklmnopqrstuvwx", needle: "abcdefghijklmnopqrstuvwx"},
	}

	for _, tc := range mustRedact {
		t.Run(tc.name, func(t *testing.T) {
			res := RedactSecrets(tc.input)
			if res.Count < 1 {
				t.Errorf("RedactSecrets(%q) Count = %d, want >= 1", tc.input, res.Count)
			}
			if strings.Contains(res.Text, tc.needle) {
				t.Errorf("secret %q leaked in %q", tc.needle, res.Text)
			}
			again := RedactSecrets(res.Text)
			if again.Count != 0 || again.Text != res.Text {
				t.Errorf("RedactSecrets not idempotent: first=%+v second=%+v", res, again)
			}
		})
	}

	mustNotRedact := []string{
		"GITHUB_TOKEN=YourApiKeyHere",
		"JWT_SECRET=MySecretToken",
		"ENCRYPTION_KEY=ExampleApiKey",
		"token: ExampleSecretToken",
		"secret: MySecretKey",
		"token: MyExampleSecret",
		"Authorization: Token YourApiKeyHere",
		"Authorization: Token ExampleApiKey",
		"Authorization: Token verification is required.",
	}
	for _, sample := range mustNotRedact {
		res := RedactSecrets(sample)
		if res.Count != 0 || res.Text != sample {
			t.Errorf("placeholder/prose %q was falsely redacted: %+v", sample, res)
		}
	}
}

func TestHardeningLingerX_R3YAMLCRLFLineEndings(t *testing.T) {
	cases := []struct {
		name    string
		input   string
		needles []string
	}{
		{
			name:    "crlf_unquoted_token",
			input:   "token: " + "my_crlf_" + "secret_1234\r\n",
			needles: []string{"my_crlf_" + "secret_1234"},
		},
		{
			name:    "crlf_quoted_secret",
			input:   "  secret: \"quoted_crlf_secret_5678\"\r\n",
			needles: []string{"quoted_crlf_secret_5678"},
		},
		{
			name:    "crlf_multiline_yaml",
			input:   "auth:\r\n  token: crlf_tok_1111\r\n  secret: 'crlf_sec_2222'\r\n",
			needles: []string{"crlf_tok_1111", "crlf_sec_2222"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			res := RedactSecrets(tc.input)
			if res.Count < len(tc.needles) {
				t.Errorf("RedactSecrets(%q) Count = %d, want >= %d", tc.input, res.Count, len(tc.needles))
			}
			for _, needle := range tc.needles {
				if strings.Contains(res.Text, needle) {
					t.Errorf("CRLF YAML secret %q leaked in %q", needle, res.Text)
				}
			}
			again := RedactSecrets(res.Text)
			if again.Count != 0 || again.Text != res.Text {
				t.Errorf("RedactSecrets not idempotent on CRLF YAML: first=%+v second=%+v", res, again)
			}
		})
	}
}

func TestHardeningLingerX_Issue2611SecretRedactionGaps(t *testing.T) {
	ghpCore := "ghp" + "_1234567890abcdefghij1234567890abcdef"
	ghoCore := "gho" + "_1234567890abcdefghij1234567890abcdef"
	ghuCore := "ghu" + "_1234567890abcdefghij1234567890abcdef"
	ghsCore := "ghs" + "_1234567890abcdefghij1234567890abcdef"
	ghrCore := "ghr" + "_1234567890abcdefghij1234567890abcdef"
	oaiCore := "sk" + "-proj-AbCdEfGhIjKlMnOpQrStUvWx1234"
	hfCore := "hf" + "_AbCdEfGhIjKlMnOpQrStUvWxYz123456"
	groqCore := "gsk" + "_AbCdEfGhIjKlMnOpQrStUvWxYz123456"
	npmCore := "npm" + "_AbCdEfGhIjKlMnOpQrStUvWxYz123456"
	linCore := "lin_api" + "_AbCdEfGhIjKlMnOpQrStUvWxYz123456"
	awsCore := "AK" + "IAIOSFODNN7EXAMPLE"
	whsecB64 := "wh" + "sec_AbCdEfGhIjKlMnOpQrStUvWx+12345/=="
	whsecMidB64 := "wh" + "sec_Ab+Cd/EfGhIjKlMnOp=="
	whsecURLSafe := "wh" + "sec_AbCdEfGhIjKlMn-OpQrStUv_WxYz=="

	mustRedact := []struct {
		name    string
		input   string
		needles []string
	}{
		{
			name:    "bracketed_yaml_token",
			input:   "token: [AbCdEfGh1234567890SecretValue]",
			needles: []string{"AbCdEfGh1234567890SecretValue"},
		},
		{
			name:    "bracketed_yaml_secret",
			input:   "secret: [AbCdEfGh1234567890SecretValue]",
			needles: []string{"AbCdEfGh1234567890SecretValue"},
		},
		{
			name:    "bracketed_yaml_quoted_token",
			input:   "  token: [\"AbCdEfGh1234567890SecretValue\"]",
			needles: []string{"AbCdEfGh1234567890SecretValue"},
		},
		{
			name:    "bracketed_yaml_flow_list_multiple",
			input:   "token: [" + "firstSecret" + "12345, " + "secondSecret" + "67890]",
			needles: []string{"firstSecret" + "12345", "secondSecret" + "67890"},
		},
		{
			name:    "bracketed_inline_token_in_prose",
			input:   "Use token: [AbCdEfGh1234567890SecretValue] for auth.",
			needles: []string{"AbCdEfGh1234567890SecretValue"},
		},
		{
			name:    "bracketed_prefixed_env_token",
			input:   "GITHUB_TOKEN=[AbCdEfGh1234567890SecretValue]",
			needles: []string{"AbCdEfGh1234567890SecretValue"},
		},
		{
			name:    "bracketed_api_key_quoted_list",
			input:   "api_key: [\"AbCdEfGh1234567890SecretValue\"]",
			needles: []string{"AbCdEfGh1234567890SecretValue"},
		},
		{
			name:    "ghp_trailing_underscore",
			input:   ghpCore + "_extra",
			needles: []string{ghpCore, "1234567890abcdefghij1234567890abcdef"},
		},
		{
			name:    "gho_trailing_underscore",
			input:   ghoCore + "_suffix",
			needles: []string{ghoCore},
		},
		{
			name:    "ghu_trailing_underscore",
			input:   ghuCore + "_v2",
			needles: []string{ghuCore},
		},
		{
			name:    "ghs_trailing_underscore",
			input:   ghsCore + "_ci",
			needles: []string{ghsCore},
		},
		{
			name:    "ghr_trailing_underscore",
			input:   ghrCore + "_rot",
			needles: []string{ghrCore},
		},
		{
			name:    "ghp_leading_underscore",
			input:   "prefix_" + ghpCore,
			needles: []string{ghpCore},
		},
		{
			name:    "openai_leading_and_trailing_underscore",
			input:   "prefix_" + oaiCore + "_extra",
			needles: []string{oaiCore},
		},
		{
			name:    "huggingface_trailing_underscore",
			input:   hfCore + "_extra",
			needles: []string{hfCore},
		},
		{
			name:    "groq_trailing_underscore",
			input:   groqCore + "_extra",
			needles: []string{groqCore},
		},
		{
			name:    "npm_trailing_underscore",
			input:   npmCore + "_extra",
			needles: []string{npmCore},
		},
		{
			name:    "linear_trailing_underscore",
			input:   linCore + "_extra",
			needles: []string{linCore},
		},
		{
			name:    "aws_key_trailing_underscore",
			input:   awsCore + "_prod",
			needles: []string{awsCore},
		},
		{
			name:    "whsec_base64_tail_with_plus_slash_equals",
			input:   "webhook=" + whsecB64,
			needles: []string{whsecB64, "+12345/==", "12345/=="},
		},
		{
			name:    "whsec_base64_early_plus_slash",
			input:   "secret " + whsecMidB64,
			needles: []string{whsecMidB64, "Ab+Cd/EfGhIjKlMnOp=="},
		},
		{
			name:    "whsec_base64url_dash_underscore_padding",
			input:   "webhook=" + whsecURLSafe,
			needles: []string{whsecURLSafe, "-OpQrStUv_WxYz=="},
		},
		{
			name:    "whsec_leading_underscore",
			input:   "prefix_" + whsecB64,
			needles: []string{whsecB64, "+12345/=="},
		},
	}

	for _, tc := range mustRedact {
		t.Run(tc.name, func(t *testing.T) {
			res := RedactSecrets(tc.input)
			if res.Count < 1 {
				t.Errorf("RedactSecrets(%q) Count = %d, want >= 1 (out=%q)", tc.input, res.Count, res.Text)
			}
			for _, needle := range tc.needles {
				if strings.Contains(res.Text, needle) {
					t.Errorf("secret fragment %q leaked in output %q", needle, res.Text)
				}
			}
			again := RedactSecrets(res.Text)
			if again.Count != 0 || again.Text != res.Text {
				t.Errorf("RedactSecrets not idempotent: first=%+v second=%+v", res, again)
			}
		})
	}

	mustNotRedact := []string{
		"token: [placeholder]",
		"token: [MySecretToken]",
		"token: [verification]",
		"token: []",
		"See token: [documentation](https://example.com)",
		"const token = items[0]",
		"const token = config[selectedIndex]",
		"ASIAPACIFICREGIONOFFICE",
	}
	for _, benign := range mustNotRedact {
		res := RedactSecrets(benign)
		if res.Count != 0 || res.Text != benign {
			t.Errorf("benign input %q was falsely redacted: %+v", benign, res)
		}
	}
}
