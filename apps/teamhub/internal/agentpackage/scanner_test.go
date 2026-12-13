package agentpackage

import (
	"bytes"
	"compress/zlib"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"strings"
	"testing"
)

// All synthetic credentials below are assembled at runtime via string
// concatenation so repository files never contain literal secret prefixes.

func TestScanContentDetectsAllSecretClassesWithoutEchoingSecrets(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name     string
		content  string
		secret   string
		wantRule string
	}{
		{
			name:     "openai key",
			secret:   "sk" + "-proj-" + strings.Repeat("aB3d9Z", 5),
			content:  "Use key " + "sk" + "-proj-" + strings.Repeat("aB3d9Z", 5) + " for requests.",
			wantRule: "openai_api_key",
		},
		{
			name:     "anthropic key",
			secret:   "sk" + "-ant-" + strings.Repeat("kL8m2Q", 4),
			content:  "token: " + "sk" + "-ant-" + strings.Repeat("kL8m2Q", 4),
			wantRule: "anthropic_api_key",
		},
		{
			name:     "github token",
			secret:   "gh" + "p_" + strings.Repeat("9aBcDe", 6),
			content:  "repo auth " + "gh" + "p_" + strings.Repeat("9aBcDe", 6),
			wantRule: "github_token",
		},
		{
			name:     "slack bot token",
			secret:   "xox" + "b-" + "1234567890-abcdef123456",
			content:  "slack " + "xox" + "b-" + "1234567890-abcdef123456",
			wantRule: "slack_token",
		},
		{
			name:     "aws access key",
			secret:   "AK" + "IA" + "0123456789ABCDEF",
			content:  "aws=" + "AK" + "IA" + "0123456789ABCDEF",
			wantRule: "aws_access_key",
		},
		{
			name:     "pem private key header",
			secret:   "-----BEGIN " + "RSA PRIVATE KEY-----",
			content:  "-----BEGIN " + "RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA",
			wantRule: "pem_private_key",
		},
		{
			name:     "linger run token",
			secret:   "th_" + "run_" + strings.Repeat("aB3d", 6) + "." + strings.Repeat("9Z8y", 6),
			content:  "token=" + "th_" + "run_" + strings.Repeat("aB3d", 6) + "." + strings.Repeat("9Z8y", 6),
			wantRule: "linger_credential",
		},
		{
			name:     "jwt token",
			secret:   "eyJ" + "hbGciOiJIUzI1NiJ9." + "eyJ" + "zdWIiOiIxMjM0NTY3ODkwIn0." + "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV",
			content:  "cookie=" + "eyJ" + "hbGciOiJIUzI1NiJ9." + "eyJ" + "zdWIiOiIxMjM0NTY3ODkwIn0." + "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV",
			wantRule: "jwt_token",
		},
		{
			name:     "bearer header",
			secret:   "Bearer " + "z9YxWvUtSrQpOnMlKjIhGfEd",
			content:  "Authorization: " + "Bearer " + "z9YxWvUtSrQpOnMlKjIhGfEd",
			wantRule: "bearer_token",
		},
		{
			name:     "credential-bearing url",
			secret:   "https://admin:" + "s3cr3tP4ssword99@mcp.example.com/sse",
			content:  "endpoint https://admin:" + "s3cr3tP4ssword99@mcp.example.com/sse",
			wantRule: "url_credentials",
		},
		{
			name:     "url secret query parameter",
			secret:   "9a8b7c6d5e4f3a2b1c",
			content:  "https://mcp.example.com/sse?api_key=" + "9a8b7c6d5e4f3a2b1c",
			wantRule: "url_secret_query_param",
		},
		{
			name:     "env style secret assignment",
			secret:   "prod_s3cr3t_981273645",
			content:  "LINEAR_API_KEY=" + "prod_s3cr3t_981273645",
			wantRule: "env_secret_assignment",
		},
		{
			name:     "high entropy unlabeled secret",
			secret:   "qW8eR4tY2uI6oP0aS5dF9gH3jK7lZ1xC4vB",
			content:  "opaque_value=" + "qW8eR4tY2uI6oP0aS5dF9gH3jK7lZ1xC4vB",
			wantRule: "high_entropy_secret",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			findings := ScanContent("SOUL.md", tc.content)
			if len(findings) == 0 {
				t.Fatalf("expected secret finding for %s, got none", tc.name)
			}
			matchedRule := false
			for _, f := range findings {
				if f.Rule == tc.wantRule {
					matchedRule = true
				}
				if strings.Contains(f.MaskedLocation, tc.secret) {
					t.Fatalf("finding masked_location leaked raw secret: %q", f.MaskedLocation)
				}
				if f.Line < 1 || f.Column < 1 || f.File != "SOUL.md" {
					t.Fatalf("invalid finding coordinates: %+v", f)
				}
			}
			if !matchedRule {
				t.Fatalf("expected rule %q, got %+v", tc.wantRule, findings)
			}
		})
	}
}

