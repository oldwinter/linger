import js from "@eslint/js";
import globals from "globals";
import jsxA11y from "eslint-plugin-jsx-a11y";
import reactHooks from "eslint-plugin-react-hooks";
import tseslint from "typescript-eslint";

const typedFiles = [
  "apps/{web,node-services,voice-runtime,computer,teamhub-cli,desktop,linger-installer,mobile,chrome-extension}/**/*.{ts,tsx,mts,cts}",
  "packages/**/*.{ts,tsx,mts,cts}",
];

const nodeServiceRoles = ["agent", "memory", "llm-wiki", "document", "voice"];

// Roles in apps/node-services share only host-level seams under src/ and
// packages/*; they must never import sibling role modules directly.
const nodeServiceRoleBoundaryConfigs = nodeServiceRoles.map((role) => {
  const siblingRoles = nodeServiceRoles.filter((other) => other !== role);
  return {
    files: [`apps/node-services/src/${role}/**/*.{ts,tsx,mts,cts}`],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: siblingRoles.map((other) => ({
            group: [
              `../${other}`,
              `../${other}/*`,
              `../../${other}`,
              `../../${other}/*`,
              `../../../${other}`,
              `../../../${other}/*`,
              `../../../../${other}`,
              `../../../../${other}/*`,
            ],
            message: `Role "${role}" must not import sibling role "${other}" directly; exchange data through host-owned seams in apps/node-services/src/.`,
          })),
        },
      ],
    },
  };
});

const cjkIdeograph = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/u;

const lingerPlugin = {
  rules: {
    "english-only": {
      meta: {
        type: "problem",
        docs: {
          description:
            "Forbid CJK ideographs in repository code and tests outside i18n locale catalogs.",
        },
        schema: [],
      },
      create(context) {
        return {
          Program(node) {
            const text = context.sourceCode.getText();
            const match = cjkIdeograph.exec(text);
            if (!match) return;
            const loc = context.sourceCode.getLocFromIndex(match.index);
            context.report({
              node,
              loc,
              message:
                "Repository code and tests are English-only; import translations from locales/zh-CN.json or use \\uXXXX Unicode escapes.",
            });
          },
        };
      },
    },
  },
};

