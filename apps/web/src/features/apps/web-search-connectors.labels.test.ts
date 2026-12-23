import { expect, it, vi } from "vitest";

import { translate } from "@/i18n/language";

import { searchSourceLabel } from "./web-search-connectors.labels";

vi.mock("./connectors.messages", () => {
  throw new Error("Room notices must not load the Connectors page catalog");
});

it("labels current and legacy search sources without loading the Connectors page", () => {
  expect(searchSourceLabel("yahoo", translate)).toBe("Yahoo");
  expect(searchSourceLabel("yandex", translate)).toBe("Yandex");
  expect(searchSourceLabel("duckduckgo", translate)).toBe("DuckDuckGo");
  expect(searchSourceLabel("you", translate)).toBe("You.com");
  expect(searchSourceLabel("future_source", translate)).toBe("future_source");
});
