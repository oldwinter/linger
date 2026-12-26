import { beforeEach } from "vitest";

const DEFAULT_NAVIGATOR_LANGUAGE = "en-US";

function pinEnglishNavigatorLanguage(): void {
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    writable: true,
    value: {
      ...(typeof globalThis.navigator === "object" && globalThis.navigator
        ? globalThis.navigator
        : {}),
      language: DEFAULT_NAVIGATOR_LANGUAGE,
      languages: [DEFAULT_NAVIGATOR_LANGUAGE],
    },
  });
}

pinEnglishNavigatorLanguage();

beforeEach(() => {
  if (globalThis.navigator?.language !== DEFAULT_NAVIGATOR_LANGUAGE) {
    pinEnglishNavigatorLanguage();
  }
});
