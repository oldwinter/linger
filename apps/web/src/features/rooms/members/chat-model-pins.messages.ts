import { defineMessages } from "@/i18n/messages";

export const chatModelPinsMessages = defineMessages("chatModelPins", {
  favorites: "Favorites",
  otherModels: "Other models",
  filterModels: "Filter models",
  noMatchingModels: "No matching models",
  pinModel: "Pin {name} to favorites",
  unpinModel: "Unpin {name}",
  moveModel: "Move {name}",
  moveHintKeys: "Drag or use Alt + Up or Down to reorder favorites.",
  moveUp: "Move up",
  moveDown: "Move down",
  pinPosition: "{name}, favorite {position} of {count}",
  unpinnedModel: "Unpinned {name}",
  pinFailure: "Couldn’t save favorites. Try again.",
});
