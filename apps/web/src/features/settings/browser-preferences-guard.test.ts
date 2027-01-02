import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { browserPreferences } from "./browser-preferences";

const srcRoot = fileURLToPath(new URL("../../", import.meta.url));

/**
 * Feature modules that keep something in this browser but stay out of the This
 * browser section, named with the reason. Any other module that reads or writes
 * browser storage has to be registered, so a new store cannot be forgotten.
 */
const excluded: Readonly<Record<string, string>> = {
  "app/desktop-shell.ts":
    "Desktop shell Chats list collapsed state, per-Tenant layout state.",
  "app/live-atmosphere.ts":
    "Offline subtle Live Atmosphere preference (`linger.atmosphere.v1`), owned by Settings -> General, Account menu, and World Radio.",
  "app/power-saving.ts":
    "Local Power Saving / Low-Power Mode appearance preference (`linger.power-saving.v1`), owned by Settings -> General -> Appearance.",
  "app/theme.ts":
    "Interface appearance preference (`linger.theme`), owned by Settings -> Profile and the account menu.",
  "components/ui/use-sidebar-width.ts":
    "Resized sidebar widths, per-Tenant layout state.",
  "features/action-home/action-home-mute-store.ts":
    "Per-Tenant local mirror of Action Desk muted proactive reminder types (`lingerx.action-home.mutes.v1:*`), managed inline under Settings -> General -> Action Desk muted reminders and cleared on logout.",
  "features/agent-tower-lingerx/preferences.ts":
    "Per-tenant character outfits, managed in Studio and cleared on logout.",
  "features/auth/desktop-local-account.ts":
    "Persists the desktop explicit-logout marker across app restarts so automatic local sign-in stays paused after manual logout.",
  "features/core-modules/core-modules-store.ts":
    "Account-scoped built-in Core Modules switches (`linger.core-modules.v1:*`), owned by Settings -> Core Modules; clearing browser caches must not re-enable explicitly turned-off modules.",
  "features/desktop-update/release-unbox-model.ts":
    "Coarse local module visit counters (`linger.desktopUpdate.recentActivity.v1`) used strictly to rank What's New highlights locally; not a user preference.",
  "features/developer-mode/developer-mode-normalize.ts":
    "Local Developer Mode toggle (`linger.developerMode.v1`) and local instance Client ID (`linger.clientId.v1`) used for pure-Web trace and diagnostics correlation; never uploaded by default and clearing browser caches must not reset active debug toggles or rotate Client ID.",
  "features/evolution-atlas/evolution-atlas-storage.ts":
    "Evolution Atlas seen-edition watermark and explored-milestone markers (`lingerx.evolutionAtlas.*`), managed inline inside the Evolution Atlas; clearing browser caches must not reset explored progress.",
  "features/helpers/citations-lingerx/citation-favicon-preference.ts":
    "Citation website favicon auto-load privacy preference (`linger.citation-favicons.auto-load.v1`), owned by Settings -> System -> Network activity; clearing browser caches must not silently re-enable an explicitly turned-off privacy switch.",
  "features/herdr-core/terminal-project.ts":
    "Per-account, Computer and Room terminal layout and local launch receipts, managed inside the terminal workspace.",
  "features/labs/experimental-features-store.ts":
    "Account-scoped Experimental Features (Labs) toggles (`linger.labs.v1:*`), owned by Settings -> Experimental features; clearing browser caches must not reset explicit opt-in flags.",
  "features/life-alchemy/life-alchemy-page.tsx":
    "Per-Tenant muted undercurrent experiment marker (`lingerx:life-alchemy:muted-undercurrent:*`), toggled and unmuted inline on the Life Alchemy page.",
  "features/life-alchemy/sunday-zine-storage.ts":
    "Per-Tenant local Sunday Zine micro-moments (`lingerx:sunday-zine:moments:*`), user-captured and removable inline on the Life Alchemy page.",
  "features/live-studio/studio-whip-sound.ts":
    "Live Studio Supervisor Whip sound toggle (`linger.live-studio.whip-sound`), toggled inline in the Live Studio HUD.",
  "features/local-models/featured-model-spotlight.tsx":
    "One-time dismissal marker for the Inkling 2 Mini spotlight banner; clearing it would replay a dismissed announcement.",
  "features/local-models/last-models-computer.ts":
    "Per-Tenant last selected Computer on Settings -> Models, cleared on logout.",
  "features/memory/meeting-told-part.ts":
    "The line you chose to tell from a meeting; clearing it would forget which part you picked.",
  "features/memory/meeting-follow-ups.ts":
    "Checked to-dos for one meeting on this computer; clearing them would mark that list undone.",
  "features/onboarding-lx/store.ts":
    "Account-scoped in-app onboarding completion and checklist milestone progress (`linger.onboarding-lx.v1:*`); clearing browser caches must not replay onboarding.",
  "features/rooms/agent-computer-identity.ts":
    "Per-Tenant collapsed Computer Space group state in the sidebar (`linger:sidebar-collapsed-computers:*`), layout state toggled inline on Computer group headers.",
  "features/rooms/interface-mode/discovery.ts":
    "Device and account interface choice owned by Settings. Clearing it could turn a new user into an upgrade or replay an invitation.",
  "features/rooms/interface-mode/rhythm-preference.ts":
    "Account-scoped Simple Mode reply rhythm preference (`linger.interface.rhythm.v1:*`), owned by Simple Mode controls and Settings -> General.",
  "features/rooms/interface-mode/use-interface-preferences.ts":
    "The same account-scoped mode and one-time invitation record, synchronized across tabs.",
  "features/rooms/interface-mode/meeting-routine.tsx":
    "Only the per-Room shortcut to the saved Routine. Clearing it would hide the management link without deleting the Routine.",
  "features/rooms/interface-mode/meeting-routine-visibility.ts":
    "Reads the same per-Room shortcut and dismiss marker owned by meeting-routine.tsx so the composer eave arbiter matches MeetingRoutine visibility; clearing it would hide the management link without deleting the Routine.",
  "features/rooms/living-ui/preference.ts":
    "Agent sidebar layout and trial expiry, scoped to the account, tenant and device and restored inline.",
  "features/rooms/another-me-quiet.ts":
    "The time Another Me stays quiet on this computer; clearing it would let reminders through early.",
  "features/rooms/arrival-notification-position.ts":
    "Per-Account in-app Another Me arrival notification position (`lingerx:arrival-notification-position:v1:*`), owned by Settings -> General -> Desktop notifications and cleared on logout; clearing browser caches must not reset an explicit Settings display preference.",
  "features/rooms/voice-control/speaker-names.ts":
    "Names given to the voices in a recording, kept with that recording on this computer.",
  "features/rooms/away-recap.ts":
    "Remembers which away recap was dismissed; clearing it would replay a summary, not reset a preference.",
  "features/rooms/chat/action-receipt/action-receipt-preference.ts":
    "Message action receipt visibility preference (`linger.action-receipt.visibility.v1`), owned by Settings -> System -> Network activity, the composer Network activity popover, and inline receipt controls.",
  "features/rooms/chat/model-recovery-lingerx/local-queue-storage.ts":
    "Unsent per-Room/Side-Chat queued follow-up prompts (`linger.local-queued-prompts.v1:*`), restored paused across reloads, managed inline above the composer, and cleared automatically on logout or account/tenant switch.",
  "features/rooms/chat/use-another-me-onboarding.ts":
    "A one-time intro-seen marker; clearing it would replay onboarding.",
  "features/rooms/chat/voice-mode/voice-mode-mini-window.tsx":
    "The mini window's last screen position, a layout convenience.",
  "features/rooms/chat/voice-mode/voice-call-summary-store.ts":
    "Recent post-call voice recap cards (`linger.voice-call-recaps.v1`), dismissible inline and cleared on logout.",
  "features/rooms/members/agent-avatar.ts":
    "Avatar choices cached for display, not a setting this section offers.",
  "features/rooms/members/model-pin-order.ts":
    "Local chat model favorites per account, tenant, computer, grant and runtime, managed and cleared inline in the picker.",
  "features/rooms/pocket-notes/pocket-note-draft.ts":
    "Unsynced local Pocket Note drafts and cross-tab sync signals, owned and deliberately discarded inside the Pocket Notes panel.",
  "features/rooms/task-sidebar/agent-task-sidebar/agent-task-sidebar-storage.ts":
    "Per-Account pinned preference for the Agent Tasks sidebar (`linger.agent-task-sidebar.pinned.v1:*`), layout state toggled inline from the Room header.",
  "features/rooms/task-sidebar/panel-tab-store.ts":
    "The task sidebar's last open tab, per-Room layout state.",
  "features/rooms/task-sidebar/panel-width.ts":
    "The task sidebar's width, layout state.",
  "features/rooms/task-sidebar/routine-local-draft.ts":
    "Unsynced Automation drafts are user-authored work scoped to an Account, Tenant and Room. The Automation editor owns resume and explicit discard, so clearing browser preferences must not delete them.",
  "features/rooms/voice-control/voice-control-storage.ts":
    "Voice control's device and session keys, owned by the microphone session and its own disconnect.",
  "features/settings/notification-preferences.ts":
    "Per-Account local mirror of server-persisted sub-session completion notification preference (`lingerx:subsession-completion-notifications:v1:*`), managed in Settings -> General -> Notifications and cleared on logout.",
  "features/teach-task/teach-task-storage.ts":
    "Per-Account and Tenant Local Teach-a-Task Skill drafts and safe dry-run pass counts (`lingerx.teach-task.drafts.v1:*`), cleared automatically on logout.",
  "features/usage-telemetry/usage-insights-lingerx/sidebar-quota-preference.ts":
    "Opt-in sidebar usage indicator mode (`lingerx.usage.sidebar-quota-badge.v1`), owned by Settings -> System -> Usage & Context; clearing browser caches must not reset an explicit Settings display preference.",
  "features/voice-companion/meeting-coach-toggle.ts":
    "Briefing workspace Live Meeting Coach sidebar toggle (`linger.briefing.meeting_coach`), toggled inline in the Briefing header.",
  "features/voice-companion/meeting-companion-recap-store.ts":
    "Structured local meeting minutes and action cards (`linger.meeting-companion-recaps.v1`), dismissible inline and cleared on logout.",
  "features/wiki/wiki-display-state.ts":
    "Per-page wiki display choices, layout state owned by the wiki view.",
  "features/world-radio/world-radio-storage.ts":
    "Account-scoped World Radio favorites, exploration footprint, and tuner preferences (`linger.world-radio.v1:*`); clearing browser caches must not wipe saved stations or explored countries.",
  "features/wrapped-lingerx/wrapped-storage.ts":
    "LingerX Wrapped year-end banner dismissal marker and theater display preferences (`lingerx.wrapped.*`), managed inline inside Wrapped and banner controls.",
  "features/work-items/day-planner/saved-plan.ts":
    "Confirmed task schedules are user data managed and deleted inside Day planner, scoped to the account, tenant and actor and cleared on logout.",
  "features/work-items/factory/factory-prefs.ts":
    "Work Items Software Factory choreography and playback preferences (`linger:work-items:factory:prefs`), toggled inline in the Factory Advanced Settings popover.",
  "features/work-items/work-item-view-mode.ts":
    "Dashboard List/Board/Factory view mode preference (`linger:dashboard:view-mode`), layout state toggled inline in the Dashboard header.",
  "i18n/language.ts":
    "Interface language choice (`linger.language`), owned by Settings -> Language.",
  "lib/local-preference-keys.ts":
    "Shared helper that enumerates and removes browser preference keys on behalf of registered stores.",
  "lib/room-diagnostics.ts":
    "Developer opt-in flag (`linger.roomDiagnostics`) checked during room debugging, not a preference.",
};

