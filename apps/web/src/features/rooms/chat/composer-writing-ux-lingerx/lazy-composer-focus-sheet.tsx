import { lazy } from "react";

export const LazyComposerFocusSheet = lazy(async () => ({
  default: (await import("./composer-focus-sheet")).ComposerFocusSheet,
}));
