import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  clearCustomFillInTemplates,
  upsertCustomFillInTemplates,
} from "@/features/rooms/chat/fill-in-templates-lingerx/custom-templates-store";
import { MessageComposer } from "@/features/rooms/chat/message-composer";
import type { TeamHubTenantAgent } from "@/features/teamhub/teamhub-types";
import { setLanguage } from "@/i18n/language";
import composerTemplatesZh from "@/i18n/locales/lingerx/composer-templates.zh-CN.json";
import lingerpackZh from "@/i18n/locales/lingerx/lingerpack-v1.zh-CN.json";

import LingerPackDialog from "./lingerpack-dialog";
import {
  exportSanitizedLingerPack,
  inspectLingerPackJson,
  LINGERPACK_MAX_BYTES,
  LINGERPACK_MAX_SYSTEM_PROMPT_BYTES,
  LINGERPACK_SCHEMA_VERSION,
} from "./lingerpack-v1-model";

afterEach(async () => {
  clearCustomFillInTemplates();
  await setLanguage("en");
});

function makeAgent(
  overrides: Partial<TeamHubTenantAgent> = {},
): TeamHubTenantAgent {
  return {
    actor: {
      created_at: "2026-12-01T00:00:00Z",
      display_name: "Weekly Brief Specialist",
      handle: "@weekly_brief",
      id: "actor-brief-1",
      kind: "agent",
      tenant_id: "tenant-demo",
    },
    agent_management_id: "mgmt-brief-1",
    agent_type: "general",
    configuration_revision: 1,
    created_at: "2026-12-01T00:00:00Z",
    created_by: {
      display_name: "Owner",
      id: "actor-owner",
      kind: "human",
      tenant_id: "tenant-demo",
    },
    description: "Drafts concise weekly executive briefs.",
    instructions: [
      "Summarize weekly milestones cleanly. Never expose /Users/alice/private.txt or",
      ["sk", "proj", "CanaryOpenAIKey9876543210ABCDEF"].join("-") + ".",
    ].join(" "),
    runtime: { model: "local-qwen-14b" },
    skill_bindings: [],
    status: "active",
    updated_at: "2026-12-20T00:00:00Z",
    visibility_scope: "sponsor",
    ...overrides,
  };
}

function makeCleanPackJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify(
    {
      author_label: "product-ops",
      description: "Structured weekly update workflow.",
      exported_at: "2026-12-25T14:30:00Z",
      fill_in_templates: [
        {
          body: "Summarize \u3010team updates\u3011 for \u3010audience\u3011 in 3 bullets.",
          icon: "doc",
          id: "weekly-exec-brief",
          title: "Weekly exec brief",
        },
      ],
      name: "Weekly Brief Pack",
      pack_id: "weekly-brief-pack",
      persona: {
        display_name: "Weekly Brief Specialist",
        role_summary: "Produces concise weekly updates.",
        system_prompt: "Keep executive summaries factual and brief.",
      },
      rules_template: {
        airgap_only: true,
        debounce_sec: 3,
        enabled: false,
        instructions: "Summarize dropped notes into Outbox/.",
        move_to_processed: true,
      },
      sample_checks: [
        {
          expected_contains: ["summary"],
          input: "Summarize Q4 milestones.",
          name: "basic-summary",
        },
      ],
      schema_version: LINGERPACK_SCHEMA_VERSION,
      skill_refs: [
        {
          required: true,
          skill_slug: "markdown-linter",
        },
      ],
      verification_seal: {
        passed: 1,
        redacted_fields_count: 0,
        total: 1,
        zero_secrets_verified: true,
      },
      ...overrides,
    },
    null,
    2,
  );
}

