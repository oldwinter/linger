import type { TeamHubLocalRuntimeType as Runtime } from "@/features/teamhub/teamhub-types";

export const appNames = {
  claude: "Claude Code",
  codex: "Codex",
  pi: "Pi",
  antigravity: "Antigravity",
  gemini: "Gemini CLI",
  cursor: "Cursor CLI",
  opencode: "OpenCode",
  hermes: "Hermes",
  dsh: "DeepSeek Harness",
  acp: "ACP",
} satisfies Record<Runtime, string>;