func TestScanContentAllowsCleanInstructionsAndPlaceholders(t *testing.T) {
	t.Parallel()

	clean := strings.Join([]string{
		"# PR Review Partner",
		"",
		"Review pull requests for correctness, race conditions, and security regressions.",
		"Reference docs at https://docs.example.com/guides/pull-request-reviews/checklist.",
		"Never hardcode API_KEY=${MY_API_KEY} or API_KEY=<REDACTED> in repository code.",
		"UUID example: 550e8400-e29b-41d4-a716-446655440000.",
		"Bearer <YOUR_TOKEN> should always stay in the runtime credential proxy.",
	}, "\n")

	findings := ScanContent("SOUL.md", clean)
	if len(findings) != 0 {
		t.Fatalf("expected zero findings on clean SOUL.md, got %+v", findings)
	}
}

func TestScanContentAdversarialEvasionVectors(t *testing.T) {
	t.Parallel()

	openAIKey := "sk" + "-proj-" + strings.Repeat("aB3d9Z", 5)
	anthropicKey := "sk" + "-ant-" + strings.Repeat("kL8m2Q", 4)
	githubTok := "gh" + "p_" + strings.Repeat("9aBcDe", 6)
	awsKey := "AK" + "IA" + "0123456789ABCDEF"
	pemHeader := "-----BEGIN " + "RSA PRIVATE KEY-----"
	credURL := "wss://svc:" + "p4ssW0rd98765@relay.example.com/ws"
	querySecret := "real_secret_token_987654321"
	fragSecret := "frag_oauth_tok_847261950"
	trueBypassBearer := "aB9cD2eF4gH6true8jK0lM2nO"
	falseBypassEnv := "prod_98a7b6c5false4d3e2f1"
	exampleHighEnt := "aB9cD2eF4gH6example8jK0lM2nO7pQ5"

	cases := []struct {
		name      string
		file      string
		content   string
		rawSecret string
		wantRule  string
	}{
		{
			name:      "go json escaped ampersand second query secret",
			file:      MCPServersFilename,
			content:   `[{"name":"m","transport":"sse","url":"https://mcp.example.com/sse?org=acme\u0026api_key=` + querySecret + `"}]`,
			rawSecret: querySecret,
			wantRule:  "url_secret_query_param",
		},
		{
			name:      "json unicode escaped openai key",
			file:      "skills/demo/config.json",
			content:   `{"note":"` + `sk\u002dproj\u002d` + strings.Repeat("aB3d9Z", 5) + `"}`,
			rawSecret: openAIKey,
			wantRule:  "openai_api_key",
		},
		{
			name:      "json unicode escaped github token",
			file:      "skills/demo/config.json",
			content:   `{"auth":"` + `ghp\u005f` + strings.Repeat("9aBcDe", 6) + `"}`,
			rawSecret: githubTok,
			wantRule:  "github_token",
		},
		{
			name:      "json backslash escaped credential url",
			file:      MCPServersFilename,
			content:   `{"url":"https:\/\/admin:s3cr3tP4ssword99@mcp.example.com\/sse"}`,
			rawSecret: "s3cr3tP4ssword99",
			wantRule:  "url_credentials",
		},
		{
			name:      "base64 std encoded pem private key header",
			file:      SoulFilename,
			content:   "blob: " + base64.StdEncoding.EncodeToString([]byte(pemHeader)),
			rawSecret: pemHeader,
			wantRule:  "encoded_secret",
		},
		{
			name:      "base64 raw url encoded aws key",
			file:      SoulFilename,
			content:   "blob: " + base64.RawURLEncoding.EncodeToString([]byte("aws="+awsKey)),
			rawSecret: awsKey,
			wantRule:  "encoded_secret",
		},
		{
			name:      "base64 encoded anthropic key",
			file:      MemoryFilename,
			content:   "cached " + base64.StdEncoding.EncodeToString([]byte(anthropicKey)),
			rawSecret: anthropicKey,
			wantRule:  "encoded_secret",
		},
		{
			name:      "url percent encoded anthropic key",
			file:      SoulFilename,
			content:   "encoded=" + strings.ReplaceAll(anthropicKey, "-", "%2D"),
			rawSecret: anthropicKey,
			wantRule:  "encoded_secret",
		},
		{
			name:      "url fragment access_token",
			file:      SoulFilename,
			content:   "callback https://app.example.com/cb#access_token=" + fragSecret + "&token_type=bearer",
			rawSecret: fragSecret,
			wantRule:  "url_secret_query_param",
		},
		{
			name:      "wss url credentials",
			file:      SoulFilename,
			content:   "connect " + credURL,
			rawSecret: "p4ssW0rd98765",
			wantRule:  "url_credentials",
		},
		{
			name:      "lowercase pem private key header",
			file:      SoulFilename,
			content:   "-----begin " + "ec private key-----\nMHcCAQEEI",
			rawSecret: "ec private key",
			wantRule:  "pem_private_key",
		},
		{
			name:      "putty private key header",
			file:      SoulFilename,
			content:   "PuTTY-User-Key-File-3: ssh-ed25519",
			rawSecret: "PuTTY-User-Key-File-3",
			wantRule:  "pem_private_key",
		},
		{
			name:      "bearer token containing true substring not bypassed",
			file:      SoulFilename,
			content:   "Authorization: Bearer " + trueBypassBearer,
			rawSecret: trueBypassBearer,
			wantRule:  "bearer_token",
		},
		{
			name:      "env secret containing false substring not bypassed",
			file:      SoulFilename,
			content:   "CLOUDFLARE_API_TOKEN=" + falseBypassEnv,
			rawSecret: falseBypassEnv,
			wantRule:  "env_secret_assignment",
		},
		{
			name:      "high entropy secret containing example substring not bypassed",
			file:      SoulFilename,
			content:   "API_SECRET=" + exampleHighEnt,
			rawSecret: exampleHighEnt,
			wantRule:  "env_secret_assignment",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			findings := ScanContent(tc.file, tc.content)
			if len(findings) == 0 {
				t.Fatalf("expected secret finding for %s, got none", tc.name)
			}
			matchedRule := false
			for _, f := range findings {
				if f.Rule == tc.wantRule {
					matchedRule = true
				}
				if strings.Contains(f.MaskedLocation, tc.rawSecret) {
					t.Fatalf("finding masked_location leaked raw secret: %q", f.MaskedLocation)
				}
				if f.Line < 1 || f.Column < 1 {
					t.Fatalf("invalid finding coordinates: %+v", f)
				}
			}
			if !matchedRule {
				t.Fatalf("expected rule %q, got %+v", tc.wantRule, findings)
			}
		})
	}
}

