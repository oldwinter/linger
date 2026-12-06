import path from "node:path";
import { describe, expect, it } from "vitest";

import { resolveTeamhubLocalMediaGatewayFile } from "./native-source.js";

describe("resolveTeamhubLocalMediaGatewayFile", () => {
  it("resolves <daemonStateDirectory>/local-media/gateway.json when no explicit env override is set", () => {
    const dir = path.join(path.sep, "tmp", "linger-daemon", "state");
    expect(resolveTeamhubLocalMediaGatewayFile(dir, {})).toBe(
      path.join(path.resolve(dir), "local-media", "gateway.json"),
    );
  });

  it("respects an explicit TEAMHUB_LOCAL_MEDIA_GATEWAY_FILE in external env", () => {
    const dir = path.join(path.sep, "tmp", "linger-daemon", "state");
    expect(
      resolveTeamhubLocalMediaGatewayFile(dir, {
        TEAMHUB_LOCAL_MEDIA_GATEWAY_FILE: "/custom/gateway.json",
      }),
    ).toBeUndefined();
  });

  it("returns undefined when daemonStateDirectory is empty or omitted", () => {
    expect(resolveTeamhubLocalMediaGatewayFile(undefined, {})).toBeUndefined();
    expect(resolveTeamhubLocalMediaGatewayFile("   ", {})).toBeUndefined();
  });
});
