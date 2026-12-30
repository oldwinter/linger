import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  GUARD_ID,
  checkWave6WebVoiceLogoutGlossaryRatchet,
  extractFinallyBlocks,
  extractResultStringLiterals,
  isSensitiveStorageKey,
  maskJsTsLiterals,
  runWave6WebVoiceLogoutGlossaryRatchet,
  scanJsxOpeningTags,
  stripJsTsComments,
} from "./wave6-web-voice-logout-glossary-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");
const CLI_PATH = path.join(
  GUARD_DIR,
  "wave6-web-voice-logout-glossary-ratchet.mjs",
);

// Banned zh-CN terms via Unicode escapes (keeps repository 100% English-only).
const ZH_ROUTINE_LEGACY = "\u4f8b\u884c";
const ZH_TTS_MODEL = "TTS \u6a21\u578b";
const ZH_PROXY_DELIVERY = "\u4ee3\u7406\u4ea4\u4ed8";

const CORE_FILES = [
  "apps/web/src/features/rooms/chat/voice-mode/voice-ui-bridge.ts",
  "apps/web/src/features/auth/local-authenticated-state.ts",
  "apps/web/src/lib/local-preference-keys.ts",
  "apps/web/src/features/auth/use-logout.ts",
  "apps/web/src/app/teamhub-authentication-runtime.ts",
];