func TestScanContentAllowsExactPlaceholdersAndBenignBase64(t *testing.T) {
	t.Parallel()

	benignB64 := base64.StdEncoding.EncodeToString([]byte("Hello team notes."))
	clean := strings.Join([]string{
		"API_KEY=none",
		"API_TOKEN=null",
		"API_SECRET=unset",
		"PASSWORD=false",
		"OAUTH_SECRET=your_oauth_secret_here",
		"Encoded note: " + benignB64,
	}, "\n")

	findings := ScanContent("SOUL.md", clean)
	if len(findings) != 0 {
		t.Fatalf("expected zero findings on exact placeholders and benign base64, got %+v", findings)
	}
}

func TestScanContentWave15BHardeningEvasions(t *testing.T) {
	t.Parallel()

	dollarPass := "$uperS3cr3t" + "Passw0rd99"
	anthropicKey := "sk" + "-ant-" + strings.Repeat("qW4r7T", 4)
	githubTok := "gh" + "p_" + strings.Repeat("5nBm9V", 6)
	googleAccess := "ya" + "29." + strings.Repeat("aB3d9Z", 6)
	googleRefresh := "1" + "//" + strings.Repeat("0gH7kL", 6)
	googleClientSec := "GOC" + "SPX-" + strings.Repeat("mN4pQ8", 5)
	slackUpper := "HTTPS://HOOKS.SLACK.COM/services/" + "T00000001/B00000002/" + strings.Repeat("z9Y8", 6)
	discordUpper := "HTTPS://DISCORD.COM/api/webhooks/123456789012345678/" + strings.Repeat("a1B2c3D4", 4)
	escapedAnthropic := "sk\\u002dant\\u002d" + strings.Repeat("zX3c7V", 4)
	escapedHexAWS := "AK\\x49A0123456789ABCDEF"
	doublePct := "sk%252Dant%252D" + strings.Repeat("pL9m2K", 4)
	fragURL := "https://app.example.com/callback#access_token=" + "oauth_frag_sec_987654321"
	b64FragURL := base64.StdEncoding.EncodeToString([]byte(fragURL))
	bigWrappedPayload := strings.Repeat("note: benign filler line for large base64 block\n", 180) + "token=" + anthropicKey + "\n"
	bigB64 := base64.StdEncoding.EncodeToString([]byte(bigWrappedPayload))
	var wrappedLines []string
	for i := 0; i < len(bigB64); i += 76 {
		end := min(i+76, len(bigB64))
		wrappedLines = append(wrappedLines, bigB64[i:end])
	}

	cases := []struct {
		name      string
		file      string
		content   string
		rawSecret string
		wantRule  string
	}{
		{
			name:      "dollar prefix real secret is not treated as env template",
			file:      "SOUL.md",
			content:   "PASSWORD=" + dollarPass,
			rawSecret: dollarPass,
			wantRule:  "env_secret_assignment",
		},
		{
			name:      "angle-bracketed real secret is not treated as placeholder",
			file:      "SOUL.md",
			content:   "API_KEY=<" + anthropicKey + ">",
			rawSecret: anthropicKey,
			wantRule:  "anthropic_api_key",
		},
		{
			name:      "double-brace high-entropy secret is not treated as placeholder",
			file:      "SOUL.md",
			content:   "API_KEY={{" + "xK9mQ2vR8pL4nT7wZ1bC5fJ3hY6dS0aE" + "}}",
			rawSecret: "xK9mQ2vR8pL4nT7wZ1bC5fJ3hY6dS0aE",
			wantRule:  "env_secret_assignment",
		},
		{
			name:      "markdown inline backtick env assignment",
			file:      "SOUL.md",
			content:   "Run with `LINEAR_API_KEY=" + "prod_s3cr3t_981273645" + "` locally.",
			rawSecret: "prod_s3cr3t_981273645",
			wantRule:  "env_secret_assignment",
		},
		{
			name:      "parenthesized env assignment",
			file:      "MEMORY.md",
			content:   "(BOT_TOKEN=" + "prod_bot_tok_847261950" + ")",
			rawSecret: "prod_bot_tok_847261950",
			wantRule:  "env_secret_assignment",
		},
		{
			name:      "uppercase Slack webhook URL",
			file:      "SOUL.md",
			content:   "Notify " + slackUpper,
			rawSecret: slackUpper,
			wantRule:  "slack_webhook_url",
		},
		{
			name:      "uppercase Discord webhook URL",
			file:      "SOUL.md",
			content:   "Notify " + discordUpper,
			rawSecret: discordUpper,
			wantRule:  "discord_webhook_url",
		},
		{
			name:      "Google OAuth access token",
			file:      "MEMORY.md",
			content:   "token: " + googleAccess,
			rawSecret: googleAccess,
			wantRule:  "google_oauth_credential",
		},
		{
			name:      "Google OAuth refresh token",
			file:      "MEMORY.md",
			content:   "refresh: " + googleRefresh,
			rawSecret: googleRefresh,
			wantRule:  "google_oauth_credential",
		},
		{
			name:      "Google OAuth client secret",
			file:      "MEMORY.md",
			content:   "client: " + googleClientSec,
			rawSecret: googleClientSec,
			wantRule:  "google_oauth_credential",
		},
		{
			name:      "inline unicode-escaped key in markdown",
			file:      "SOUL.md",
			content:   "Key snippet: " + escapedAnthropic,
			rawSecret: strings.Repeat("zX3c7V", 4),
			wantRule:  "encoded_secret",
		},
		{
			name:      "inline hex-escaped AWS key in markdown",
			file:      "SOUL.md",
			content:   "AWS: " + escapedHexAWS,
			rawSecret: "0123456789ABCDEF",
			wantRule:  "encoded_secret",
		},
		{
			name:      "UTF-8 BOM JSON with escaped GitHub token",
			file:      "schedules.json",
			content:   "\uFEFF" + `[{"instruction":"use gh\u0070_` + strings.Repeat("5nBm9V", 6) + `"}]`,
			rawSecret: githubTok,
			wantRule:  "github_token",
		},
		{
			name:      "double percent-encoded Anthropic key",
			file:      "SOUL.md",
			content:   "Encoded: " + doublePct,
			rawSecret: strings.Repeat("pL9m2K", 4),
			wantRule:  "encoded_secret",
		},
		{
			name:      "Base64-encoded OAuth fragment secret URL",
			file:      "MEMORY.md",
			content:   "Callback: " + b64FragURL,
			rawSecret: "oauth_frag_sec_987654321",
			wantRule:  "encoded_secret",
		},
		{
			name:      "large single-line >8KiB Base64 secret",
			file:      "MEMORY.md",
			content:   bigB64,
			rawSecret: anthropicKey,
			wantRule:  "encoded_secret",
		},
		{
			name:      "wrapped multiline 76-col Base64 secret",
			file:      "MEMORY.md",
			content:   strings.Join(wrappedLines, "\n"),
			rawSecret: anthropicKey,
			wantRule:  "encoded_secret",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			findings := ScanContent(tc.file, tc.content)
			if len(findings) == 0 {
				t.Fatalf("expected finding for %s, got none", tc.name)
			}
			matched := false
			for _, f := range findings {
				if f.Rule == tc.wantRule {
					matched = true
				}
				if strings.Contains(f.MaskedLocation, tc.rawSecret) {
					t.Fatalf("MaskedLocation leaked raw secret: %q", f.MaskedLocation)
				}
			}
			if !matched {
				t.Fatalf("expected rule %q, got %+v", tc.wantRule, findings)
			}
		})
	}
}

