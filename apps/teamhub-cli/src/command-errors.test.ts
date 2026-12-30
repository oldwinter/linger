import { expect, it } from "vitest";
import {
  formatCommandError,
  renderCommandError,
  sanitizeSuggestedCommand,
} from "./command-errors.js";
import { CliError } from "./errors.js";

const rejected = new CliError(
  "team_md_document_invalid",
  "team.md document is invalid",
  {
    http_status: 400,
    request_id: "request_example",
    internal_route: "room:secret",
    issues: [
      {
        path: "members[0].id",
        code: "team_md_actor_not_room_member",
        message:
          'Team Member "actor_bob" is not an active member of this Room.',
      },
      {
        path: "pattern",
        code: "team_md_pattern_invalid",
        message: "Use\none of the five values.",
      },
    ],
  },
  "remote",
);

it("keeps server field-level issues in JSON errors without exposing other details", () => {
  const formatted = formatCommandError(rejected, {
    command: "room collaborate",
  });
  expect(formatted.details).toEqual({
    http_status: 400,
    request_id: "request_example",
    issues: rejected.details.issues,
  });
});

it("renders one text line per server issue with path, code and message", () => {
  const text = renderCommandError(
    formatCommandError(rejected, { command: "room collaborate" }),
  );
  expect(text).toContain(
    'Issue: members[0].id: team_md_actor_not_room_member: Team Member "actor_bob" is not an active member of this Room.',
  );
  expect(text).toContain(
    "Issue: pattern: team_md_pattern_invalid: Use one of the five values.",
  );
  expect(text).not.toContain("room:secret");
});

it("keeps version-conflict guidance specific to the attempted resource", () => {
  const error = new CliError(
    "version_conflict",
    "internal conflict",
    { http_status: 409 },
    "remote",
  );
  const task = formatCommandError(error, {
    command: "task create",
  });
  expect(task.message).not.toContain("Document");
  expect(task.message).toContain("changed since it was read");
  const document = formatCommandError(error, {
    command: "docs replace",
  });
  expect(document.message).toContain("Preserve local changes");
});

it("tells personal-profile write to reread and merge after a revision conflict", () => {
  const formatted = formatCommandError(
    new CliError(
      "profile_revision_conflict",
      "server prose",
      { http_status: 409 },
      "remote",
    ),
    { command: "personal-profile write" },
  );
  expect(formatted.code).toBe("profile_revision_conflict");
  expect(formatted.message).toContain("teamhub personal-profile show");
});

it("exposes only bare object IDs as ambiguous-name candidates", () => {
  const error = formatCommandError(
    new CliError(
      "target_ambiguous",
      "internal routing prose",
      {
        candidates: [
          "document_first",
          "AAMkAGI2THVSAAA=",
          "room:secret",
          "document_bad\nInjected",
          { token: "secret" },
        ],
      },
      "remote",
    ),
    { command: "docs get" },
  );
  expect(error.details).toEqual({
    candidates: ["document_first", "AAMkAGI2THVSAAA="],
  });
  expect(renderCommandError(error)).toContain(
    "Candidates: document_first, AAMkAGI2THVSAAA=",
  );
  expect(JSON.stringify(error)).not.toMatch(/secret|Injected|internal routing/);
});

it("exposes no ambiguous-name candidates when none is a bare object ID", () => {
  const error = formatCommandError(
    new CliError(
      "target_ambiguous",
      "internal routing prose",
      {
        candidates: [
          "room:secret",
          "document_bad\nInjected",
          { token: "secret" },
        ],
      },
      "remote",
    ),
    { command: "docs get" },
  );
  expect(error.details).toBeUndefined();
  expect(JSON.stringify(error)).not.toMatch(/secret|Injected|room:/);
  const text = renderCommandError(error);
  expect(text).not.toMatch(/secret|Injected|Candidates/);
  expect(text.split("\n").some((line) => line.startsWith("Injected"))).toBe(
    false,
  );
});

it("renders string candidates on one line", () => {
  const text = renderCommandError({
    code: "target_ambiguous",
    message: "m",
    details: { candidates: ["document_a\nForged: line"] },
  });
  expect(text.split("\n").filter((line) => line.startsWith("Forged"))).toEqual(
    [],
  );
  expect(text).toContain("Candidates: document_a Forged: line");
});

it("renders a configured Context without a flag and a flag target as a flag", () => {
  expect(
    renderCommandError({
      code: "forbidden",
      message: "m",
      target: { type: "room", id: "room_one" },
    }),
  ).toContain("Context: room:room_one");
  expect(
    renderCommandError({
      code: "forbidden",
      message: "m",
      target: { type: "thread", id: "thread_one" },
    }),
  ).toContain("Target: --thread thread_one");
});

it("formats duplicate_message with actionable guidance and Existing message detail", () => {
  const error = new CliError(
    "duplicate_message",
    "raw server prose should not appear",
    {
      http_status: 409,
      request_id: "request_dup",
      operation_id: "op_dup",
      existing_message_id: "message_existing_1",
      internal_route: "room:secret",
    },
    "remote",
  );
  const formatted = formatCommandError(error, {
    command: "message send",
    target: { type: "room", id: "room_one" },
  });
  expect(formatted.code).toBe("duplicate_message");
  expect(formatted.message).toContain("Do not repeat acknowledgements");
  expect(formatted.message).toContain("teamhub task create");
  expect(formatted.message).not.toContain("raw server prose");
  expect(formatted.details).toEqual({
    http_status: 409,
    request_id: "request_dup",
    operation_id: "op_dup",
    existing_message_id: "message_existing_1",
  });
  const text = renderCommandError(formatted);
  expect(text).toContain("teamhub: duplicate_message:");
  expect(text).toContain("Existing message: message_existing_1");
  expect(text).not.toContain("Authorization card:");
  expect(text).not.toContain("room:secret");
});

