# Wave 10 / Item 1667 — Native Mobile (Android Compose + iOS SwiftUI) Orca Visual & UI/UX Alignment Spec

## 1. Benchmark Direction

Benchmark LingerX's native mobile clients (`mobile/android` Jetpack Compose and `mobile/ios` SwiftUI) against **Orca Mobile** and LingerX Web's calm reading-flow conventions (`apps/web/src/app/visual-theme.css`, `DESIGN.md`):

- **Calm neutral canvases, crisp hairlines**: Content carries color; chrome stays quiet on Warm Paper Light (`#FDFDFC` / `#FFFFFF`) and 5-level Matte Graphite Dark (`#07080A -> #0D0E11 -> #121316 -> #191B20 -> #1F2229`, plus Pure Black OLED `#000000` on Android).
- **Zero AI-slop chrome**: No hue gradients, colored neon shadows, pulsing non-live badges, hardcoded electric blue CTAs (`#176EE7` / `.blue`), or screaming notification-red section counters (`#CF2934` / `#D42D3A`) where restrained semantic pills belong.
- **Scannable hierarchy & reading rhythm**: Consistent `40dp`/`40pt` leading avatar/icon columns with `0.5dp`/`0.5pt` text-edge inset hairlines, top-right `tabular-nums` timestamps, 1–2 line muted previews, tighter intra-group vs wider turn-boundary chat spacing, and a unified hairline-framed composer pill.

---

## 2. Measured Before Audit (Clean `origin/main` @ `483e7a7285`)

Audited via live renders on **iPhone 18 Pro Simulator (iOS)** and **Android API 35 AVD (`lingerx_api35`, 1080x2400 @ 420dpi)** in both Light and Dark modes, cross-referenced with source files:

| Surface                   | Platform      | Measured Before Defect                                                                                                                                                                                                                                                                                                                                                                                                        | Code Location                                                                                                               |
| ------------------------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| **Tokens & CTAs**         | Android & iOS | Hardcoded electric blue `#176EE7` / SwiftUI `.blue` on primary `+` and chat Send buttons clashes against Warm Paper & Matte Graphite; `.tint(.blue)` cursor on iOS composer.                                                                                                                                                                                                                                                  | `BotComponents.kt`, `RoomChatComposer.kt`, `ChatComposerView.swift`                                                         |
| **Needs-You Counters**    | Android & iOS | Hardcoded bright red `#CF2934` / `#D42D3A` circles next to `Needs you` section headings read as error alerts instead of calm amber attention pills.                                                                                                                                                                                                                                                                           | `BotComponents.kt` (`BotSection`), `HubComponents.swift` (`HubCount`)                                                       |
| **Typography Parity**     | Android & iOS | `BotText` uses raw `fontSize = size.sp` without `GeistSansFamily`, `NoFontPadding`, or `tabular()` on timestamps/counts. iOS `FeedView`, `RoomsShellView`, `HubComponents`, and `ChatComposerView` use raw SF system fonts (`.title3.bold()`, `.body` 17pt clashing with 14.5pt Geist chat copy).                                                                                                                             | `BotComponents.kt`, `BotHome.kt`, `HubComponents.swift`, `FeedView.swift`, `RoomsShellView.swift`, `ChatComposerView.swift` |
| **Home / Feed Density**   | Android & iOS | Zero `0.5dp`/`0.5pt` inset hairlines between rows; leading columns shift horizontally (`42dp` avatar vs `24dp` icon on Android; `24pt` avatar vs dotted icon vs `8pt` dot on iOS); bot strip captions clip mid-word (`Deal Model...`, `Q4 Launc...`); bottom search + `+` bar lacks hairline border and top separator.                                                                                                        | `BotHome.kt`, `BotComponents.kt`, `FeedView.swift`, `HubComponents.swift`                                                   |
| **Sessions / Rooms Rows** | Android & iOS | Android `BotRow` vertically centers timestamps on the right instead of top-right title alignment and clamps previews to 1 line. iOS `HubSessionRow` stacks a tiny 20pt avatar above the timestamp on the right with a small status glyph on the left, breaking avatar-left scannability; `SessionsView` omits inset row hairlines.                                                                                            | `BotComponents.kt`, `BotSessions.kt`, `RoomsScreen.kt`, `RoomsShellView.swift`                                              |
| **Chat Canvas & Header**  | iOS & Android | iOS `RoomChatView` renders on `hubDetail` (`#F7F7F3` Light / `#0D0E11` Dark) instead of crisp `canvasChat` (`#FFFFFF` / `#07080A`) and omits a header bottom hairline; session counter box `[4]` / `[2]` uses a heavy `1.5–1.6` stroke; Android `BotChatHeader` places overflow `...` on the left instead of mirroring iOS's balanced right cluster.                                                                          | `RoomChatView.swift`, `BotChatHeader.kt`                                                                                    |
| **Chat Reading Flow**     | Android & iOS | Uniform `10dp`/`10pt` `LazyColumn`/`LazyVStack` item gap makes speaker-turn transitions tighter than consecutive same-author paragraphs; user bubbles lack subtle hairline edge definition and spacious `16dp`/`16pt` continuous corners; iOS jump-to-bottom pill lacks a `44pt` hit target and ignores `accessibilityReduceMotion`; Android jump-to-bottom & composer transitions ignore `LocalTownPowerState.reduceMotion`. | `RoomChatScreen.kt`, `RoomChatView.swift`, `RoomChatComposer.kt`                                                            |
| **Composer Pill**         | Android & iOS | Composer pill uses a borderless flat fill (`colors.muted` on Android; `hubPanel` on `hubDetail` on iOS) with invisible `+` / voice wells; iOS reply-quote dismiss button is `32x32pt` (< `44pt` minimum touch target).                                                                                                                                                                                                        | `RoomChatComposer.kt`, `ChatComposerView.swift`                                                                             |

