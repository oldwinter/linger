import type { Message } from "@/i18n/messages";

import { resolveGatewayPort } from "./gateway-endpoints";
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

export interface GatewayPresetCopy {
  readonly codexShellComment: string;
  readonly cursorHeader: string;
  readonly cursorBaseUrl: string;
  readonly cursorApiKey: string;
  readonly cursorModel: string;
  readonly cherryHeader: string;
  readonly cherryHost: string;
  readonly cherryKey: string;
  readonly cherryModels: string;
  readonly cherryManageHint: (url: string, model: string) => string;
  readonly sdkChatComment: string;
  readonly sdkResponsesComment: string;
  readonly sdkImagesComment: string;
  readonly curlListComment: string;
  readonly curlChatComment: string;
  readonly curlResponsesComment: string;
  readonly curlAnthropicComment: string;
  readonly curlEmbeddingsComment: string;
  readonly curlTranscriptionsComment: string;
  readonly curlSpeechComment: string;
  readonly curlImagesComment: string;
}

export interface GatewayPresetParams {
  readonly port: number;
  readonly modelId: string;
  readonly apiKey: string;
  readonly copy?: Partial<GatewayPresetCopy>;
}

const DEFAULT_PLACEHOLDER_MODEL = "your-local-model-id";
export const PLACEHOLDER_API_KEY = "sk-lx-YOUR_API_KEY";

const DEFAULT_COPY: GatewayPresetCopy = {
  codexShellComment: "In your shell:",
  cursorHeader: "Cursor Settings -> Models -> OpenAI API Key:",
  cursorBaseUrl: "Override OpenAI Base URL",
  cursorApiKey: "OpenAI API Key",
  cursorModel: "Custom Model Name",
  cherryHeader:
    "Cherry Studio -> Settings -> Model Providers -> Add OpenAI-Compatible:",
  cherryHost: "API Host",
  cherryKey: "API Key",
  cherryModels: "Models",
  cherryManageHint: (url, model) =>
    `Fetch from ${url} or add ${model} manually`,
  sdkChatComment: "Chat Completions",
  sdkResponsesComment: "Multi-turn Responses API (previous_response_id)",
  sdkImagesComment: "Local Image Generation (b64_json)",
  curlListComment: "List exposed models",
  curlChatComment: "OpenAI Chat Completions",
  curlResponsesComment:
    "OpenAI Responses (with previous_response_id continuation)",
  curlAnthropicComment: "Anthropic Messages",
  curlEmbeddingsComment: "OpenAI Embeddings",
  curlTranscriptionsComment: "Audio Transcriptions (ASR)",
  curlSpeechComment: "Audio Speech (TTS)",
  curlImagesComment: "Image Generations (b64_json)",
};

