package agentpackage

import (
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
