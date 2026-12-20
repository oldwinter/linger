import { describe, expect, it } from "vitest";

import {
  redactCommandCredentials,
  redactCommandText,
} from "./command-redaction.js";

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
        'curl -H "Authorization: Basic dXNlcjpzZWNyZXQ=" https://api.example.com/v1/jobs',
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
        "git clone https://alice:s3cr3tPass@github.com/org/private-repo.git",
      ),
    ).toBe("git clone https://[REDACTED]@github.com/org/private-repo.git");

    expect(
      redactCommandCredentials(
        "curl http://supersecrettoken@internal.example.local/api/status",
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
      "ghp_1234567890abcdef1234567890abcdef1234",
      "gho_1234567890abcdef1234567890abcdef1234",
      "ghu_1234567890abcdef1234567890abcdef1234",
      "ghs_1234567890abcdef1234567890abcdef1234",
      "ghr_1234567890abcdef1234567890abcdef1234",
      "github_pat_11AAAAAA0_0123456789abcdef0123456789",
      "sk-proj-1234567890abcdef1234567890",
      "sk-ant-api03-1234567890abcdef1234567890",
      "xoxb-123456789012-123456789012-abcdef123456",
      "xoxp-123456789012-123456789012-abcdef123456",
      "xapp-1-A0123456789-1234567890123-abcdef1234567890",
      "AIzaSyD1234567890abcdef1234567890abcdef",
      "AKIAIOSFODNN7EXAMPLE",
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U",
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
});
