// These journeys exercise the full navigation rail and opt-in tools.
// Installed before page scripts, in a disposable browser context only.
export function configureExpertBrowser() {
  if (location.protocol !== "http:" || window !== window.top) return;
  for (const account of ["account-owner", "account_alice"]) {
    localStorage.setItem(
      "primary-navigation.v1:" + account,
      JSON.stringify({
        version: 1,
        order: ["messages", "library", "dashboard", "wiki", "connectors"],
        hiddenIds: [],
        utilityIds: [],
      }),
    );
    const key = "linger.interface.v1:" + account;
    if (!localStorage.getItem(key)) {
      localStorage.setItem(key, JSON.stringify({ mode: "expert" }));
    }
    localStorage.setItem(
      "linger.labs.v1:" + account,
      JSON.stringify({
        version: 1,
        enabled: {
          "live-studio": true,
          "life-alchemy": true,
          "voice-companion-bot-fm": true,
          "tear-off-pinned-cards": true,
        },
      }),
    );
  }
}