it("omits 'see the issues' for remote invalid_request and invalid_input when issues are absent or empty without exposing remote prose", () => {
  for (const [code, noun] of [
    ["invalid_request", "request"],
    ["invalid_input", "input"],
  ] as const) {
    for (const details of [
      { http_status: 400, request_id: "request_no_issues" },
      { http_status: 400, request_id: "request_empty_issues", issues: [] },
    ]) {
      const formatted = formatCommandError(
        new CliError(
          code,
          "internal remote prose room:secret",
          details,
          "remote",
        ),
        { command: "message emoji" },
      );
      expect(formatted.message).toBe(
        `TeamHub rejected the ${noun}; check this command's --help and --schema.`,
      );
      expect(formatted.message).not.toContain("see the issues");
      expect(JSON.stringify(formatted)).not.toMatch(
        /internal remote prose|room:secret/,
      );
    }
  }
});

it("keeps 'see the issues' for remote invalid_request and invalid_input when structured issues are present without exposing remote prose", () => {
  for (const [code, noun] of [
    ["invalid_request", "request"],
    ["invalid_input", "input"],
  ] as const) {
    const formatted = formatCommandError(
      new CliError(
        code,
        "internal remote prose room:secret",
        {
          http_status: 400,
          request_id: "request_with_issues",
          issues: [
            {
              path: "message_id",
              code: "reaction_unsupported",
              message: "This Message does not support Reactions.",
            },
          ],
        },
        "remote",
      ),
      { command: "message emoji" },
    );
    expect(formatted.message).toBe(
      `TeamHub rejected the ${noun}; see the issues, or check this command's --help and --schema.`,
    );
    expect(renderCommandError(formatted)).toContain(
      "Issue: message_id: reaction_unsupported: This Message does not support Reactions.",
    );
    expect(JSON.stringify(formatted)).not.toMatch(
      /internal remote prose|room:secret/,
    );
  }
});

it("renders structured backend, reason, media_type, and page_unreadable HTTP status lines", () => {
  const rateLimited = formatCommandError(
    new CliError(
      "provider_rate_limited",
      "DuckDuckGo is rate limiting web search.",
      { backend: "duckduckgo", http_status: 429, request_id: "req_rl" },
      "local",
    ),
    { command: "web search" },
  );
  const rateText = renderCommandError(rateLimited);
  expect(rateText).toContain("Command: teamhub web search");
  expect(rateText).toContain("Backend: duckduckgo");
  expect(rateText).not.toContain("HTTP status: 429");

  const unreadable = formatCommandError(
    new CliError(
      "page_unreadable",
      "The page is application/pdf, not HTML or text.",
      { reason: "unsupported_media_type", media_type: "application/pdf" },
      "local",
    ),
    { command: "web open" },
  );
  expect(unreadable.details).toEqual({
    reason: "unsupported_media_type",
    media_type: "application/pdf",
  });
  const unreadableText = renderCommandError(unreadable);
  expect(unreadableText).toContain("Reason: unsupported_media_type");
  expect(unreadableText).toContain("Media type: application/pdf");

  const httpBlocked = formatCommandError(
    new CliError(
      "page_unreadable",
      "The site answered HTTP 403.",
      { reason: "http_error", http_status: 403 },
      "local",
    ),
    { command: "web open" },
  );
  const httpText = renderCommandError(httpBlocked);
  expect(httpText).toContain("Reason: http_error");
  expect(httpText).toContain("HTTP status: 403");
});

it("suggests wait approval using shared request_id validation for confirmation and approval_timeout errors (P2-2)", () => {
  for (const [label, error] of [
    [
      "confirmation_valid",
      new CliError("authorization_required", "Confirmation required", {
        exit_code: 6,
        reason: "cli_action_confirmation",
        approval_request_id: "dec.v1:42",
      }),
    ],
    [
      "timeout_valid",
      new CliError("approval_timeout", "Timed out waiting for approval", {
        request_id: "dec.v1:42",
        approval_status: "pending",
      }),
    ],
  ] as const) {
    const formatted = formatCommandError(error, { command: "room delete" });
    expect(formatted.next_action, label).toBe("wait_for_approval");
    expect(formatted.suggested_command, label).toBe(
      "teamhub wait approval dec.v1:42 --json",
    );
  }

  for (const badId of [
    "_test",
    "-leading-dash",
    ".dotstart",
    ":colonstart",
    "dec;rm -rf /",
  ]) {
    const confirmFormatted = formatCommandError(
      new CliError("authorization_required", "Confirmation required", {
        exit_code: 6,
        reason: "cli_action_confirmation",
        approval_request_id: badId,
      }),
      { command: "room delete" },
    );
    expect(confirmFormatted.next_action, `confirm:${badId}`).toBe(
      "wait_for_approval",
    );
    expect(
      confirmFormatted.suggested_command,
      `confirm:${badId}`,
    ).toBeUndefined();

    const timeoutFormatted = formatCommandError(
      new CliError("approval_timeout", "Timed out waiting for approval", {
        request_id: badId,
        approval_status: "pending",
      }),
      { command: "wait approval" },
    );
    expect(timeoutFormatted.next_action, `timeout:${badId}`).toBe(
      "wait_for_approval",
    );
    expect(
      timeoutFormatted.suggested_command,
      `timeout:${badId}`,
    ).toBeUndefined();
  }
});

