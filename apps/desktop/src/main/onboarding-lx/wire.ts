import path from "node:path";

import { lingerHome } from "@linger/local-installation/home";
import { app } from "electron";

import { OnboardingLxModule } from "./module.js";

export { createOnboardingLxModule as create };

export function createOnboardingLxModule(
  here: string,
  version: string,
  daemonExecutable: () => Promise<string | undefined>,
): OnboardingLxModule {
  const userData = app.getPath("userData");
  return new OnboardingLxModule({
    userData,
    version,
    home: lingerHome(),
    installerScript: path.join(here, "../installer/installer.js"),
    daemonDirectory: path.join(userData, "computer"),
    daemonExecutable,
    loginItem: {
      get: () => app.getLoginItemSettings().openAtLogin,
      set: (on) =>
        app.setLoginItemSettings({ openAtLogin: on, args: ["--background"] }),
    },
  });
}
