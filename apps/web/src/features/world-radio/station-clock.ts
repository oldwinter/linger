import type { WorldRadioStation } from "./types";

// The directory's "city" can be a city, a region or just a country. Match
// complete place names within their country, leaving ambiguous entries out.
const placeZones: Readonly<Record<string, string>> = {
  "AU:adelaide": "Australia/Adelaide",
  "AU:adelaide sa": "Australia/Adelaide",
  "AU:australian capital territory": "Australia/Sydney",
  "AU:bowen queensland": "Australia/Brisbane",
  "AU:brisbane": "Australia/Brisbane",
  "AU:brisbane qld": "Australia/Brisbane",
  "AU:broken hill": "Australia/Broken_Hill",
  "AU:canberra": "Australia/Sydney",
  "AU:canberra act": "Australia/Sydney",
  "AU:darwin": "Australia/Darwin",
  "AU:hobart": "Australia/Hobart",
  "AU:lord howe island": "Australia/Lord_Howe",
  "AU:melbourne": "Australia/Melbourne",
  "AU:melbourne vic": "Australia/Melbourne",
  "AU:perth": "Australia/Perth",
  "AU:perth wa": "Australia/Perth",
  "AU:queensland": "Australia/Brisbane",
  "AU:south australia": "Australia/Adelaide",
  "AU:sydney": "Australia/Sydney",
  "AU:sydney nsw": "Australia/Sydney",
  "AU:tasmania": "Australia/Hobart",
  "AU:victoria": "Australia/Melbourne",
  "AR:buenos aires": "America/Argentina/Buenos_Aires",
  "BR:rio de janeiro": "America/Sao_Paulo",
  "CA:toronto": "America/Toronto",
  "CH:basel": "Europe/Zurich",
  "CH:zurich": "Europe/Zurich",
  "CN:beijing": "Asia/Shanghai",
  "CN:shanghai": "Asia/Shanghai",
  "DE:berlin": "Europe/Berlin",
  "ES:madrid": "Europe/Madrid",
  "FI:helsinki": "Europe/Helsinki",
  "FR:lyon": "Europe/Paris",
  "FR:paris": "Europe/Paris",
  "GB:london": "Europe/London",
  "GR:athens": "Europe/Athens",
  "IN:delhi": "Asia/Kolkata",
  "IN:kolkata": "Asia/Kolkata",
  "IN:mumbai": "Asia/Kolkata",
  "IN:new delhi": "Asia/Kolkata",
  "IS:reykjavik": "Atlantic/Reykjavik",
  "IT:milan": "Europe/Rome",
  "JP:tokyo": "Asia/Tokyo",
  "KE:nairobi": "Africa/Nairobi",
  "KR:seoul": "Asia/Seoul",
  "MA:casablanca": "Africa/Casablanca",
  "MX:mexico city": "America/Mexico_City",
  "NO:oslo": "Europe/Oslo",
  "NP:kathmandu": "Asia/Kathmandu",
  "NZ:auckland": "Pacific/Auckland",
  "NZ:chatham islands": "Pacific/Chatham",
  "PL:warsaw": "Europe/Warsaw",
  "PT:lisbon": "Europe/Lisbon",
  "SE:stockholm": "Europe/Stockholm",
  "TR:istanbul": "Europe/Istanbul",
  "US:los angeles": "America/Los_Angeles",
  "US:new york": "America/New_York",
  "US:san francisco": "America/Los_Angeles",
};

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

export function stationClock(
  station: Pick<WorldRadioStation, "city" | "countryCode">,
  now: Date,
) {
  const country = station.countryCode.trim().toUpperCase();
  const city = station.city
    .trim()
    .toLowerCase()
    .replace(/[,\s]+/gu, " ");
  const zone = placeZones[`${country}:${city}`];
  return zone ? civilClockAt(zone, now) : null;
}
