import { defineMessages } from "@/i18n/messages";

export const modelReuseMessages = defineMessages("modelReuseLocal", {
  title: "Reuse an existing model folder (read-only)",
  safety:
    "Only compatible models are listed. Files stay where they are and are never copied, changed or deleted.",
  add: "Add folder",
  refresh: "Rescan",
  remove: "Remove reference (keep files)",
  source: "External folder (read-only)",
  bytes: "{size} bytes",
  duplicates:
    "Already listed models are shown only once. Duplicate entries hidden: {count}.",
  empty: "No additional compatible models found.",
  unavailable: "Some files could not be scanned. Check the folder and rescan.",
  failed: "Could not update these folders. Check access and try again.",
  memory: "Not enough memory to load {model} with images",
  projector: "{model} could not start image processing",
  released:
    "Memory from the failed load has been released. Images cannot be processed this time.",
  consent:
    "Continue to use only the text on this computer. Your input and images stay intact. Nothing is sent to the cloud.",
  confirm: "Continue with text only",
  cancel: "Cancel",
  cancelled: "Cancelled. Your text and images are unchanged.",
  ready:
    "Text-only mode is ready on this computer. Your original input is unchanged.",
  refused:
    "Text-only loading could not be confirmed. Your input remains intact.",
});
