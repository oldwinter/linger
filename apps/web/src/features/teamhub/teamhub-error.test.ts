import { afterEach, describe, expect, it } from "vitest";

import { resetLanguageForTest, setLanguage, translate } from "@/i18n/language";
import zhCN from "@/i18n/locales/zh-CN.json";

import { formatSafeUiError } from "@/lib/safe-error-detail";

import { readTeamHubError, TeamHubTransportError } from "./teamhub-error";
import { teamHubErrorText } from "./teamhub-error-text";

afterEach(() => resetLanguageForTest());

function teamHubResponse(code: string, message: string, status: number) {
  return Response.json(
    { error: { code, message, request_id: "req-1" } },
    { status },
  );
}

describe("readTeamHubError", () => {
  it("keeps TeamHub's message for a code this client does not word", async () => {
    const error = await readTeamHubError(
      teamHubResponse(
        "ROOM_LEFT",
        "Rejoin this Room before sending messages.",
        403,
      ),
    );

    expect(error.code).toBe("ROOM_LEFT");
    expect(error.message).toBe("Rejoin this Room before sending messages.");
  });

  it("keeps TeamHub's message for an invalid request, which names the rule", async () => {
    await setLanguage("zh-CN");
    const error = await readTeamHubError(
      teamHubResponse("INVALID_REQUEST", "name must not be empty", 400),
    );

    expect(error.message).toBe("name must not be empty");
  });

  it("words a generic code in the interface language and keeps TeamHub's text", async () => {
    await setLanguage("zh-CN");
    const error = await readTeamHubError(
      teamHubResponse("INTERNAL_ERROR", "an unexpected error occurred", 500),
    );

    expect(error.code).toBe("INTERNAL_ERROR");
    expect(error.message).toBe(zhCN.teamHubErrors.internal);
    expect(error.serverMessage).toBe("an unexpected error occurred");
  });

  it("words a generic code in English", async () => {
    const error = await readTeamHubError(
      teamHubResponse(
        "UNAUTHENTICATED",
        "authentication is invalid or expired",
        401,
      ),
    );

    expect(error.message).toBe("Your sign-in has expired. Sign in again.");
  });

  it.each([
    ["CONFLICT", "This email was already sent.", 409],
    ["FORBIDDEN", "Only the decision owner can decide this request.", 403],
    ["NOT_FOUND", "Shared with me is unavailable.", 404],
    ["PAYLOAD_TOO_LARGE", "Document content exceeds 10 MiB.", 413],
    ["SERVICE_UNAVAILABLE", "Comment service unavailable", 503],
  ])(
    "keeps TeamHub's message for %s, which says what to do",
    async (code, message, status) => {
      await setLanguage("zh-CN");
      const error = await readTeamHubError(
        teamHubResponse(code, message, status),
      );

      expect(error.message).toBe(message);
    },
  );

  it("explains a refusal from a layer in front of TeamHub without the raw status", async () => {
    const error = await readTeamHubError(
      new Response("<html>Forbidden</html>", { status: 403 }),
    );

    expect(error.code).toBe("HTTP_403");
    expect(error.status).toBe(403);
    expect(error.serverMessage).toBeUndefined();
    expect(error.message).toBe(
      "The server refused this request. Reload the page and try again.",
    );
  });

  it("words a response without a TeamHub body in the interface language", async () => {
    await setLanguage("zh-CN");
    const error = await readTeamHubError(
      new Response("Bad gateway", { status: 418 }),
    );

    expect(error.message).toBe(
      zhCN.teamHubErrors.notCompleted.replace("{status}", "418"),
    );
  });
});

describe("TeamHubTransportError", () => {
  it("reads as a connection problem in the interface language", async () => {
    await setLanguage("zh-CN");
    expect(new TeamHubTransportError().message).toBe(
      zhCN.teamHubErrors.unreachable,
    );
  });
});