export default [
  {
    ignores: [
      "node_modules/**",
      "coverage/**",
      "dist/**",
      "**/dist/**",
      ".worktrees/**",
      ".linger-runtime/**",
      "playwright-report/**",
      "skills/builtin/*/*/**",
      "test-results/**",
      ".claude/**",
      ".cache/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    linterOptions: {
      reportUnusedDisableDirectives: "error",
    },
  },
  {
    files: ["**/*.{ts,tsx,mts,cts}"],
    rules: {
      "@typescript-eslint/consistent-type-definitions": ["error", "interface"],
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
        },
      ],
    },
  },
  {
    files: typedFiles,
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/await-thenable": "error",
      // react-router loaders throw `redirect()` / `Response` by design.
      "@typescript-eslint/only-throw-error": [
        "error",
        { allow: [{ from: "lib", name: "Response" }] },
      ],
      // Rejecting with `any`/`unknown` forwards caught errors and AbortSignal
      // reasons unchanged, matching only-throw-error's default behavior.
      "@typescript-eslint/prefer-promise-reject-errors": [
        "error",
        { allowThrowingAny: true, allowThrowingUnknown: true },
      ],
      "@typescript-eslint/no-base-to-string": "error",
      "@typescript-eslint/restrict-template-expressions": "error",
      "@typescript-eslint/no-unnecessary-type-assertion": "error",
      "@typescript-eslint/no-redundant-type-constituents": "error",
    },
  },
  {
    files: [
      "apps/web/src/**/*.{ts,tsx}",
      "apps/linger-installer/src/web/**/*.{ts,tsx}",
    ],
    plugins: { "react-hooks": reactHooks },
    rules: {
      "react-hooks/rules-of-hooks": "error",
      "react-hooks/exhaustive-deps": "error",
    },
  },
  {
    ...jsxA11y.flatConfigs.recommended,
    files: [
      "apps/web/src/**/*.{ts,tsx}",
      "apps/linger-installer/src/web/**/*.{ts,tsx}",
    ],
  },
  ...nodeServiceRoleBoundaryConfigs,
  {
    files: ["**/*.mjs"],
    languageOptions: {
      globals: globals.node,
    },
  },
  // Structured logging: Node services and Voice Runtime log through createJsonLogger, never console.*.
  {
    files: ["apps/node-services/src/**/*.ts", "apps/voice-runtime/src/**/*.ts"],
    ignores: [
      "**/*.test.ts",
      "apps/node-services/src/process-lifecycle.ts",
      "apps/node-services/src/agent/main.ts",
      "apps/node-services/src/agent/observability/agent-log.ts",
      "apps/node-services/src/agent/observability/agent-log-file-sink.ts",
      "apps/node-services/src/memory/*-cli.ts",
      "apps/node-services/src/memory/sync-runners.ts",
    ],
    rules: {
      "no-console": "error",
    },
  },
  // Runtime code must not mutate process.env.
  {
    files: [
      "apps/*/src/**/*.{ts,tsx,mts,mjs}",
      "packages/*/src/**/*.{ts,tsx,mts,mjs}",
    ],
    ignores: ["**/*.test.*", "**/test/**", "**/tests/**"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector:
            'AssignmentExpression[left.object.object.name="process"][left.object.property.name="env"]',
          message:
            "Do not mutate process.env in runtime code; pass typed configuration values instead.",
        },
        {
          selector:
            'UnaryExpression[operator="delete"][argument.object.object.name="process"][argument.object.property.name="env"]',
          message:
            "Do not delete process.env entries in runtime code; pass typed configuration values instead.",
        },
      ],
    },
  },
  // Web UI icon, HTTP client, and document collaboration boundaries.
  // Flat config replaces (rather than merges) duplicate rule entries on the
  // same file, so overlapping scopes combine their restricted paths explicitly.
  {
    files: ["apps/web/src/**/*.{ts,tsx}"],
    ignores: [
      "apps/web/src/components/ui/icon.tsx",
      "apps/web/src/test/**",
      "apps/web/src/features/rooms/runtime-status/runtime-tool-presentation.ts",
      "apps/web/src/features/rooms/task-sidebar/adapters/runtime-history-view.tsx",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "lucide-react",
              message:
                "Render icons through src/components/ui/icon.tsx with @hugeicons/core-free-icons instead of lucide-react.",
            },
            {
              name: "@hugeicons/react",
              message:
                "Import Icon from src/components/ui/icon.tsx instead of @hugeicons/react directly.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["apps/web/src/components/ui/icon.tsx"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "lucide-react",
              message:
                "Render icons through src/components/ui/icon.tsx with @hugeicons/core-free-icons instead of lucide-react.",
            },
          ],
        },
      ],
    },
  },
  {
    files: [
      "apps/web/src/features/rooms/runtime-status/runtime-tool-presentation.ts",
      "apps/web/src/features/rooms/task-sidebar/adapters/runtime-history-view.tsx",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "@hugeicons/react",
              message:
                "Import Icon from src/components/ui/icon.tsx instead of @hugeicons/react directly.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["apps/web/src/**/*.{ts,tsx}"],
    ignores: [
      "**/*.test.*",
      "apps/web/src/test/**",
      "apps/web/src/features/teamhub/**",
      "apps/web/src/app/route-error-content.ts",
      "apps/web/src/features/rooms/files/audio-preview-player.tsx",
      "apps/web/src/features/rooms/files/audio-waveform.ts",
      "apps/web/src/features/rooms/files/office-preview-frame-source.ts",
    ],
    rules: {
      "no-restricted-globals": [
        "error",
        {
          name: "fetch",
          message:
            "Use the typed TeamHub client under src/features/teamhub/ instead of raw fetch().",
        },
      ],
    },
  },
  {
    files: ["apps/web/src/features/rooms/documents/**/*.{ts,tsx}"],
    ignores: [
      "apps/web/src/features/rooms/documents/room-document-collaboration.ts",
      "apps/web/src/features/rooms/documents/room-document-collaboration.test.ts",
      "apps/web/src/features/rooms/documents/room-document-save-tracker.ts",
      "apps/web/src/features/rooms/documents/room-document-save-tracker.test.ts",
      "apps/web/src/features/rooms/documents/room-document-local-copies.test.ts",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "lucide-react",
              message:
                "Render icons through src/components/ui/icon.tsx with @hugeicons/core-free-icons instead of lucide-react.",
            },
            {
              name: "@hugeicons/react",
              message:
                "Import Icon from src/components/ui/icon.tsx instead of @hugeicons/react directly.",
            },
            {
              name: "@hocuspocus/provider",
              message:
                "Keep Hocuspocus transport behind the collaboration-session boundary.",
            },
            {
              name: "y-indexeddb",
              message:
                "Keep IndexedDB persistence behind the collaboration-session boundary.",
            },
            {
              name: "fake-indexeddb",
              message: "Keep fake-indexeddb confined to local-copy unit tests.",
            },
          ],
        },
      ],
    },
  },
  // Node Services role isolation: jsdom, document, and llm-wiki boundaries.
  {
    files: ["apps/node-services/src/**/*.ts"],
    ignores: ["apps/node-services/src/document/**"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "jsdom",
              message:
                "Only the isolated document worker under src/document/ may import jsdom.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["apps/node-services/src/document/**/*.ts"],
    rules: {
      "no-restricted-globals": [
        "error",
        {
          name: "fetch",
          message:
            "The document role serves internal routes only and makes no outbound HTTP calls.",
        },
      ],
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "undici",
              message: "The document role makes no outbound HTTP calls.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["apps/node-services/src/llm-wiki/**/*.ts"],
    rules: {
      "no-restricted-globals": [
        "error",
        {
          name: "fetch",
          message:
            "The llm-wiki role is an in-process generator with no outbound HTTP calls.",
        },
      ],
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "jsdom",
              message:
                "Only the isolated document worker under src/document/ may import jsdom.",
            },
            {
              name: "node:child_process",
              message: "The llm-wiki role must not spawn subprocesses.",
            },
            {
              name: "node:http",
              message: "The llm-wiki role must not make outbound HTTP calls.",
            },
            {
              name: "node:https",
              message: "The llm-wiki role must not make outbound HTTPS calls.",
            },
            {
              name: "undici",
              message: "The llm-wiki role must not make outbound HTTP calls.",
            },
            {
              name: "@modelcontextprotocol/sdk",
              message: "The llm-wiki role must not host or call MCP servers.",
            },
          ],
        },
      ],
    },
  },
  // Local installation: Windows-safe renameRetrying and operation.sqlite lock isolation.
  {
    files: ["packages/local-installation/src/**/*.ts"],
    ignores: [
      "**/*.test.ts",
      "packages/local-installation/src/fs-retry.ts",
      "packages/local-installation/src/local-models.ts",
      "packages/local-installation/src/local-models-lock.ts",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "node:fs/promises",
              importNames: ["rename"],
              message:
                "Use renameRetrying from ./fs-retry.js instead of raw fs/promises.rename for Windows lock safety.",
            },
            {
              name: "react",
              message:
                "@linger/local-installation must not import UI frameworks.",
            },
            {
              name: "react-dom",
              message:
                "@linger/local-installation must not import UI frameworks.",
            },
            {
              name: "electron",
              message: "@linger/local-installation must not import Electron.",
            },
          ],
          patterns: [
            {
              group: ["*local-models-lock", "*local-models-lock.*"],
              message:
                "Only local-models.ts may acquire the operation.sqlite lock.",
            },
          ],
        },
      ],
    },
  },
  {
    files: [
      "packages/local-installation/src/local-models.ts",
      "packages/local-installation/src/local-models-lock.ts",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          paths: [
            {
              name: "node:fs/promises",
              importNames: ["rename"],
              message:
                "Use renameRetrying from ./fs-retry.js instead of raw fs/promises.rename for Windows lock safety.",
            },
            {
              name: "react",
              message:
                "@linger/local-installation must not import UI frameworks.",
            },
            {
              name: "react-dom",
              message:
                "@linger/local-installation must not import UI frameworks.",
            },
            {
              name: "electron",
              message: "@linger/local-installation must not import Electron.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["apps/linger-installer/src/**/*.ts"],
    ignores: ["**/*.test.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["*local-models-lock", "*local-models-lock.*"],
              message:
                "Only local-models.ts may acquire the operation.sqlite lock.",
            },
          ],
        },
      ],
    },
  },
  {
    files: ["**/*.{js,cjs,mjs,jsx,ts,tsx,mts,cts}"],
    ignores: [
      "apps/web/src/i18n/locales/**",
      "apps/desktop/src/i18n/locales/**",
    ],
    plugins: { linger: lingerPlugin },
    rules: {
      "linger/english-only": "error",
    },
  },
];
