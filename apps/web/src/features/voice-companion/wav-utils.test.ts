import { afterEach, expect, it } from "vitest";

import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { encodeMonoPcm16Wav, inspectLocalWavBytes } from "./wav-utils";

afterEach(resetLanguageForTest);

it("translates WAV format and signal validation errors in zh-CN", async () => {
  await setLanguage("zh-CN");
  const messages = zhCN.voiceCompanion;
  const error = (bytes: Uint8Array) =>
    inspectLocalWavBytes(bytes, translate).errorMessage;
  const samples = new Float32Array(5 * 8_000);
  const silent = encodeMonoPcm16Wav(samples, 8_000);
  const noData = silent.slice();
  noData.fill(0, 36, 40); // Replace the "data" chunk identifier.

  expect(error(new Uint8Array(44))).toBe(messages.wavUnsupported);
  expect(error(silent.subarray(0, 44))).toBe(messages.wavTruncated);
  expect(error(noData)).toBe(messages.wavMissingData);
  expect(error(encodeMonoPcm16Wav(samples, 4_000))).toBe(messages.wavFormat);
  expect(error(encodeMonoPcm16Wav(new Float32Array(0), 8_000))).toBe(
    messages.wavNoSamples,
  );
  expect(error(silent)).toBe(messages.wavQuiet);
  expect(error(encodeMonoPcm16Wav(samples.fill(1), 8_000))).toBe(
    messages.wavDistorted,
  );
});