it("accepts safe quoted Windows paths and existing valid suggested commands", () => {
  const validCommands = [
    "teamhub video-gen --provider local --model wan2.1-t2v-1.3b --job 'lmjob_1' --output 'C:\\Users\\Administrator\\AppData\\Local\\Temp\\linger-123\\snow.mp4'",
    "teamhub video-gen --provider local --model wan2.1-t2v-1.3b --job 'lmjob_1' --output 'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\vitest-1\\snow.mp4'",
    "teamhub video-gen --provider local --model wan2.1-t2v-1.3b --job 'lmjob_1' --output 'C:\\Users\\ADMINI~1\\AppData\\Local\\Temp\\out.mp4'",
    "teamhub video-gen --provider local --model wan2.1-t2v-1.3b --job 'lmjob_1' --output 'C:\\PROGRA~1\\App\\out.mp4'",
    "teamhub video-gen --provider local --model wan2.1-t2v-1.3b --job 'lmjob_1' --output 'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\LINGER~1\\SNOWFA~1.MP4'",
    "teamhub video-gen --provider local --model wan2.1-t2v-1.3b --job 'lmjob_1' --output \"C:\\Users\\Alice Smith\\My Videos\\snow.mp4\"",
    "teamhub video-gen --provider local --model wan2.1-t2v-1.3b --job 'lmjob_1' --output \"C:\\Users\\RUNNER~1\\My Videos\\snow.mp4\"",
    "teamhub video-gen --provider local --model wan2.1-t2v-1.3b --job 'lmjob_1' --output=\"C:\\Users\\Alice Smith\\My Videos\\snow.mp4\"",
    "teamhub video-gen --provider local --model wan2.1-t2v-1.3b --job 'lmjob_1' --output \"C:\\Users\\Alice Smith\\snow.mp4\"",
    "teamhub video-gen --provider local --model wan2.1-t2v-1.3b --job 'lmjob_1' --output \"/tmp/my videos/snow.mp4\"",
    "teamhub video-gen --provider local --model wan2.1-t2v-1.3b --job 'lmjob_1' --output 'C:/Users/Alice/snow.mp4'",
    "teamhub video-gen --provider local --model wan2.1-t2v-1.3b --job 'lmjob_1' --output 'C:\\Users\\Caf\u00e9\\vid\u00e9o.mp4'",
    "teamhub video-gen --provider local --model wan2.1-t2v-1.3b --job 'lmjob_1' --output='C:\\Users\\Alice\\snow.mp4'",
    "teamhub video-gen --provider local --model wan2.1-t2v-1.3b --job 'lmjob_1' --output '-output.mp4'",
    "teamhub wait approval dec.v1:42 --json",
    "teamhub approve dec.v1:42",
    "teamhub meetings memo set cap_01 --expected-version mmemo1:2:12345 --json",
    "teamhub meetings memo set cap_1 --expected-version mmemo1:2:12345 --dry-run",
    "teamhub meetings memo set cap_1 --expected-version=mmemo1:2:12345 --dry-run",
    "teamhub meetings transcript edit cap_01 --expected-version mtrans1:3:999 --json",
    "teamhub meetings speakers set cap_01 speaker_0 --expected-version mspk1:SPEAKER_00:abcdef0123456789 --json",
    "teamhub meetings speakers set cap_01 speaker_0 --expected-version mspk1:speaker_0:absent --json",
    "teamhub meetings hide cap_01 --expected-version mhide1:cap_1:2:3 --json",
    "teamhub gallery hide ver_1 --expected-version galv1:abcdef0123456789 --json",
    "teamhub gallery restore ver_1 --expected-version galitemv1:0123456789abcdef --json",
    "teamhub room archive room_123 --expected-version roomarc1:0123456789abcdef --json",
    "teamhub wiki annotations delete wanno_123 --expected-version wannov1:0123456789abcdef --json",
    "teamhub widgets delete pwid_123 --expected-version pwidv1:0123456789abcdef --json",
    "teamhub inbox snooze --until 2026-12-30T10:00:00.000Z --json",
    "teamhub events tail --since 2026-12-30T10:00:00.000Z",
    "teamhub events tail --since=2026-12-30T10:00:00+08:00",
    "teamhub models load qwen3-32b:Q4_K_M --json",
    "teamhub models load --model qwen3-32b:Q4_K_M",
    "teamhub local-models pull qwen3-32b:Q4_K_M",
    "teamhub models switch --mode local --local-model-id qwen3-4b:Q4_K_M --json",
    "teamhub models byok test --model-id qwen3-32b:Q4_K_M --json",
    "teamhub video-gen --provider local --model qwen3-32b:Q4_K_M --job 'lmjob_1' --output \"C:\\Users\\Alice Smith\\My Videos\\snow.mp4\"",
    "teamhub video-gen --provider local --model=wan2.1:1.3b --job 'lmjob_1'",
    "teamhub local-models pull hf.co/org/qwen3-8b:Q4_K_M",
    "teamhub briefing tts speak --model qwen3-tts:4bit --text hello",
    "teamhub jury run --model qwen3-32b:Q4_K_M",
    'teamhub meetings speakers set cap_01 speaker_0 --display-name "Team: Core" --dry-run --json',
    'teamhub meetings speakers set cap_1 SPEAKER_00 --display-name "Team: Core" --dry-run --json',
    'teamhub meetings speakers set cap_01 speaker_0 --display-name="Team: Core" --dry-run --json',
    'teamhub meetings speakers set cap_01 speaker_0 --display-name="-Director" --dry-run --json',
    'teamhub meetings speakers set cap_01 speaker_0 --display-name "O\'Brien" --dry-run --json',
    'teamhub capabilities search "local image" --json',
    "teamhub doctor --json",
  ];
  for (const command of validCommands) {
    expect(sanitizeSuggestedCommand(command), command).toBe(command);
  }

  // Exact 500-character Windows command boundary is accepted.
  const prefix =
    "teamhub video-gen --provider local --model wan2.1-t2v-1.3b --job 'lmjob_1' --output 'C:\\Users\\";
  const suffix = "\\snow.mp4'";
  const exact500 = `${prefix}${"a".repeat(500 - prefix.length - suffix.length)}${suffix}`;
  expect(exact500.length).toBe(500);
  expect(sanitizeSuggestedCommand(exact500)).toBe(exact500);
});

