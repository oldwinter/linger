import { defineMessages } from "@/i18n/messages";

export const multimodalActionMessages = defineMessages("multimodalActions", {
  target: "{action} {target}",
  qualified: "{name} ({detail})",
  numbered: "{detail} {number}",
  diskInsufficient:
    "Download unavailable. About {size} needed with a {reserve} MiB reserve. Reported free space is {free}.",
  downloadUnavailable: "Unavailable",
  bytes: "{value} bytes",
  freeUnknown: "Free disk space is unknown. Check before downloading.",
  previousShortfall:
    "The last download failed due to low disk space. Check the destination before retrying.",
});