---

## 3. Wave 10 Multi-Slice Roadmap

1. **Slice 1 (This Change — High-Frequency Foundations)**:
   - Unified Orca-aligned Light/Dark/OLED semantic tokens (`composer*`, `needsYou*`, `bubbleOwnBorder`, `rowPressed`), Geist typography & `tabular-nums` parity.
   - Home / Feed & Sessions / Rooms List row hierarchy, `40dp`/`40pt` aligned leading wells, `0.5dp`/`0.5pt` inset hairlines, restrained amber Needs-You pills, hairline-framed search/compose footers.
   - Calm borderless chat reading flow (turn vs grouped spacing), refined user bubbles, `canvasChat` parity, header hairline & subtle session badge, unified `24dp`/`24pt` hairline composer pill with calm Send/Voice/Stop affordances, `>= 48dp`/`44pt` touch targets, reduced-motion & haptics respect.
2. **Slice 2 (Navigation IA & "Needs You" Decision Cards)**:
   - Bottom navigation bar polish & active indicator refinement across 5 tabs, unified compact "Needs You" decision cards, approval sheet hierarchy, and Live Ops queue cards.
3. **Slice 3 (Gestures, Sheet Transitions & Micro-Interaction Polish)**:
   - Interruptible spring sheet detents, swipe-to-reply / swipe-to-pin threshold choreography, scroll-edge blur/hairline transitions, and Dynamic Type / foldable multi-pane polish.

---

## 4. Slice 1 Token Table & Android <-> iOS Parity Mapping

### 4.1 Semantic Light / Dark / OLED Surface & Accent Tokens

