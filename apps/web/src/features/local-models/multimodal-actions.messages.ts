import { defineMessages } from "@/i18n/messages";

export const multimodalActionMessages = defineMessages("multimodalActions", {
  target: "{action} {target}",
  qualified: "{name} ({detail})",
  numbered: "{detail} {number}",
  checkSpace:
    "About {size} needed with a {reserve} MiB reserve. Reported free space is {free}.",
  bytes: "{value} bytes",
  confirmTitle: "Download {target} anyway?",
  confirmDetails:
    "{estimate} The destination may be on a different drive. If it lacks space, the download will stop before any model files are transferred.",
  continueDownload: "Continue download",
  freeUnknown: "Free disk space is unknown. Check before downloading.",
  previousShortfall:
    "The last download failed due to low disk space. Check the destination before retrying.",
});
