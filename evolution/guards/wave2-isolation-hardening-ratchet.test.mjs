import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  checkAgentPersonalArtifactOwnerAndRoomIsolation,
  checkTeamHubConnectedAppsWebOpenAndRestartResumeBoundary,
} from "./wave2-isolation-hardening-ratchet.mjs";

const GUARD_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(GUARD_DIR, "../..");
const CLI_PATH = path.join(GUARD_DIR, "wave2-isolation-hardening-ratchet.mjs");

function withTempRepo(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evo-w2-isolation-"));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, "utf8");
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function makeGuard33Fixtures(overrides = {}) {
  const makeHandlers = (names, bodyFn) =>
    `package app\n${names
      .map(
        (name, i) =>
          `func (a *App) ${name}(ctx *gin.Context) {\n${bodyFn(name, i)}\n}`,
      )
      .join("\n")}\n`;

  return {
    "apps/teamhub/internal/app/cli_facade.go": `package app
func (a *App) authorizeUserArtifactOwnerAction(ctx *gin.Context, act, lbl string) (agentauth.Authorization, string, string, bool) {
  ownerActorID := auth.UserArtifactOwnerActorID
  sponsorActorID := auth.SponsorActorID
  ownerAccountID := auth.UserArtifactOwnerAccountID
  if ownerActorID == "" || ownerActorID != sponsorActorID || ownerAccountID == "" { return agentauth.Authorization{}, "", "", false }
  return auth, ownerActorID, ownerAccountID, true
}
func SanitizeAgentSensitiveText(raw string) string {
  s := strings.ReplaceAll(raw, "\\x00", "")
  s = StripHostPaths(s)
  for _, p := range agentSensitiveSecretPatterns { s = p.ReplaceAllString(s, "[REDACTED]") }
  _ = webhook.RedactAgentText(s)
  return s
}
func ResolveEffectiveRedact(auth agentauth.Authorization, req *bool) (bool, error) {
  if auth.AgentType != "anotherme" || auth.IsReadOnlySweep() || auth.ExternalAttribution.ExternalNonOwner || auth.ParticipantTaskID != "" { return true, err }
  return false, nil
}
`,
    "apps/teamhub/internal/app/contract_server_agent_widgets.go": makeHandlers(
      [
        "listAgentPinnedWidgets",
        "createAgentPinnedWidget",
        "updateAgentPinnedWidget",
        "deleteAgentPinnedWidget",
      ],
      (_, i) =>
        `  _, _, _, _ = a.authorizeUserArtifactOwnerAction(ctx, "w_${i}", "w")`,
    ),
    "apps/teamhub/internal/app/contract_server_agent_inbox.go": `${makeHandlers(
      [
        "getAgentNeedsYouInbox",
        "snoozeAgentNeedsYouInboxItem",
        "unsnoozeAgentNeedsYouInboxItem",
      ],
      (name, i) =>
        `  _, _, _, _ = a.authorizeUserArtifactOwnerAction(ctx, "in_${i}", "in")${
          name === "getAgentNeedsYouInbox" ? "\n  _ = projectInboxResp()" : ""
        }`,
    )}func projectInboxResp() string { return SanitizeAgentSensitiveText("x") }\n`,
    "apps/teamhub/internal/app/contract_server_agent_alchemy.go": makeHandlers(
      [
        "getAgentAlchemyStatus",
        "generateAgentAlchemyTicket",
        "updateAgentAlchemyTicket",
        "actAgentAlchemyFlashback",
        "actAgentAlchemyUndercurrent",
      ],
      (_, i) =>
        `  _, _, _, _ = a.authorizeUserArtifactOwnerAction(ctx, "al_${i}", "al")`,
    ),
    "apps/teamhub/internal/app/contract_server_agent_wiki_personal.go": `${makeHandlers(
      [
        "getAgentWikiStatus",
        "refreshAgentWiki",
        "getAgentWikiPreview",
        "getAgentWikiGraph",
        "listAgentWikiRelated",
        "listAgentWikiMemory",
        "getAgentWikiMemory",
      ],
      (name, i) =>
        `  _, _, _, _ = a.authorizeUserArtifactOwnerAction(ctx, "wp_${i}", "wp")${
          name !== "refreshAgentWiki" ? "\n  _ = sanitizeWikiOut()" : ""
        }`,
    )}func sanitizeWikiOut() string { return SanitizeAgentSensitiveText("x") }\n`,
    "apps/teamhub/internal/app/contract_server_agent_wiki_annotations.go":
      makeHandlers(
        [
          "listAgentWikiAnnotations",
          "createAgentWikiAnnotation",
          "updateAgentWikiAnnotation",
          "deleteAgentWikiAnnotation",
        ],
        (_, i) =>
          `  _, _, _, _ = a.authorizeUserArtifactOwnerAction(ctx, "wa_${i}", "wa")`,
      ),
    "apps/teamhub/internal/app/contract_server_agent_studio.go": `${makeHandlers(
      ["getAgentStudioSnapshot", "getAgentStudioTimelapse"],
      (_, i) =>
        `  _, _, _, _ = a.authorizeUserArtifactOwnerAction(ctx, "st_${i}", "st")\n  _ = parseStudioRedact(ctx)`,
    )}func parseStudioRedact(ctx *gin.Context) bool { r, _ := ResolveEffectiveRedact(auth, nil); return r }\n`,
    "apps/teamhub/internal/app/contract_server_agent_room_lifecycle.go": `package app
func verifyAgentRoomReadAccess(ctx context.Context, svc agentRoomReadAuthorizer, auth agentauth.Authorization, roomID string) (httpapi.Room, error) {
  if auth.ParticipantTaskID != "" && roomID != ctxRoomID { return httpapi.Room{}, pgx.ErrNoRows }
  _, _ = svc.IsAgentActiveRoomMember(ctx, auth.TenantID, auth.AgentActorID, roomID)
  return httpapi.Room{}, nil
}
func (a *App) getAgentRoom(ctx *gin.Context) {
  _, _ = verifyAgentRoomReadAccess(ctx, svc, auth, roomID)
}
`,
    "apps/teamhub/internal/app/contract_server_agent_message_pins.go": `package app
func (a *App) listAgentMessagePins(ctx *gin.Context) {
  _, _ = verifyAgentRoomReadAccess(ctx, svc, auth, roomID)
}
`,
    ...overrides,
  };
}

function makeGuard34Fixtures(overrides = {}) {
  return {
    "apps/teamhub/internal/agentconnectedapps/access.go": `package agentconnectedapps
func calendarBatchHasOnlyNonDeleteOps(args map[string]any) bool {
  opsKeyCount := 0
  for k := range args {
    switch k {
    case "operations", "requests": opsKeyCount++
    }
  }
  if opsKeyCount != 1 { return false }
  if strings.EqualFold(k, "x-http-method-override") { return false }
  switch m { case "GET", "POST", "PUT", "PATCH": }
  return true
}
`,
    "apps/teamhub/internal/agentconnectedapps/files.go": `package agentconnectedapps
var fileTransferClient = netaddr.NewHTTPClient(netaddr.ClientOptions{
  Policy: netaddr.PolicyPublicOnly,
  CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse },
})
func (s *Service) StageFile(ctx context.Context) error {
  return transferFile(ctx, fileTransferClient)
}
`,
    "apps/teamhub-cli/src/web-page.ts": `import { isAirgapEnvEnabled } from "@linger/service-kit/airgap";
import { validatePublicHost } from "@linger/service-kit/netaddr";
export async function openDirect(target: string, ctx: DirectOpenContext): Promise<WebPage> {
  if (isDirectFetchAirgapBlocked(ctx.env)) throw new Error("blocked");
  if (!webURL(target)) throw new Error("ssrf");
  const resp = await fetch(target, { redirect: "manual" });
  if (redirectStatuses.has(resp.status)) return fenceDirectWebPage({});
  return fenceDirectWebPage({});
}
`,
    "apps/teamhub/internal/app/handlers_restart_resume.go": `package app
func (a *App) updateRestartResumeSettings(ctx *gin.Context) {
  switch p.OrgRole {
  case ent.RoleOwner, ent.RoleAdmin, ent.RoleSecurityAdmin:
  }
}
`,
    "apps/teamhub/internal/restartresume/service.go": `package restartresume
func (s *Service) ManualResumeRun(ctx context.Context, tid, rid, srid, reqID string) (ManualResumeResult, error) {
  if !isValidIdentifierToken(reqID, 256) { return ManualResumeResult{}, ErrInvalid }
  _, _ = queries.LockAgentExecutionContext(ctx, k)
  if snap.SupersededByNewerRun || snap.HasOpenNonNativeDecision || !isEligibleVisibility(a, b, c) { return ManualResumeResult{}, nil }
  _, _ = lookupReplyDelivered(ctx, queries, k, rid)
  return ManualResumeResult{}, nil
}
`,
    "apps/teamhub/internal/voice/voice_events.go": `package voice
func (s *Service) HideMeeting(ctx context.Context, tid, ownerID, capID string) (bool, error) {
  return s.queries.HideMeeting(ctx, store.HideMeetingParams{OwnerActorID: ownerID})
}
`,
    "apps/teamhub/internal/app/handlers_personal_wiki.go": `package app
func (a *App) hideMeeting(ctx *gin.Context) {
  _, _ = a.voice.HideMeeting(ctx, wiki.TenantID, wiki.OwnerActorID, capID)
}
`,
    ...overrides,
  };
}

describe("evolution/guards live Wave 2 isolation & hardening ratchets", () => {
  test("Guard 33: agent-personal-artifact-owner-and-room-isolation passes zero-debt (#1235/#1258/#1274/#1275)", () => {
    const res = checkAgentPersonalArtifactOwnerAndRoomIsolation(REPO_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
    assert.ok(res.measured.domainAuthCounts.wikiPersonal >= 7);
    assert.ok(res.measured.domainAuthCounts.widgets >= 4);
  });

  test("Guard 34: teamhub-connected-apps-webopen-and-restart-resume-boundary passes zero-debt (#1186/#1189/#1190/#1238/#1239)", () => {
    const res =
      checkTeamHubConnectedAppsWebOpenAndRestartResumeBoundary(REPO_ROOT);
    assert.equal(res.ok, true, res.violations.join("\n"));
  });

  test("standalone CLI exits 0 with 2 checks on live repo", () => {
    const stdout = execFileSync(process.execPath, [CLI_PATH, "--json"], {
      encoding: "utf8",
    });
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.checks.length, 2);
  });
});

describe("evolution/guards synthetic Wave 2 isolation & hardening proofs", () => {
  test("Guard 33 catches owner-isolation, redaction, and room-membership regressions (#1235/#1274/#1275)", () => {
    withTempRepo(makeGuard33Fixtures(), (dir) => {
      const res = checkAgentPersonalArtifactOwnerAndRoomIsolation(dir);
      assert.equal(res.ok, true, res.violations.join("\n"));
    });

    withTempRepo(
      makeGuard33Fixtures({
        "apps/teamhub/internal/app/cli_facade.go": `package app
func (a *App) authorizeUserArtifactOwnerAction(ctx *gin.Context, act, lbl string) (agentauth.Authorization, string, string, bool) { return auth, auth.SponsorActorID, "", true }
func SanitizeAgentSensitiveText(raw string) string { return raw }
func ResolveEffectiveRedact(auth agentauth.Authorization, req *bool) (bool, error) { return false, nil }
`,
        "apps/teamhub/internal/app/contract_server_agent_message_pins.go": `package app
func (a *App) listAgentMessagePins(ctx *gin.Context) {}
`,
      }),
      (dir) => {
        const res = checkAgentPersonalArtifactOwnerAndRoomIsolation(dir);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) =>
            v.includes("authorizeUserArtifactOwnerAction"),
          ),
        );
        assert.ok(
          res.violations.some((v) => v.includes("SanitizeAgentSensitiveText")),
        );
        assert.ok(
          res.violations.some((v) => v.includes("ResolveEffectiveRedact")),
        );
        assert.ok(
          res.violations.some((v) => v.includes("listAgentMessagePins")),
        );
      },
    );

    // #1381 PoC: gutting real inbox handlers while adding an uncalled dead helper must fail closed.
    withTempRepo(
      makeGuard33Fixtures({
        "apps/teamhub/internal/app/contract_server_agent_inbox.go": `package app
func (a *App) getAgentNeedsYouInbox(ctx *gin.Context) {}
func (a *App) snoozeAgentNeedsYouInboxItem(ctx *gin.Context) {}
func (a *App) unsnoozeAgentNeedsYouInboxItem(ctx *gin.Context) {}
func deadDecoyInboxHelper(ctx *gin.Context) {
  _, _, _, _ = a.authorizeUserArtifactOwnerAction(ctx, "a", "a")
  _, _, _, _ = a.authorizeUserArtifactOwnerAction(ctx, "b", "b")
  _, _, _, _ = a.authorizeUserArtifactOwnerAction(ctx, "c", "c")
  _ = SanitizeAgentSensitiveText("decoy")
}
`,
      }),
      (dir) => {
        const res = checkAgentPersonalArtifactOwnerAndRoomIsolation(dir);
        assert.equal(res.ok, false);
        assert.equal(res.measured.domainAuthCounts.inbox, 0);
        assert.ok(
          res.violations.some((v) =>
            v.includes("Handler getAgentNeedsYouInbox"),
          ),
          res.violations.join("\n"),
        );
        assert.ok(
          res.violations.some((v) =>
            v.includes("SanitizeAgentSensitiveText()"),
          ),
          res.violations.join("\n"),
        );
      },
    );
  });

  test("Guard 34 catches Connected Apps SSRF, CLI web open redirect/airgap, ManualResumeRun, and HideMeeting regressions", () => {
    withTempRepo(makeGuard34Fixtures(), (dir) => {
      const res = checkTeamHubConnectedAppsWebOpenAndRestartResumeBoundary(dir);
      assert.equal(res.ok, true, res.violations.join("\n"));
    });

    withTempRepo(
      makeGuard34Fixtures({
        "apps/teamhub/internal/agentconnectedapps/files.go": `package agentconnectedapps
var fileTransferClient = &http.Client{}
`,
        "apps/teamhub-cli/src/web-page.ts": `export async function openDirect(target: string): Promise<WebPage> { return fetch(target) as unknown as WebPage; }
`,
        "apps/teamhub/internal/restartresume/service.go": `package restartresume
func (s *Service) ManualResumeRun(ctx context.Context, tid, rid, srid, reqID string) (ManualResumeResult, error) { return ManualResumeResult{}, nil }
`,
        "apps/teamhub/internal/voice/voice_events.go": `package voice
func (s *Service) HideMeeting(ctx context.Context, tid, capID string) (bool, error) { return true, nil }
`,
      }),
      (dir) => {
        const res =
          checkTeamHubConnectedAppsWebOpenAndRestartResumeBoundary(dir);
        assert.equal(res.ok, false);
        assert.ok(res.violations.some((v) => v.includes("fileTransferClient")));
        assert.ok(res.violations.some((v) => v.includes("openDirect")));
        assert.ok(res.violations.some((v) => v.includes("ManualResumeRun")));
        assert.ok(res.violations.some((v) => v.includes("HideMeeting")));
      },
    );

    // #1381 PoC: replacing fileTransferClient with bare &http.Client{} and keeping an uncalled
    // dead helper (or putting OwnerActorID HideMeeting only in a dead helper) must fail closed.
    withTempRepo(
      makeGuard34Fixtures({
        "apps/teamhub/internal/agentconnectedapps/files.go": `package agentconnectedapps
var fileTransferClient = &http.Client{}
func deadClientDecoy() *http.Client {
  return netaddr.NewHTTPClient(netaddr.ClientOptions{
    Policy: netaddr.PolicyPublicOnly,
    CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse },
  })
}
func (s *Service) StageFile(ctx context.Context) error { return transferFile(ctx, fileTransferClient) }
`,
        "apps/teamhub/internal/app/handlers_personal_wiki.go": `package app
func (a *App) hideMeeting(ctx *gin.Context) {
  _, _ = a.voice.HideMeeting(ctx, wiki.TenantID, "", capID)
}
func (a *App) deadHideDecoy(ctx *gin.Context) {
  _, _ = a.voice.HideMeeting(ctx, wiki.TenantID, wiki.OwnerActorID, capID)
}
`,
      }),
      (dir) => {
        const res =
          checkTeamHubConnectedAppsWebOpenAndRestartResumeBoundary(dir);
        assert.equal(res.ok, false);
        assert.ok(
          res.violations.some((v) => v.includes("var fileTransferClient")),
          res.violations.join("\n"),
        );
        assert.ok(
          res.violations.some((v) => v.includes("hideMeeting handler")),
          res.violations.join("\n"),
        );
      },
    );
  });
});