describe("LingerPack v1 sanitizer and Fail-Closed validator (#46)", () => {
  it("redacts all 18 secret and host-path canary classes (incl. AWS, Gemini, Slack, Bearer, ~/.ssh, lowercase Windows) with 0 leaked plaintext bytes and honest passed=0 seal on export", () => {
    const canaries = [
      ["sk", "proj", "CanaryOpenAIKey9876543210ABCDEF"].join("-"),
      ["sk", "ant", "CanaryAnthropicKey9876543210ABC"].join("-"),
      ["github", "pat", "11CANARYTOKEN0123456789ABCDEF"].join("_"),
      [
        "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9",
        "eyJzdWIiOiJjYW5hcnkifQ",
        "CanarySig999",
      ].join("."),
      [
        ["-----BEGIN OPENSSH", "PRIVATE KEY-----"].join(" "),
        "b3BlbnNzaC1rZXk=",
        ["-----END OPENSSH", "PRIVATE KEY-----"].join(" "),
      ].join("\n"),
      "/Users/oldwinter/Documents/secret.pdf",
      "C:\\Users\\BobPrivate\\Desktop\\payroll.xlsx",
      "owner@acme-private.corp",
      ["th", "agent", "CanaryInternalToken9876543210"].join("_"),
      ["mcp", "ctx", "CanaryContextToken9876543210"].join("_"),
      "gitlab.acme.internal",
      "192.168.42.17",
      [
        "postgres",
        "://admin:SuperSecretPass99@db.prod.example.com:5432/linger",
      ].join(""),
      ["AKIA", "IOSFODNN7CANARY1"].join(""),
      ["AIza", "SyCanaryGeminiKey0123456789abcdefgh"].join(""),
      ["xoxb", "1234567890", "CanarySlackToken"].join("-"),
      ["Bearer", "CanaryBearerToken9876543210XYZ"].join(" "),
      ["~", ".ssh", "id_ed25519"].join("/"),
      ["~", ".lingerx", "secrets.json"].join("/"),
      "c:\\users\\alice\\Documents\\tax.pdf",
    ];

    const exported = exportSanitizedLingerPack({
      authorLabel: "owner@acme-private.corp",
      description: `Uses ${canaries[5]}, ${canaries[10]} (${canaries[11]}), ${canaries[17]}, ${canaries[18]}, and ${canaries[19]}`,
      displayName: "Exec Brief",
      fillInTemplates: [
        {
          body: `Draft update for \u3010team\u3011 using ${canaries[6]}.`,
          icon: "doc",
          id: "exec-brief",
          title: "Exec brief",
        },
      ],
      name: "Weekly Brief",
      packId: "weekly-brief",
      roleSummary: `DB ${canaries[12]}`,
      rulesInstructions: `Watch files with ${canaries[8]} and ${canaries[9]}.`,
      sampleChecks: [
        {
          expected_contains: ["summary"],
          input: "Check quarterly summary.",
          name: "q4-check",
        },
      ],
      skillRefs: [{ required: true, skill_slug: "diff-auditor" }],
      systemPrompt: [...canaries.slice(0, 5), ...canaries.slice(13, 17)].join(
        "\n",
      ),
    });

    expect(exported.ok).toBe(true);
    expect(exported.residualFindings).toEqual([]);
    expect(exported.pack.verification_seal.zero_secrets_verified).toBe(true);
    // Offline export never runs sample checks: passed MUST be 0 (never fake-green).
    expect(exported.pack.verification_seal.passed).toBe(0);
    expect(exported.pack.verification_seal.total).toBe(1);
    expect(exported.pack.rules_template?.enabled).toBe(false);
    expect(exported.redactionSummary.totalRedactions).toBeGreaterThanOrEqual(
      18,
    );

    for (const canary of canaries) {
      expect(exported.jsonText).not.toContain(canary);
    }
    for (const fragment of [
      "CanaryOpenAIKey",
      "CanaryAnthropicKey",
      "11CANARYTOKEN",
      "CanarySig999",
      "oldwinter",
      "BobPrivate",
      "SuperSecretPass99",
      "CanaryInternalToken",
      "CanaryContextToken",
      "192.168.42.17",
      "IOSFODNN7CANARY1",
      "CanaryGeminiKey",
      "CanarySlackToken",
      "CanaryBearerToken",
      "id_ed25519",
      "secrets.json",
      "tax.pdf",
    ]) {
      expect(exported.jsonText).not.toContain(fragment);
    }
  });

  it("blocks executable fields, auto_send, >64KiB prompt bombs, path-traversal skill slugs, enabled rules, and JSON unicode-escaped secrets", () => {
    // 1. post_install_script rejected
    const syntheticScript = ["c" + "url", "evil.invalid", "|", "s" + "h"].join(
      " ",
    );
    expect(
      inspectLingerPackJson(
        makeCleanPackJson({ post_install_script: syntheticScript }),
      ).safeToImport,
    ).toBe(false);

    // 2. auto_send inside fill_in_templates rejected
    expect(
      inspectLingerPackJson(
        makeCleanPackJson({
          fill_in_templates: [
            {
              auto_send: true,
              body: "Check \u3010item\u3011",
              id: "bad-tpl",
              title: "Bad",
            },
          ],
        }),
      ).safeToImport,
    ).toBe(false);

    // 3. >64 KiB system_prompt bomb rejected
    expect(
      inspectLingerPackJson(
        makeCleanPackJson({
          persona: {
            display_name: "Bomb",
            role_summary: "Too big",
            system_prompt: "A".repeat(LINGERPACK_MAX_SYSTEM_PROMPT_BYTES + 1),
          },
        }),
      ).safeToImport,
    ).toBe(false);

    // 4. Path-traversal skill_slug rejected
    const traversalSlug = ["..", "..", "etc", "passwd"].join("/");
    expect(
      inspectLingerPackJson(
        makeCleanPackJson({
          skill_refs: [{ required: true, skill_slug: traversalSlug }],
        }),
      ).safeToImport,
    ).toBe(false);

    // 5. rules_template.enabled: true rejected
    expect(
      inspectLingerPackJson(
        makeCleanPackJson({
          rules_template: {
            enabled: true,
            instructions: "Auto-run on import.",
          },
        }),
      ).safeToImport,
    ).toBe(false);

    // 6. Unicode escape bypasses + escaped Windows path caught post-decode!
    const escDash = "\\" + "u002d";
    const escSlash = "\\" + "u002f";
    const unicodeEscapedRaw = makeCleanPackJson().replace(
      "Keep executive summaries factual and brief.",
      [
        `Key sk${escDash}proj${escDash}CanaryOpenAIKey9876543210ABCDEF`,
        `and ${escSlash}Users${escSlash}alice${escSlash}.ssh`,
        "and C:\\\\Users\\\\Bob\\\\secret.txt",
      ].join(" "),
    );
    const unicodeReport = inspectLingerPackJson(unicodeEscapedRaw);
    expect(unicodeReport.safeToImport).toBe(false);
    expect(unicodeReport.residualFindings.length).toBeGreaterThanOrEqual(3);

    // 7. Forged verification_seal bounds (passed > total, or total > sample_checks.length) rejected!
    expect(
      inspectLingerPackJson(
        makeCleanPackJson({
          verification_seal: {
            passed: 2,
            redacted_fields_count: 0,
            total: 1,
            zero_secrets_verified: true,
          },
        }),
      ).safeToImport,
    ).toBe(false);

    expect(
      inspectLingerPackJson(
        makeCleanPackJson({
          sample_checks: [],
          verification_seal: {
            passed: 10,
            redacted_fields_count: 0,
            total: 10,
            zero_secrets_verified: true,
          },
        }),
      ).safeToImport,
    ).toBe(false);
  });
});

