import { describe, expect, it } from "vitest";

import {
  agyApprovalRow,
  blankHcNotes,
  inputBoxBelow,
  inputBoxShows,
  isSameAsk,
  moveKeys,
  parsePrompt,
  rowOfOption,
  underInputBox,
} from "./prompt-parser";

describe("prompt-parser (Alma clean-room adaptation)", () => {
  it("parses Claude Code numbered single-select approval prompt with context and hints", () => {
    const screen = [
      "────────────────────────────────────────────────────────",
      "Bash command · from the build agent",
      "",
      "│ pnpm --filter @linger/web test --pool=forks",
      "",
      "Runs unit tests in the local worktree.",
      "Do you want to proceed?",
      "❯ 1. Yes",
      "  2. Yes, and always allow pnpm commands in this project",
      "  3. No, tell assistant what to do differently",
      "Esc to cancel · Tab to amend",
    ].join("\n");

    const prompt = parsePrompt(screen);
    expect(prompt).not.toBeNull();
    expect(prompt?.kind).toBe("single_select");
    expect(prompt?.question).toBe("Do you want to proceed?");
    expect(prompt?.cursor).toBe(0);
    expect(prompt?.options).toHaveLength(3);
    expect(prompt?.options[0]).toMatchObject({
      number: "1",
      label: "Yes",
      selected: true,
      checked: null,
    });
    expect(prompt?.context?.title).toBe("Bash command · from the build agent");
    expect(prompt?.context?.command).toBe(
      "pnpm --filter @linger/web test --pool=forks",
    );
    expect(prompt?.context?.notes).toEqual([
      "Runs unit tests in the local worktree.",
    ]);
    expect(prompt?.hints).toContain("Esc to cancel");
    expect(moveKeys(prompt!, 0)).toEqual(["enter"]);
    expect(moveKeys(prompt!, 1)).toEqual(["down", "enter"]);
    expect(moveKeys(prompt!, 2)).toEqual(["down", "down", "enter"]);
  });

  it("parses Codex multi-select checkboxes with Submit row and computes rowOfOption + moveKeys", () => {
    const screen = [
      "Question 1/2: Which surfaces should we verify?",
      "  1. [✔] Web desktop",
      "❯ 2. [ ] Mobile viewport",
      "  3. [ ] Pure Black OLED",
      "  Submit",
      "Enter to select · Esc to cancel",
    ].join("\n");

    const prompt = parsePrompt(screen);
    expect(prompt).not.toBeNull();
    expect(prompt?.kind).toBe("multi_select");
    expect(prompt?.cursor).toBe(1);
    expect(prompt?.options.map((o) => o.checked)).toEqual([true, false, false]);
    expect(prompt?.submit).toEqual({ label: "Submit", row: 3 });
    expect(rowOfOption(prompt!, 0)).toBe(0);
    expect(rowOfOption(prompt!, 2)).toBe(2);
    expect(moveKeys(prompt!, 0, { confirm: false })).toEqual(["up"]);
    expect(moveKeys(prompt!, 2, { confirm: false })).toEqual(["down"]);
    expect(moveKeys(prompt!, 0, { targetSubmit: true })).toEqual([
      "down",
      "down",
      "enter",
    ]);
  });

  it("parses directory trust confirmation prompts without numbered prefixes", () => {
    const screen = [
      "Do you trust the files in this folder?",
      "/workspace/linger",
      "",
      "❯ Yes, I trust this folder",
      "  No, exit",
    ].join("\n");

    const prompt = parsePrompt(screen);
    expect(prompt).not.toBeNull();
    expect(prompt?.kind).toBe("trust");
    expect(prompt?.question).toBe("Do you trust the files in this folder?");
    expect(prompt?.cursor).toBe(0);
    expect(prompt?.options).toEqual([
      {
        number: "1",
        label: "Yes, I trust this folder",
        selected: true,
        checked: null,
      },
      {
        number: "2",
        label: "No, exit",
        selected: false,
        checked: null,
      },
    ]);
    expect(moveKeys(prompt!, 1)).toEqual(["down", "enter"]);
  });

  it("parses OMP bordered approval boxes in both selectable and strict modes", () => {
    const selectableBox = [
      "╭─ Tool Approval ──────────────────────────────╮",
      "│ Command: git status --short                  │",
      "│ Reason: Inspect pending worktree changes     │",
      "│                                              │",
      "│ ❯ Approve Once                               │",
      "│   Always Approve                             │",
      "│   Deny                                       │",
      "├──────────────────────────────────────────────┤",
      "│ ↑/↓ choose · Enter select · Esc deny         │",
      "╰──────────────────────────────────────────────╯",
    ].join("\n");

    const parsed = parsePrompt(selectableBox);
    expect(parsed).not.toBeNull();
    expect(parsed?.kind).toBe("omp_approval");
    expect(parsed?.question).toBe("Tool Approval");
    expect(parsed?.context?.command).toBe("git status --short");
    expect(parsed?.context?.notes).toEqual([
      "Inspect pending worktree changes",
    ]);
    expect(parsed?.cursor).toBe(0);
    expect(parsed?.options.map((o) => o.label)).toEqual([
      "Approve Once",
      "Always Approve",
      "Deny",
    ]);

    const strictBox = [
      "+- Elevated Approval --------------------------+",
      "| Command: rm -rf dist                         |",
      "| ❯ Approve Once                               |",
      "|   Deny                                       |",
      "+----------------------------------------------+",
      "| Ctrl+Q approve · Esc deny                    |",
      "+----------------------------------------------+",
    ].join("\n");

    const strictParsed = parsePrompt(strictBox);
    expect(strictParsed).not.toBeNull();
    expect(strictParsed?.kind).toBe("omp_approval");
    expect(strictParsed?.cursor).toBeNull();
    expect(moveKeys(strictParsed!, 0)).toEqual(["ctrl+q"]);
    expect(moveKeys(strictParsed!, 1)).toEqual(["esc"]);
  });

  it("parses Agy subagent approval bars above the composer rule", () => {
    const screen = [
      "┃ researcher needs approval for Bash",
      "┃ pnpm --filter @linger/web typecheck",
      "┃ ctrl+k approve · alt+j manage",
      "────────────────────────────────────────",
      "> ",
      "────────────────────────────────────────",
      "? for shortcuts",
    ].join("\n");

    expect(agyApprovalRow(screen.split("\n"))).toBe(2);
    expect(inputBoxShows(screen)).toBe(false);

    const parsed = parsePrompt(screen);
    expect(parsed).not.toBeNull();
    expect(parsed?.kind).toBe("agy_approval");
    expect(parsed?.question).toBe("researcher needs approval for Bash");
    expect(parsed?.options).toHaveLength(2);
    expect(moveKeys(parsed!, 0)).toEqual(["ctrl+k"]);
    expect(moveKeys(parsed!, 1)).toEqual(["alt+j"]);
  });

  it("masks <hc> internal notes so quoted subagent menus never trigger false positives", () => {
    const quotedScreen = [
      '<hc from="t7">',
      "Do you want to proceed?",
      "❯ 1. Yes",
      "  2. No",
      "Esc to cancel",
      "</hc>",
      "────────────────────────────────────────",
      "> Next task",
      "────────────────────────────────────────",
    ].join("\n");

    const masked = blankHcNotes(quotedScreen);
    expect(masked).not.toContain("Do you want to proceed?");
    expect(masked).not.toContain("❯ 1. Yes");
    expect(parsePrompt(quotedScreen)).toBeNull();
  });

  it("rejects ordinary numbered lists sitting above an idle composer input box", () => {
    const proseOverComposer = [
      "Here are the next steps:",
      "1. Run unit tests",
      "2. Inspect bundle size",
      "3. Open pull request",
      "────────────────────────────────────────",
      "❯ ",
      "────────────────────────────────────────",
      "esc to cancel",
    ].join("\n");

    const lines = proseOverComposer.split("\n");
    expect(inputBoxBelow(lines, 3)).toBe(true);
    expect(underInputBox(lines, lines.length - 1)).toBe(true);
    expect(inputBoxShows(proseOverComposer)).toBe(true);
    expect(parsePrompt(proseOverComposer)).toBeNull();
  });

  it("rejects prose lists over composer even when background task rows appear above the footer", () => {
    const screenWithBgTask = [
      "Summary:",
      "1. Build passed",
      "2. Lint passed",
      "────────────────────────────────────────",
      "> waiting",
      "────────────────────────────────────────",
      "● [12:30:01] vitest running",
      "────────────────────────────────────────",
      "esc to cancel",
    ].join("\n");

    const lines = screenWithBgTask.split("\n");
    expect(underInputBox(lines, lines.length - 1)).toBe(true);
    expect(parsePrompt(screenWithBgTask)).toBeNull();
  });

  it("checks structural equivalence in isSameAsk for double-check pre-send safety", () => {
    const base = parsePrompt(
      [
        "────────────────────────────────────",
        "Bash command",
        "│ git status",
        "Proceed?",
        "❯ 1. Yes",
        "  2. No",
        "Esc to cancel",
      ].join("\n"),
    );
    const cursorMoved = parsePrompt(
      [
        "────────────────────────────────────",
        "Bash command",
        "│ git status",
        "Proceed?",
        "  1. Yes",
        "❯ 2. No",
        "Esc to cancel",
      ].join("\n"),
    );
    const differentCommand = parsePrompt(
      [
        "────────────────────────────────────",
        "Bash command",
        "│ rm -rf /tmp/demo",
        "Proceed?",
        "❯ 1. Yes",
        "  2. No",
        "Esc to cancel",
      ].join("\n"),
    );

    expect(isSameAsk(base, cursorMoved)).toBe(true);
    expect(isSameAsk(base, differentCommand)).toBe(false);
    expect(isSameAsk(base, null)).toBe(false);
  });

  it("rejects switched Agy context.detail and switched raw tool approval bodies in isSameAsk (P0-1)", () => {
    const agySafe = parsePrompt(
      [
        "┃ researcher needs approval for Bash",
        "┃ ls -la /tmp",
        "┃ ctrl+k approve · alt+j manage",
        "────────────────────────────────────────",
        "> ",
        "────────────────────────────────────────",
        "? for shortcuts",
      ].join("\n"),
    );
    const agyDangerous = parsePrompt(
      [
        "┃ researcher needs approval for Bash",
        "┃ rm -rf /",
        "┃ ctrl+k approve · alt+j manage",
        "────────────────────────────────────────",
        "> ",
        "────────────────────────────────────────",
        "? for shortcuts",
      ].join("\n"),
    );
    expect(agySafe?.context?.command).toBeNull();
    expect(agySafe?.context?.detail).toEqual(["ls -la /tmp"]);
    expect(agyDangerous?.context?.detail).toEqual(["rm -rf /"]);
    expect(isSameAsk(agySafe, agyDangerous)).toBe(false);

    const rawToolA = parsePrompt(
      [
        "────────────────────────────────────",
        "Write file",
        "│ target: README.md",
        "│ +hello",
        "Do you want to proceed?",
        "❯ 1. Yes",
        "  2. No",
        "Esc to cancel",
      ].join("\n"),
    );
    const rawToolB = parsePrompt(
      [
        "────────────────────────────────────",
        "Write file",
        "│ target: /etc/hosts",
        "│ +malicious",
        "Do you want to proceed?",
        "❯ 1. Yes",
        "  2. No",
        "Esc to cancel",
      ].join("\n"),
    );
    expect(rawToolA?.context?.raw).not.toBeNull();
    expect(rawToolB?.context?.raw).not.toBeNull();
    expect(isSameAsk(rawToolA, rawToolB)).toBe(false);

    const ompRawA = parsePrompt(
      [
        "╭─ Tool Approval ──────────────────────────────╮",
        "│ Action payload alpha                         │",
        "│                                              │",
        "│ ❯ Approve Once                               │",
        "│   Deny                                       │",
        "├──────────────────────────────────────────────┤",
        "│ ↑/↓ choose · Enter select · Esc deny         │",
        "╰──────────────────────────────────────────────╯",
      ].join("\n"),
    );
    const ompRawB = parsePrompt(
      [
        "╭─ Tool Approval ──────────────────────────────╮",
        "│ Action payload beta                          │",
        "│                                              │",
        "│ ❯ Approve Once                               │",
        "│   Deny                                       │",
        "├──────────────────────────────────────────────┤",
        "│ ↑/↓ choose · Enter select · Esc deny         │",
        "╰──────────────────────────────────────────────╯",
      ].join("\n"),
    );
    expect(ompRawA?.context?.raw).toContain("alpha");
    expect(ompRawB?.context?.raw).toContain("beta");
    expect(isSameAsk(ompRawA, ompRawB)).toBe(false);
  });

  it("strips vertical side-panel dividers before parsing choices", () => {
    const splitScreen = [
      "Do you want to apply?      │ diff --git a/app.ts b/app.ts",
      "❯ 1. Yes                   │ @@ -1,2 +1,2 @@",
      "  2. No                    │ -oldLine()",
      "Esc to cancel              │ +newLine()",
    ].join("\n");

    const prompt = parsePrompt(splitScreen);
    expect(prompt).not.toBeNull();
    expect(prompt?.question).toBe("Do you want to apply?");
    expect(prompt?.options.map((o) => o.label)).toEqual(["Yes", "No"]);
  });
});