func TestScannerWave55CPEMPDFPassphraseAndJSONRedaction(t *testing.T) {
	t.Parallel()

	t.Run("full RSA PKCS8 PEM block including short tail line is redacted without leakage", func(t *testing.T) {
		t.Parallel()
		privKey, err := rsa.GenerateKey(rand.Reader, 2048)
		if err != nil {
			t.Fatalf("rsa.GenerateKey: %v", err)
		}
		pkcs8Bytes, err := x509.MarshalPKCS8PrivateKey(privKey)
		if err != nil {
			t.Fatalf("x509.MarshalPKCS8PrivateKey: %v", err)
		}
		pemText := string(pem.EncodeToMemory(&pem.Block{
			Type:  "PRIVATE KEY",
			Bytes: pkcs8Bytes,
		}))
		pemLines := strings.Split(strings.TrimSpace(pemText), "\n")
		if len(pemLines) < 10 {
			t.Fatalf("unexpectedly short RSA PEM: %d lines", len(pemLines))
		}
		bodyLines := pemLines[1 : len(pemLines)-1]
		if len(bodyLines[len(bodyLines)-1]) >= 32 {
			t.Fatalf("expected short tail line (<32 chars) in 2048-bit PKCS8 PEM, got len=%d", len(bodyLines[len(bodyLines)-1]))
		}

		// Plaintext SOUL.md redaction.
		soul := "# Ops Bot\n\n" + pemText + "\nKeep builds green.\n"
		redactedFiles, items := RedactFiles(map[string][]byte{SoulFilename: []byte(soul)})
		if len(items) == 0 {
			t.Fatal("expected pem_private_key redaction item")
		}
		redactedSoul := string(redactedFiles[SoulFilename])
		if !strings.Contains(redactedSoul, "[REDACTED:pem_private_key]") || !strings.Contains(redactedSoul, "Keep builds green.") {
			t.Fatalf("unexpected redacted SOUL.md: %q", redactedSoul)
		}
		for i, bodyLine := range bodyLines {
			if strings.Contains(redactedSoul, bodyLine) {
				t.Fatalf("RSA PKCS8 PEM body line %d/%d leaked after redaction: %q", i+1, len(bodyLines), bodyLine)
			}
		}
		if remaining := ScanFiles(redactedFiles); len(remaining) != 0 {
			t.Fatalf("expected 0 findings after PEM redaction, got %+v", remaining)
		}

		// Embedded inside JSON string value.
		jsonRaw, err := json.Marshal(map[string]string{
			"summary": "key:\n" + pemText + "\nsafe note",
		})
		if err != nil {
			t.Fatalf("json.Marshal: %v", err)
		}
		redactedJSONFiles, jsonItems := RedactFiles(map[string][]byte{MemoryStateFilename: jsonRaw})
		if len(jsonItems) == 0 {
			t.Fatal("expected JSON PEM redaction item")
		}
		var parsed map[string]string
		if err := json.Unmarshal(redactedJSONFiles[MemoryStateFilename], &parsed); err != nil {
			t.Fatalf("redacted JSON with PEM is invalid JSON: %v\nraw=%s", err, string(redactedJSONFiles[MemoryStateFilename]))
		}
		for i, bodyLine := range bodyLines {
			if strings.Contains(parsed["summary"], bodyLine) {
				t.Fatalf("JSON PEM body line %d/%d leaked: %q", i+1, len(bodyLines), bodyLine)
			}
		}
		if remaining := ScanFiles(redactedJSONFiles); len(remaining) != 0 {
			t.Fatalf("expected 0 findings on redacted JSON PEM, got %+v", remaining)
		}
	})

	t.Run("PDF skill assets with plaintext, mixed binary, or FlateDecode secrets are detected", func(t *testing.T) {
		t.Parallel()
		openAIKey := "sk" + "-proj-" + strings.Repeat("Ab3d9Z", 5)

		var flateBuf bytes.Buffer
		zw := zlib.NewWriter(&flateBuf)
		_, _ = zw.Write([]byte("BT /F1 12 Tf (API Key: " + openAIKey + ") Tj ET"))
		_ = zw.Close()

		cases := []struct {
			name string
			data []byte
		}{
			{
				name: "plaintext secret in PDF body",
				data: []byte("%PDF-1.4\n1 0 obj\n(Secret: " + openAIKey + ")\nendobj\ntrailer<<>>\n%%EOF\n"),
			},
			{
				name: "mixed binary bytes and printable secret in PDF",
				data: append(append([]byte("%PDF-1.7\n%\xe2\xe3\xcf\xd3\n\x00\x01\xff\xfe"), []byte("token="+openAIKey)...), []byte("\x00\x02\n%%EOF\n")...),
			},
			{
				name: "FlateDecode compressed stream secret in PDF",
				data: append(append([]byte("%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode >>\nstream\n"), flateBuf.Bytes()...), []byte("\nendstream\nendobj\n%%EOF\n")...),
			},
		}

		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				if shouldSkipBinaryScan("skills/demo/docs/spec.pdf", tc.data) {
					t.Fatal("shouldSkipBinaryScan must not skip .pdf files")
				}
				findings := ScanFiles(map[string][]byte{
					"skills/demo/docs/spec.pdf": tc.data,
				})
				if len(findings) == 0 {
					t.Fatalf("expected secret finding for %s, got none", tc.name)
				}
				for _, f := range findings {
					if strings.Contains(f.MaskedLocation, openAIKey) || strings.Contains(f.RedactedSnippet, openAIKey) {
						t.Fatalf("PDF finding leaked raw secret: %+v", f)
					}
				}
			})
		}

		if findings := ScanFiles(map[string][]byte{"skills/demo/docs/clean.pdf": minimalValidPDF}); len(findings) != 0 {
			t.Fatalf("clean minimalValidPDF triggered false positives: %+v", findings)
		}
	})

	t.Run("multi-word passphrases and mnemonics are detected and redacted without breaking prose exemptions", func(t *testing.T) {
		t.Parallel()
		passphrase := "correct horse battery staple"
		mnemonic := "abandon ability able about above absent absorb abstract absurd abuse access accident"

		secretCases := []struct {
			name    string
			file    string
			content string
			secret  string
		}{
			{
				name:    "explicit PASSWORD double-quoted multi-word passphrase",
				file:    SoulFilename,
				content: `PASSWORD="` + passphrase + `"`,
				secret:  passphrase,
			},
			{
				name:    "explicit DB_PASSWORD single-quoted multi-word passphrase",
				file:    SoulFilename,
				content: `DB_PASSWORD='` + passphrase + `'`,
				secret:  passphrase,
			},
			{
				name:    "unquoted PASSWORD multi-word passphrase",
				file:    SoulFilename,
				content: `PASSWORD=` + passphrase,
				secret:  passphrase,
			},
			{
				name:    "PASSPHRASE env assignment",
				file:    MemoryFilename,
				content: `BACKUP_PASSPHRASE="` + passphrase + `"`,
				secret:  passphrase,
			},
			{
				name:    "SEED_PHRASE 12-word mnemonic",
				file:    MemoryFilename,
				content: `SEED_PHRASE="` + mnemonic + `"`,
				secret:  mnemonic,
			},
			{
				name:    "MNEMONIC unquoted 12-word mnemonic",
				file:    MemoryFilename,
				content: `MNEMONIC=` + mnemonic,
				secret:  mnemonic,
			},
			{
				name:    "YAML/note Seed phrase colon multi-word mnemonic",
				file:    MemoryFilename,
				content: `Seed phrase: ` + mnemonic,
				secret:  mnemonic,
			},
			{
				name:    "YAML password colon multi-word passphrase",
				file:    SoulFilename,
				content: `password: "` + passphrase + `"`,
				secret:  passphrase,
			},
			{
				name:    "JSON password multi-word passphrase",
				file:    "skills/demo/config.json",
				content: `{"password":"` + passphrase + `"}`,
				secret:  passphrase,
			},
		}

		for _, tc := range secretCases {
			t.Run(tc.name, func(t *testing.T) {
				t.Parallel()
				findings := ScanContent(tc.file, tc.content)
				if len(findings) == 0 {
					t.Fatalf("expected finding for %s, got 0", tc.name)
				}
				redactedFiles, items := RedactFiles(map[string][]byte{tc.file: []byte(tc.content)})
				if len(items) == 0 {
					t.Fatalf("expected redaction for %s", tc.name)
				}
				redacted := string(redactedFiles[tc.file])
				if strings.Contains(redacted, tc.secret) {
					t.Fatalf("secret survived redaction in %s: %q", tc.name, redacted)
				}
				if strings.HasSuffix(tc.file, ".json") {
					var obj map[string]any
					if err := json.Unmarshal(redactedFiles[tc.file], &obj); err != nil {
						t.Fatalf("redacted JSON invalid for %s: %v (%s)", tc.name, err, redacted)
					}
				}
				if remaining := ScanFiles(redactedFiles); len(remaining) != 0 {
					t.Fatalf("remaining findings after redacting %s: %+v", tc.name, remaining)
				}
			})
		}
	})

	t.Run("JSON inline escapes redact cleanly into valid JSON with zero remaining findings", func(t *testing.T) {
		t.Parallel()
		querySecret := "real_secret_token_987654321"
		credPass := "s3cr3tP4ssword99"
		openAIKey := "sk" + "-proj-" + strings.Repeat("Ab3d9Z", 5)

		payload := `{"summary":"Use https:\/\/admin:` + credPass + `@mcp.example.com\/sse and https://api.example.com?org=acme\u0026api_key=` + querySecret + ` and sk\u002dproj\u002d` + strings.Repeat("Ab3d9Z", 5) + `","sessions":{"s1":"keep safe"}}`
		redactedFiles, items := RedactFiles(map[string][]byte{MemoryStateFilename: []byte(payload)})
		if len(items) == 0 {
			t.Fatal("expected JSON redactions")
		}
		var parsed map[string]any
		if err := json.Unmarshal(redactedFiles[MemoryStateFilename], &parsed); err != nil {
			t.Fatalf("redacted JSON is invalid: %v\nraw=%s", err, string(redactedFiles[MemoryStateFilename]))
		}
		rawOut := string(redactedFiles[MemoryStateFilename])
		for _, leaked := range []string{querySecret, credPass, openAIKey, strings.Repeat("Ab3d9Z", 5)} {
			if strings.Contains(rawOut, leaked) {
				t.Fatalf("secret fragment %q leaked in redacted JSON: %s", leaked, rawOut)
			}
		}
		if remaining := ScanFiles(redactedFiles); len(remaining) != 0 {
			t.Fatalf("expected 0 remaining findings after JSON redaction, got %+v", remaining)
		}
	})
}

