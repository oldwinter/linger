# Web

React/Vite Product Client; active product data comes from TeamHub.

## Judgment Calls

- TanStack Query owns remote state; route loaders only ensure feature-owned queries.
- Keep SSE, WebSocket, polling, timer, and subscription `useEffect` hooks keyed strictly on resource identity (never UI callbacks), and add rerender-stability lifecycle tests.
- Localization (`defineMessages` + `useT` + `src/i18n/locales/zh-CN.json`): never concatenate translated fragments, store persisted failure reasons as semantic keys, pass `formatLocale` on translated surfaces, and never rewrite actionable TeamHub error prose on the client. Check `src/i18n/locales/zh-CN.glossary.md` for Chinese product terminology.
- Keep the UI library footprint minimal—do not adopt a broad external component framework.
- Browser and Desktop floating voice UI must avoid Document PiP, and tab visibility or focus changes must never end an active voice session.
- Check `pnpm --filter @linger/web run build:assets` when adding static imports to the Room or initial app graph.
- Restore `localStorage["linger.theme"]` in `index.html` before first paint, push palette changes to sandboxed chat fragments via `postMessage` so form input and scripts survive theme switches, and use `visual-theme.css` tokens or `useTheme()`.
- Local plugins (`src/features/plugins`, `plugins/plugin-status.ts`, ACP runtimes, local MCP connectors, Skills, and plugin channels) read TeamHub's `local_plugins` inventory (absent = unknown, empty = authoritative), render plugin-declared pairing views on Settings › Channels, keep Computers' Harness rail shared with Plugins setup without adding plugin IDs to the built-in list, and restrict `linger:authorize/<plugin>` chat Markdown authorization links to direct chats with the owner's own Agent on an online local Computer with a mounted Skill and exact declared origin.
- Settings › Models surfaces Local model, Self-hosted (on supported direct-Pi Computers, using `Linger Model Runtime` copy and keeping its own unsaved draft and explicit removal confirmation), Subscription, and BYOK.
- Keep marketplace subscriptions separate from installed plugins. Only the built-in upstream repository may receive the official badge. Review the source, capabilities and dependencies before installation. Follow Computer inventory for execution eligibility and require explicit per-package approval. Keep online belongs in Settings > General.