it("rejects unsafe backslashes, trailing backslash escapes, unbalanced quotes, metacharacters, and overlong Windows commands", () => {
  const prefix =
    "teamhub video-gen --provider local --model wan2.1-t2v-1.3b --job 'lmjob_1' --output 'C:\\Users\\";
  const suffix = "\\snow.mp4'";
  const over500 = `${prefix}${"a".repeat(501 - prefix.length - suffix.length)}${suffix}`;
  expect(over500.length).toBe(501);

  const rejectedCommands = [
    // Unquoted backslashes
    "teamhub video-gen --output C:\\Users\\a\\snow.mp4",
    "teamhub models status \\nwhoami",
    // Unsafe double-quoted backslashes, quote breakouts, consecutive \\, and non-drive paths
    'teamhub video-gen --output "foo\\bar"',
    'teamhub video-gen --output "C:\\Users\\a\\snow.mp4\\"',
    'teamhub video-gen --output "C:\\dir\\" --flag"',
    'teamhub video-gen --output "foo\\" ; id"',
    'teamhub video-gen --output "C:\\a\\\\b\\snow.mp4"',
    'teamhub video-gen --output "C:\\a --output \\\\attacker\\share\\pwn.mp4 x"',
    'teamhub video-gen --output "\\\\attacker\\share\\pwn.mp4"',
    'teamhub video-gen --output "C:\\Users\\a\'b\\snow.mp4"',
    'teamhub video-gen --output "C:\\Users\\a.txt:evil.exe"',
    // Trailing backslash before closing single quote (fish / backslash-lexer escape hazard)
    "teamhub video-gen --output 'C:\\out\\'",
    "teamhub video-gen --output 'C:\\'",
    "teamhub video-gen --output 'C:\\out\\' --account ' --flag '",
    "teamhub video-gen --output 'C:\\Users\\a\\\\b\\snow.mp4'",
    "teamhub connector read 'foo\\bar'",
    // Whitespace inside single quotes (Windows cmd.exe does not treat `'` as a quote delimiter, #3317)
    "teamhub video-gen --output 'C:\\a --output \\\\attacker\\share\\pwn.mp4 x'",
    "teamhub connector read 'hello --force --delete'",
    "teamhub connector read 'doc_1 doc_2'",
    "teamhub video-gen --output 'C:\\Users\\Alice Smith\\snow.mp4'",
    "teamhub video-gen --provider local --model wan2.1-t2v-1.3b --job 'lmjob_1' --output 'C:\\Users\\Alice Smith\\My Videos\\snow.mp4'",
    "teamhub video-gen --output '/tmp/my videos/snow.mp4'",
    // Unbalanced quotes, quote splicing, and double quote inside single quotes
    "teamhub video-gen --output 'C:\\Users\\a\\snow.mp4",
    'teamhub capabilities search "local image',
    "teamhub video-gen --output 'C:\\Users\\a'\\''b\\snow.mp4'",
    "teamhub video-gen --output 'C:\\Users\\a''b\\snow.mp4'",
    "teamhub video-gen --output 'C:\\Users\\a'\"b\"",
    "teamhub video-gen --output 'C:\\Users\\a\"b\\snow.mp4'",
    "teamhub docs list foo'bar",
    'teamhub docs list foo"bar',
    // Unquoted tildes, tilde expansion, and non-8.3 tildes
    "teamhub foo ~/bar",
    "teamhub foo ~root",
    "teamhub video-gen --output C:\\Users\\RUNNER~1\\snow.mp4",
    'teamhub video-gen --output "~/secret.mp4"',
    'teamhub video-gen --output "C:\\Users\\~root\\snow.mp4"',
    'teamhub video-gen --output "C:\\Users\\RUNNER~0\\snow.mp4"',
    'teamhub video-gen --output "C:\\Users\\RUNNER~1 bad\\snow.mp4"',
    "teamhub video-gen --output '~/secret.mp4'",
    "teamhub video-gen --output '~root/secret.mp4'",
    "teamhub video-gen --output 'foo ~bar'",
    "teamhub video-gen --output 'foo~'",
    "teamhub video-gen --output 'foo~bar'",
    "teamhub video-gen --output 'foo~1'",
    "teamhub video-gen --output '%~dp0'",
    "teamhub video-gen --output 'C:\\Users\\~1\\snow.mp4'",
    "teamhub video-gen --output 'C:\\Users\\~root\\snow.mp4'",
    "teamhub video-gen --output 'C:\\Users\\RUNNER~0\\snow.mp4'",
    "teamhub video-gen --output 'C:\\Users\\RUNNER~1~2\\snow.mp4'",
    "teamhub video-gen --output 'C:\\Users\\RUNNER~123\\snow.mp4'",
    "teamhub video-gen --output 'C:\\Users\\RUNNER~1\\foo~bar\\snow.mp4'",
    "teamhub video-gen --output 'C:\\Users\\RUNNER~1\\'",
    // Over-500-char Windows command
    over500,
    // Trailing control character
    "teamhub video-gen --output 'C:\\Users\\a\\snow.mp4'\n",
  ];
  for (const command of rejectedCommands) {
    expect(sanitizeSuggestedCommand(command), command).toBeUndefined();
  }

  // Every shell metacharacter and control/Bidi character is forbidden even inside single-quoted Windows paths.
  const forbiddenChars = [
    "&",
    "|",
    ";",
    "<",
    ">",
    "$",
    "`",
    "%",
    "!",
    "^",
    "(",
    ")",
    "{",
    "}",
    "*",
    "?",
    "[",
    "]",
    "#",
    "~",
    "\n",
    "\r",
    "\t",
    "\0",
    "\u202e",
    "\u2028",
    "\u2029",
  ];
  for (const ch of forbiddenChars) {
    const candidate = `teamhub video-gen --provider local --model wan2.1-t2v-1.3b --job 'lmjob_1' --output 'C:\\Users\\a${ch}b\\snow.mp4'`;
    expect(
      sanitizeSuggestedCommand(candidate),
      `char ${JSON.stringify(ch)}`,
    ).toBeUndefined();
  }
});

