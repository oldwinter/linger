import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { Ajv } from "ajv";
import addFormats from "ajv-formats";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli } from "./cli.js";
import {
  commandDefinitions,
  commandSchema,
  findCommand,
} from "./domain-commands.js";
import zhSynonyms from "./i18n/locales/zh-CN.synonyms.json" with { type: "json" };

const roots: string[] = [];

afterEach(async () => {
  await Promise.all(
    roots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

async function runOffline(args: readonly string[]) {
  const cwd = await mkdtemp(path.join(tmpdir(), "teamhub-capabilities-"));
  roots.push(cwd);
  const fetcher = vi.fn<typeof fetch>(async () => {
    throw new Error("offline test must never call fetch");
  });
  const stdout: string[] = [];
  const stderr: string[] = [];
  const code = await runCli(args, {
    cwd,
    // Intentionally empty credentials / nonexistent HOME to prove execution
    // completes before loadConfig() touches disk or environment secrets.
    env: { HOME: path.join(cwd, "missing-home") },
    fetch: fetcher,
    stdout: (text) => {
      stdout.push(text);
    },
    stderr: (text) => {
      stderr.push(text);
    },
  });
  return { code, stdout: stdout.join(""), stderr: stderr.join(""), fetcher };
}

describe("offline capabilities search", () => {
  it("runs before loadConfig with zero credentials and validates stdout against its output schema", async () => {
    const def = findCommand(["capabilities", "search"]);
    expect(def?.offline).toBe(true);
    const schemaDoc = await commandSchema(def!);
    const ajv = new Ajv({ strict: false, allErrors: true });
    addFormats.default(ajv);
    const validate = ajv.compile(schemaDoc.output_schema as object);

    const res = await runOffline(["capabilities", "search", "docs", "--json"]);
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    expect(res.fetcher).not.toHaveBeenCalled();

    const payload = JSON.parse(res.stdout) as {
      query: string;
      total_matches: number;
      matches: Array<{ command: string; schema_command: string }>;
    };
    expect(validate(payload), ajv.errorsText(validate.errors)).toBe(true);
    expect(payload.query).toBe("docs");
    expect(payload.total_matches).toBeGreaterThan(0);
    expect(payload.matches.some((m) => m.command === "docs get")).toBe(true);
  });

  it("bridges local image-gen and video-gen in both English and Chinese (via Unicode escapes)", async () => {
    const zhLocalImage = "\u672c\u5730\u751f\u56fe";
    const zhLocalVideo = "\u672c\u5730\u751f\u89c6\u9891";

    for (const query of ["local image", "mflux", zhLocalImage]) {
      const res = await runOffline(["capabilities", "search", query, "--json"]);
      expect(res.code, query).toBe(0);
      expect(res.stderr, query).toBe("");
      const payload = JSON.parse(res.stdout) as {
        matches: Array<{ command: string; recommended_invocation?: string }>;
      };
      const imageMatch = payload.matches.find((m) => m.command === "image-gen");
      expect(imageMatch, `expected image-gen for "${query}"`).toBeDefined();
      expect(imageMatch?.recommended_invocation).toContain("--provider local");
    }

    for (const query of ["local video", "wan2.1", zhLocalVideo]) {
      const res = await runOffline(["capabilities", "search", query, "--json"]);
      expect(res.code, query).toBe(0);
      expect(res.stderr, query).toBe("");
      const payload = JSON.parse(res.stdout) as {
        matches: Array<{ command: string; recommended_invocation?: string }>;
      };
      const videoMatch = payload.matches.find((m) => m.command === "video-gen");
      expect(videoMatch, `expected video-gen for "${query}"`).toBeDefined();
      expect(videoMatch?.recommended_invocation).toContain("--provider local");
    }
  });

  it("finds PR #604 wiki commands and docs commands using Chinese synonyms", async () => {
    const zhGarden = "\u77e5\u8bc6\u82b1\u56ed";
    const gardenRes = await runOffline([
      "capabilities",
      "search",
      zhGarden,
      "--json",
    ]);
    expect(gardenRes.code).toBe(0);
    const gardenPayload = JSON.parse(gardenRes.stdout) as {
      matches: Array<{ command: string }>;
    };
    expect(
      gardenPayload.matches.some((m) => m.command === "wiki export-garden"),
    ).toBe(true);

    const zhExportDoc = "\u5bfc\u51fa\u6587\u6863";
    const docRes = await runOffline([
      "capabilities",
      "search",
      zhExportDoc,
      "--domain",
      "docs",
      "--tier",
      "A",
      "--limit",
      "3",
      "--json",
    ]);
    expect(docRes.code).toBe(0);
    const docPayload = JSON.parse(docRes.stdout) as {
      domain: string;
      tier: string;
      matches: Array<{ command: string; domain: string; tier: string }>;
    };
    expect(docPayload.domain).toBe("docs");
    expect(docPayload.tier).toBe("A");
    expect(docPayload.matches.length).toBeLessThanOrEqual(3);
    expect(docPayload.matches.every((m) => m.domain === "docs")).toBe(true);
    expect(docPayload.matches.every((m) => m.tier === "A")).toBe(true);
  });

  it("keeps --help and --schema strictly English-only with zero Han characters", async () => {
    const helpRes = await runOffline(["capabilities", "search", "--help"]);
    expect(helpRes.code).toBe(0);
    expect(/\p{Script=Han}/u.test(helpRes.stdout)).toBe(false);

    const schemaRes = await runOffline([
      "capabilities",
      "search",
      "--schema",
      "--json",
    ]);
    expect(schemaRes.code).toBe(0);
    expect(/\p{Script=Han}/u.test(schemaRes.stdout)).toBe(false);
  });

  it("rejects empty queries, invalid --tier, and out-of-range --limit with exit code 2", async () => {
    const empty = await runOffline(["capabilities", "search", "   "]);
    expect(empty.code).toBe(2);

    const badTier = await runOffline([
      "capabilities",
      "search",
      "docs",
      "--tier",
      "Z",
    ]);
    expect(badTier.code).toBe(2);

    const badLimit = await runOffline([
      "capabilities",
      "search",
      "docs",
      "--limit",
      "99",
    ]);
    expect(badLimit.code).toBe(2);
  });

  it("renders readable text output and executes warm searches under 15ms", async () => {
    // Prime the lazy capabilities-index chunk once.
    const warmup = await runOffline(["capabilities", "search", "local image"]);
    expect(warmup.code).toBe(0);
    expect(warmup.stdout).toContain("image-gen");
    expect(warmup.stdout).toContain("--provider local");

    const cwd = await mkdtemp(path.join(tmpdir(), "teamhub-cap-bench-"));
    roots.push(cwd);
    const neverFetch: typeof fetch = async () => {
      throw new Error("offline test must never call fetch");
    };
    const durations: number[] = [];
    for (let i = 0; i < 5; i += 1) {
      const start = performance.now();
      const code = await runCli(
        ["capabilities", "search", "local image", "--json"],
        {
          cwd,
          env: { HOME: path.join(cwd, "missing-home") },
          fetch: neverFetch,
          stdout: () => {},
          stderr: () => {},
        },
      );
      durations.push(performance.now() - start);
      expect(code).toBe(0);
    }
    durations.sort((a, b) => a - b);
    const medianMs = durations[Math.floor(durations.length / 2)]!;
    expect(medianMs).toBeLessThan(15);
  });

  it("prioritizes teamhub automation and webhook for English and Chinese automation intents while preserving routine alias search", async () => {
    const automationQueries = [
      "automation",
      "\u81ea\u52a8\u5316", // automation (zh)
      "\u5b9a\u65f6", // schedule (zh)
      "\u63d0\u9192", // reminder (zh)
      "\u7b49\u5f85", // wait (zh)
    ];
    for (const query of automationQueries) {
      const res = await runOffline(["capabilities", "search", query, "--json"]);
      expect(res.code, query).toBe(0);
      const payload = JSON.parse(res.stdout) as {
        matches: Array<{ command: string; domain: string }>;
      };
      expect(payload.matches.length, query).toBeGreaterThan(0);
      expect(
        payload.matches[0]?.domain,
        `expected automation top hit for ${query}`,
      ).toBe("automation");
    }

    const watchPrRes = await runOffline([
      "capabilities",
      "search",
      "\u76ef PR", // watch PR (zh + PR)
      "--json",
    ]);
    expect(watchPrRes.code).toBe(0);
    const watchPrPayload = JSON.parse(watchPrRes.stdout) as {
      matches: Array<{ command: string }>;
    };
    expect(watchPrPayload.matches[0]?.command).toBe("automation watch-pr");

    const webhookRes = await runOffline([
      "capabilities",
      "search",
      "webhook",
      "--json",
    ]);
    expect(webhookRes.code).toBe(0);
    const webhookPayload = JSON.parse(webhookRes.stdout) as {
      matches: Array<{ command: string; domain: string }>;
    };
    expect(webhookPayload.matches[0]?.domain).toBe("webhook");

    // Explicit routine queries still resolve routine compatibility aliases.
    const routineRes = await runOffline([
      "capabilities",
      "search",
      "routine create",
      "--json",
    ]);
    expect(routineRes.code).toBe(0);
    const routinePayload = JSON.parse(routineRes.stdout) as {
      matches: Array<{ command: string }>;
    };
    expect(routinePayload.matches[0]?.command).toBe("routine create");
  });

  it("discovers sidebar group, pin, and sort commands in both English and Chinese offline", async () => {
    // Chinese phrases via Unicode escapes to preserve repository English-only hygiene:
    // sidebar group, create group, pin, and sidebar sort.
    const zhSidebarGroup = "\u4fa7\u680f\u5206\u7ec4";
    const zhNewGroup = "\u65b0\u5efa\u5206\u7ec4";
    const zhPin = "\u7f6e\u9876";
    const zhSort = "\u4fa7\u8fb9\u680f\u6392\u5e8f";

    for (const query of ["sidebar group", zhSidebarGroup]) {
      const res = await runOffline(["capabilities", "search", query, "--json"]);
      expect(res.code, query).toBe(0);
      expect(res.fetcher).not.toHaveBeenCalled();
      const payload = JSON.parse(res.stdout) as {
        matches: Array<{ command: string }>;
      };
      expect(
        payload.matches.some((m) => m.command.startsWith("sidebar group")),
        `expected sidebar group match for "${query}", got ${JSON.stringify(payload.matches.map((m) => m.command))}`,
      ).toBe(true);
    }

    const createRes = await runOffline([
      "capabilities",
      "search",
      zhNewGroup,
      "--json",
    ]);
    expect(createRes.code).toBe(0);
    expect(
      (JSON.parse(createRes.stdout) as { matches: Array<{ command: string }> })
        .matches[0]?.command,
    ).toBe("sidebar group create");

    const pinRes = await runOffline([
      "capabilities",
      "search",
      zhPin,
      "--json",
    ]);
    expect(pinRes.code).toBe(0);
    expect(
      (
        JSON.parse(pinRes.stdout) as { matches: Array<{ command: string }> }
      ).matches.some((m) => m.command === "sidebar pin"),
    ).toBe(true);

    const sortRes = await runOffline([
      "capabilities",
      "search",
      zhSort,
      "--json",
    ]);
    expect(sortRes.code).toBe(0);
    expect(
      (
        JSON.parse(sortRes.stdout) as { matches: Array<{ command: string }> }
      ).matches.some((m) => m.command === "sidebar sort"),
    ).toBe(true);
  });

  it("discovers Needs You inbox, room lifecycle, and message pin commands in English and Chinese offline", async () => {
    // Chinese phrases via Unicode escapes to preserve repository English-only hygiene:
    // Needs You inbox, snooze, archive room, rename room, delete room, pinned messages.
    const zhInbox = "\u5f85\u4f60\u5904\u7406";
    const zhSnooze = "\u7a0d\u540e\u63d0\u9192";
    const zhArchiveRoom = "\u5f52\u6863\u7fa4\u804a";
    const zhRenameRoom = "\u91cd\u547d\u540d\u7fa4\u804a";
    const zhDeleteRoom = "\u5220\u9664\u7fa4\u804a";
    const zhPinMsg = "\u7f6e\u9876\u6d88\u606f";

    const expectations: Array<{
      queries: string[];
      expectedCommand: string;
    }> = [
      { queries: ["needs you inbox", zhInbox], expectedCommand: "inbox list" },
      {
        queries: ["snooze inbox item", zhSnooze],
        expectedCommand: "inbox snooze",
      },
      {
        queries: ["archive room", zhArchiveRoom],
        expectedCommand: "room archive",
      },
      {
        queries: ["rename room", zhRenameRoom],
        expectedCommand: "room update",
      },
      {
        queries: ["delete room", zhDeleteRoom],
        expectedCommand: "room delete",
      },
      {
        queries: ["pin message", zhPinMsg],
        expectedCommand: "message pin",
      },
      {
        queries: ["list pinned messages"],
        expectedCommand: "message pins",
      },
    ];

    for (const { queries, expectedCommand } of expectations) {
      for (const query of queries) {
        const res = await runOffline([
          "capabilities",
          "search",
          query,
          "--json",
        ]);
        expect(res.code, query).toBe(0);
        expect(res.fetcher).not.toHaveBeenCalled();
        const payload = JSON.parse(res.stdout) as {
          matches: Array<{ command: string }>;
        };
        expect(
          payload.matches.some((m) => m.command === expectedCommand),
          `expected "${expectedCommand}" for query "${query}", got ${JSON.stringify(payload.matches.map((m) => m.command))}`,
        ).toBe(true);
      }
    }
  });

  it("discovers Personal Wiki and Memory commands in English and Chinese offline", async () => {
    // Chinese phrases via Unicode escapes to preserve repository English-only hygiene:
    // wiki status, refresh wiki, knowledge graph, related pages, wiki annotations,
    // delete wiki annotation, personal memory list, read memory detail.
    const zhWikiStatus = "\u7ef4\u57fa\u72b6\u6001";
    const zhWikiRefresh = "\u5237\u65b0\u7ef4\u57fa";
    const zhWikiGraph = "\u77e5\u8bc6\u56fe\u8c31";
    const zhWikiRelated = "\u76f8\u5173\u9875\u9762";
    const zhAnnoAdd = "\u6dfb\u52a0\u7ef4\u57fa\u6279\u6ce8";
    const zhAnnoDelete = "\u5220\u9664\u7ef4\u57fa\u6279\u6ce8";
    const zhMemoryList = "\u4e2a\u4eba\u8bb0\u5fc6\u5217\u8868";
    const zhMemoryGet = "\u8bfb\u53d6\u8bb0\u5fc6\u8be6\u60c5";

    const expectations: Array<{
      queries: string[];
      expectedCommand: string;
    }> = [
      {
        queries: ["wiki status", zhWikiStatus],
        expectedCommand: "wiki status",
      },
      {
        queries: ["refresh personal wiki", zhWikiRefresh],
        expectedCommand: "wiki refresh",
      },
      {
        queries: ["wiki preview"],
        expectedCommand: "wiki preview",
      },
      {
        queries: ["knowledge graph", zhWikiGraph],
        expectedCommand: "wiki graph",
      },
      {
        queries: ["related wiki pages", zhWikiRelated],
        expectedCommand: "wiki related",
      },
      {
        queries: ["list wiki annotations"],
        expectedCommand: "wiki annotations list",
      },
      {
        queries: ["add wiki annotation", zhAnnoAdd],
        expectedCommand: "wiki annotations add",
      },
      {
        queries: ["update wiki annotation"],
        expectedCommand: "wiki annotations update",
      },
      {
        queries: ["delete wiki annotation", zhAnnoDelete],
        expectedCommand: "wiki annotations delete",
      },
      {
        queries: ["list personal memory", zhMemoryList],
        expectedCommand: "wiki memory list",
      },
      {
        queries: ["read personal memory entry", zhMemoryGet],
        expectedCommand: "wiki memory get",
      },
    ];

    for (const { queries, expectedCommand } of expectations) {
      for (const query of queries) {
        const res = await runOffline([
          "capabilities",
          "search",
          query,
          "--json",
        ]);
        expect(res.code, query).toBe(0);
        expect(res.fetcher).not.toHaveBeenCalled();
        const payload = JSON.parse(res.stdout) as {
          matches: Array<{ command: string }>;
        };
        expect(
          payload.matches.some((m) => m.command === expectedCommand),
          `expected "${expectedCommand}" for query "${query}", got ${JSON.stringify(payload.matches.map((m) => m.command))}`,
        ).toBe(true);
      }
    }
  });

  it("discovers Live Studio, Life Alchemy, and Pinned Widgets commands in English and Chinese offline", async () => {
    // Chinese phrases via Unicode escapes to preserve repository English-only hygiene.
    const zhStudioSnapshot = "\u5de5\u4f5c\u5ba4\u5feb\u7167";
    const zhStudioTimelapse = "\u5de5\u4f5c\u5ba4\u5ef6\u65f6";
    const zhAlchemyStatus = "\u751f\u6d3b\u70bc\u91d1\u72b6\u6001";
    const zhTicketGenerate = "\u751f\u6210\u6708\u5ea6\u7968\u6839";
    const zhTicketUpdate = "\u4fee\u6539\u7968\u6839\u5907\u6ce8";
    const zhFlashbackAct = "\u6162\u56de\u653e\u64cd\u4f5c";
    const zhUndercurrentAct = "\u6697\u6d41\u5b9e\u9a8c\u64cd\u4f5c";
    const zhWidgetsList = "\u7f6e\u9876\u5c0f\u7ec4\u4ef6\u5217\u8868";
    const zhWidgetsCreate = "\u521b\u5efa\u7f6e\u9876\u5c0f\u7ec4\u4ef6";
    const zhWidgetsUpdate = "\u4fee\u6539\u7f6e\u9876\u5c0f\u7ec4\u4ef6";
    const zhWidgetsDelete = "\u5220\u9664\u7f6e\u9876\u5c0f\u7ec4\u4ef6";

    const cases: ReadonlyArray<readonly [string[], string]> = [
      [["live studio snapshot", zhStudioSnapshot], "studio snapshot"],
      [["studio timelapse", zhStudioTimelapse], "studio timelapse"],
      [["life alchemy overview", zhAlchemyStatus], "alchemy status"],
      [["generate life ticket", zhTicketGenerate], "alchemy tickets generate"],
      [["update life ticket", zhTicketUpdate], "alchemy tickets update"],
      [["skip slow flashback", zhFlashbackAct], "alchemy flashback act"],
      [
        ["try undercurrent experiment", zhUndercurrentAct],
        "alchemy undercurrents act",
      ],
      [["list pinned widgets", zhWidgetsList], "widgets list"],
      [["create pinned widget", zhWidgetsCreate], "widgets create"],
      [["update pinned widget", zhWidgetsUpdate], "widgets update"],
      [["delete pinned widget", zhWidgetsDelete], "widgets delete"],
    ];

    for (const [queries, target] of cases) {
      for (const q of queries) {
        const out = await runOffline(["capabilities", "search", q, "--json"]);
        expect(out.code, q).toBe(0);
        expect(out.fetcher).not.toHaveBeenCalled();
        const body = JSON.parse(out.stdout) as {
          matches: Array<{ command: string }>;
        };
        expect(
          body.matches.some((entry) => entry.command === target),
          `missing "${target}" for "${q}"`,
        ).toBe(true);
      }
    }
  });

  it("discovers all 14 Voice Briefing, Local ASR, and Local TTS commands in English and Chinese offline", async () => {
    const zhAsrStatus = "\u672c\u5730\u8bed\u97f3\u8bc6\u522b\u72b6\u6001";
    const zhAsrRefresh = "\u5237\u65b0\u672c\u5730ASR";
    const zhAsrAction = "\u4e0b\u8f7d\u8bed\u97f3\u8bc6\u522b\u6a21\u578b";
    const zhTtsStatus = "\u672c\u5730\u8bed\u97f3\u5408\u6210\u72b6\u6001";
    const zhTtsRefresh = "\u5237\u65b0\u672c\u5730TTS";
    const zhTtsAction = "\u4e0b\u8f7d\u8bed\u97f3\u5408\u6210\u6a21\u578b";
    const zhTtsSpeak = "\u672c\u5730\u8bed\u97f3\u5408\u6210";
    const zhContext = "\u901a\u52e4\u7b80\u62a5\u4e0a\u4e0b\u6587";
    const zhBargeIn = "\u7b80\u62a5\u8bed\u97f3\u63d2\u8bdd";
    const zhLatest = "\u6700\u65b0\u901a\u52e4\u7b80\u62a5";
    const zhGenerate = "\u751f\u6210\u901a\u52e4\u7b80\u62a5";
    const zhAudio = "\u4e0b\u8f7d\u7b80\u62a5\u7ae0\u8282\u97f3\u9891";
    const zhTranscribe = "\u8bed\u97f3\u8f6c\u6587\u5b57";
    const zhDjSpeak = "\u7535\u53f0DJ\u64ad\u62a5";

    const cases: ReadonlyArray<readonly [string[], string]> = [
      [["local asr status", zhAsrStatus], "briefing asr status"],
      [["refresh local asr", zhAsrRefresh], "briefing asr refresh"],
      [["download whisper model", zhAsrAction], "briefing asr action"],
      [["local tts status", zhTtsStatus], "briefing tts status"],
      [["refresh local tts", zhTtsRefresh], "briefing tts refresh"],
      [["download kokoro tts", zhTtsAction], "briefing tts action"],
      [["synthesize speech locally", zhTtsSpeak], "briefing tts speak"],
      [["commute briefing context", zhContext], "briefing context"],
      [["submit briefing barge in", zhBargeIn], "briefing barge-in"],
      [["latest commute briefing", zhLatest], "briefing latest"],
      [["generate commute briefing", zhGenerate], "briefing generate"],
      [["download briefing chapter audio", zhAudio], "briefing audio"],
      [["transcribe wav audio", zhTranscribe], "briefing transcribe"],
      [["bot fm dj drop", zhDjSpeak], "briefing dj speak"],
    ];

    for (const [queries, target] of cases) {
      for (const q of queries) {
        const out = await runOffline([
          "capabilities",
          "search",
          q,
          "--domain",
          "briefing",
          "--json",
        ]);
        expect(out.code, q).toBe(0);
        expect(out.fetcher).not.toHaveBeenCalled();
        const body = JSON.parse(out.stdout) as {
          matches: Array<{ command: string }>;
        };
        expect(
          body.matches.some((entry) => entry.command === target),
          `missing "${target}" for "${q}", got ${JSON.stringify(body.matches.map((m) => m.command))}`,
        ).toBe(true);
      }
    }
  });

  it("enforces zero ghost keys and full active non-connector coverage in zh-CN.synonyms.json", async () => {
    const registeredCommands = new Set(
      commandDefinitions.map((def) => def.command.join(" ")),
    );
    const registeredDomains = new Set(
      commandDefinitions.map((def) => def.command[0]!),
    );
    const nonConnectorDomains = new Set(
      commandDefinitions
        .filter((def) => !def.toolName.startsWith("connector_"))
        .map((def) => def.command[0]!),
    );
    const nonConnectorCommands = commandDefinitions
      .filter((def) => !def.toolName.startsWith("connector_"))
      .map((def) => def.command.join(" "));

    // 1. ZERO ghost domain keys (every domain key resolves to a registered domain).
    const ghostDomains = Object.keys(zhSynonyms.domains).filter(
      (domain) => !registeredDomains.has(domain),
    );
    expect(
      ghostDomains,
      "Ghost domain keys in zh-CN.synonyms.json not present in commandDefinitions",
    ).toEqual([]);

    // 2. ZERO ghost command keys (every command key resolves to a registered command).
    const ghostCommands = Object.keys(zhSynonyms.commands).filter(
      (cmd) => !registeredCommands.has(cmd),
    );
    expect(
      ghostCommands,
      "Ghost command keys in zh-CN.synonyms.json not present in commandDefinitions",
    ).toEqual([]);

    // 3. ZERO ghost bridge command targets.
    const ghostBridges = zhSynonyms.bridges
      .map((bridge) => bridge.command)
      .filter((cmd) => !registeredCommands.has(cmd));
    expect(
      ghostBridges,
      "Ghost bridge commands in zh-CN.synonyms.json not present in commandDefinitions",
    ).toEqual([]);

    // 4. Regression guard: retired commands/domains stay removed.
    expect(zhSynonyms.domains).not.toHaveProperty("fal");
    expect(zhSynonyms.domains).not.toHaveProperty("higgsfield");
    expect(zhSynonyms.commands).not.toHaveProperty("computer accounts list");
    expect(zhSynonyms.commands).not.toHaveProperty("computer accounts usage");

    // 5. Every active non-connector top-level domain has non-empty Chinese synonym coverage.
    const missingDomains = [...nonConnectorDomains].sort().filter((domain) => {
      const terms = (zhSynonyms.domains as Record<string, readonly string[]>)[
        domain
      ];
      return !Array.isArray(terms) || terms.length === 0;
    });
    expect(
      missingDomains,
      "Active non-connector CLI domains missing from zh-CN.synonyms.json domains",
    ).toEqual([]);

    // 6. Every active non-connector command has non-empty synonym coverage.
    const missingCommands = nonConnectorCommands.filter((cmd) => {
      const terms = (zhSynonyms.commands as Record<string, readonly string[]>)[
        cmd
      ];
      return !Array.isArray(terms) || terms.length === 0;
    });
    expect(
      missingCommands,
      "Active non-connector CLI commands missing from zh-CN.synonyms.json commands",
    ).toEqual([]);

    // 7. Smoke-test newly indexed domains and commands in Chinese offline search.
    const zhQueries: ReadonlyArray<readonly [string, string]> = [
      ["\u4e2a\u4eba\u76ee\u6807", "pulse goals"],
      ["\u8bca\u65ad\u534f\u4f5c\u5206\u5de5", "crew diagnose"],
      ["\u53d1\u8d77\u966a\u5ba1\u56e2\u8fa9\u8bba", "jury run"],
      ["\u56fe\u7247\u6587\u5b57\u8bc6\u522b", "ocr"],
      ["\u521b\u5efa\u5de5\u4f5c\u9879", "work-item create"],
      ["\u5217\u51fa\u81ea\u5b9a\u4e49\u6a21\u578b", "models custom list"],
      ["\u5217\u51fa\u591a\u6a21\u6001\u6a21\u578b", "models multimodal list"],
      ["\u67e5\u770b\u786c\u4ef6\u52a0\u901f\u8bbe\u7f6e", "models accel get"],
      ["\u5217\u51fa\u8fdc\u7a0b\u673a\u5668", "computer hc machines"],
      ["\u5217\u51fa\u5916\u90e8\u63d0\u95ee\u8005", "channel askers list"],
      ["\u6bcf\u65e5\u7b80\u62a5", "brief today"],
      ["\u623f\u95f4\u901f\u89c8", "room catchup"],
      ["\u6280\u80fd\u81ea\u68c0", "skills preflight"],
      ["\u56fe\u5e93", "gallery list"],
      ["\u9690\u85cf\u56fe\u5e93\u56fe\u7247", "gallery hide"],
      ["\u6062\u590d\u56fe\u5e93\u56fe\u7247", "gallery restore"],
      [
        "\u6062\u590d\u5168\u90e8\u56fe\u5e93\u56fe\u7247",
        "gallery restore-all",
      ],
      ["\u6e05\u7a7a\u56fe\u5e93", "gallery clear"],
      ["\u67e5\u770b\u4f1a\u8bae\u5907\u5fd8", "meetings memo get"],
      ["\u4fdd\u5b58\u4f1a\u8bae\u5907\u5fd8", "meetings memo set"],
      ["\u67e5\u770b\u4f1a\u8bae\u9010\u5b57\u7a3f", "meetings transcript get"],
      [
        "\u7f16\u8f91\u4f1a\u8bae\u9010\u5b57\u7a3f",
        "meetings transcript edit",
      ],
      ["\u6807\u6ce8\u8bf4\u8bdd\u4eba", "meetings speakers set"],
      [
        "\u5220\u9664\u8bf4\u8bdd\u4eba\u6807\u6ce8",
        "meetings speakers delete",
      ],
      ["\u9690\u85cf\u4f1a\u8bae", "meetings hide"],
      ["\u67e5\u770b\u4f1a\u8bae\u504f\u597d", "meetings preferences get"],
      ["\u4fee\u6539\u4f1a\u8bae\u504f\u597d", "meetings preferences set"],
      ["\u5217\u51fa\u4f1a\u8bae\u6a21\u677f", "meetings templates list"],
      ["\u65b0\u5efa\u4f1a\u8bae\u6a21\u677f", "meetings templates create"],
      ["\u66f4\u65b0\u4f1a\u8bae\u6a21\u677f", "meetings templates update"],
      ["\u5220\u9664\u4f1a\u8bae\u6a21\u677f", "meetings templates delete"],
      ["\u6536\u85cf\u4f1a\u8bae\u6a21\u677f", "meetings templates favorite"],
      [
        "\u8bbe\u7f6e\u4f8b\u4f1a\u9ed8\u8ba4\u6a21\u677f",
        "meetings series-defaults set",
      ],
      [
        "\u5220\u9664\u4f8b\u4f1a\u9ed8\u8ba4\u6a21\u677f",
        "meetings series-defaults delete",
      ],
      ["get meeting preferences", "meetings preferences get"],
      ["update meeting preferences", "meetings preferences set"],
      ["list meeting templates", "meetings templates list"],
      ["create meeting template", "meetings templates create"],
      ["update meeting template", "meetings templates update"],
      ["delete meeting template", "meetings templates delete"],
      ["pin summary template", "meetings templates favorite"],
      ["set recurring meeting template", "meetings series-defaults set"],
      ["remove series template override", "meetings series-defaults delete"],
      ["\u641c\u7d22\u6587\u6863", "docs search"],
      ["\u5b58\u50a8\u7a7a\u95f4", "docs storage"],
      ["\u56de\u6536\u7ad9", "docs trash list"],
      ["\u79fb\u5165\u56de\u6536\u7ad9", "docs trash move"],
      ["\u6062\u590d\u6587\u6863", "docs trash restore"],
      ["\u6e05\u7a7a\u56de\u6536\u7ad9", "docs trash purge"],
      ["full-text document search", "docs search"],
      ["storage", "docs storage"],
      ["empty library trash", "docs trash purge"],
    ];
    for (const [query, expectedCommand] of zhQueries) {
      const res = await runOffline(["capabilities", "search", query, "--json"]);
      expect(res.code, query).toBe(0);
      expect(res.fetcher).not.toHaveBeenCalled();
      const payload = JSON.parse(res.stdout) as {
        matches: Array<{ command: string }>;
      };
      expect(
        payload.matches.some((m) => m.command === expectedCommand),
        `expected "${expectedCommand}" for Chinese query "${query}", got ${JSON.stringify(payload.matches.map((m) => m.command))}`,
      ).toBe(true);
    }
  });
});
