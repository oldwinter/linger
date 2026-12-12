// Shared Geist Variable webfont served by isolated Desktop shell protocols
// (app://setup, app://offline, app://quick-note) so shell windows match the
// main Web client typeface without duplicating the font import.
import geistWoff2 from "@fontsource-variable/geist/files/geist-latin-wght-normal.woff2";

export function shellGeistFontResponse(): Response {
  return new Response(Buffer.from(geistWoff2), {
    headers: {
      "content-type": "font/woff2",
      "cache-control": "immutable, max-age=31536000",
    },
  });
}