function createHermeticFixture(extraFiles = {}, baselineOverride = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-guard71-test-"));
  for (const rel of CORE_FILES) {
    const src = path.join(REPO_ROOT, rel);
    const dst = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
  const defaults = {
    "apps/web/src/i18n/locales/zh-CN.json": JSON.stringify(
      {
        clean: "Clean localized copy",
        legacyRoutine: `Run ${ZH_ROUTINE_LEGACY} check`,
        legacyTts: `Select ${ZH_TTS_MODEL}`,
        legacyProxy: `Status ${ZH_PROXY_DELIVERY}`,
      },
      null,
      2,
    ),
    "apps/desktop/src/i18n/locales/zh-CN.json": JSON.stringify({
      ok: "Desktop clean label",
    }),
    "apps/web/src/features/sample/sample-widget.tsx": [
      "export function SampleWidget({ open }: { open: boolean }) {",
      '  return <button data-voice-close="" data-voice-risk="never">{open ? "x" : "y"}</button>;',
      "}",
    ].join("\n"),
    ...extraFiles,
  };
  for (const [rel, content] of Object.entries(defaults)) {
    const dst = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.writeFileSync(dst, content, "utf8");
  }
  const baseline = {
    web_voice_close_never_legacy_sites: {
      "apps/web/src/features/sample/sample-widget.tsx": 1,
    },
    zh_cn_banned_glossary_legacy_counts: {
      "apps/web/src/i18n/locales/zh-CN.json": {
        routine_legacy: 1,
        tts_model: 1,
        proxy_delivery: 1,
      },
    },
    ...baselineOverride,
  };
  return { dir, baseline };
}

function withFixture(fn, extraFiles = {}, baselineOverride = {}) {
  const { dir, baseline } = createHermeticFixture(extraFiles, baselineOverride);
  try {
    return fn(dir, baseline);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function writeTemp(dir, rel, content) {
  const abs = path.join(dir, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
}

function editTemp(dir, rel, transform) {
  const abs = path.join(dir, rel);
  const before = fs.readFileSync(abs, "utf8");
  const after = transform(before);
  assert.notEqual(after, before, `Mutation did not modify ${rel}`);
  fs.writeFileSync(abs, after, "utf8");
}

function assertKilledRule(result, ruleId, dir) {
  assert.equal(result.ok, false, `Expected FAIL for rule ${ruleId}`);
  const tag = `[${GUARD_ID}][${ruleId}]`;
  assert.ok(
    result.violations.some((v) => v.includes(tag)),
    `Expected violation containing ${tag}, got:\n${result.violations.join("\n")}`,
  );
  for (const v of result.violations) {
    assert.equal(
      v.includes(dir),
      false,
      `Violation must never leak temp root path: ${v}`,
    );
  }
}

describe("Guard 71 live repository baseline and CLI contract", () => {
  test("passes with zero violations and zero drift on live repository", () => {
    const res = runWave6WebVoiceLogoutGlossaryRatchet({ repoRoot: REPO_ROOT });
    assert.equal(res.id, GUARD_ID);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.deepEqual(res.violations, []);
    assert.deepEqual(res.ratchetDownCandidates, []);
    assert.deepEqual(res.ratchetUpCandidates, []);
    assert.equal(res.measured.voiceBridgeCoreOk, true);
    assert.equal(res.measured.logoutWiringOk, true);
    assert.ok(res.measured.prodWebTsFilesScanned >= 2000);
    assert.ok(res.measured.staticVoiceRiskLiteralsChecked >= 1000);
    assert.ok(res.measured.zhCnFilesScanned >= 100);
    assert.ok(res.measured.storageWritesScanned >= 80);

    const serialized = JSON.stringify(res);
    assert.equal(
      serialized.includes(REPO_ROOT),
      false,
      "Output must never leak absolute host repository root",
    );
  });

  test("standalone CLI exits 0 and emits valid JSON matching live check", () => {
    const stdout = execFileSync(process.execPath, [CLI_PATH, "--json"], {
      encoding: "utf8",
    });
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.id, GUARD_ID);
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.violations, []);
    assert.deepEqual(parsed.ratchetDownCandidates, []);
    assert.deepEqual(parsed.ratchetUpCandidates, []);
  });
});

describe("Guard 71 lexer, TSX tag parser, and key classifier edge cases", () => {
  test("ignores comments, string literals, and JSX comments while preserving line numbers", () => {
    const src = [
      '// <button data-voice-close data-voice-risk="never" />',
      '/* localStorage.setItem("access_token", tok) */',
      'const doc = "<button data-voice-risk=\\"bogus\\"/>";',
      "export function Demo() {",
      '  {/* <button data-voice-close data-voice-risk="never" /> */}',
      '  return <button data-voice-risk="confirm">Don\'t click</button>;',
      "}",
    ].join("\n");

    const stripped = stripJsTsComments(src, { jsx: true });
    assert.equal(stripped.split("\n").length, src.split("\n").length);
    assert.equal(stripped.includes("access_token"), false);

    const masked = maskJsTsLiterals(src, { jsx: true });
    assert.equal(masked.length, src.length);
    assert.equal(masked.includes("bogus"), false);

    const tags = scanJsxOpeningTags(src);
    assert.equal(tags.length, 1);
    assert.equal(tags[0].tagName, "button");
    assert.equal(tags[0].line, 6);
    assert.equal(tags[0].attributes[0].name, "data-voice-risk");
    assert.equal(tags[0].attributes[0].value, "confirm");
  });

  test("handles multi-line JSX tags, > inside expressions, JSX text backticks, unescaped JSX quotes, and nested props", () => {
    const src = [
      "export function Complex({ x }: { x: number }) {",
      "  const tip = <kbd>Ctrl + `</kbd>;",
      "  return (",
      "    <Modal",
      '      aria-keyshortcuts="Control+\\ Meta+\\"',
      "      footer={",
      "        <Button",
      "          onClick={() => (x > 0 ? 1 : 0)}",
      "          data-voice-close",
      '          data-voice-risk="never"',
      "        />",
      "      }",
      "    >",
      "      {tip}",
      "    </Modal>",
      "  );",
      "}",
    ].join("\n");

    const tags = scanJsxOpeningTags(src);
    const btn = tags.find((t) => t.tagName === "Button");
    assert.ok(btn, "Expected nested <Button> inside footer prop to be parsed");
    assert.equal(btn.line, 7);
    assert.ok(btn.attributes.some((a) => a.name === "data-voice-close"));
    assert.ok(
      btn.attributes.some(
        (a) => a.name === "data-voice-risk" && a.value === "never",
      ),
    );
  });

  test("extractResultStringLiterals ignores ternary conditions and extracts value branches", () => {
    const res1 = extractResultStringLiterals(
      'option === "on_approval" ? "confirm" : undefined',
    );
    assert.equal(res1.definite, null);
    assert.deepEqual(res1.candidates, ["confirm"]);

    const res2 = extractResultStringLiterals('("never")');
    assert.equal(res2.definite, "never");
    assert.deepEqual(res2.candidates, ["never"]);

    const res3 = extractResultStringLiterals('risk ?? "bogus"');
    assert.equal(res3.definite, null);
    assert.deepEqual(res3.candidates, ["bogus"]);
  });

  test("isSensitiveStorageKey flags auth credentials/tokens and allows benign preferences and token metrics (P3-2)", () => {
    for (const bad of [
      "access_token",
      "authToken",
      "refreshToken",
      "id_token",
      "session_token",
      "bearerToken",
      "jwt_token",
      "oauth_token",
      "csrf_token",
      "linger.authToken",
      "api_key",
      "client_secret",
      "clientSecret",
      "private_key",
      "password",
      "user_password",
      "session_id",
      "bearer_token_abc",
      "token",
      "access_token_count",
      "auth_token_budget",
    ]) {
      assert.equal(
        isSensitiveStorageKey(bad),
        true,
        `Expected ${bad} to be flagged`,
      );
    }
    for (const good of [
      "tokenCount",
      "token_count",
      "maxTokens",
      "tokenBudget",
      "promptTokens",
      "outputTokens",
      "linger_theme_mode",
      "linger.roomDiagnostics",
      "linger:desktop-local-signed-out",
      "linger.interrupted-page",
      "WORK_ITEM_VIEW_MODE_STORAGE_KEY",
      "sidebarWidth",
    ]) {
      assert.equal(
        isSensitiveStorageKey(good),
        false,
        `Expected ${good} to pass`,
      );
    }
  });

  test("extractFinallyBlocks isolates live finally blocks and excludes try body, .finally(), and dead branches (P3-1)", () => {
    const src = [
      "async function run() {",
      "  promise.finally(() => fakeInPromiseFinally());",
      "  // finally { fakeInComment(); }",
      '  const s = "} finally { fakeInString(); }";',
      "  try {",
      "    clearLocalAuthenticatedState();",
      "  } finally {",
      "    if (false) { deadOnly(); }",
      "    endSignOut();",
      "  }",
      "}",
    ].join("\n");
    const blocks = extractFinallyBlocks(src);
    assert.equal(blocks.length, 1);
    assert.match(blocks[0], /\bendSignOut\s*\(/);
    assert.doesNotMatch(
      blocks[0],
      /clearLocalAuthenticatedState|deadOnly|fake/,
    );
  });

  test("scanJsxOpeningTags parses live generic JSX tags and complex TypeScript type arguments (P1-1)", () => {
    const pluginsSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/web/src/features/plugins/plugins-page.tsx"),
      "utf8",
    );
    const liveTabs = scanJsxOpeningTags(pluginsSrc).find(
      (t) => t.tagName === "SegmentedTabs",
    );
    assert.ok(liveTabs, "Expected live <SegmentedTabs<PluginFilter>> to parse");
    assert.ok(liveTabs.attributes.some((a) => a.name === "onChange"));

    const complex = [
      "export const C = (a: number, b: number) => (",
      "  a < b ? (",
      '    <Grid<{ label: "a>b"; render: (n: number) => `v>${number}`; cols: [string, number] } /* > */>',
      '      data-voice-risk="confirm"',
      "    />",
      "  ) : null",
      ");",
    ].join("\n");
    const grid = scanJsxOpeningTags(complex).find((t) => t.tagName === "Grid");
    assert.ok(grid, "Expected complex generic <Grid<...>> to parse");
    assert.ok(
      grid.attributes.some(
        (a) => a.name === "data-voice-risk" && a.value === "confirm",
      ),
    );
  });

  test("bounded rollback keeps pathological malformed < nesting and generic <A<B<... strictly linear", () => {
    for (const evil of [
      `${"<a b={".repeat(600)}1${"}".repeat(600)}`,
      `${"<Foo<Bar".repeat(600)}`,
    ]) {
      const t0 = performance.now();
      const tags = scanJsxOpeningTags(evil);
      const elapsedMs = performance.now() - t0;
      assert.ok(Array.isArray(tags));
      assert.ok(
        elapsedMs < 1000,
        `Pathological scan took too long: ${elapsedMs.toFixed(1)}ms`,
      );
    }
  });
});

describe("Guard 71 Surface A mutation-kill matrix (#2167)", () => {
  test("baseline fixture passes cleanly with zero violations or ratchet candidates", () => {
    withFixture((dir, baseline) => {
      const res = checkWave6WebVoiceLogoutGlossaryRatchet(dir, baseline);
      assert.equal(res.ok, true, res.violations.join("\n"));
      assert.deepEqual(res.ratchetDownCandidates, []);
    });
  });

  test("M1: gutting or deleting voice-ui-bridge.ts never-guard fails closed", () => {
    withFixture((dir, baseline) => {
      editTemp(
        dir,
        "apps/web/src/features/rooms/chat/voice-mode/voice-ui-bridge.ts",
        (s) =>
          s.replace(
            '(!options.riskyTargets && targetRisk(element, name) === "never")',
            "false",
          ),
      );
      assertKilledRule(
        checkWave6WebVoiceLogoutGlossaryRatchet(dir, baseline),
        "voice-ui-bridge-core-safety-invariant",
        dir,
      );
    });

    withFixture((dir, baseline) => {
      editTemp(
        dir,
        "apps/web/src/features/rooms/chat/voice-mode/voice-ui-bridge.ts",
        (s) =>
          s.replace('.filter((button) => markedRisk(button) !== "never")', ""),
      );
      assertKilledRule(
        checkWave6WebVoiceLogoutGlossaryRatchet(dir, baseline),
        "voice-ui-bridge-core-safety-invariant",
        dir,
      );
    });

    withFixture((dir, baseline) => {
      fs.rmSync(
        path.join(
          dir,
          "apps/web/src/features/rooms/chat/voice-mode/voice-ui-bridge.ts",
        ),
      );
      assertKilledRule(
        checkWave6WebVoiceLogoutGlossaryRatchet(dir, baseline),
        "voice-ui-bridge-missing",
        dir,
      );
    });
  });

  test("M2: invalid static data-voice-risk literal in TSX fails with 0 tolerance", () => {
    withFixture(
      (dir, baseline) => {
        const res = checkWave6WebVoiceLogoutGlossaryRatchet(dir, baseline);
        assertKilledRule(res, "voice-risk-legal-literals", dir);
      },
      {
        "apps/web/src/features/sample/bad-risk.tsx":
          'export const X = () => <button data-voice-risk="always">Go</button>;\n',
      },
    );

    withFixture(
      (dir, baseline) => {
        const res = checkWave6WebVoiceLogoutGlossaryRatchet(dir, baseline);
        assertKilledRule(res, "voice-risk-legal-literals", dir);
      },
      {
        "apps/web/src/features/sample/bad-ternary.tsx":
          'export const X = (f: boolean) => <button data-voice-risk={f ? "safe" : undefined}>Go</button>;\n',
      },
    );
  });

  test("M3: invalid setAttribute, dot dataset.voiceRisk, and bracket dataset['voiceRisk'] fail (P1-2)", () => {
    for (const snippet of [
      'export function f(el: HTMLElement) { el.setAttribute("data-voice-risk", "bogus"); }\n',
      'export function f(el: HTMLElement) { el.dataset.voiceRisk = "always"; }\n',
      'export function f(el: HTMLElement) { el.dataset["voiceRisk"] = "bogus"; }\n',
      'export function f(el: HTMLElement, cond: boolean) { el.dataset[\'voiceRisk\'] = cond ? "confirm" : "invalid"; }\n',
      'export function f(el: HTMLElement) { el.dataset[`voiceRisk`] = "bogus"; }\n',
    ]) {
      withFixture(
        (dir, baseline) => {
          assertKilledRule(
            checkWave6WebVoiceLogoutGlossaryRatchet(dir, baseline),
            "voice-risk-legal-literals",
            dir,
          );
        },
        { "apps/web/src/features/sample/bad-dom.ts": snippet },
      );
    }

    withFixture(
      (dir, baseline) => {
        const res = checkWave6WebVoiceLogoutGlossaryRatchet(dir, baseline);
        assert.equal(res.ok, true, res.violations.join("\n"));
      },
      {
        "apps/web/src/features/sample/good-dataset.ts":
          'export function f(el: HTMLElement) { el.dataset["voiceRisk"] = "never"; }\n',
      },
    );
  });

  test("M3b: generic JSX tags catch bogus data-voice-risk and close+never while passing valid confirm (P1-1)", () => {
    withFixture(
      (dir, baseline) => {
        assertKilledRule(
          checkWave6WebVoiceLogoutGlossaryRatchet(dir, baseline),
          "voice-risk-legal-literals",
          dir,
        );
      },
      {
        "apps/web/src/features/sample/generic-bad-risk.tsx":
          'export const X = () => <SegmentedTabs<PluginFilter> data-voice-risk="bogus" />;\n',
      },
    );

    for (const snippet of [
      'export const X = () => <SegmentedTabs<PluginFilter> data-voice-close data-voice-risk="never" />;\n',
      'export const X = () => <Table<Record<string, Array<number>>> data-voice-close data-voice-risk="never" />;\n',
    ]) {
      withFixture(
        (dir, baseline) => {
          assertKilledRule(
            checkWave6WebVoiceLogoutGlossaryRatchet(dir, baseline),
            "voice-close-never-contradiction-ceiling",
            dir,
          );
        },
        { "apps/web/src/features/sample/generic-contradiction.tsx": snippet },
      );
    }

    withFixture(
      (dir, baseline) => {
        const res = checkWave6WebVoiceLogoutGlossaryRatchet(dir, baseline);
        assert.equal(res.ok, true, res.violations.join("\n"));
      },
      {
        "apps/web/src/features/sample/generic-valid.tsx":
          'export const X = () => <SegmentedTabs<PluginFilter> data-voice-risk="confirm" />;\n',
      },
    );
  });

  test("M4: single-line <button data-voice-close data-voice-risk='never'> above baseline fails", () => {
    withFixture(
      (dir, baseline) => {
        assertKilledRule(
          checkWave6WebVoiceLogoutGlossaryRatchet(dir, baseline),
          "voice-close-never-contradiction-ceiling",
          dir,
        );
      },
      {
        "apps/web/src/features/sample/new-contradiction.tsx":
          'export const Bad = () => <button data-voice-close data-voice-risk="never">Close</button>;\n',
      },
    );
  });

  test("M5: multi-line JSX with > inside onClick and nested prop catches data-voice-close + never", () => {
    withFixture(
      (dir, baseline) => {
        assertKilledRule(
          checkWave6WebVoiceLogoutGlossaryRatchet(dir, baseline),
          "voice-close-never-contradiction-ceiling",
          dir,
        );
      },
      {
        "apps/web/src/features/sample/multiline-contradiction.tsx": [
          "export const Bad = (x: number) => (",
          "  <Modal footer={",
          "    <Button",
          "      onClick={() => x > 0}",
          "      data-voice-close",
          '      data-voice-risk="never"',
          "    />",
          "  } />",
          ");",
        ].join("\n"),
      },
    );
  });

  test("M6: reducing a legacy close+never site passes and emits ratchetDownCandidates", () => {
    withFixture((dir, baseline) => {
      writeTemp(
        dir,
        "apps/web/src/features/sample/sample-widget.tsx",
        'export const SampleWidget = () => <button data-voice-close="">Close</button>;\n',
      );
      const res = checkWave6WebVoiceLogoutGlossaryRatchet(dir, baseline);
      assert.equal(res.ok, true, res.violations.join("\n"));
      assert.equal(res.ratchetDownCandidates.length, 1);
      assert.deepEqual(res.ratchetDownCandidates[0], {
        guard: `${GUARD_ID}:voice-close-never`,
        file: "apps/web/src/features/sample/sample-widget.tsx",
        baseline: 1,
        actual: 0,
      });
    });
  });

  test("commented-out close+never and test files do not false-positive", () => {
    withFixture(
      (dir, baseline) => {
        const res = checkWave6WebVoiceLogoutGlossaryRatchet(dir, baseline);
        assert.equal(res.ok, true, res.violations.join("\n"));
      },
      {
        "apps/web/src/features/sample/commented.tsx": [
          '// <button data-voice-close data-voice-risk="never" />',
          "export const Ok = () => (",
          "  <div>",
          '    {/* <button data-voice-close data-voice-risk="never" /> */}',
          '    <button data-voice-close={undefined} data-voice-risk="never">Del</button>',
          "  </div>",
          ");",
        ].join("\n"),
        "apps/web/src/features/sample/ignored.test.tsx":
          'export const T = () => <button data-voice-close data-voice-risk="bogus" />;\n',
      },
    );
  });
});

describe("Guard 71 Surface B zh-CN glossary mutation-kill matrix (#2171)", () => {
  test("JSON object keys containing banned terms with clean values do not false-positive", () => {
    withFixture(
      (dir, baseline) => {
        const res = checkWave6WebVoiceLogoutGlossaryRatchet(dir, baseline);
        assert.equal(res.ok, true, res.violations.join("\n"));
      },
      {
        "apps/web/src/i18n/locales/lingerx/keys-only.zh-CN.json":
          JSON.stringify({
            [ZH_ROUTINE_LEGACY]: "Clean automated task label",
            [ZH_TTS_MODEL]: "Clean speech synthesis label",
            [ZH_PROXY_DELIVERY]: "Clean assistant work label",
          }),
      },
    );
  });

  test("M7: adding banned term to existing zh-CN.json fails ceiling", () => {
    for (const [termKey, termText] of [
      ["routine_legacy", ZH_ROUTINE_LEGACY],
      ["tts_model", ZH_TTS_MODEL],
      ["proxy_delivery", ZH_PROXY_DELIVERY],
    ]) {
      withFixture((dir, baseline) => {
        editTemp(dir, "apps/web/src/i18n/locales/zh-CN.json", (raw) => {
          const obj = JSON.parse(raw);
          obj.extraRegression = `Added ${termText}`;
          return JSON.stringify(obj, null, 2);
        });
        const res = checkWave6WebVoiceLogoutGlossaryRatchet(dir, baseline);
        assertKilledRule(res, "zh-cn-banned-glossary-ceiling", dir);
        assert.ok(
          res.violations.some((v) => v.includes(termKey)),
          `Expected ${termKey} in violation`,
        );
      });
    }
  });

  test("M8: adding a new *.zh-CN.json shard with banned term fails immediately", () => {
    withFixture(
      (dir, baseline) => {
        assertKilledRule(
          checkWave6WebVoiceLogoutGlossaryRatchet(dir, baseline),
          "zh-cn-banned-glossary-ceiling",
          dir,
        );
      },
      {
        "apps/web/src/i18n/locales/lingerx/new-shard.zh-CN.json":
          JSON.stringify({
            nested: { items: [`Download ${ZH_TTS_MODEL}`] },
          }),
      },
    );

    withFixture(
      (dir, baseline) => {
        assertKilledRule(
          checkWave6WebVoiceLogoutGlossaryRatchet(dir, baseline),
          "zh-cn-banned-glossary-ceiling",
          dir,
        );
      },
      {
        "apps/desktop/src/i18n/locales/zh-CN.json": JSON.stringify({
          notice: `Desktop ${ZH_PROXY_DELIVERY}`,
        }),
      },
    );
  });

  test("M9: malformed JSON in a zh-CN locale file fails closed", () => {
    withFixture(
      (dir, baseline) => {
        assertKilledRule(
          checkWave6WebVoiceLogoutGlossaryRatchet(dir, baseline),
          "zh-cn-glossary-valid-json",
          dir,
        );
      },
      {
        "apps/web/src/i18n/locales/lingerx/broken.zh-CN.json": "{ invalid json",
      },
    );
  });

  test("M10: reducing legacy banned term count passes and emits ratchetDownCandidates", () => {
    withFixture((dir, baseline) => {
      writeTemp(
        dir,
        "apps/web/src/i18n/locales/zh-CN.json",
        JSON.stringify({
          clean: "Clean copy",
          legacyRoutine: `Run ${ZH_ROUTINE_LEGACY} check`,
          legacyProxy: `Status ${ZH_PROXY_DELIVERY}`,
        }),
      );
      const res = checkWave6WebVoiceLogoutGlossaryRatchet(dir, baseline);
      assert.equal(res.ok, true, res.violations.join("\n"));
      assert.equal(res.ratchetDownCandidates.length, 1);
      assert.deepEqual(res.ratchetDownCandidates[0], {
        guard: `${GUARD_ID}:zh-cn-banned-glossary`,
        file: "apps/web/src/i18n/locales/zh-CN.json",
        baseline: { routine_legacy: 1, tts_model: 1, proxy_delivery: 1 },
        actual: { routine_legacy: 1, tts_model: 0, proxy_delivery: 1 },
      });
    });
  });
});

describe("Guard 71 Surface C storage & logout mutation-kill matrix (#2166)", () => {
  test("M11: localStorage.setItem('access_token', ...) and indirect const/template writes fail", () => {
    for (const snippet of [
      'export const f = (t: string) => localStorage.setItem("access_token", t);\n',
      'const AUTH_KEY = "auth_token";\nexport const f = (t: string) => window.localStorage.setItem(AUTH_KEY, t);\n',
      "export const f = (id: string, t: string) => localStorage.setItem(`bearer_token_${id}`, t);\n",
      'const P = "access_token_";\nexport const f = (id: string, t: string) => localStorage.setItem(`${P}${id}`, t);\n',
    ]) {
      withFixture(
        (dir, baseline) => {
          assertKilledRule(
            checkWave6WebVoiceLogoutGlossaryRatchet(dir, baseline),
            "web-no-plaintext-auth-token-storage",
            dir,
          );
        },
        { "apps/web/src/features/sample/leak.ts": snippet },
      );
    }
  });

  test("M12: sessionStorage refreshToken, bracket api_key, property assign, and aliased storage fail", () => {
    for (const snippet of [
      'export const f = (t: string) => sessionStorage.setItem("refreshToken", t);\n',
      'export const f = (k: string) => { localStorage["api_key"] = k; };\n',
      "export const f = (s: string) => { window.sessionStorage.clientSecret = s; };\n",
      'export const f = (k: string) => { const st = window.localStorage; st.setItem("private_key", k); };\n',
    ]) {
      withFixture(
        (dir, baseline) => {
          assertKilledRule(
            checkWave6WebVoiceLogoutGlossaryRatchet(dir, baseline),
            "web-no-plaintext-auth-token-storage",
            dir,
          );
        },
        { "apps/web/src/features/sample/leak.ts": snippet },
      );
    }
  });

  test("M12b: Storage.prototype.setItem.call/.apply and Reflect.apply sensitive writes fail; benign passes (P2-1)", () => {
    for (const snippet of [
      'export const f = (t: string) => Storage.prototype.setItem.call(localStorage, "access_token", t);\n',
      'export const f = (t: string) => window.Storage.prototype.setItem.call(localStorage, "authToken", t);\n',
      'export const f = (t: string) => Storage.prototype.setItem.apply(sessionStorage, ["refreshToken", t]);\n',
      'export const f = (t: string) => globalThis.Storage.prototype.setItem.apply(sessionStorage, ["jwt_token", t]);\n',
      'export const f = (k: string) => Reflect.apply(Storage.prototype.setItem, localStorage, ["api_key", k]);\n',
      'export const f = (s: string) => Storage.prototype["setItem"].call(localStorage, "client_secret", s);\n',
    ]) {
      withFixture(
        (dir, baseline) => {
          assertKilledRule(
            checkWave6WebVoiceLogoutGlossaryRatchet(dir, baseline),
            "web-no-plaintext-auth-token-storage",
            dir,
          );
        },
        { "apps/web/src/features/sample/proto-leak.ts": snippet },
      );
    }

    withFixture(
      (dir, baseline) => {
        const res = checkWave6WebVoiceLogoutGlossaryRatchet(dir, baseline);
        assert.equal(res.ok, true, res.violations.join("\n"));
      },
      {
        "apps/web/src/features/sample/proto-benign.ts": [
          'export const a = () => Storage.prototype.setItem.call(localStorage, "linger_theme_mode", "dark");',
          'export const b = () => localStorage.setItem("tokenCount", "42");',
          'export const c = () => localStorage.setItem("token_count", "42");',
          'export const d = () => localStorage.setItem("maxTokens", "4096");',
          'export const e = () => localStorage.setItem("tokenBudget", "8192");',
        ].join("\n"),
      },
    );
  });

  test("M13: benign localStorage preference and commented-out token write pass cleanly", () => {
    withFixture(
      (dir, baseline) => {
        const res = checkWave6WebVoiceLogoutGlossaryRatchet(dir, baseline);
        assert.equal(res.ok, true, res.violations.join("\n"));
      },
      {
        "apps/web/src/features/sample/benign.ts": [
          '// localStorage.setItem("access_token", tok);',
          '/* sessionStorage.setItem("refreshToken", tok); */',
          'export const save = () => localStorage.setItem("linger_theme_mode", "dark");',
        ].join("\n"),
      },
    );
  });

  test("M14: stripping/detaching logout cleanup helper or hiding behind if (false) fails", () => {
    withFixture((dir, baseline) => {
      editTemp(dir, "apps/web/src/features/auth/use-logout.ts", (s) =>
        s.replace("clearLocalAuthenticatedStorage();", "// removed"),
      );
      assertKilledRule(
        checkWave6WebVoiceLogoutGlossaryRatchet(dir, baseline),
        "logout-storage-cleanup-wiring",
        dir,
      );
    });

    withFixture((dir, baseline) => {
      editTemp(dir, "apps/web/src/app/teamhub-authentication-runtime.ts", (s) =>
        s.replace(
          "module.clearLocalAuthenticatedStorage();",
          "if (false) { module.clearLocalAuthenticatedStorage(); }",
        ),
      );
      assertKilledRule(
        checkWave6WebVoiceLogoutGlossaryRatchet(dir, baseline),
        "logout-storage-cleanup-wiring",
        dir,
      );
    });

    withFixture((dir, baseline) => {
      editTemp(dir, "apps/web/src/app/teamhub-authentication-runtime.ts", (s) =>
        s.replace(
          "  const invalidate = (reason: TeamHubAuthenticationReason) => {\n    clearAuthenticatedState();",
          "  const invalidate = (reason: TeamHubAuthenticationReason) => {\n    // detached from invalidate",
        ),
      );
      assertKilledRule(
        checkWave6WebVoiceLogoutGlossaryRatchet(dir, baseline),
        "logout-storage-cleanup-wiring",
        dir,
      );
    });

    withFixture((dir, baseline) => {
      editTemp(dir, "apps/web/src/features/auth/use-logout.ts", (s) =>
        s.replace(
          "      } finally {\n        endSignOut();\n      }",
          "        endSignOut();\n      } finally {\n        // moved endSignOut out of finally into try\n      }",
        ),
      );
      assertKilledRule(
        checkWave6WebVoiceLogoutGlossaryRatchet(dir, baseline),
        "logout-storage-cleanup-wiring",
        dir,
      );
    });

    withFixture((dir, baseline) => {
      editTemp(dir, "apps/web/src/features/auth/use-logout.ts", (s) =>
        s.replace(
          "      } finally {\n        endSignOut();\n      }",
          "      } finally {\n        if (false) { endSignOut(); }\n      }",
        ),
      );
      assertKilledRule(
        checkWave6WebVoiceLogoutGlossaryRatchet(dir, baseline),
        "logout-storage-cleanup-wiring",
        dir,
      );
    });

    withFixture((dir, baseline) => {
      editTemp(
        dir,
        "apps/web/src/features/auth/local-authenticated-state.ts",
        (s) => s.replace("clearAccountPreferenceKeys();", ""),
      );
      assertKilledRule(
        checkWave6WebVoiceLogoutGlossaryRatchet(dir, baseline),
        "logout-storage-cleanup-wiring",
        dir,
      );
    });
  });

  test("M15: deleting logout cleanup helper file fails closed", () => {
    withFixture((dir, baseline) => {
      fs.rmSync(
        path.join(
          dir,
          "apps/web/src/features/auth/local-authenticated-state.ts",
        ),
      );
      assertKilledRule(
        checkWave6WebVoiceLogoutGlossaryRatchet(dir, baseline),
        "logout-storage-cleanup-wiring",
        dir,
      );
    });
  });
});