describe("teamHubErrorText 5xx and unsafe detail redaction", () => {
  const leakedDetail =
    "ENOENT: no such file or directory, open '/var/folders/xx/synthetic-sandbox/daemon.sock' at connectLocalSocket (/app/internal/ipc.js:142:11)";

  it.each([
    ["SEARCH_BACKEND_UNAVAILABLE", 502],
    ["DAEMON_UNAVAILABLE", 502],
    ["UPSTREAM_UNAVAILABLE", 502],
    ["BAD_GATEWAY", 502],
    ["GATEWAY_TIMEOUT", 504],
    ["UPSTREAM_TIMEOUT", 504],
  ] as const)(
    "always masks infra 5xx code %s (%d) to localized unavailable copy even with benign or raw messages",
    async (code, status) => {
      for (const message of [leakedDetail, "raw backend detail"]) {
        const error = await readTeamHubError(
          teamHubResponse(code, message, status),
        );
        expect(error.message).toBe(
          "The server is temporarily unavailable. Try again shortly.",
        );
        expect(error.message).not.toContain("daemon.sock");
        expect(error.message).not.toContain("ipc.js");
        expect(error.message).not.toContain("raw backend detail");
        expect(error.serverMessage).toBe(message);
      }

      await setLanguage("zh-CN");
      const zhError = await readTeamHubError(
        teamHubResponse(code, leakedDetail, status),
      );
      expect(zhError.message).toBe(zhCN.teamHubErrors.unavailable);
    },
  );

  it("redacts unsafe paths, sockets, errno, stack frames, SQL, and JS runtime prose across other 5xx and 4xx codes", async () => {
    const unsafeSamples = [
      leakedDetail,
      "Cannot read properties of null (reading 'id')",
      'pq: relation "work_items" does not exist (SQLSTATE 42P01)',
      "EACCES: permission denied, open '/etc/shadow'",
    ];

    for (const sample of unsafeSamples) {
      const serverErr = await readTeamHubError(
        teamHubResponse("SERVICE_UNAVAILABLE", sample, 503),
      );
      expect(serverErr.message).toBe(
        "The server is temporarily unavailable. Try again shortly.",
      );
      expect(serverErr.serverMessage).toBe(sample);

      const clientErr = await readTeamHubError(
        teamHubResponse("INVALID_REQUEST", sample, 400),
      );
      expect(clientErr.message).toBe(
        "The server could not complete this request (400). Try again.",
      );
      expect(clientErr.serverMessage).toBe(sample);
    }
  });

  it("redacts unsafe detail on plain objects and on TeamHubError.message for non-worded codes", async () => {
    const leakedDetail =
      "ENOENT: no such file or directory, open '/var/folders/xx/synthetic-sandbox/daemon.sock' at connectLocalSocket (/app/internal/ipc.js:142:11)";

    expect(
      teamHubErrorText(
        { code: "SERVICE_UNAVAILABLE", message: leakedDetail, status: 503 },
        translate,
      ),
    ).toBe("The server is temporarily unavailable. Try again shortly.");

    expect(
      teamHubErrorText(
        {
          code: "INVALID_REQUEST",
          message: "EACCES: open '/etc/shadow'",
          status: 400,
        },
        translate,
      ),
    ).toBe("The server could not complete this request (400). Try again.");

    const internalErr = await readTeamHubError(
      teamHubResponse("INTERNAL_ERROR", "ENOENT: open '/etc/shadow'", 500),
    );
    expect(internalErr.message).toBe(
      "Something went wrong on the server. Try again.",
    );
    expect(internalErr.message).not.toContain("ENOENT");
    await setLanguage("zh-CN");
    const zhInternal = await readTeamHubError(
      teamHubResponse("INTERNAL_ERROR", "ENOENT: open '/etc/shadow'", 500),
    );
    expect(zhInternal.message).toBe(zhCN.teamHubErrors.internal);
    await setLanguage("en");

    const unauthenticated = await readTeamHubError(
      teamHubResponse("UNAUTHENTICATED", "EACCES: open '/etc/shadow'", 401),
    );
    expect(unauthenticated.message).toBe(
      "Your sign-in has expired. Sign in again.",
    );
    expect(unauthenticated.message).not.toContain("EACCES");

    const searchErr = await readTeamHubError(
      teamHubResponse("SEARCH_BACKEND_UNAVAILABLE", leakedDetail, 502),
    );
    expect(searchErr.message).toBe(
      "The server is temporarily unavailable. Try again shortly.",
    );
    const daemonErr = await readTeamHubError(
      teamHubResponse("DAEMON_UNAVAILABLE", leakedDetail, 502),
    );
    expect(daemonErr.message).toBe(
      "The server is temporarily unavailable. Try again shortly.",
    );

    const storageErr = await readTeamHubError(
      teamHubResponse("STORAGE_UNAVAILABLE", leakedDetail, 500),
    );
    expect(storageErr.message).toBe(
      "The server is temporarily unavailable. Try again shortly.",
    );
    expect(storageErr.message).not.toContain("daemon.sock");
    expect(storageErr.serverMessage).toBe(leakedDetail);
    expect(formatSafeUiError(storageErr, "Domain fallback")).toBe(
      "Domain fallback",
    );

    const conflictErr = await readTeamHubError(
      teamHubResponse(
        "CONFLICT",
        'pq: relation "work_items" does not exist (SQLSTATE 42P01)',
        409,
      ),
    );
    expect(conflictErr.message).toBe(
      "The server could not complete this request (409). Try again.",
    );
    expect(conflictErr.message).not.toContain("SQLSTATE");
    expect(conflictErr.serverMessage).toContain("SQLSTATE 42P01");
  });

  it("masks LOCAL_COMPUTER_OFFLINE and preserves clean 4xx/5xx domain guidance", () => {
    expect(
      teamHubErrorText(
        {
          code: "LOCAL_COMPUTER_OFFLINE",
          message: leakedDetail,
          status: 503,
        },
        translate,
      ),
    ).toBe("The computer is offline.");

    expect(
      teamHubErrorText(
        {
          code: "CONFLICT",
          message: "This email was already sent.",
          status: 409,
        },
        translate,
      ),
    ).toBe("This email was already sent.");

    expect(
      teamHubErrorText(
        {
          code: "SERVICE_UNAVAILABLE",
          message: "Comment service unavailable",
          status: 503,
        },
        translate,
      ),
    ).toBe("Comment service unavailable");
  });
});