describe("browser preference registry", () => {
  it("registers every feature module that keeps something in this browser", async () => {
    const storing = await storageModules();
    const registered = new Set(
      browserPreferences.map((preference) => preference.module),
    );

    expect(
      storing.filter(
        (module) => !registered.has(module) && !(module in excluded),
      ),
      "A feature module keeps browser storage without a Clear entry or an excluded reason.",
    ).toEqual([]);
  });

  it("names a real browser-storage module for every registry entry", async () => {
    const storing = await storageModules();

    for (const preference of browserPreferences) {
      expect(
        storing,
        `${preference.label} names ${preference.module}`,
      ).toContain(preference.module);
      expect(
        Object.keys(excluded),
        `${preference.label} cannot also be excluded`,
      ).not.toContain(preference.module);
    }
  });

  it("gives every excluded module a reason and only names modules that exist", async () => {
    const storing = await storageModules();

    for (const module of Object.keys(excluded)) {
      expect(excluded[module]?.trim(), `${module} needs a reason`).toBeTruthy();
      expect(storing, `${module} no longer keeps browser storage`).toContain(
        module,
      );
    }
  });

  it("maps every registered browser preference module to a localized label in BrowserPreferencesSettings", async () => {
    const settingsSource = await readFile(
      join(srcRoot, "features/settings/browser-preferences-settings.tsx"),
      "utf8",
    );

    for (const preference of browserPreferences) {
      expect(
        settingsSource,
        `${preference.module} must be mapped in browserPreferenceLabels so it is localized in zh-CN`,
      ).toContain(`"${preference.module}"`);
    }
  });
});

/** App module paths, relative to `src/`, that touch browser storage. */
async function storageModules(): Promise<string[]> {
  const modules: string[] = [];
  for (const file of await sourceFiles(srcRoot)) {
    const text = await readFile(join(srcRoot, file), "utf8");
    if (text.includes("localStorage")) modules.push(file);
  }
  return modules.sort();
}

async function sourceFiles(dir: string, prefix = ""): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (path === "test") continue;
      files.push(...(await sourceFiles(join(dir, entry.name), path)));
      continue;
    }
    if (!/\.(ts|tsx)$/u.test(entry.name) || /\.test\./u.test(entry.name)) {
      continue;
    }
    files.push(path);
  }
  return files;
}