export function buildGatewayClientPresets(
  params: GatewayPresetParams,
): readonly GatewayClientPreset[] {
  const port = resolveGatewayPort(params.port);
  const baseOrigin = `http://127.0.0.1:${port}`;
  const baseV1 = `${baseOrigin}/v1`;
  const model = (params.modelId ?? "").trim() || DEFAULT_PLACEHOLDER_MODEL;
  const key = (params.apiKey ?? "").trim() || PLACEHOLDER_API_KEY;
  const copy: GatewayPresetCopy = { ...DEFAULT_COPY, ...params.copy };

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
        `# ${copy.codexShellComment}`,
        `# export LINGERX_GATEWAY_API_KEY="${key}"`,
      ].join("\n"),
    },
    {
      id: "cursor",
      label: m.presetCursor,
      language: "text",
      code: [
        copy.cursorHeader,
        `  ${copy.cursorBaseUrl} : ${baseV1}`,
        `  ${copy.cursorApiKey} : ${key}`,
        `  ${copy.cursorModel} : ${model}`,
      ].join("\n"),
    },
    {
      id: "cherry-studio",
      label: m.presetCherryStudio,
      language: "text",
      code: [
        copy.cherryHeader,
        `  ${copy.cherryHost} : ${baseV1}`,
        `  ${copy.cherryKey} : ${key}`,
        `  ${copy.cherryModels} : ${copy.cherryManageHint(`${baseV1}/models`, model)}`,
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
        `# ${copy.sdkChatComment}`,
        `resp = client.chat.completions.create(`,
        `    model="${model}",`,
        `    messages=[{"role": "user", "content": "Hello from LingerX"}],`,
        `)`,
        `print(resp.choices[0].message.content)`,
        ``,
        `# ${copy.sdkResponsesComment}`,
        `r1 = client.responses.create(model="${model}", input="List 3 facts about oceans.")`,
        `r2 = client.responses.create(`,
        `    model="${model}",`,
        `    previous_response_id=r1.id,`,
        `    input="Expand on #2 in one sentence.",`,
        `)`,
        `print(r2.output_text)`,
        ``,
        `# ${copy.sdkImagesComment}`,
        `img = client.images.generate(`,
        `    model="z-image-turbo",`,
        `    prompt="Minimalist cedar studio desk at dawn",`,
        `    size="1024x1024",`,
        `    response_format="b64_json",`,
        `)`,
        `print(len(img.data[0].b64_json))`,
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
        `# ${copy.curlListComment}`,
        `curl -s "${baseV1}/models" \\`,
        `  -H "Authorization: Bearer ${key}"`,
        ``,
        `# ${copy.curlChatComment}`,
        `curl -s "${baseV1}/chat/completions" \\`,
        `  -H "Authorization: Bearer ${key}" \\`,
        `  -H "Content-Type: application/json" \\`,
        `  -d '{"model":"${model}","messages":[{"role":"user","content":"Hi"}]}'`,
        ``,
        `# ${copy.curlResponsesComment}`,
        `curl -s "${baseV1}/responses" \\`,
        `  -H "Authorization: Bearer ${key}" \\`,
        `  -H "Content-Type: application/json" \\`,
        `  -d '{"model":"${model}","input":"Hi"}'`,
        `curl -s "${baseV1}/responses" \\`,
        `  -H "Authorization: Bearer ${key}" \\`,
        `  -H "Content-Type: application/json" \\`,
        `  -d '{"model":"${model}","previous_response_id":"resp_...","input":"Continue"}'`,
        ``,
        `# ${copy.curlAnthropicComment}`,
        `curl -s "${baseV1}/messages" \\`,
        `  -H "x-api-key: ${key}" \\`,
        `  -H "anthropic-version: 2023-06-01" \\`,
        `  -H "Content-Type: application/json" \\`,
        `  -d '{"model":"${model}","max_tokens":256,"messages":[{"role":"user","content":"Hi"}]}'`,
        ``,
        `# ${copy.curlEmbeddingsComment}`,
        `curl -s "${baseV1}/embeddings" \\`,
        `  -H "Authorization: Bearer ${key}" \\`,
        `  -H "Content-Type: application/json" \\`,
        `  -d '{"model":"your-embedding-model","input":["Hello from LingerX"]}'`,
        ``,
        `# ${copy.curlTranscriptionsComment}`,
        `curl -s "${baseV1}/audio/transcriptions" \\`,
        `  -H "Authorization: Bearer ${key}" \\`,
        `  -F "model=your-asr-model" \\`,
        `  -F "file=@sample.wav"`,
        ``,
        `# ${copy.curlSpeechComment}`,
        `curl -s "${baseV1}/audio/speech" \\`,
        `  -H "Authorization: Bearer ${key}" \\`,
        `  -H "Content-Type: application/json" \\`,
        `  -d '{"model":"your-tts-model","input":"Hello from LingerX","response_format":"wav"}' \\`,
        `  --output speech.wav`,
        ``,
        `# ${copy.curlImagesComment}`,
        `curl -s "${baseV1}/images/generations" \\`,
        `  -H "Authorization: Bearer ${key}" \\`,
        `  -H "Content-Type: application/json" \\`,
        `  -d '{"model":"z-image-turbo","prompt":"Minimalist cedar studio desk","size":"1024x1024","response_format":"b64_json"}'`,
      ].join("\n"),
    },
  ];
}