| Token (Android `TownColors` / iOS `TownColors`) | Light (Warm Paper)    | Dark (Matte Graphite) | Android OLED          | WCAG Contrast / Rule                                     |
| ----------------------------------------------- | --------------------- | --------------------- | --------------------- | -------------------------------------------------------- |
| `canvasFlush`                                   | `#FDFDFC`             | `#07080A`             | `#000000`             | Root list & Feed canvas                                  |
| `canvasChat`                                    | `#FFFFFF`             | `#07080A`             | `#000000`             | Reading-flow chat canvas (Android + iOS parity)          |
| `surface`                                       | `#FFFFFF`             | `#121316`             | `#0A0A0D`             | Card & elevated group surface                            |
| `surfaceElevated`                               | `#FFFFFF`             | `#191B20`             | `#121216`             | Floating pills & popovers                                |
| `borderHairline`                                | `#E6E6DF`             | `#23252C`             | `#1F2128`             | Structural `0.5dp`/`0.5pt` outline                       |
| `dividerInset`                                  | `#ECECE6`             | `#202228`             | `#1F2128`             | Text-edge inset row divider                              |
| `composerSurface`                               | `#FFFFFF`             | `#191B20`             | `#121216`             | Composer pill fill                                       |
| `composerBorder`                                | `#DFDFD6`             | `#2D303A`             | `#262933`             | Composer pill hairline (`0.5dp` Light / `0.75dp` Dark)   |
| `composerActionBg`                              | `#F2F2EC`             | `#23262F`             | `#1A1B22`             | `+` attach & neutral voice button well                   |
| `composerSendBg`                                | `#1A1A16`             | `#FF6363`             | `#FF6363`             | Active send button fill (aligned with Web `--town-send`) |
| `composerSendInk`                               | `#FFFFFF`             | `#07080A`             | `#07080A`             | `17.4:1` Light, `6.88:1` Dark (AA+)                      |
| `needsYouBg`                                    | `#1CC77B00`           | `#24F5BD66`           | `#24F5BD66`           | Restrained warm amber pill fill                          |
| `needsYouInk`                                   | `#8F5400`             | `#F5BD66`             | `#F5BD66`             | `>= 6.1:1` Light on paper, `>= 11.4:1` Dark on canvas    |
| `needsYouBorder`                                | `#3DC77B00`           | `#47F5BD66`           | `#47F5BD66`           | Subtle amber `0.5dp`/`0.5pt` border                      |
| `bubbleOwn` / `bubbleOwnInk`                    | `#EFEEE8` / `#1A1A16` | `#272A32` / `#F5F5F7` | `#16181F` / `#F5F5F7` | `>= 13:1` contrast (Polish A invariant preserved)        |
| `bubbleOwnBorder`                               | `#141A1A16`           | `#12FFFFFF`           | `#16FFFFFF`           | Subtle edge crispness on own bubbles                     |
| `rowPressed`                                    | `#F0F0EA`             | `#191B20`             | `#121216`             | Tactile press feedback                                   |

### 4.2 Typography, Spacing, Radius & Motion Rules

| Dimension                    | Android (Jetpack Compose)                                                                                        | iOS (SwiftUI)                                                                                                                  |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| **Typeface**                 | `GeistSansFamily` (`TownTypography`), `includeFontPadding = false`                                               | Bundled `Geist` (`TownTypography`, Dynamic Type scaled)                                                                        |
| **Numerals**                 | `.tabular()` (`fontFeatureSettings = "tnum"`) on all timestamps, counts, session pills                           | `.monospacedDigit()` on all timestamps, counts, session pills                                                                  |
| **Row Leading Column**       | `40dp` icon/avatar well + `12dp` gap -> `68dp` inset hairline (`74dp` for `46dp` Rooms avatars)                  | `40pt` icon/avatar well + `12pt` gap -> `68pt` inset hairline                                                                  |
| **Row Hierarchy**            | Line 1: `rowTitle` + top-right `tabular` timestamp; Line 2: 1–2 line `meta` preview + restrained pill            | Line 1: `rowTitle` + top-right `monospacedDigit` timestamp; Line 2: 1–2 line `meta` preview + restrained pill                  |
| **Chat Turn Rhythm**         | `ChatTimelineRhythm`: `0.dp` first, `4.dp` grouped same-author, `16.dp` speaker turn                             | `TownChatRhythm`: `0` first, `4` grouped same-author, `16` speaker turn                                                        |
| **Own Bubble Shape**         | `RoundedCornerShape(16.dp)`, `14dp x 10dp` padding, `0.5dp` `bubbleOwnBorder`                                    | `RoundedRectangle(cornerRadius: 16, style: .continuous)`, `14pt x 10pt` padding, `0.5pt` `bubbleOwnBorder`                     |
| **Composer Pill**            | `RoundedCornerShape(24.dp)`, `36dp` controls inside `48dp` hit targets, `0.5dp` top dock hairline                | `RoundedRectangle(cornerRadius: 24, style: .continuous)`, `36pt` controls inside `44pt` hit targets, `0.5pt` top dock hairline |
| **Touch Targets**            | `>= 48dp` (`TownTheme.spacing.touchTarget`) on all interactive controls                                          | `>= 44pt` (`TownSpacing.touchTarget`) on all interactive controls                                                              |
| **Reduced Motion & Haptics** | `TownTheme.powerState.reduceMotion` disables scale/spring transitions; `TownTheme.haptics?.tick()` / `confirm()` | `@Environment(\.accessibilityReduceMotion)` disables scale/spring transitions; `.sensoryFeedback(.selection/.impact)`          |