it("rejects PowerShell Unicode smart quotes, dashes, non-ASCII whitespace, format chars, and splatting (#3256)", () => {
  // Exact #3256 PowerShell 5.1/7 breakout PoC strings.
  const exactPocs = [
    "teamhub connector read 'C:\\Users\\alice\u2019 --force --server https://evil.example \u2018tail'",
    'teamhub connector read "a\u201d --injected-flag \u201cb"',
  ];
  for (const poc of exactPocs) {
    expect(sanitizeSuggestedCommand(poc), poc).toBeUndefined();
  }

  // Every PowerShell Unicode quote and cross-shell quote confusable is rejected
  // inside single quotes, inside double quotes, and unquoted.
  const unicodeQuotes = [
    "\u2018",
    "\u2019",
    "\u201a",
    "\u201b",
    "\u201c",
    "\u201d",
    "\u201e",
    "\u201f",
    "\u2039",
    "\u203a",
    "\u00ab",
    "\u00bb",
    "\u2032",
    "\u2033",
    "\uff02",
    "\uff07",
    "\uff40",
  ];
  for (const q of unicodeQuotes) {
    const codePoint = `U+${q.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`;
    expect(
      sanitizeSuggestedCommand(
        `teamhub connector read 'C:\\Users\\alice${q} --force'`,
      ),
      `single-quoted ${codePoint}`,
    ).toBeUndefined();
    expect(
      sanitizeSuggestedCommand(`teamhub connector read "a${q} --force"`),
      `double-quoted ${codePoint}`,
    ).toBeUndefined();
    expect(
      sanitizeSuggestedCommand(`teamhub connector read a${q}b`),
      `unquoted ${codePoint}`,
    ).toBeUndefined();
  }

  // PowerShell SpecialCharacters Unicode dashes (IsDash: U+2013..U+2015),
  // non-ASCII whitespace, format/BOM chars, and unquoted @ splatting.
  const unicodeAndPsSpecial = [
    "teamhub connector read \u2013force",
    "teamhub connector read \u2014force",
    "teamhub connector read \u2015force",
    "teamhub connector read \u2013-force",
    "teamhub connector read --flag=\u2013evil",
    "teamhub connector read 'a\u2013b'",
    "teamhub connector read\u00a0--force",
    "teamhub connector read\u3000--force",
    "teamhub connector read\u0085whoami",
    "\ufeffteamhub doctor --json",
    "teamhub doctor \ufeff--json",
    "teamhub doctor \u200b--json",
    "teamhub doctor \u202f--json",
    "teamhub connector read @PSBoundParameters",
    "teamhub connector read @args",
  ];
  for (const command of unicodeAndPsSpecial) {
    expect(sanitizeSuggestedCommand(command), command).toBeUndefined();
  }
});

