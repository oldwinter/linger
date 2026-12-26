import { EVERYDAY_SETTINGS_ALLOWED_SEGMENTS } from "@/features/rooms/interface-mode/layout-policy";

/**
 * Settings segments reachable in Everyday Mode (3 groups / 8 items +
 * compatible route aliases).
 */
export const SIMPLE_ESSENTIAL_SETTINGS_SEGMENTS: ReadonlySet<string> =
  EVERYDAY_SETTINGS_ALLOWED_SEGMENTS;