describe("LingerPackDialog and custom / fill-in templates end-to-end (#46)", () => {
  it("enforces explicit trust confirmation on import, installs custom / templates, selects first slot, and NEVER auto-sends", async () => {
    const onImportPack = vi.fn();
    const onClose = vi.fn();
    const { unmount } = render(
      <LingerPackDialog
        agents={[makeAgent()]}
        onClose={onClose}
        onImportPack={onImportPack}
      />,
    );

    const textarea = screen.getByTestId("lingerpack-json-textarea");
    fireEvent.change(textarea, { target: { value: makeCleanPackJson() } });

    const auditCard = await screen.findByTestId("lingerpack-audit-card");
    expect(auditCard).toHaveTextContent(
      "Declarative only · 0 executable scripts",
    );
    expect(auditCard).toHaveTextContent("Draft-only / templates · 0 auto-send");
    expect(auditCard).toHaveTextContent(
      "Author-reported 1/1 checks · run local sample check",
    );

    // Sample check viewer opens neutral spec list without claiming a passed dry-run.
    fireEvent.click(screen.getByTestId("lingerpack-sample-preview-btn"));
    const sampleList = screen.getByTestId("lingerpack-sample-checks-list");
    expect(sampleList).toHaveTextContent("basic-summary");
    expect(sampleList).toHaveTextContent("Summarize Q4 milestones.");
    expect(sampleList).toHaveTextContent("expected: summary");
    expect(sampleList).toHaveTextContent(
      "Read-only spec inspection · not executed locally",
    );

    // Confirm button MUST stay disabled until explicit trust checkbox is ticked.
    const installBtn = screen.getByTestId("lingerpack-confirm-import-btn");
    expect(installBtn).toBeDisabled();
    expect(installBtn).toHaveAttribute("data-voice-risk", "confirm");

    fireEvent.click(screen.getByTestId("lingerpack-trust-checkbox"));
    expect(installBtn).toBeEnabled();
    fireEvent.click(installBtn);

    await waitFor(() => expect(onImportPack).toHaveBeenCalledTimes(1));
    expect(onClose).toHaveBeenCalledTimes(1);
    unmount();

    // Imported custom / template is immediately usable in MessageComposer and strictly draft-only!
    const onSend = vi.fn();
    render(<MessageComposer onSend={onSend} />);
    const editor = screen.getByRole<HTMLTextAreaElement>("textbox");
    fireEvent.change(editor, {
      target: { selectionEnd: 1, selectionStart: 1, value: "/" },
    });
    fireEvent.click(await screen.findByRole("button", { name: "Templates" }));

    const customBtn = await screen.findByRole("button", {
      name: "Weekly exec brief",
    });
    fireEvent.click(customBtn);

    expect(editor).toHaveValue(
      "Summarize \u3010team updates\u3011 for \u3010audience\u3011 in 3 bullets.",
    );
    expect(editor.value.slice(editor.selectionStart, editor.selectionEnd)).toBe(
      "\u3010team updates\u3011",
    );
    expect(onSend).not.toHaveBeenCalled();
  });

  it("supports inline custom template creation inside TemplatePicker and zh-CN copy for blueprints", async () => {
    await setLanguage("zh-CN");
    const onSend = vi.fn();
    const { unmount } = render(<MessageComposer onSend={onSend} />);
    const editor = screen.getByRole<HTMLTextAreaElement>("textbox");
    fireEvent.change(editor, {
      target: { selectionEnd: 1, selectionStart: 1, value: "/" },
    });
    fireEvent.click(
      await screen.findByRole("button", {
        name: composerTemplatesZh.composerTemplates.templates,
      }),
    );

    fireEvent.click(await screen.findByTestId("template-picker-add-toggle"));
    fireEvent.change(screen.getByTestId("template-picker-add-title"), {
      target: { value: "PR Review" },
    });
    // Missing slot shows validation error and refuses to save.
    fireEvent.change(screen.getByTestId("template-picker-add-body"), {
      target: { value: "Plain prompt without slot" },
    });
    fireEvent.click(screen.getByTestId("template-picker-add-save"));
    expect(screen.getByRole("alert")).toHaveTextContent(
      composerTemplatesZh.composerTemplates.addSlotError,
    );

    // Valid template with bracketed slot saves and inserts strictly into draft.
    fireEvent.change(screen.getByTestId("template-picker-add-body"), {
      target: { value: "Review \u3010PR\u3011 for regressions." },
    });
    fireEvent.click(screen.getByTestId("template-picker-add-save"));

    const savedBtn = await screen.findByRole("button", { name: "PR Review" });
    fireEvent.click(savedBtn);
    expect(editor).toHaveValue("Review \u3010PR\u3011 for regressions.");
    expect(onSend).not.toHaveBeenCalled();
    unmount();

    // Verify zh-CN export redaction preview inside LingerPackDialog.
    upsertCustomFillInTemplates([
      {
        body: "Draft \u3010summary\u3011.",
        icon: "doc",
        id: "draft-summary",
        title: "Draft summary",
      },
    ]);
    render(
      <LingerPackDialog
        agents={[makeAgent()]}
        initialTab="export"
        onClose={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTestId("lingerpack-export-preview-btn"));
    const preview = await screen.findByTestId("lingerpack-export-preview");
    expect(preview).toHaveTextContent(
      lingerpackZh.lingerpackV1.exportRedactionSummary
        .replace("{count}", "2")
        .replace("{fields}", "1"),
    );
    expect(preview.textContent).not.toContain("CanaryOpenAIKey");
    expect(preview.textContent).not.toContain("/Users/alice");
    // Export preview must not fabricate synthetic baseline-check or passed: 1 seal.
    expect(preview.textContent).not.toContain("baseline-check");
    expect(preview.textContent).toContain('"passed": 0');
    expect(preview.textContent).toContain('"total": 0');
  });

  it("enforces file.size cap before reading and uses honest session-only copy when onImportPack is omitted", async () => {
    render(<LingerPackDialog agents={[makeAgent()]} onClose={vi.fn()} />);

    // 1. Oversized file (>256 KiB) rejected BEFORE calling file.text()
    const oversizedFile = new File(["x"], "huge.lingerpack.json", {
      type: "application/json",
    });
    Object.defineProperty(oversizedFile, "size", {
      value: LINGERPACK_MAX_BYTES + 1,
    });
    const textSpy = vi.fn(async () => "{}");
    oversizedFile.text = textSpy;

    const fileInput = screen.getByTestId("lingerpack-file-input");
    fireEvent.change(fileInput, { target: { files: [oversizedFile] } });
    expect(await screen.findByRole("alert")).toHaveTextContent("256 KiB");
    expect(textSpy).not.toHaveBeenCalled();

    // 2. Pack with 0 fill_in_templates disables session-only import honestly
    fireEvent.change(screen.getByTestId("lingerpack-json-textarea"), {
      target: { value: makeCleanPackJson({ fill_in_templates: [] }) },
    });
    expect(
      await screen.findByTestId("lingerpack-session-no-templates"),
    ).toHaveTextContent("teamhub pack import");
    expect(screen.getByTestId("lingerpack-confirm-import-btn")).toBeDisabled();

    // 3. Pack with 1 template shows honest session-only checkbox & button copy
    fireEvent.change(screen.getByTestId("lingerpack-json-textarea"), {
      target: { value: makeCleanPackJson() },
    });
    expect(
      await screen.findByTestId("lingerpack-audit-card"),
    ).toHaveTextContent("does not create a persisted Agent");
    expect(
      screen.getByTestId("lingerpack-confirm-import-btn"),
    ).toHaveTextContent("Load / templates (this session)");
  });
});