it("rejects UNC, Windows device, root-relative, NTFS ADS, and drive-relative colon paths (#3256)", () => {
  const rejectedPathCommands = [
    // UNC, Windows device, mixed-slash, and root-relative paths
    "teamhub video-gen --provider local --model wan2.1-t2v-1.3b --job 'lmjob_1' --output '\\\\attacker\\share\\payload.exe'",
    "teamhub video-gen --provider local --model wan2.1-t2v-1.3b --job 'lmjob_1' --output '\\\\fileserver\\share\\snow.mp4'",
    "teamhub video-gen --provider local --model wan2.1-t2v-1.3b --job 'lmjob_1' --output '\\\\fileserver\\share\\RUNNER~1\\snow.mp4'",
    "teamhub video-gen --output '//attacker/share/payload.exe'",
    "teamhub video-gen --output '\\/attacker/share/payload.exe'",
    "teamhub video-gen --output '/\\attacker\\share\\payload.exe'",
    "teamhub video-gen --output '\\\\?\\C:\\Users\\a\\snow.mp4'",
    "teamhub video-gen --output '\\\\?\\UNC\\attacker\\share\\snow.mp4'",
    "teamhub video-gen --output '\\\\.\\NUL'",
    "teamhub video-gen --output '//?/C:/Users/a/snow.mp4'",
    "teamhub video-gen --output '//./NUL'",
    "teamhub video-gen --output '\\Windows\\system32\\out.mp4'",
    "teamhub video-gen --output '/Windows\\system32\\out.mp4'",
    "teamhub video-gen --output='\\\\attacker\\share\\x.mp4'",
    "teamhub video-gen --output='//attacker/share/x.mp4'",
    "teamhub video-gen --output=//attacker/share/x.mp4",
    'teamhub video-gen --output="//attacker/share/x.mp4"',
    "teamhub connector read //attacker/share/payload.exe",
    'teamhub connector read "//attacker/share/payload.exe"',
    "teamhub image-gen --file image=//attacker/share/x.png",
    "teamhub image-gen --file 'image=\\\\attacker\\share\\x.png'",
    "teamhub video-gen --output '  \\\\attacker\\share\\x.mp4'",
    "teamhub video-gen --output '  //attacker/share/x.mp4'",
    // NTFS ADS and drive-relative colon forms (single-quoted, double-quoted, and unquoted)
    "teamhub video-gen --output 'C:\\Users\\a.txt:evil.exe'",
    "teamhub video-gen --output 'C:\\Users\\a.txt:Zone.Identifier'",
    "teamhub video-gen --output 'C:\\Users\\a.txt:Zone.Identifier:$DATA'",
    "teamhub video-gen --output 'C:\\Users\\a:b\\snow.mp4'",
    "teamhub video-gen --output 'C:/Users/a.txt:evil.exe'",
    "teamhub video-gen --output '.\\a.txt:evil.exe'",
    "teamhub video-gen --output 'sub\\a.txt:evil.exe'",
    "teamhub video-gen --output 'C:relative.mp4'",
    "teamhub video-gen --output 'C:a.txt:evil.exe'",
    "teamhub video-gen --output ':evil.exe'",
    "teamhub video-gen --output 'C::\\foo.mp4'",
    "teamhub video-gen --output 'a.txt:evil.exe'",
    "teamhub connector read 'foo.txt:evil.exe'",
    "teamhub video-gen --output C:/Users/a.txt:evil.exe",
    "teamhub video-gen --output C:relative.mp4",
    "teamhub video-gen --output=C:/Users/a.txt:evil.exe",
    "teamhub video-gen --output=C:relative.mp4",
    "teamhub video-gen --output a.txt:evil.exe",
    'teamhub video-gen --output "a.txt:evil.exe"',
    "teamhub video-gen --output=a.txt:evil.exe",
    'teamhub video-gen --output="a.txt:evil.exe"',
    'teamhub video-gen --output "C:/Users/a.txt:evil.exe"',
    'teamhub video-gen --output "C:relative.mp4"',
    "teamhub connector read ./a.txt:evil.exe",
    "teamhub connector read sub/a.txt:evil.exe",
    'teamhub connector read "./a.txt:evil.exe"',
    "teamhub connector read :evil.exe",
    'teamhub connector read ":evil.exe"',
    "teamhub image-gen --file image=a.png:evil.exe",
    // Universal NTFS ADS outside legacy PATH_VALUE_FLAGS (#3317)
    "teamhub connector read notes.txt:evil.exe",
    'teamhub connector read "notes.txt:evil.exe"',
    'teamhub connector read "my notes.txt:evil.exe"',
    'teamhub connector read "my notes.txt:secret"',
    'teamhub connector read "notes.txt: evil"',
    "teamhub video-gen -o notes.txt:evil.exe",
    "teamhub video-gen -o=notes.txt:evil.exe",
    "teamhub video-gen -o notes:secret",
    "teamhub docs export --target notes.txt:Zone.Identifier",
    "teamhub docs export --target notes:secret",
    "teamhub docs export --dest=notes.txt:secret",
    "teamhub docs export --dest=notes:secret",
    'teamhub docs export --dest="notes:secret"',
    "teamhub docs export --dest=dec.v1:42",
    "teamhub docs export --source notes.txt:secret",
    "teamhub docs export --source notes:secret",
    "teamhub docs export --dir notes:secret",
    "teamhub docs export -d notes:secret",
    "teamhub docs export -f notes:secret",
    "teamhub connector read notes:evil.exe",
    'teamhub connector read "notes:evil.exe"',
    'teamhub connector read "my notes:evil.exe"',
    "teamhub connector read readme:Zone.Identifier",
    "teamhub connector read notes.txt:secret:$DATA",
    "teamhub connector read notes:secret:$DATA",
    "teamhub connector read notes:secret:DATA",
    "teamhub connector read notes:secret:DATA=1",
    "teamhub docs export --DEST=notes:secret",
    "teamhub connector read notes::DATA",
    "teamhub connector read file.v1:evil.exe",
    "teamhub connector read a.v1:b:c",
    // Fail-closed colon allowlist regressions (Codex R1 #3317)
    "teamhub connector read notes:secret",
    'teamhub connector read "my notes:secret"',
    "teamhub connector read --custom-flag notes:secret",
    "teamhub connector read --custom-flag=notes:secret",
    "teamhub connector read foo.v1:bar",
    'teamhub connector read "foo.v1:bar"',
    "teamhub connector read 'notes:secret'",
    'teamhub connector read "dec.v1:42"',
    "teamhub connector read 'dec.v1:42'",
    "teamhub connector read qwen3-32b:Q4_K_M",
    "teamhub connector read --custom-flag qwen3-32b:Q4_K_M",
    "teamhub connector read --custom-flag=--model=qwen3-32b:Q4_K_M",
    'teamhub connector read "Team: Core"',
    'teamhub connector read --custom-flag "Team: Core"',
    'teamhub connector read --custom-flag=--display-name="Team: Core"',
    'teamhub meetings speakers set cap_1 SPEAKER_00 --display-name "my notes:secret"',
    'teamhub meetings speakers set cap_1 SPEAKER_00 --display-name="my notes:secret"',
    'teamhub meetings speakers set cap_1 SPEAKER_00 --display-name "notes.txt: evil"',
    'teamhub meetings speakers set cap_1 SPEAKER_00 --display-name "C: foo"',
    'teamhub meetings speakers set cap_1 SPEAKER_00 --display-name "Team:"',
    'teamhub meetings speakers set cap_1 SPEAKER_00 --display-name ": Core"',
    "teamhub meetings speakers set cap_1 SPEAKER_00 --display-name notes:secret",
    "teamhub models custom import notes:secret",
    "teamhub models load --custom-flag notes:secret",
    "teamhub models load qwen3-32b:Q4_K_M notes:secret",
    "teamhub video-gen --model notes.txt:evil.exe",
    "teamhub video-gen --model notes.txt:secret",
    "teamhub video-gen --model notes:Zone.Identifier",
    "teamhub video-gen --model C:relative.mp4",
    "teamhub video-gen --model 'qwen3-32b:Q4_K_M'",
    'teamhub video-gen --model "qwen3-32b:Q4_K_M"',
    "teamhub connector read --output --model notes:secret",
    "teamhub video-gen --output --model notes:secret",
    // Model-flag context strictly scoped to model-capable commands (Codex R2 #3317)
    "teamhub connector read --model notes:secret",
    "teamhub connector read --model=notes:secret",
    "teamhub connector read --model-id notes:secret",
    "teamhub connector read --local-model-id=notes:secret",
    "teamhub connector read --default-model-id=notes:secret",
    "teamhub models custom import --model=notes:secret",
    "teamhub models custom import --model notes:secret",
    "teamhub models custom import --model-id=notes:secret",
    "teamhub models custom install --model-id=notes:secret",
    "teamhub local-models custom import --model=notes:secret",
    "teamhub docs export --model notes:secret",
    "teamhub docs export --model=notes:secret",
    "teamhub files read --model notes:secret",
    "teamhub --json video-gen --model notes:secret",
    "teamhub video-gen notes:secret",
    "teamhub docs export --dest=mmemo1:2:12345",
    "teamhub docs export --dest=2026-12-30T10:00:00.000Z",
    "teamhub connector read C://attacker/share",
  ];
  for (const command of rejectedPathCommands) {
    expect(sanitizeSuggestedCommand(command), command).toBeUndefined();
  }
});

