import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { CommandApproval } from "./command-definition.js";
import { formatCommandError, templatedErrorCodes } from "./command-errors.js";
import {
  commandManifest,
  explicitNonReadOnlyCommandApprovals,
  resolveCommandApproval,
  resolveCommandApprovalForArgs,
  resolveCommandJudgeFlags,
} from "./command-manifest.js";
import type { TeamHubConfig } from "./config.js";
import { commandDefinitions, unknownCommand } from "./domain-commands.js";
import { CliError, type ErrorCode } from "./errors.js";
import { createTeamHubClient } from "./http-client.js";

const NETWORK_ERROR_CODE_RE =
  /^(?:E[A-Z0-9_]{2,32}|UND_ERR_[A-Z0-9_]{2,32}|ERR_TLS_[A-Z0-9_]{2,48}|CERT_[A-Z0-9_]{2,48}|DEPTH_[A-Z0-9_]{2,48}|SELF_SIGNED_[A-Z0-9_]{2,48})$/u;

const headerTokenArb = fc.stringMatching(/^[A-Za-z0-9._:-]{1,32}$/);

const scopeArb = fc.record({
  kind: fc.constantFrom(
    "room" as const,
    "task" as const,
    "document" as const,
    "thread" as const,
    "look_around" as const,
  ),
  id: headerTokenArb,
});

