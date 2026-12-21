import type { Message } from "@/i18n/messages";

import { unifiedGatewayMessages as m } from "./unified-gateway.messages";

export type GatewayClientPresetId =
  | "claude-code"
  | "codex-cli"
  | "cursor"
  | "cherry-studio"
  | "openai-sdk"
  | "anthropic-sdk"
  | "curl";

export interface GatewayClientPreset {
  readonly id: GatewayClientPresetId;
  readonly label: Message<string>;
  readonly language: string;
  readonly code: string;
}

export interface GatewayPresetParams {
  readonly port: number;
  readonly modelId: string;
  readonly apiKey: string;
}

const DEFAULT_PLACEHOLDER_MODEL = "your-local-model-id";
export const PLACEHOLDER_API_KEY = "sk-lx-YOUR_API_KEY";

export function buildGatewayClientPresets(
  params: GatewayPresetParams,
): readonly GatewayClientPreset[] {
  const port = params.port || 23333;
  const baseOrigin = `http://127.0.0.1:${port}`;
  const baseV1 = `${baseOrigin}/v1`;
  const model = params.modelId.trim() || DEFAULT_PLACEHOLDER_MODEL;
  const key = params.apiKey.trim() || PLACEHOLDER_API_KEY;

  return [
    {
      id: "claude-code",
      label: m.presetClaudeCode,
      language: "bash",
      code: [
        `export ANTHROPIC_BASE_URL="${baseOrigin}"`,
        `export ANTHROPIC_AUTH_TOKEN="${key}"`,
        `export ANTHROPIC_MODEL="${model}"`,
        `claude`,
      ].join("\n"),
    },
    {
      id: "codex-cli",
      label: m.presetCodexCli,
      language: "toml",
      code: [
        `# ~/.codex/config.toml`,
        `model_provider = "lingerx_local"`,
        `model = "${model}"`,
        ``,
        `[model_providers.lingerx_local]`,
        `name = "LingerX Unified Gateway"`,
        `base_url = "${baseV1}"`,
        `wire_api = "responses"`,
        `env_key = "LINGERX_GATEWAY_API_KEY"`,
        ``,
        `# In your shell:`,
        `# export LINGERX_GATEWAY_API_KEY="${key}"`,
      ].join("\n"),
    },
    {
      id: "cursor",
      label: m.presetCursor,
      language: "text",
      code: [
        `Cursor Settings -> Models -> OpenAI API Key:`,
        `  Override OpenAI Base URL : ${baseV1}`,
        `  OpenAI API Key           : ${key}`,
        `  Custom Model Name        : ${model}`,
      ].join("\n"),
    },
    {
      id: "cherry-studio",
      label: m.presetCherryStudio,
      language: "text",
      code: [
        `Cherry Studio -> Settings -> Model Providers -> Add OpenAI-Compatible:`,
        `  API Host : ${baseV1}`,
        `  API Key  : ${key}`,
        `  Models   : click "Manage" to fetch from ${baseV1}/models`,
        `             or add "${model}" manually`,
      ].join("\n"),
    },
    {
      id: "openai-sdk",
      label: m.presetOpenAISdk,
      language: "python",
      code: [
        `from openai import OpenAI`,
        ``,
        `client = OpenAI(`,
        `    base_url="${baseV1}",`,
        `    api_key="${key}",`,
        `)`,
        ``,
        `# Chat Completions`,
        `resp = client.chat.completions.create(`,
        `    model="${model}",`,
        `    messages=[{"role": "user", "content": "Hello from LingerX"}],`,
        `)`,
        `print(resp.choices[0].message.content)`,
        ``,
        `# Or Responses API`,
        `r = client.responses.create(model="${model}", input="Summarize in one line.")`,
        `print(r.output_text)`,
      ].join("\n"),
    },
    {
      id: "anthropic-sdk",
      label: m.presetAnthropicSdk,
      language: "python",
      code: [
        `import anthropic`,
        ``,
        `client = anthropic.Anthropic(`,
        `    base_url="${baseOrigin}",`,
        `    api_key="${key}",`,
        `)`,
        ``,
        `msg = client.messages.create(`,
        `    model="${model}",`,
        `    max_tokens=512,`,
        `    messages=[{"role": "user", "content": "Hello from LingerX"}],`,
        `)`,
        `print(msg.content)`,
      ].join("\n"),
    },
    {
      id: "curl",
      label: m.presetCurl,
      language: "bash",
      code: [
        `# List exposed models`,
        `curl -s "${baseV1}/models" \\`,
        `  -H "Authorization: Bearer ${key}"`,
        ``,
        `# OpenAI Chat Completions`,
        `curl -s "${baseV1}/chat/completions" \\`,
        `  -H "Authorization: Bearer ${key}" \\`,
        `  -H "Content-Type: application/json" \\`,
        `  -d '{"model":"${model}","messages":[{"role":"user","content":"Hi"}]}'`,
        ``,
        `# OpenAI Responses`,
        `curl -s "${baseV1}/responses" \\`,
        `  -H "Authorization: Bearer ${key}" \\`,
        `  -H "Content-Type: application/json" \\`,
        `  -d '{"model":"${model}","input":"Hi"}'`,
        ``,
        `# Anthropic Messages`,
        `curl -s "${baseV1}/messages" \\`,
        `  -H "x-api-key: ${key}" \\`,
        `  -H "anthropic-version: 2023-06-01" \\`,
        `  -H "Content-Type: application/json" \\`,
        `  -d '{"model":"${model}","max_tokens":256,"messages":[{"role":"user","content":"Hi"}]}'`,
      ].join("\n"),
    },
  ];
}
