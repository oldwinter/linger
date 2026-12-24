import { defineMessages } from "@/i18n/messages";

export const multimodalActionMessages = defineMessages("multimodalActions", {
  target: "{action} {target}",
  checkSpace: "The full model needs about {size}. Only {free} free.",
  freeUnknown: "Free disk space is unknown. Check before downloading.",
  sizeUnknown: "Model size is unknown. Check disk space before downloading.",
});
