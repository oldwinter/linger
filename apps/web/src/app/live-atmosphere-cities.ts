import type { Translate } from "@/i18n/language";
import type { Message } from "@/i18n/messages";

import { liveAtmosphereMessages as m } from "./live-atmosphere.messages";

export interface OfflineAtmosphereCity {
  readonly id: string;
  readonly label: string;
  readonly labelMessage: Message;
  readonly region: string;
  readonly lat: number;
  readonly lon: number;
  readonly utcOffsetHours: number;
}

/**
 * Curated strictly offline city coordinates for optional sunrise/sunset
 * astronomical sky phase calculation. Never leaves the device.
 */
export const OFFLINE_ATMOSPHERE_CITIES: readonly OfflineAtmosphereCity[] = [
  {
    id: "shanghai",
    label: "Shanghai",
    labelMessage: m.cityShanghai,
    region: "UTC+8",
    lat: 31.23,
    lon: 121.47,
    utcOffsetHours: 8,
  },
  {
    id: "tokyo",
    label: "Tokyo",
    labelMessage: m.cityTokyo,
    region: "UTC+9",
    lat: 35.68,
    lon: 139.69,
    utcOffsetHours: 9,
  },
  {
    id: "singapore",
    label: "Singapore",
    labelMessage: m.citySingapore,
    region: "UTC+8",
    lat: 1.35,
    lon: 103.82,
    utcOffsetHours: 8,
  },
  {
    id: "hong-kong",
    label: "Hong Kong",
    labelMessage: m.cityHongKong,
    region: "UTC+8",
    lat: 22.32,
    lon: 114.17,
    utcOffsetHours: 8,
  },
  {
    id: "seoul",
    label: "Seoul",
    labelMessage: m.citySeoul,
    region: "UTC+9",
    lat: 37.57,
    lon: 126.98,
    utcOffsetHours: 9,
  },
  {
    id: "sydney",
    label: "Sydney",
    labelMessage: m.citySydney,
    region: "UTC+10",
    lat: -33.87,
    lon: 151.21,
    utcOffsetHours: 10,
  },
  {
    id: "auckland",
    label: "Auckland",
    labelMessage: m.cityAuckland,
    region: "UTC+12",
    lat: -36.85,
    lon: 174.76,
    utcOffsetHours: 12,
  },
  {
    id: "mumbai",
    label: "Mumbai",
    labelMessage: m.cityMumbai,
    region: "UTC+5:30",
    lat: 19.08,
    lon: 72.88,
    utcOffsetHours: 5.5,
  },
  {
    id: "dubai",
    label: "Dubai",
    labelMessage: m.cityDubai,
    region: "UTC+4",
    lat: 25.2,
    lon: 55.27,
    utcOffsetHours: 4,
  },
  {
    id: "london",
    label: "London",
    labelMessage: m.cityLondon,
    region: "UTC+0",
    lat: 51.51,
    lon: -0.13,
    utcOffsetHours: 0,
  },
  {
    id: "paris",
    label: "Paris",
    labelMessage: m.cityParis,
    region: "UTC+1",
    lat: 48.86,
    lon: 2.35,
    utcOffsetHours: 1,
  },
  {
    id: "zurich",
    label: "Zurich",
    labelMessage: m.cityZurich,
    region: "UTC+1",
    lat: 47.37,
    lon: 8.54,
    utcOffsetHours: 1,
  },
  {
    id: "berlin",
    label: "Berlin",
    labelMessage: m.cityBerlin,
    region: "UTC+1",
    lat: 52.52,
    lon: 13.4,
    utcOffsetHours: 1,
  },
  {
    id: "reykjavik",
    label: "Reykjavik",
    labelMessage: m.cityReykjavik,
    region: "UTC+0",
    lat: 64.15,
    lon: -21.94,
    utcOffsetHours: 0,
  },
  {
    id: "new-york",
    label: "New York",
    labelMessage: m.cityNewYork,
    region: "UTC-5",
    lat: 40.71,
    lon: -74.01,
    utcOffsetHours: -5,
  },
  {
    id: "san-francisco",
    label: "San Francisco",
    labelMessage: m.citySanFrancisco,
    region: "UTC-8",
    lat: 37.77,
    lon: -122.42,
    utcOffsetHours: -8,
  },
  {
    id: "sao-paulo",
    label: "Sao Paulo",
    labelMessage: m.citySaoPaulo,
    region: "UTC-3",
    lat: -23.55,
    lon: -46.63,
    utcOffsetHours: -3,
  },
];

export function offlineAtmosphereCityLabel(
  city: OfflineAtmosphereCity,
  t: Translate,
): string {
  return t(city.labelMessage);
}

export function findOfflineAtmosphereCity(
  cityId: string | null | undefined,
): OfflineAtmosphereCity | undefined {
  if (!cityId) return undefined;
  return OFFLINE_ATMOSPHERE_CITIES.find((city) => city.id === cityId);
}