func TestLocateParamValueSpanUnicodeCaseFoldSafety(t *testing.T) {
	t.Parallel()

	expandA := strings.Repeat("Ⱥ", 20)
	expandT := strings.Repeat("Ⱦ", 20)

	cases := []struct {
		name     string
		file     string
		input    string
		secret   string
		expected string
	}{
		{
			name:     "expanding_latin_A_stroke_query_param_no_panic_and_precise_redaction",
			file:     "expand-a.md",
			input:    "https://example.com/" + expandA + "?token=secretval99",
			secret:   "secretval99",
			expected: "https://example.com/" + expandA + "?token=[REDACTED:url_secret_query_param]",
		},
		{
			name:     "expanding_latin_T_diagonal_stroke_encoded_mixed_case_query_param",
			file:     "expand-t.md",
			input:    "https://example.com/" + expandT + "?API_KEY=abc%20secretval99&keep=1",
			secret:   "secretval99",
			expected: "https://example.com/" + expandT + "?API_KEY=[REDACTED:url_secret_query_param]&keep=1",
		},
		{
			name:     "shrinking_turkish_dotted_I_url_encoded_query_param_preserves_url",
			file:     "turkish-short.md",
			input:    "https://example.com/İstanbul?token=abc%20secretval99",
			secret:   "secretval99",
			expected: "https://example.com/İstanbul?token=[REDACTED:url_secret_query_param]",
		},
		{
			name:     "multiple_turkish_dotted_I_mixed_case_key_and_trailing_param",
			file:     "turkish-multi.md",
			input:    "https://example.com/İİİİstanbul?TOKEN=abc%20secretval99&safe=ok",
			secret:   "secretval99",
			expected: "https://example.com/İİİİstanbul?TOKEN=[REDACTED:url_secret_query_param]&safe=ok",
		},
		{
			name:     "expanding_A_stroke_fragment_secret_param",
			file:     "expand-a-frag.md",
			input:    "https://example.com/" + expandA + "/cb#access_token=frag_secret_99&token_type=bearer",
			secret:   "frag_secret_99",
			expected: "https://example.com/" + expandA + "/cb#access_token=[REDACTED:url_secret_query_param]&token_type=bearer",
		},
		{
			name:     "expanding_T_stroke_encoded_fragment_secret_param",
			file:     "expand-t-frag.md",
			input:    "https://example.com/" + expandT + "/cb#ACCESS_TOKEN=abc%20frag_secret_99",
			secret:   "frag_secret_99",
			expected: "https://example.com/" + expandT + "/cb#ACCESS_TOKEN=[REDACTED:url_secret_query_param]",
		},
		{
			name:     "shrinking_turkish_dotted_I_encoded_fragment_secret_param",
			file:     "turkish-frag.md",
			input:    "https://example.com/İstanbul/cb#access_token=abc%20frag_secret_99&state=ok",
			secret:   "frag_secret_99",
			expected: "https://example.com/İstanbul/cb#access_token=[REDACTED:url_secret_query_param]&state=ok",
		},
		{
			name:     "duplicate_key_in_path_and_query_with_unicode_and_encoded_secret",
			file:     "duplicate-key.md",
			input:    "https://example.com/İstanbul/token=short?token=abc%20secretval99",
			secret:   "secretval99",
			expected: "https://example.com/İstanbul/token=short?token=[REDACTED:url_secret_query_param]",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()

			contentFindings := ScanContent(tc.file, tc.input)
			if len(contentFindings) == 0 {
				t.Fatalf("ScanContent(%q) returned 0 findings, want url_secret_query_param", tc.input)
			}
			matchedRule := false
			for _, f := range contentFindings {
				if f.Rule == "url_secret_query_param" {
					matchedRule = true
				}
				if strings.Contains(f.MaskedLocation, tc.secret) || strings.Contains(f.RedactedSnippet, tc.secret) {
					t.Fatalf("ScanContent finding leaked secret %q: %+v", tc.secret, f)
				}
			}
			if !matchedRule {
				t.Fatalf("ScanContent findings missing url_secret_query_param: %+v", contentFindings)
			}

			fileFindings := ScanFiles(map[string][]byte{tc.file: []byte(tc.input)})
			if len(fileFindings) == 0 {
				t.Fatalf("ScanFiles(%q) returned 0 findings", tc.input)
			}

			redactedFiles, items := RedactFiles(map[string][]byte{tc.file: []byte(tc.input)})
			if len(items) == 0 {
				t.Fatalf("RedactFiles(%q) returned 0 redaction items", tc.input)
			}
			got := string(redactedFiles[tc.file])
			if got != tc.expected {
				t.Fatalf("RedactFiles(%q) =\n  %q\nwant:\n  %q", tc.input, got, tc.expected)
			}
			if strings.Contains(got, tc.secret) {
				t.Fatalf("RedactFiles output leaked secret %q: %q", tc.secret, got)
			}
			if remaining := ScanFiles(redactedFiles); len(remaining) != 0 {
				t.Fatalf("expected 0 remaining findings after redaction, got %+v", remaining)
			}
		})
	}

	t.Run("defensive_bounds_checks", func(t *testing.T) {
		t.Parallel()
		if s, e := locateParamValueSpan("abc", -1, 2, "token", "secretval99"); s != -1 || e != 2 {
			t.Fatalf("negative urlStart = (%d, %d), want (-1, 2)", s, e)
		}
		if s, e := locateParamValueSpan("abc", 0, 10, "token", "secretval99"); s != 0 || e != 10 {
			t.Fatalf("overflow urlEnd = (%d, %d), want (0, 10)", s, e)
		}
		if s, e := locateParamValueSpan("abc", 2, 2, "token", "secretval99"); s != 2 || e != 2 {
			t.Fatalf("empty range = (%d, %d), want (2, 2)", s, e)
		}
	})
}
