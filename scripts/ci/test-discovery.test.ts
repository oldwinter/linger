import { execFileSync } from "node:child_process";
import {
  globSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

import { roomDocumentE2EShards } from "../../e2e/playwright.e2e-specs";

it("resolves the E2E scripts selected by Make on each Room Document shard", () => {
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));
  const bin = mkdtempSync(join(tmpdir(), "e2e-scripts-"));
  try {
    // Exercise the shell condition without starting a browser or a database.
    writeFileSync(join(bin, "pnpm"), '#!/bin/sh\necho "$*"\n', { mode: 0o755 });
    const commands = (shard: string) =>
      execFileSync(
        "make",
        ["-s", "--no-print-directory", "check-e2e-room-document"],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            PATH: `${bin}:${process.env.PATH}`,
            ROOM_DOCUMENT_E2E_SHARD: shard,
          },
        },
      )
        .trim()
        .split("\n");

    const unsharded = commands("");
    expect(unsharded).toEqual(["test:e2e:config", "test:e2e:room-document"]);
    for (const name of unsharded) expect(scripts[name], name).toBeTruthy();
    expect(scripts["test:e2e:config"].split(/\s+/)).toEqual([
      "vitest",
      "run",
      "e2e/playwright-config.test.ts",
      "e2e/e2e-config.test.ts",
    ]);
    for (const index of roomDocumentE2EShards.keys()) {
      expect(commands(`${index + 1}/${roomDocumentE2EShards.length}`)).toEqual(
        index === 0 ? unsharded : ["test:e2e:room-document"],
      );
    }
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});

it("discovers every Node Services test file exactly once across Vitest projects", () => {
  const cwd = resolve("apps/node-services");
  const listed = JSON.parse(
    execFileSync(
      process.execPath,
      ["node_modules/vitest/vitest.mjs", "list", "--filesOnly", "--json"],
      { cwd, encoding: "utf8" },
    ),
  ) as { file: string }[];
  const expected = globSync("{src,tests}/**/*.test.ts", { cwd });
  expect(listed.map(({ file }) => file).sort()).toEqual(
    expected.map((file) => resolve(cwd, file)).sort(),
  );
});

it.each([
  "apps/node-services",
  "packages/document-model",
  "packages/knowledge-format",
])("checks but does not emit test files in %s", (dir) => {
  const testFiles = (config: string) => {
    const parsed = ts.getParsedCommandLineOfConfigFile(
      resolve(dir, config),
      {},
      {
        ...ts.sys,
        onUnRecoverableConfigFileDiagnostic: (diagnostic) => {
          throw new Error(String(diagnostic.messageText));
        },
      },
    );
    expect(parsed?.errors).toEqual([]);
    return parsed?.fileNames.filter((file) => file.endsWith(".test.ts"));
  };
  const sources = globSync("src/**/*.test.ts", { cwd: dir });
  expect(sources.length).toBeGreaterThan(0);
  expect(testFiles("tsconfig.json")).toEqual(
    expect.arrayContaining(sources.map((file) => resolve(dir, file))),
  );
  expect(testFiles("tsconfig.build.json")).toEqual([]);
});
