import { estimateLocalTime } from "./geo-math";
import type { WorldRadioStation } from "./types";

// The directory stores a state or country in the city field when more precise
// information is missing. Only accept a vetted IANA city within its country
// (zone.tab), or one of the complete local names with the same civil rules.
const places: [country: string, zone: string, ...aliases: string[]][] = [
  ["AE", "Asia/Dubai", "Dubayy"],
  [
    "AR",
    "America/Argentina/Buenos_Aires",
    "Ciudad Autónoma de Buenos Aires",
    "Ciudad Autonoma de Buenos Aires",
  ],
  ["AT", "Europe/Vienna", "Wien"],
  ["AU", "Australia/Adelaide", "Adelaide SA", "South Australia"],
  [
    "AU",
    "Australia/Brisbane",
    "Brisbane QLD",
    "Bowen Queensland",
    "Queensland",
  ],
  ["AU", "Australia/Broken_Hill"],
  ["AU", "Australia/Darwin"],
  ["AU", "Australia/Hobart", "Tasmania"],
  ["AU", "Australia/Lord_Howe", "Lord Howe Island"],
  ["AU", "Australia/Melbourne", "Melbourne VIC", "Victoria"],
  ["AU", "Australia/Perth", "Perth WA"],
  [
    "AU",
    "Australia/Sydney",
    "Sydney NSW",
    "Canberra",
    "Canberra ACT",
    "Australian Capital Territory",
  ],
  ["AZ", "Asia/Baku", "Bakı"],
  ["BG", "Europe/Sofia", "Sofia City", "Sofia (stolitsa)"],
  ["BO", "America/La_Paz", "La Paz (Nuestra Señora de La Paz)"],
  [
    "BR",
    "America/Sao_Paulo",
    "São Paulo",
    "Sao Paulo (Brazil)",
    "São Paulo (SP)",
    "Rio de Janeiro",
    "Porto Alegre",
  ],
  ["BY", "Europe/Minsk", "Gorod Minsk"],
  ["CA", "America/Toronto", "Toronto ON"],
  ["CH", "Europe/Zurich", "Zürich", "Basel"],
  ["CN", "Asia/Shanghai", "Beijing"],
  [
    "CO",
    "America/Bogota",
    "Bogotá",
    "Distrito Capital de Bogotá",
    "Cali",
    "Cali Valle del Cauca",
    "Medellín Antioquia",
  ],
  [
    "DE",
    "Europe/Berlin",
    "Bayern",
    "Bavaria",
    "Nordrhein-Westfalen",
    "NRW",
    "North Rhine-Westphalia",
    "North Rhine Westphalia",
    "Baden-Württemberg",
  ],
  ["DK", "Europe/Copenhagen", "København"],
  ["ES", "Europe/Madrid", "Barcelona", "Barcelona [Barcelona]"],
  ["FI", "Europe/Helsinki"],
  [
    "FR",
    "Europe/Paris",
    "Lyon",
    "Marseille",
    "Strasbourg",
    "Île-de-France",
    "Ile de France",
  ],
  [
    "GB",
    "Europe/London",
    "England",
    "Scotland",
    "Wales",
    "London England",
    "London City of",
    "Glasgow",
    "Glasgow City",
    "Edinburgh City of",
  ],
  ["GE", "Asia/Tbilisi"],
  ["GR", "Europe/Athens", "Athens Greece", "Thessaloniki"],
  ["HR", "Europe/Zagreb", "Grad Zagreb"],
  ["HU", "Europe/Budapest"],
  ["ID", "Asia/Jakarta", "DKI Jakarta", "Jakarta Raya", "Surabaya"],
  ["IE", "Europe/Dublin"],
  ["IN", "Asia/Kolkata", "Delhi", "Mumbai", "New Delhi"],
  ["IS", "Atlantic/Reykjavik", "Reykjavík", "Reykjavíkurborg"],
  ["IT", "Europe/Rome", "Roma", "Milan", "Milano", "Torino", "Napoli"],
  ["JP", "Asia/Tokyo", "Osaka"],
  ["KE", "Africa/Nairobi", "Nairobi City"],
  ["KR", "Asia/Seoul", "Seoul-teukbyeolsi"],
  ["LK", "Asia/Colombo"],
  ["LV", "Europe/Riga", "Rīga", "Rīgā"],
  ["MA", "Africa/Casablanca"],
  ["MX", "America/Mexico_City", "Ciudad de Mexico", "Ciudad de México"],
  ["NO", "Europe/Oslo"],
  ["NP", "Asia/Kathmandu"],
  ["NZ", "Pacific/Auckland"],
  ["NZ", "Pacific/Chatham", "Chatham Islands"],
  ["PE", "America/Lima", "Lima Peru"],
  ["PL", "Europe/Warsaw", "Warszawa", "Wrocław"],
  ["PT", "Europe/Lisbon", "Lisboa", "Porto"],
  ["RO", "Europe/Bucharest", "Bucarest", "Bucuresti", "București"],
  ["RU", "Europe/Moscow", "Moscow (Russia)", "Moskva", "Sankt-Peterburg"],
  ["RU", "Asia/Novosibirsk"],
  ["SE", "Europe/Stockholm"],
  ["TR", "Europe/Istanbul", "İstanbul", "Istanbul Bagcılar", "Ankara", "İzmir"],
  ["UA", "Europe/Kyiv"],
  ["US", "America/Detroit"],
  [
    "US",
    "America/Los_Angeles",
    "California",
    "San Francisco",
    "Tacoma Washington",
  ],
  ["US", "America/New_York", "Columbus Ohio"],
  ["UY", "America/Montevideo"],
];