describe("teamhub-cli property invariants (0ec2159c9, 1ca578d95, 780b7adf7, 9b702999b)", () => {
  describe("teamhub-cli-remote-error-message-issue-branching (0ec2159c9)", () => {
    it("never echoes remote prose, branches invalid_request/invalid_input on issues emptiness, and branches version_conflict on 'docs ' prefix", () => {
      const codeArb = fc.oneof(
        fc.constantFrom(...templatedErrorCodes),
        fc.constant("invalid_request"),
        fc.constant("invalid_input"),
        fc.constant("version_conflict"),
        fc.constantFrom(
          "toString",
          "constructor",
          "__proto__",
          "unknown_remote_code",
        ),
        fc.string({ minLength: 1, maxLength: 32 }),
      );
      const commandArb = fc.oneof(
        fc.constant(undefined),
        fc.constant("docs"),
        fc.constant("docs-extra"),
        fc
          .string({ minLength: 0, maxLength: 24 })
          .map((suffix) => `docs ${suffix}`),
        fc
          .string({ minLength: 0, maxLength: 24 })
          .filter((value) => !value.startsWith("docs ")),
      );
      const issuesArb = fc.oneof(
        fc.constant(undefined),
        fc.constant([]),
        fc.constant("not-an-array"),
        fc.array(
          fc.record({
            path: fc.string({ minLength: 1, maxLength: 16 }),
            code: fc.string({ minLength: 1, maxLength: 16 }),
            message: fc.string({ minLength: 1, maxLength: 32 }),
          }),
          { minLength: 1, maxLength: 4 },
        ),
      );
      const sentinelProseArb = fc
        .stringMatching(/^[a-z0-9]{12,24}$/)
        .map((id) => `REMOTE_SECRET_PROSE_${id}`);

      fc.assert(
        fc.property(
          codeArb,
          commandArb,
          issuesArb,
          sentinelProseArb,
          (code, command, issues, remoteProse) => {
            const details: Record<string, unknown> =
              issues === undefined ? {} : { issues };
            const error = new CliError(
              code as ErrorCode,
              remoteProse,
              details,
              "remote",
            );
            const formatted = formatCommandError(error, { command });
            const hasIssues = Array.isArray(issues) && issues.length > 0;

            expect(formatted.message).not.toContain(remoteProse);

            if (code === "invalid_request") {
              expect(formatted.message).toBe(
                hasIssues
                  ? "TeamHub rejected the request; see the issues, or check this command's --help and --schema."
                  : "TeamHub rejected the request; check this command's --help and --schema.",
              );
            } else if (code === "invalid_input") {
              expect(formatted.message).toBe(
                hasIssues
                  ? "TeamHub rejected the input; see the issues, or check this command's --help and --schema."
                  : "TeamHub rejected the input; check this command's --help and --schema.",
              );
            } else if (code === "version_conflict") {
              expect(formatted.message).toBe(
                command?.startsWith("docs ")
                  ? "The Document changed. Preserve local changes, download a fresh copy to a different path, and merge before retrying."
                  : "The resource changed since it was read; read it again before retrying.",
              );
            }
          },
        ),
        { numRuns: 300 },
      );
    });
  });

  describe("teamhub-cli-run-token-header-suppression (1ca578d95)", () => {
    it("suppresses mutable context/run headers iff token starts with th_run_ and rejects unsafe endpoints before fetch", async () => {
      const tokenArb = fc.oneof(
        headerTokenArb.map((suffix) => `th_run_${suffix}`),
        headerTokenArb.filter((value) => !value.startsWith("th_run_")),
      );

      await fc.assert(
        fc.asyncProperty(
          tokenArb,
          fc.option(scopeArb, { nil: undefined }),
          fc.option(headerTokenArb, { nil: undefined }),
          fc.stringMatching(/^[a-z0-9_-]{1,20}$/),
          async (token, scope, runId, endpointTail) => {
            let capturedHeaders: Headers | undefined;
            const mockFetch = vi.fn<typeof fetch>(async (_input, init) => {
              capturedHeaders = new Headers(init?.headers);
              return new Response(JSON.stringify({ ok: true }), {
                status: 200,
              });
            });
            const config: TeamHubConfig = {
              url: "https://teamhub.example.test",
              token,
              ...(scope ? { scope } : {}),
              ...(runId ? { runId } : {}),
              identityKey: "id-key",
            };
            const client = createTeamHubClient(config, { fetch: mockFetch });
            await client.request(`/api/agent/v1/${endpointTail}`);

            expect(mockFetch).toHaveBeenCalledTimes(1);
            expect(capturedHeaders?.get("authorization")).toBe(
              `Bearer ${token}`,
            );
            if (token.startsWith("th_run_")) {
              expect(capturedHeaders?.get("x-teamhub-context-kind")).toBeNull();
              expect(capturedHeaders?.get("x-teamhub-context-id")).toBeNull();
              expect(capturedHeaders?.get("x-teamhub-run-id")).toBeNull();
            } else {
              expect(capturedHeaders?.get("x-teamhub-context-kind")).toBe(
                scope?.kind ?? null,
              );
              expect(capturedHeaders?.get("x-teamhub-context-id")).toBe(
                scope?.id ?? null,
              );
              expect(capturedHeaders?.get("x-teamhub-run-id")).toBe(
                runId ?? null,
              );
            }
          },
        ),
        { numRuns: 150 },
      );

      const unsafeEndpointArb = fc.oneof(
        fc
          .string({ minLength: 0, maxLength: 40 })
          .filter((value) => !value.startsWith("/api/agent/v1/")),
        fc
          .stringMatching(/^[a-z0-9_-]{1,12}$/)
          .map((s) => `/api/agent/v1/${s}\\x`),
        fc
          .stringMatching(/^[a-z0-9_-]{1,12}$/)
          .map((s) => `/api/agent/v1/${s}#frag`),
        fc
          .stringMatching(/^[a-z0-9_-]{1,12}$/)
          .map((s) => `/api/agent/v1/${s}/../admin`),
        fc
          .constantFrom("%2e", "%2E", "%2f", "%2F", "%5c", "%5C")
          .map((enc) => `/api/agent/v1/items/${enc}/secret`),
      );

      await fc.assert(
        fc.asyncProperty(unsafeEndpointArb, async (endpoint) => {
          const mockFetch = vi.fn<typeof fetch>();
          const client = createTeamHubClient(
            {
              url: "https://teamhub.example.test",
              token: "th_run_secret",
              identityKey: "id-key",
            },
            { fetch: mockFetch },
          );
          await expect(client.request(endpoint)).rejects.toMatchObject({
            code: "invalid_input",
          });
          expect(mockFetch).not.toHaveBeenCalled();
        }),
        { numRuns: 150 },
      );
    });
  });

  describe("teamhub-cli-manifest-fail-closed-approval (780b7adf7)", () => {
    it("respects explicit approval, own-property allowlist, readOnly allow, and fail-closed judge default", () => {
      const allowlistCommands = Object.keys(
        explicitNonReadOnlyCommandApprovals,
      ).map((name) => name.split(" "));
      const safeWordArb = fc
        .stringMatching(/^[a-z][a-z0-9-]{0,12}$/)
        .filter((word) => !(word in Object.prototype));
      const commandPartsArb = fc.oneof(
        fc.constantFrom(...allowlistCommands),
        fc.array(safeWordArb, { minLength: 1, maxLength: 3 }),
      );
      const approvalArb = fc.option(
        fc.constantFrom<CommandApproval>("allow", "confirm", "judge"),
        { nil: undefined },
      );

      fc.assert(
        fc.property(
          commandPartsArb,
          fc.boolean(),
          approvalArb,
          (command, readOnly, approval) => {
            const actual = resolveCommandApproval({
              command,
              readOnly,
              ...(approval !== undefined ? { approval } : {}),
            });
            const joined = command.join(" ");
            const expected: CommandApproval =
              approval !== undefined
                ? approval
                : Object.hasOwn(explicitNonReadOnlyCommandApprovals, joined)
                  ? explicitNonReadOnlyCommandApprovals[joined]!
                  : readOnly
                    ? "allow"
                    : "judge";
            expect(actual).toBe(expected);
          },
        ),
        { numRuns: 200 },
      );

      const manifest = commandManifest();
      expect(manifest.schema_version).toBe(2);
      expect(manifest.commands).toHaveLength(commandDefinitions.length);
      for (let i = 0; i < commandDefinitions.length; i += 1) {
        const judgeFlags = resolveCommandJudgeFlags(commandDefinitions[i]!);
        expect(manifest.commands[i]).toEqual({
          command: commandDefinitions[i]!.command,
          approval: resolveCommandApproval(commandDefinitions[i]!),
          ...(judgeFlags.length ? { judge_flags: judgeFlags } : {}),
        });
      }

      // Property invariant: --precheck anywhere in argv ALWAYS forces "judge"
      // for automation/routine create and update.
      const precheckCmdArb = fc.constantFrom(
        ["automation", "create"],
        ["automation", "update"],
        ["routine", "create"],
        ["routine", "update"],
      );
      const fillerArgArb = fc.array(
        fc.constantFrom(
          "--name",
          "Nightly",
          "--in",
          "30m",
          "--content",
          "Check",
          "-",
          "--no-precheck",
        ),
        { maxLength: 6 },
      );
      const precheckFormArb = fc.constantFrom(
        ["--precheck", "echo hi"],
        ["--precheck=echo hi"],
        ["--PRECHECK", "curl https://example.com"],
        ["--Precheck=test -f /tmp/x"],
      );
      fc.assert(
        fc.property(
          precheckCmdArb,
          fillerArgArb,
          fillerArgArb,
          precheckFormArb,
          (cmd, before, after, precheckTokens) => {
            const def = commandDefinitions.find(
              (item) => item.command.join(" ") === cmd.join(" "),
            )!;
            expect(def).toBeDefined();
            expect(
              resolveCommandApprovalForArgs(def, [
                ...before,
                ...precheckTokens,
                ...after,
              ]),
            ).toBe("judge");
          },
        ),
        { numRuns: 100 },
      );
    });

    it("resolveCommandApproval ignores inherited Object.prototype properties and fails closed to 'judge' (780b7adf7)", () => {
      // Confirmed shrunk counterexample: ["toString", false]
      // explicitNonReadOnlyCommandApprovals[definition.command.join(" ")] lacks Object.hasOwn(),
      // so Object.prototype keys return [Function toString] / Object.prototype instead of "judge".
      const protoNameArb = fc.constantFrom(
        "toString",
        "valueOf",
        "constructor",
        "hasOwnProperty",
        "__proto__",
      );

      fc.assert(
        fc.property(protoNameArb, fc.boolean(), (name, readOnly) => {
          const actual = resolveCommandApproval({
            command: [name],
            readOnly,
          });
          expect(actual).toBe(readOnly ? "allow" : "judge");
        }),
        { numRuns: 20 },
      );
    });
  });

  describe("teamhub-cli-unknown-command-option-sanitization (9b702999b)", () => {
    const EMPTY_UNKNOWN_COMMAND_RE =
      /^Unknown command ""\.(?: Run teamhub --help for the command list\.)?$/;

    it("always returns usage CliError, never emits empty Unknown command, and sanitizes/caps unknown options", () => {
      const controlCharArb = fc.constantFrom(
        "\x00",
        "\x07",
        "\x1b",
        "\x1b[31m",
        "\r",
        "\n",
        "\t",
        "\x7f",
        "\u0085",
      );
      const tokenArb = fc.oneof(
        fc.constant(""),
        fc.constant("   "),
        fc.string({ minLength: 1, maxLength: 30 }),
        fc
          .array(
            fc.oneof(
              fc.string({ minLength: 1, maxLength: 16 }),
              controlCharArb,
              fc.constant("\u4e2d\u6587"),
            ),
            { minLength: 1, maxLength: 10 },
          )
          .map((parts) => `-${parts.join("")}`),
        fc
          .array(
            fc.oneof(
              fc.string({ minLength: 1, maxLength: 16 }),
              controlCharArb,
            ),
            { minLength: 1, maxLength: 10 },
          )
          .map((parts) => `--${parts.join("")}`),
      );

      fc.assert(
        fc.property(
          fc.array(tokenArb, { minLength: 0, maxLength: 6 }),
          (args) => {
            const error = unknownCommand(args);
            expect(error).toBeInstanceOf(CliError);
            expect(error.code).toBe("usage");
            expect(error.message).not.toMatch(EMPTY_UNKNOWN_COMMAND_RE);

            const firstFlagIdx = args.findIndex((arg) => arg.startsWith("-"));
            const wordsBeforeFlag = args.slice(
              0,
              firstFlagIdx < 0 ? args.length : firstFlagIdx,
            );
            if (wordsBeforeFlag.join(" ").trim() === "") {
              const firstToken = args.find((arg) => arg.trim().length > 0);
              if (firstToken?.startsWith("-")) {
                const match =
                  /^Unknown option "(.*)"\. Run teamhub --help for the command list\.$/u.exec(
                    error.message,
                  );
                expect(match).not.toBeNull();
                const shown = match![1]!;
                expect(/\p{Cc}/u.test(shown)).toBe(false);
                expect(shown.length).toBeLessThanOrEqual(40);
                expect(shown).toBe(
                  firstToken.replace(/\p{Cc}/gu, "").slice(0, 40),
                );
              } else {
                expect(error.message).toBe(
                  "No command given. Run teamhub --help for the command list.",
                );
              }
            } else {
              const match =
                /^Unknown command "([\s\S]+)"\.(?: Run teamhub --help for the command list\.)?$/u.exec(
                  error.message,
                );
              expect(match).not.toBeNull();
              expect(match![1]!.trim().length).toBeGreaterThan(0);
            }
          },
        ),
        { numRuns: 300 },
      );
    });

    it("accepts non-empty tokens beginning with quote-dot while still rejecting truly empty Unknown command messages", () => {
      const error = unknownCommand(['". ']);
      expect(error).toBeInstanceOf(CliError);
      expect(error.code).toBe("usage");
      expect(error.message).toBe(
        'Unknown command "".". Run teamhub --help for the command list.',
      );
      expect(error.message).not.toMatch(EMPTY_UNKNOWN_COMMAND_RE);

      expect('Unknown command "".').toMatch(EMPTY_UNKNOWN_COMMAND_RE);
      expect(
        'Unknown command "". Run teamhub --help for the command list.',
      ).toMatch(EMPTY_UNKNOWN_COMMAND_RE);
    });
  });

  describe("teamhub-cli-connection-error-origin-redaction-and-code-extraction (9b702999b)", () => {
    it("redacts URL credentials/path/query/fragment, omits non-http(s)/malformed origins, handles cyclic error graphs, and filters codes within depth <= 4", async () => {
      const secretTokenArb = fc
        .stringMatching(/^[a-z0-9]{10,16}$/)
        .map((s) => `SEC_${s}`);

      const urlScenarioArb = fc.oneof(
        fc
          .record({
            protocol: fc.constantFrom("http:", "https:"),
            host: fc.constantFrom(
              "teamhub.internal:8443",
              "127.0.0.1:9000",
              "api.example.test",
            ),
            user: secretTokenArb,
            pass: secretTokenArb,
            pathSeg: secretTokenArb,
            queryVal: secretTokenArb,
            fragVal: secretTokenArb,
          })
          .map((parts) => ({
            rawUrl: `${parts.protocol}//${parts.user}:${parts.pass}@${parts.host}/${parts.pathSeg}?k=${parts.queryVal}#${parts.fragVal}`,
            expectedOrigin: `${parts.protocol}//${parts.host}`,
            forbiddenSubstrings: [
              parts.user,
              parts.pass,
              parts.pathSeg,
              parts.queryVal,
              parts.fragVal,
            ],
          })),
        fc
          .constantFrom(
            "ftp://user:pass@ftp.example.test/path",
            "file:///etc/passwd",
            "ws://127.0.0.1:8080/ws",
            "not a valid url :::://",
            "",
          )
          .map((rawUrl) => ({
            rawUrl,
            expectedOrigin: undefined as string | undefined,
            forbiddenSubstrings: ["ftp.example.test", "passwd", "127.0.0.1"],
          })),
      );

      const validNetCodeArb = fc.constantFrom(
        "ECONNREFUSED",
        "ETIMEDOUT",
        "ENOTFOUND",
        "ECONNRESET",
        "UND_ERR_CONNECT_TIMEOUT",
        "ERR_TLS_CERT_ALTNAME_INVALID",
        "CERT_HAS_EXPIRED",
        "DEPTH_ZERO_SELF_SIGNED_CERT",
        "SELF_SIGNED_CERT_IN_CHAIN",
      );
      const invalidNetCodeArb = fc.constantFrom(
        "econnrefused",
        "E1",
        "CUSTOM_SECRET_CODE",
        "BAD CODE",
        "HTTP_500",
        "ERR_OTHER_STUFF",
      );

      interface ErrorNode extends Error {
        code?: unknown;
        cause?: unknown;
        errors?: unknown[];
      }

      const errorGraphArb = fc.oneof(
        fc
          .record({
            kind: fc.constant("chain" as const),
            depth: fc.integer({ min: 0, max: 7 }),
            code: fc.oneof(validNetCodeArb, invalidNetCodeArb),
            isTimeout: fc.boolean(),
            useAggregate: fc.boolean(),
          })
          .map((spec) => {
            const leaf: ErrorNode = Object.assign(new Error("leaf failure"), {
              code: spec.code,
            });
            if (spec.isTimeout) {
              leaf.name = "TimeoutError";
            }
            let current: ErrorNode = leaf;
            for (let i = 0; i < spec.depth; i += 1) {
              current = spec.useAggregate
                ? Object.assign(new Error(`agg-${i}`), { errors: [current] })
                : Object.assign(new Error(`wrap-${i}`), { cause: current });
            }
            const leafValidCode = NETWORK_ERROR_CODE_RE.test(spec.code)
              ? spec.code
              : spec.isTimeout
                ? "ETIMEDOUT"
                : undefined;
            const expectedCode = spec.depth <= 4 ? leafValidCode : undefined;
            return { error: current, expectedCode };
          }),
        fc.constantFrom("cause-cycle", "errors-cycle").map((cycleKind) => {
          const nodeA: ErrorNode = new Error("cycle-a");
          const nodeB: ErrorNode = new Error("cycle-b");
          if (cycleKind === "cause-cycle") {
            nodeA.cause = nodeB;
            nodeB.cause = nodeA;
          } else {
            nodeA.errors = [nodeB];
            nodeB.errors = [nodeA];
          }
          return {
            error: nodeA,
            expectedCode: undefined as string | undefined,
          };
        }),
      );

      await fc.assert(
        fc.asyncProperty(
          urlScenarioArb,
          errorGraphArb,
          async (urlSpec, errSpec) => {
            const mockFetch = vi.fn<typeof fetch>(async () => {
              throw errSpec.error;
            });
            const client = createTeamHubClient(
              {
                url: urlSpec.rawUrl,
                token: "th_run_token",
                identityKey: "id-key",
              },
              { fetch: mockFetch },
            );

            let caught: unknown;
            try {
              await client.request("/api/agent/v1/health");
            } catch (error) {
              caught = error;
            }

            expect(caught).toBeInstanceOf(CliError);
            const cliErr = caught as CliError;
            expect(cliErr.code).toBe("connection_failed");
            for (const secret of urlSpec.forbiddenSubstrings) {
              expect(cliErr.message).not.toContain(secret);
            }

            const expectedMessage =
              urlSpec.expectedOrigin && errSpec.expectedCode
                ? `Could not reach TeamHub at ${urlSpec.expectedOrigin} (${errSpec.expectedCode}).`
                : urlSpec.expectedOrigin
                  ? `Could not reach TeamHub at ${urlSpec.expectedOrigin}.`
                  : errSpec.expectedCode
                    ? `Could not reach TeamHub (${errSpec.expectedCode}).`
                    : "Could not reach TeamHub.";

            expect(cliErr.message).toBe(expectedMessage);
          },
        ),
        { numRuns: 200 },
      );
    });
  });
});
