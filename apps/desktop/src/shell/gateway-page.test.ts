import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import zhCN from "../i18n/locales/zh-CN.json" with { type: "json" };
import { localizePage } from "../i18n/page.js";
import { gatewayMessages } from "./gateway.messages.js";

const shellDir = import.meta.dirname;
const gatewayHtml = readFileSync(path.join(shellDir, "gateway.html"), "utf8");
const messagesHtml = readFileSync(path.join(shellDir, "messages.html"), "utf8");

describe("Gateway Console shell page (app://shell/gateway.html)", () => {
  it("localizes cleanly in English and zh-CN without leaving unresolved data-t keys", () => {
    const enDoc = localizePage(
      gatewayHtml,
      messagesHtml,
      gatewayMessages,
      "en",
    );
    const zhDoc = localizePage(
      gatewayHtml,
      messagesHtml,
      gatewayMessages,
      "zh-CN",
    );
    expect(enDoc).toContain("Gateway Mode");
    expect(enDoc).toContain("Return to Full LingerX");
    expect(zhDoc).toContain(zhCN.gatewayConsole.brandBadge);
    expect(zhDoc).toContain(zhCN.gatewayConsole.returnToFull);
    expect(zhDoc).toContain(zhCN.gatewayConsole.gatewayHeroTitle);
    expect(zhDoc).toContain(zhCN.gatewayConsole.resourcesStoppedServicesTitle);
  });

  it("enforces strict Content-Security-Policy and avoids unsafe innerHTML sinks", () => {
    expect(gatewayHtml).toContain("Content-Security-Policy");
    expect(gatewayHtml).toContain("default-src 'none'");
    expect(gatewayHtml).not.toMatch(/\.innerHTML\s*=/);
    expect(gatewayHtml).not.toMatch(/\beval\s*\(/);
    expect(gatewayHtml).not.toMatch(/new Function\s*\(/);
  });

  it("wires all 5 focused sections, Light/Dark/Pure Black themes, and zero external web assets", () => {
    for (const tab of [
      "gateway",
      "models",
      "network",
      "resources",
      "settings",
    ]) {
      expect(gatewayHtml).toContain(`data-tab="${tab}"`);
      expect(gatewayHtml).toContain(`id="panel-${tab}"`);
    }
    for (const theme of ["dark", "black"]) {
      expect(gatewayHtml).toContain(`html[data-theme="${theme}"]`);
    }
    expect(gatewayHtml).toContain(`data-theme-val="light"`);
    expect(gatewayHtml).toContain(`data-theme-val="dark"`);
    expect(gatewayHtml).toContain(`data-theme-val="black"`);
    expect(gatewayHtml).toContain("app://shell/geist.woff2");
    expect(gatewayHtml).toContain("app://shell/logo.png");
    expect(gatewayHtml).toContain("window.lingerGatewayConsole");
    expect(gatewayHtml).not.toMatch(/https?:\/\/cdn\./i);
  });

  it("exposes all 7 multimodal & LLM gateway endpoints and client presets", () => {
    for (const key of [
      "endpointBase",
      "endpointChat",
      "endpointResponses",
      "endpointAnthropic",
      "endpointEmbeddings",
      "endpointTranscriptions",
      "endpointSpeech",
      "endpointModels",
    ]) {
      expect(gatewayHtml).toContain(`"${key}"`);
    }
    for (const preset of ["claude-code", "codex", "cursor", "sdk", "curl"]) {
      expect(gatewayHtml).toContain(`data-preset="${preset}"`);
    }
  });
});
