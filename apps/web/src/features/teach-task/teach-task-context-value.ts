import { createContext, useContext } from "react";

import type { TeachTaskOpenRequest } from "./types";

export interface TeachTaskContextValue {
  readonly isOpen: boolean;
  readonly openStudio: (request: TeachTaskOpenRequest) => void;
  readonly closeStudio: () => void;
}

export const TeachTaskContext = createContext<TeachTaskContextValue | null>(
  null,
);

export function useOptionalTeachTask(): TeachTaskContextValue | null {
  return useContext(TeachTaskContext);
}