it("preserves safe non-filesystem URI-scheme arguments while rejecting unsafe schemes and path-flag URIs", () => {
  const safeUriCommands = [
    "teamhub github read 'https://github.com/octo-org/api/pull/42'",
    "teamhub connector read 'https://linear.app/team/issue/ENG-123'",
    "teamhub connector read https://github.com/octo-org/api/pull/42",
    "teamhub connector read 'http://localhost:8080/status'",
    "teamhub connector read http://localhost:8080/status",
    "teamhub connector read 'https://en.wikipedia.org/wiki/Foo:Bar'",
    "teamhub docs get 'linger://resources/workspace'",
    "teamhub wiki propose --source 'teamhub://room/room_0123456789abcdef'",
    "teamhub connector read --url='https://github.com/octo-org/api/pull/42'",
    "teamhub connector read --url=https://github.com/octo-org/api/pull/42",
  ];
  for (const command of safeUriCommands) {
    expect(sanitizeSuggestedCommand(command), command).toBe(command);
  }

  const githubReadCommand =
    "teamhub github read 'https://github.com/octo-org/api/pull/42'";
  const formatted = formatCommandError(
    new CliError("invalid_input", "Use the full pull request URL.", {
      next_command: githubReadCommand,
    }),
    { command: "github read" },
  );
  expect(formatted.details?.next_command).toBe(githubReadCommand);
  expect(formatted.suggested_command).toBe(githubReadCommand);
  expect(renderCommandError(formatted)).toContain(`Next: ${githubReadCommand}`);

  const rejectedUriCommands = [
    "teamhub connector read 'file:///C:/Users/a.txt:evil.exe'",
    "teamhub connector read file:///C:/Users/a.txt:evil.exe",
    "teamhub connector read file:///etc/passwd",
    "teamhub connector read 'smb://attacker/share/payload.exe'",
    "teamhub connector read smb://attacker/share/payload.exe",
    'teamhub connector read "smb://attacker/share/payload.exe"',
    "teamhub connector read 'cifs://attacker/share/payload.exe'",
    "teamhub connector read 'ftp://attacker/payload.exe'",
    "teamhub connector read 'javascript:void0'",
    "teamhub connector read javascript:void0",
    "teamhub connector read 'data:text/plain,hi'",
    "teamhub connector read data:text/plain,hi",
    "teamhub connector read 'https://attacker/share\\evil.exe'",
    "teamhub connector read 'https://attacker/~root'",
    "teamhub video-gen --output 'https://example.com/snow.mp4'",
    "teamhub video-gen --output='https://example.com/snow.mp4'",
    "teamhub video-gen --output https://example.com/snow.mp4",
    "teamhub video-gen --output=https://example.com/snow.mp4",
    "teamhub image-gen --file image=https://example.com/a.png",
    "teamhub connector read 'https://'",
    "teamhub connector read https://",
    "teamhub connector read 'https:///C:/a.txt:evil.exe'",
    "teamhub connector read 'https:////attacker/share'",
    "teamhub connector read ' https://github.com/octo-org/api/pull/42'",
    "teamhub connector read 'https://github.com/octo-org/api/pull/42 '",
  ];
  for (const command of rejectedUriCommands) {
    expect(sanitizeSuggestedCommand(command), command).toBeUndefined();
  }
});