function placeKey(country: string, city: string) {
  const name = city
    .normalize("NFC")
    .toLowerCase()
    .replace(/[,\s]+/gu, " ")
    .trim();
  return `${country.trim().toUpperCase()}:${name}`;
}

const placeZones = new Map<string, string>();
for (const [country, zone, ...aliases] of places) {
  const city = zone.slice(zone.lastIndexOf("/") + 1).replaceAll("_", " ");
  for (const name of [city, ...aliases]) {
    placeZones.set(placeKey(country, name), zone);
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>();

export function civilClockAt(timeZone: string, now: Date) {
  if (!timeZone || !Number.isFinite(now.getTime())) return null;
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    try {
      formatter = new Intl.DateTimeFormat("en-GB", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      });
    } catch {
      // A browser with older zone data may not recognize this identifier.
      return null;
    }
    formatters.set(timeZone, formatter);
  }
  const parts = Object.fromEntries(
    formatter.formatToParts(now).map(({ type, value }) => [type, value]),
  );
  return {
    hhmm: `${parts.hour}:${parts.minute}`,
    dateStamp: `${parts.year}.${parts.month}.${parts.day}`,
  };
}

export function stationCivilClock(
  station: Pick<WorldRadioStation, "city" | "countryCode">,
  now: Date,
) {
  const zone = placeZones.get(placeKey(station.countryCode, station.city));
  return zone ? civilClockAt(zone, now) : null;
}

export interface StationClock {
  readonly kind: "civil" | "estimated";
  readonly text: string;
  readonly label: string;
  readonly dateStamp: string | null;
}

export function stationClock(
  station: Pick<
    WorldRadioStation,
    "city" | "countryCode" | "lat" | "lon" | "custom"
  >,
  now: Date,
  locale = "en",
): StationClock | null {
  // Imported stations without a location carry the placeholder (0, 0).
  const { lat, lon } = station;
  if (
    !Number.isFinite(now.getTime()) ||
    !Number.isFinite(lat) ||
    !Number.isFinite(lon) ||
    Math.abs(lat) > 90 ||
    Math.abs(lon) > 180 ||
    (lat === 0 && lon === 0)
  )
    return null;

  const civil = stationCivilClock(station, now);
  if (civil) {
    return {
      kind: "civil",
      text: civil.hhmm,
      label: civil.hhmm,
      dateStamp: civil.dateStamp,
    };
  }
  if (station.custom) return null;
  const { hhmm } = estimateLocalTime(lon, now);
  return {
    kind: "estimated",
    text: `≈${hhmm}`,
    label: locale.toLowerCase().startsWith("zh")
      ? `\u4f30\u7b97\u65f6\u95f4 ${hhmm}`
      : `Estimated time ${hhmm}`,
    dateStamp: null,
  };
}
