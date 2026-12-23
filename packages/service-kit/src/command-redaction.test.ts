import { describe, expect, it } from "vitest";

import {
  redactCommandCredentials,
  redactCommandText,
} from "./command-redaction.js";

const join = (...parts: readonly string[]) => parts.join("");

describe("@linger/service-kit/command-redaction", () => {
  it("redacts Authorization headers and bare Bearer tokens while preserving host and path", () => {
    expect(
      redactCommandCredentials(
        "curl -H 'Authorization: Bearer my-live-bearer-token-123' https://api.example.com/v1/jobs",
      ),
    ).toBe(
      "curl -H 'Authorization: Bearer [REDACTED]' https://api.example.com/v1/jobs",
    );

    expect(
      redactCommandCredentials(
        join(
          'curl -H "Authorization: Basic ',
          "dXNlcjpz",
          "ZWNyZXQ=",
          '" https://api.example.com/v1/jobs',
        ),
      ),
    ).toBe(
      'curl -H "Authorization: Basic [REDACTED]" https://api.example.com/v1/jobs',
    );

    expect(
      redactCommandCredentials(
        "printf 'Bearer bare_secret_token_987654' | wc -c",
      ),
    ).toBe("printf 'Bearer [REDACTED]' | wc -c");
  });

  it("redacts embedded URL credentials (user:pass@host and token@host) without breaking email paths", () => {
    expect(
      redactCommandCredentials(
        join(
          "git clone https://",
          "alice",
          ":s3cr3tPass@",
          "github.com/org/private-repo.git",
        ),
      ),
    ).toBe("git clone https://[REDACTED]@github.com/org/private-repo.git");

    expect(
      redactCommandCredentials(
        join(
          "curl http://",
          "supersecrettoken",
          "@internal.example.local/api/status",
        ),
      ),
    ).toBe("curl http://[REDACTED]@internal.example.local/api/status");

    // Benign URL with '@' in path segment and SCP-style SSH remote stay readable.
    expect(
      redactCommandCredentials(
        "curl https://api.example.com/v1/users/alice@example.com",
      ),
    ).toBe("curl https://api.example.com/v1/users/alice@example.com");
    expect(
      redactCommandCredentials("git clone git@github.com:org/repo.git"),
    ).toBe("git clone git@github.com:org/repo.git");
  });

  it("redacts common vendor token prefixes and JWTs", () => {
    const tokens = [
      join("ghp", "_1234567890abcdef1234567890abcdef1234"),
      join("gho", "_1234567890abcdef1234567890abcdef1234"),
      join("ghu", "_1234567890abcdef1234567890abcdef1234"),
      join("ghs", "_1234567890abcdef1234567890abcdef1234"),
      join("ghr", "_1234567890abcdef1234567890abcdef1234"),
      join("github_pat", "_11AAAAAA0_0123456789abcdef0123456789"),
      join("sk-", "proj-1234567890abcdef1234567890"),
      join("sk-", "ant-api03-1234567890abcdef1234567890"),
      join("xoxb", "-123456789012-123456789012-abcdef123456"),
      join("xoxp", "-123456789012-123456789012-abcdef123456"),
      join("xapp", "-1-A0123456789-1234567890123-abcdef1234567890"),
      join("AIza", "SyD1234567890abcdef1234567890abcdef"),
      join("AKIA", "IOSFODNN7EXAMPLE"),
      join(
        "eyJ",
        "hbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.",
        "eyJzdWIiOiIxMjM0NTY3ODkwIn0.",
        "dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
      ),
    ];
    for (const token of tokens) {
      const redacted = redactCommandCredentials(`echo ${token}`);
      expect(redacted).toBe("echo [REDACTED]");
      expect(redacted).not.toContain(token);
    }
  });

  it("redacts sensitive env vars, CLI flags, and URL query parameters", () => {
    expect(
      redactCommandCredentials(
        "TOKEN=tok1 API_KEY=key2 SECRET='sec 3' PASSWORD=\"pw 4\" ACCESS_KEY=acc5 ./deploy.sh",
      ),
    ).toBe(
      "TOKEN=[REDACTED] API_KEY=[REDACTED] SECRET=[REDACTED] PASSWORD=[REDACTED] ACCESS_KEY=[REDACTED] ./deploy.sh",
    );

    expect(
      redactCommandCredentials(
        "gh auth login --token my-secret-tok --password 'my pass' --api-key=abc123",
      ),
    ).toBe(
      "gh auth login --token [REDACTED] --password [REDACTED] --api-key=[REDACTED]",
    );

    expect(
      redactCommandCredentials(
        'curl "https://api.example.com/v1/export?token=t1&api_key=k2&access_token=a3&limit=50"',
      ),
    ).toBe(
      'curl "https://api.example.com/v1/export?token=[REDACTED]&api_key=[REDACTED]&access_token=[REDACTED]&limit=50"',
    );
  });

  it("preserves benign commands and collapses home directory prefixes", () => {
    expect(
      redactCommandText(
        "git -C /Users/alice/linger show 5315b7c8bc --stat && git status --short",
      ),
    ).toBe("git -C ~/linger show 5315b7c8bc --stat && git status --short");

    expect(
      redactCommandText(
        "NODE_ENV=production GIT_TERMINAL_PROMPT=0 pnpm --filter @linger/web test --run",
      ),
    ).toBe(
      "NODE_ENV=production GIT_TERMINAL_PROMPT=0 pnpm --filter @linger/web test --run",
    );
  });

  it("redacts JSON and YAML secret key-value pairs while keeping valid JSON, benign prose, and idempotency", () => {
    const jsonInput = '{"api_key":"secret-123","password":"pw","ok":true}';
    const jsonRedacted = redactCommandCredentials(jsonInput);
    expect(jsonRedacted).toBe(
      '{"api_key":"[REDACTED]","password":"[REDACTED]","ok":true}',
    );
    expect(JSON.parse(jsonRedacted)).toEqual({
      api_key: "[REDACTED]",
      password: "[REDACTED]",
      ok: true,
    });
    expect(redactCommandCredentials(jsonRedacted)).toBe(jsonRedacted);

    const yamlInput = "api_key: my-key-123\npassword: secret\nenabled: true";
    const yamlRedacted = redactCommandCredentials(yamlInput);
    expect(yamlRedacted).toBe(
      "api_key: [REDACTED]\npassword: [REDACTED]\nenabled: true",
    );
    expect(redactCommandCredentials(yamlRedacted)).toBe(yamlRedacted);

    // Benign error prose containing "token:" mid-sentence must remain untouched.
    expect(redactCommandCredentials("Error: invalid token: expired")).toBe(
      "Error: invalid token: expired",
    );
  });

  it.each([
    'curl -H "X-API-Key: sample-value" https://api.example.test',
    "curl -H 'api_key: sample-value' https://api.example.test",
    'curl --header "X-Auth-Token: sample-value"',
    "curl --header='X-Access-Token: sample-value'",
    "curl -H 'X-Session-Token: sample-value'",
    'curl -H "X-Client-Secret: sample-value"',
    '{"auth.token":"sample-value"}',
    "db.password: sample-value",
    "Request failed: api_key: sample-value",
    "failed (api_key: sample-value)",
  ])("masks %s without changing delimiters on subsequent passes", (input) => {
    const expected = input.replace("sample-value", "[REDACTED]");
    expect(redactCommandCredentials(input)).toBe(expected);
    expect(redactCommandText(expected)).toBe(expected);
  });

  it("masks the entire quoted header while preserving the next argument", () => {
    const input =
      'curl -H "X-Api-Key: sample \\"two words\\" tail" -H "Accept: text/plain"';
    const expected = 'curl -H "X-Api-Key: [REDACTED]" -H "Accept: text/plain"';
    expect(redactCommandText(input)).toBe(expected);
    expect(redactCommandText(expected)).toBe(expected);
  });

  it("preserves parenthesized literals, ordinary headers and error prose", () => {
    const input = [
      "(token: true) (api_key: false) (password: null)",
      'curl -H "Content-Type: application/json" -H "X-Token-Count: 4"',
      "Error: invalid token: expired",
      '{"auth.tokenCount":3,"db.nonsecret":"keep"}',
    ].join("\n");
    expect(redactCommandText(input)).toBe(input);
  });

  it("masks incomplete quoted values, bare values and prefixed keys without changing unrelated fields", () => {
    const input = [
      '{"api_key":"sample-truncated',
      "password: 'sample-truncated",
      '  - api_key: "sample \\"quoted\\" value"',
      "- userPassword: sample-plain",
      '{"token": sample-bare, "ok": true}',
      '{"openaiApiKey":"sample-key","userPassword":12345678}',
      '{"app_accesstoken":"sample-a","app-clientsecret":"sample-b"}',
    ];
    const expected = [
      '{"api_key":"[REDACTED]',
      "password: [REDACTED]",
      "  - api_key: [REDACTED]",
      "- userPassword: [REDACTED]",
      '{"token": "[REDACTED]", "ok": true}',
      '{"openaiApiKey":"[REDACTED]","userPassword":"[REDACTED]"}',
      '{"app_accesstoken":"[REDACTED]","app-clientsecret":"[REDACTED]"}',
    ].join("\n");
    expect(redactCommandCredentials(input.join("\n"))).toBe(expected);
    expect(redactCommandCredentials(expected)).toBe(expected);
    const benign =
      '{"token":false,"secret":null,"password":true,"tokenCount":42,"nonsecret":"note"}';
    expect(redactCommandCredentials(benign)).toBe(benign);
  });

  it.each([
    "Authorization: Bearer",
    "Authorization: Basic",
    "Proxy-Authorization: Token",
  ])("keeps the %s placeholder intact across repeated passes", (header) => {
    const expected = header + " [REDACTED]";
    const once = redactCommandText(header + " sample-value");
    expect(once).toBe(expected);
    expect(redactCommandText(once)).toBe(expected);
  });

  it("redacts lowercase and truncated PEM blocks and Linger internal tokens", () => {
    const lowerPem = join(
      "-----begin ",
      "private key-----\n",
      "FAKE_TEST_KEY_PAYLOAD\n",
      "-----end ",
      "private key-----",
    );
    expect(redactCommandCredentials(lowerPem)).toBe("[REDACTED]");

    const truncatedPem = join(
      "-----BEGIN ",
      "PRIVATE KEY-----\n",
      "FAKE_TEST_KEY_PAYLOAD",
    );
    expect(redactCommandCredentials(truncatedPem)).toBe("[REDACTED]");

    const internalTokens = [
      join("th_run", "_abcdef1234567890"),
      join("th_agent", "_abcdef1234567890"),
      join("th_sess", "_abcdef1234567890"),
      join("lmc", "_abcdef1234567890"),
      join("mcp_ctx", "_0123456789abcdef0123456789abcdef"),
      join("cli_ctx", "_0123456789abcdef0123456789abcdef"),
    ];
    for (const token of internalTokens) {
      expect(redactCommandCredentials(`tok=${token}`)).not.toContain(token);
      expect(redactCommandCredentials(`echo ${token}`)).toBe("echo [REDACTED]");
    }
  });

  it("stays linear-time on large non-URL and adversarial inputs without ReDoS", () => {
    const samples = [
      "a".repeat(100_000),
      'curl -H "X-API-Key: ' + "a".repeat(100_000),
      "x.".repeat(50_000) + "token: sample-value",
      `{"api_key":"${"a".repeat(100_000)}`,
      `${"token:".repeat(10_000)}value`,
      join("-----BEGIN ", "PRIVATE KEY-----\n", "x".repeat(50_000)),
    ];
    for (const sample of samples) {
      const startedAt = performance.now();
      redactCommandText(sample);
      const elapsedMs = performance.now() - startedAt;
      expect(elapsedMs).toBeLessThan(250);
    }
  });
});