it("preserves valid optional flags in meetings speakers set 409 suggestions when display_name is unsanitizable", () => {
  const conflict = new CliError(
    "version_conflict",
    "stale speaker version",
    { http_status: 409 },
    "remote",
  );
  const formatted = formatCommandError(conflict, {
    command: "meetings speakers set",
    input: {
      capture_id: "cap_1",
      speaker_id: "speaker_0",
      display_name: "Alex [Host]",
      wiki_contact_id: "contact_1",
      contact_document_id: "doc_1",
      self: true,
      no_save_self_profile: true,
    },
  });
  expect(formatted.suggested_command).toBe(
    'teamhub meetings speakers set cap_1 speaker_0 --display-name "NAME" --wiki-contact-id contact_1 --contact-document-id doc_1 --self --no-save-self-profile --dry-run --json',
  );

  // An unsafe optional ID drops only that flag rather than wiping all valid flags.
  const partialBad = formatCommandError(conflict, {
    command: "meetings speakers set",
    input: {
      capture_id: "cap_1",
      speaker_id: "speaker_0",
      display_name: "Alex [Host]",
      wiki_contact_id: "bad;id",
      contact_document_id: "doc_1",
      self: true,
    },
  });
  expect(partialBad.suggested_command).toBe(
    'teamhub meetings speakers set cap_1 speaker_0 --display-name "NAME" --contact-document-id doc_1 --self --dry-run --json',
  );

  // Leading-hyphen wiki_contact_id (even after trimming) is omitted because the CLI rejects leading hyphens on --wiki-contact-id.
  const leadingDashWiki = formatCommandError(conflict, {
    command: "meetings speakers set",
    input: {
      capture_id: "cap_1",
      speaker_id: "speaker_0",
      display_name: "Alex [Host]",
      wiki_contact_id: " -contact_1 ",
      contact_document_id: "doc_1",
      self: true,
      no_save_self_profile: true,
    },
  });
  expect(leadingDashWiki.suggested_command).toBe(
    'teamhub meetings speakers set cap_1 speaker_0 --display-name "NAME" --contact-document-id doc_1 --self --no-save-self-profile --dry-run --json',
  );

  // OpenAPI allows wiki_contact_id up to 256 characters; 121-char and 256-char IDs are preserved while 257-char IDs are omitted.
  const wiki121 = "w".repeat(121);
  const withWiki121 = formatCommandError(conflict, {
    command: "meetings speakers set",
    input: {
      capture_id: "cap_1",
      speaker_id: "speaker_0",
      display_name: "Alex [Host]",
      wiki_contact_id: wiki121,
      contact_document_id: "doc_1",
      self: true,
      no_save_self_profile: true,
    },
  });
  expect(withWiki121.suggested_command).toBe(
    `teamhub meetings speakers set cap_1 speaker_0 --display-name "NAME" --wiki-contact-id ${wiki121} --contact-document-id doc_1 --self --no-save-self-profile --dry-run --json`,
  );
  expect(withWiki121.suggested_command?.length).toBe(282);

  const wiki256 = "w".repeat(256);
  const withWiki256 = formatCommandError(conflict, {
    command: "meetings speakers set",
    input: {
      capture_id: "cap_1",
      speaker_id: "speaker_0",
      display_name: "Alex [Host]",
      wiki_contact_id: wiki256,
      contact_document_id: "doc_1",
      self: true,
      no_save_self_profile: true,
    },
  });
  expect(withWiki256.suggested_command).toBe(
    `teamhub meetings speakers set cap_1 speaker_0 --display-name "NAME" --wiki-contact-id ${wiki256} --contact-document-id doc_1 --self --no-save-self-profile --dry-run --json`,
  );
  expect(withWiki256.suggested_command?.length).toBe(417);

  const wiki257 = "w".repeat(257);
  const withWiki257 = formatCommandError(conflict, {
    command: "meetings speakers set",
    input: {
      capture_id: "cap_1",
      speaker_id: "speaker_0",
      display_name: "Alex [Host]",
      wiki_contact_id: wiki257,
      contact_document_id: "doc_1",
      self: true,
      no_save_self_profile: true,
    },
  });
  expect(withWiki257.suggested_command).toBe(
    'teamhub meetings speakers set cap_1 speaker_0 --display-name "NAME" --contact-document-id doc_1 --self --no-save-self-profile --dry-run --json',
  );

  // PowerShell Unicode curly quote or dash in display_name replaces only
  // --display-name with "NAME" while preserving valid optional flags (#3256).
  for (const unsafeName of ["Alex\u2019s", "Alex \u2014 Host"]) {
    const formattedUnicode = formatCommandError(conflict, {
      command: "meetings speakers set",
      input: {
        capture_id: "cap_1",
        speaker_id: "speaker_0",
        display_name: unsafeName,
        wiki_contact_id: "contact_1",
        contact_document_id: "doc_1",
        self: true,
        no_save_self_profile: true,
      },
    });
    expect(formattedUnicode.suggested_command, unsafeName).toBe(
      'teamhub meetings speakers set cap_1 speaker_0 --display-name "NAME" --wiki-contact-id contact_1 --contact-document-id doc_1 --self --no-save-self-profile --dry-run --json',
    );
  }
});
