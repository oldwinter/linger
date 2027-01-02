# LingerX Visual Design System ("Town")

> **Scope**: Authoritative cross-client visual style guide derived from the LingerX Web and Desktop clients (`apps/web/src/app/visual-theme.css`, `apps/web/src/app/globals.css`, `apps/web/src/app/live-studio.css`, `apps/web/src/features/herdr-core/xterm-theme.ts`, `apps/desktop/src/shell/`, and `apps/assets/logo/`) and implemented in the **Hybrid v2** native mobile clients (Android Jetpack Compose in `mobile/android/` and iOS SwiftUI in `mobile/ios/Packages/`; see Section 8). The legacy Go/MyGo mobile UI has been retired.

---

## 1. Visual Theme & Atmosphere

LingerX uses the **Town** design system. Warm paper in Light and matte graphite in Dark give Rooms, documents and tools the same visual hierarchy.

- **Mood** — Keep reading surfaces quiet. In Dark, lift controls and popovers with small changes in luminance, fine edges and soft black shadows.
- **Density**: **Daily App Balanced (5/10)** — generous reading margins around messages and documents, compact crisp chrome for headers, segmented tracks, and metadata tags.
- **Action and focus** — Keep primary buttons neutral. In Dark, reserve coral (`#FF6363`) for the caret, keyboard focus, active tab underline, send action, Quick Note save and unread markers. Use dark ink on solid coral. Use a lighter red for destructive text.
- **Color Enters Only With Meaning**:
  1. **App Identity Mark** — Deep Cobalt gradient (`#163E7A` → `#0B1F42`) + Glacier White (`#F5F8FF`) L-curve + Electric Cyan (`#38BDF8`) orb, strictly reserved for app launcher icons, splash screens, and onboarding/lock mastheads.
  2. **Semantic Status** — 6px circular dots inside neutral muted badges, unread count pips, destructive boundaries, and active voice hang-up buttons.
  3. **Nature Entity Palette** — Desaturated botanical tones for agent/room avatar tiles, file-type chips, wiki entity markers, telemetry segments, and directory icons.
- **Light / Dark parity** — Keep typography, spacing and hit targets consistent. Light uses warm ivory. Dark steps from the window canvas through the sidebar, cards and popovers to selected rows.

---

## 2. Color Palette & Semantic Roles

### 2.1 Surfaces & Neutrals

Use the semantic roles in `apps/web/src/app/visual-theme.css`, Android's `TownTheme.kt`, and iOS's `TownTheme.swift`. Town Dark uses a unified 5-level Matte Graphite surface ladder (`#07080A` → `#0D0E11` → `#121316` → `#191B20` → `#1F2229`) with crisp 1px hairlines (`rgba(255,255,255,0.075)` default / `rgba(255,255,255,0.14)` hover); Pure Black (OLED) remains an independent override layer on Web (`data-theme-variant="black"`) and Android (`OledThemePolicy`).

| Role                      | Web / Desktop Token (`visual-theme.css`)      | Town Light (Web → Hex)   | Town Light (Mobile Hex)                | Town Dark (Hex)                       | Functional Usage                                                                         |
| ------------------------- | --------------------------------------------- | ------------------------ | -------------------------------------- | ------------------------------------- | ---------------------------------------------------------------------------------------- |
| **L0 Window Canvas**      | `--town-background`                           | `60 20% 99%` `#FDFDFC`   | `#F7F7F3` (`#FDFDFC` flush)            | `#07080A`                             | Root window canvas and rail; Mobile uses `#F7F7F3` for grouped sheets                    |
| **L1 Sidebar / Nav**      | `--town-sidebar`                              | `75 23% 96.5%` `#F7F8F4` | `#FFFFFF` (tab bar) / `#F3F3EE` (rail) | `#0D0E11`                             | Persistent rail, sidebar, and flush bottom navigation bar                                |
| **L2 Card / Surface**     | `--town-card`                                 | `0 0% 100%` `#FFFFFF`    | `#FFFFFF`                              | `#121316`                             | Grouped lists, cards, and inputs                                                         |
| **L3 Elevated / Popover** | `--town-popover`                              | `#FFFFFF`                | `#FFFFFF`                              | `#191B20`                             | Raised controls, menus, popovers, composer, and dialogs                                  |
| **L4 Selected / Track**   | `--town-muted` / `--town-sidebar-muted`       | `60 16% 95%` `#F4F4F0`   | `#F0F0EA`                              | `#1F2229`                             | Selected rows, segmented control tracks, `.town-badge` fill, agent bubbles, inset panels |
| **Pressed Surface**       | —                                             | `#E2E2DA`                | `#E2E2DA`                              | `#282C35`                             | Tactile press feedback on interactive rows and buttons                                   |
| **Border (Default)**      | `--town-border` / `--app-border`              | `72 9% 92%` `#ECECE9`    | `#E6E6DF`                              | `#23252C` (`rgba(255,255,255,0.075)`) | 1px structural card outlines and navigation hairlines                                    |
| **Border (Strong/Hover)** | `--town-border-hover` / `--app-border-strong` | `72 9% 85%` `#DBDCD5`    | `#D5D5CC`                              | `#363942` (`rgba(255,255,255,0.14)`)  | Button outlines, hovered inputs, active timeline dividers                                |
| **Inset Divider**         | Mobile `dividerInset`                         | `#ECECE9`                | `#ECECE6`                              | `#202228`                             | 1px internal row separators aligned after the leading icon/avatar                        |

### 2.2 Ink & Primary Action Roles

| Role               | Web Token                         | Town Light Hex            | Town Dark Hex | Contrast Notes                                   |
| ------------------ | --------------------------------- | ------------------------- | ------------- | ------------------------------------------------ |
| **Primary Ink**    | `--town-foreground`               | `#1A1A16`                 | `#F5F5F7`     | `17.1:1` on Light canvas, `18.4:1` on Dark       |
| **Secondary Ink**  | `--town-secondary-foreground`     | `#414038`                 | `#C7CAD1`     | `.town-badge` text, secondary emphasis (`>9:1`)  |
| **Muted Ink**      | `--town-muted-foreground`         | `#66655B` (Web `#737266`) | `#A6AAB4`     | Descriptions, inactive tabs (`>=5.1:1` on muted) |
| **Subtle Ink**     | —                                 | `#7A796E`                 | `#8E929B`     | Timestamps, quiet metadata, disclosure chevrons  |
| **Primary Action** | `--town-primary` / `--app-action` | `#1A1A16`                 | `#F5F5F7`     | Primary CTA fills, neutral controls              |
| **On Primary**     | `--town-primary-foreground`       | `#FFFFFF`                 | `#07080A`     | Label/icon inside primary ink buttons            |
| **Action Pressed** | `--town-border-heavy`             | `#30302B`                 | `#D4D6DD`     | Pressed primary button fill                      |

### 2.3 Semantic Status Roles

Light-mode foreground tokens are darkened slightly on Mobile where needed so text on soft tinted banners (`8%–11%` fill) reliably clears **WCAG AA (>= 4.5:1)**.

| Semantic Role         | Web Token            | Light Raw / Dot           | Light Accessible Text | Light Tinted Surface   | Dark Token / Text | Dark Tinted Surface      | Usage                                            |
| --------------------- | -------------------- | ------------------------- | --------------------- | ---------------------- | ----------------- | ------------------------ | ------------------------------------------------ |
| **Info / Mention**    | `--town-info`        | `#0975CE`                 | `#0969B8`             | `rgba(9,117,206,0.09)` | `#86BAFF`         | `rgba(134,186,255,0.12)` | Links, `@mentions`, running progress, HTTPS      |
| **Success / Online**  | `--town-success`     | `#437128`                 | `#3A6622`             | `rgba(67,113,40,0.10)` | `#5ED9AC`         | `rgba(94,217,172,0.14)`  | Online hosts, TLS pinned, active work, done      |
| **Warning / Pending** | `--town-warning`     | `#C77B00`                 | `#8F5400`             | `rgba(199,123,0,0.11)` | `#F5BD66`         | `rgba(245,189,102,0.14)` | Pending approvals, blocked terminals, plain HTTP |
| **Danger**            | `--town-destructive` | `#C6370C`                 | `#B8320A`             | `rgba(198,55,12,0.08)` | `#FF8585`         | `rgba(255,133,133,0.14)` | Destructive actions, errors, urgent Needs You    |
| **Voice End Call**    | `--app-voice-end`    | `#D42734` (Web `#E52E3B`) | `#FFFFFF` on fill     | —                      | `#D42734`         | `#FFFFFF` on fill        | Live Voice call hang-up circle                   |

### 2.4 Brand Identity Mark (Icon-Only Palette)

Synchronized from `apps/assets/logo/source/linger.svg` (never used for generic buttons, tabs, or badges):

- **Tile Gradient Start**: Deep Cobalt `#163E7A` (top-left, 0%)
- **Tile Gradient End**: Midnight Navy `#0B1F42` (bottom-right, 100%; solid fallback `#102A54`)
- **Curved L-Mark**: Glacier White `#F5F8FF`
- **Precision Orb**: Electric Cyan `#38BDF8`

### 2.5 Town Nature Palette (Entities, Avatars & File Types)

Used deterministically for rounded-square agent/room avatars, document glyphs, wiki entity categories, and subtle directory icon tiles.

| Swatch        | Web 500 Token | Web 700 Light Ink | Web 700 Dark Ink | Mobile Avatar Tile (AA w/ `#FFFFFF`) |
| ------------- | ------------- | ----------------- | ---------------- | ------------------------------------ |
| **Sun**       | `#D95B31`     | `#912B00`         | `#F29472`        | `#C85028`                            |
| **Lichen**    | `#839127`     | `#515A16`         | `#BEC95F`        | `#6C781E`                            |
| **Rain**      | `#4E9BA2`     | `#2C5B60`         | `#7FC9D0`        | `#3A7E85`                            |
| **Butter**    | `#A08E00`     | `#5F5302`         | `#E0CE4C`        | `#857200`                            |
| **Lake**      | `#509578`     | `#305D4A`         | `#7FC9A9`        | `#3D7D63`                            |
| **Bubblegum** | `#DF5583`     | `#95154B`         | `#F48EB0`        | `#C4406D`                            |
| **Grass**     | `#5E9662`     | `#39603C`         | `#8EC992`        | `#497A4D`                            |
| **Lavender**  | `#A17CB9`     | `#65417B`         | `#CCB0DF`        | `#7F5D99`                            |
| **Acorn**     | `#B88022`     | `#6E4B0F`         | `#E3B361`        | `#966718`                            |
| **Bluebell**  | `#698CC7`     | `#2E518D`         | `#9BB9EA`        | `#4D6FA8`                            |
| **Fawn**      | `#B07F77`     | `#6B4944`         | `#D9ACA4`        | `#8C5F57`                            |

### 2.6 Chat & Terminal Plate Surfaces

- **Own Message Bubble** (unified across Web, Android, and iOS):
  - Light: warm stone `#EFEEE8` fill with `#1A1A16` primary ink (`--chat-own-bubble-bg: #efeee8`, `--chat-own-bubble-text: var(--app-ink)`, `15.0:1` contrast) and subtle `8%` dark ink chips for inline code and `@everyone`.
  - Dark: matte graphite `#272A32` fill with `#F5F5F7` ink (`13.1:1` contrast) and `12%` white chips for inline code. Messages directed to an Agent blend 32% of its swatch over `#252830` so every swatch clears WCAG AA with light ink.
- **Agent / Peer Message Bubble**:
  - Light: `#F2F2EC` fill (`hsl(60 16% 95% / 0.7)` over `#FFFFFF`), `#1A1A16` text.
  - Dark: `#191B20` for peer bubbles and `#1F2229` for Web Agent bubbles, with `#F5F5F7` text.
- **Dark Card Primary CTA (`--chat-card-primary-bg`)**:
  - Uses high-contrast `var(--app-action)` (`#F5F5F7` fill + `#07080A` ink in Dark, `18.4:1`; `#F0F0F0` + `#0D0D0D` in OLED Black, `17.0:1`) so approval CTAs never invert against dark card surfaces.
- **Monospace terminal and diff surfaces**
  - Light plate (code/terminal frame inside white cards): `#1B1B18` body, `#23231F` header, `#2E2E2A` border, `#ECEBE5` ink, `#A3A29A` muted ink.
  - Dark uses `#0D0E11` for the body, `#191B20` for the header, `#23252C` for borders, `#F5F5F7` for text and `#A6AAB4` for muted text.
  - Dark diffs use `#5ED9AC` for additions, `#FF8585` for deletions and `#86BAFF` for hunk headers.
  - Web `xterm.js` Light canvas alternative: `#FCFCFA` bg / `#1A1916` fg (`xterm-theme.ts`).

---

## 3. Typography Rules

### 3.1 Font Stacks

- **Web / Desktop Sans**: `Geist Variable`, OS Han fallback (`PingFang SC`, `Noto Sans SC Variable` when `data-han-font="sc"`), `ui-sans-serif`, `system-ui`, `-apple-system`, `sans-serif`.
- **Web Editorial Display Slab** (auth hero & special editorial headings only): `Roboto Slab Variable`, `Georgia`, OS Han sans fallback (never Songti next to sans UI).
- **Monospace**: `JetBrains Mono`, `SF Mono`, `Menlo`, `ui-monospace`, `Consolas`, `monospace`.
- **Mobile Native (Android Compose & iOS SwiftUI)**: Geist Variable / OS native sans (`Roboto` + `Noto Sans CJK` on Android, `SF Pro` + `PingFang SC` on iOS) and `FontFamily.Monospace` exclusively for code, terminal output, commands, diffs, work-item numbers (`#12`), and URLs/paths. **Never** use monospace for prose timestamps (`Jan 15`) where fixed-width spaces look awkwardly stretched.

### 3.2 Weight Restraint

Town avoids heavy, shouting bold weights (`700–800`). Hierarchy comes from size, spacing, contrast, and calibrated medium/semibold weights:

| Role                  | Web Weight | Mobile Weight        | Size (Mobile DIP) | Line Height | Tracking |
| --------------------- | ---------- | -------------------- | ----------------- | ----------- | -------- |
| **Root Tab Header**   | `580`      | `600`                | `22` (`19` short) | `1.25`      | `-0.45`  |
| **Sub-Screen Title**  | `580`      | `600`                | `16.5`            | `1.3`       | `-0.25`  |
| **Card / Hero Title** | `580`      | `600`                | `15.5–16`         | `1.32`      | `-0.22`  |
| **Row Title**         | `470–580`  | `500–600`            | `14.5–15`         | `1.34`      | `-0.15`  |
| **Chat / Body Prose** | `400`      | `400`                | `14.5–15`         | `1.48`      | `0`      |
| **Button Label**      | `470`      | `500–600`            | `12.5–14`         | `1.2`       | `-0.05`  |
| **Secondary / Meta**  | `400`      | `400`                | `12.5–13`         | `1.38`      | `0`      |
| **Section Eyebrow**   | `470`      | `500`                | `12`              | `1.3`       | `0.1`    |
| **Town Badge / Chip** | `400`      | `500`                | `11.5`            | `1.3`       | `0`      |
| **Nav Tab Label**     | `470`      | `500` (`600` active) | `10`              | `1.2`       | `0`      |

- Never synthesize fake bold (`font-synthesis-weight: none` on Web).
- Keep Latin body tracking clean (`-0.006em` on `body` / `--text-sm` / `--text-base`, `0` on `--text-xs` and `.message-composer-editor`) rather than positive `+0.02em` tracking; enforce `letter-spacing: 0` and `line-height: 1.62` when `:root[data-han-font="sc"]` is active so Simplified Chinese prose stays dense and legible.
- Unify negative title tracking across dialog (`-0.015em`), section (`-0.015em` / `-0.02em`), and page/hero titles (`-0.02em` / `-0.025em`).
- Prefer sentence case on section labels, controls, and descriptions — avoid ALL-CAPS shouting labels.

---

## 4. Radii, Borders & Elevation

Town favors **crisp architectural corners** over oversized puffy balloons:

| Element                                | Web Token / Value            | Mobile Radius (DIP)            | Border / Shadow (Light)                                                    | Border / Shadow (Dark)                                    |
| -------------------------------------- | ---------------------------- | ------------------------------ | -------------------------------------------------------------------------- | --------------------------------------------------------- |
| **`.town-badge` / Micro Tag**          | `4px` (`--radius-sm`)        | `6`                            | None (flat `#F0F0EA` fill)                                                 | None (flat `#1F2229` fill)                                |
| **Segmented Active Thumb**             | `6px` (`--radius-md`)        | `6`                            | `0 1px 2px rgba(26,26,22,0.07)`                                            | `0.75px #363942`, inset top sheen                         |
| **Inputs, Buttons, Quick Keys**        | `6–8px` (`--radius-lg`)      | `8–9`                          | `1px #DCDCD3` (secondary/input); `0 1px 2px rgba(26,26,22,0.10)` (primary) | `1px #282C35` (secondary/input)                           |
| **Segmented Control Track**            | `8px` (`--radius-lg`)        | `8–9`                          | Flat `#EFEFEA`                                                             | `#121316` + `1px #23252C`                                 |
| **Search Field**                       | `8px`                        | `10`                           | `1px #E2E2DA` on `#FFFFFF`                                                 | `1px #23252C` on `#121316`                                |
| **Cards, Grouped Lists, Chat Bubbles** | `12px` (`--radius-xl`)       | `12`                           | `1px #E6E6DF` + whisper `0 1px 3px rgba(26,26,22,0.04)`                    | `1px #23252C` + subtle `rgba(255,255,255,0.04)` top inset |
| **Composer Island / Panels / Sheets**  | `16px` (`--radius-2xl`)      | `14–16`                        | `1px #DEDED6` + soft `0 2px 10px rgba(26,26,22,0.055)`                     | `1px #23252C` + subtle top inset                          |
| **Avatars & Icon Tiles**               | `20%` (`.agent-avatar-tile`) | `size * 0.22` (rounded square) | Subtle inset edge highlight                                                | Subtle inset edge highlight                               |
| **Unread Pips & Voice Call Circles**   | `999px`                      | `size / 2`                     | Cutout halo matching parent surface                                        | Cutout halo matching parent surface                       |

**Rule**: Never cast colored neon/blue drop shadows under buttons or heavy grey drop shadows under flat lists. Elevation is communicated first by background contrast (`#FFFFFF` on `#F7F7F3`), second by `1px` warm hairlines (`#E6E6DF`), and only whisper-light bottom drop shadows.

---

## 5. Component Specifications

### 5.1 Buttons & Compact Touch Targets

Every interactive control on Mobile maintains a **`>= 44×44` DIP** accessible hit target (`theme.TouchTarget`), **without inflating visual chrome to 44 DIP tall**:

- **Full-Width / Form Buttons** (`PrimaryTouchButton`, `SecondaryTouchButton`, `DangerTouchButton`): `MinHeight(44)`, `Radius(9)`, horizontal padding `16`.
  - **Primary**: Solid primary ink (`#1A1A16` / `#F5F5F7`), inverse text, whisper shadow in Light.
  - **Secondary**: Clean surface (`#FFFFFF` / `#242420`), `1px` border (`#DCDCD3` / `#34342F`), primary ink text.
  - **Danger**: Restrained transparent/whisper-tinted fill (`rgba(198,55,12,0.06)` / `rgba(240,101,66,0.12)`), `1px` vermilion border (`32%–38%` alpha), accessible vermilion text.
- **Compact Toolbar Buttons** (`CompactPrimaryButton`, `CompactSecondaryButton`, `CompactIconButton`): Transparent `MinHeight(44)` outer hit-zone wrapping a crisp **`Height(32)` `Radius(8)`** visible button (`34×34` `Radius(9)` for icon buttons). Prevents bulky oversized buttons (`+ New`, `+ Launch`, `PIN Pair`, `Inspect`) from overwhelming section headers.

### 5.2 Town Badges (`.town-badge`)

- **`StatusDotPill`**: Neutral muted fill (`#F0F0EA` light / `#1F2229` dark), `Radius(6)`, compact padding (`3, 8`), **secondary neutral text (`#414038` / `#C7CAD1`)**, and a single crisp **`6px` semantic dot**. Eliminates pastel rainbow pill-soup.
- **`StatusPill`** (dotless tag): `Radius(6)`, neutral muted fill for metadata (`Markdown`, `Tool: shell.exec`, accounts); subtle restrained tint only when categorical distinction is necessary.

### 5.3 Segmented Controls & Underline Tabs

- **`SegmentedControl`** — Use a muted track with 3px padding and a rounded thumb. Use the card surface on Web. On Android the active thumb uses `#FFFFFF` in Light and `#282C35` in Dark. Keep the label in primary ink.
- **`AppearanceQuickCard`**: Theme and Language inline segmented tracks share an **identical fixed width** with equal-width segments so stacked settings rows align vertically down their left and right edges.
- **`FilterPillBar` / `CompactFilterPillBar`** (underline tabs): Mirrors `apps/web/src/components/ui/underline-tabs.tsx`. `1px` bottom hairline divider, muted inactive labels, primary ink active label (`FontWeight(600)`), crisp `2px` coral underline in Dark and ink underline in Light.

### 5.4 Navigation Shell (Mobile)

- **Phone Bottom Tab Bar**: Flush architectural rail (`#FFFFFF` light / `#0D0E11` dark) spanning edge-to-edge above the safe-area bottom inset with a single `1px` top hairline (`#E6E6DF` / `#23252C`). No detached shadowed sausage pill.
  - **Active State**: Soft muted icon backing (`44×28`, `Radius(9)`, `#F0F0EA` / `#1F2229`), duotone active icon + `FontWeight(600)` label in primary ink.
  - **Badges**: `14px` miniature pills pinned cleanly to the **upper-right outside the icon glyph** (`x = center + 7`, `y = top - 1`) with a `1.5px` halo cutout matching the exact surface underneath so badges never strike through icon strokes.
  - **Urgency Split**: Passive unread counts (`Rooms`, `Work`) and passive active-run dots use calm primary ink (`Brand`); blocking `Needs You` approvals/blocked terminals (`Live`) use warm vermilion (`Danger`).
- **Foldable / Tablet Left Nav Rail**: `--town-sidebar` (`#F3F3EE` / `#0D0E11`), `1px` right hairline, LingerX cobalt/cyan `IconBrandMark` tile at top, matching soft warm active item tiles (`Radius(9)`).

### 5.5 Avatars & Group Room Mosaics

- **Single Entity (`AvatarBadge`)**: **Rounded square (`Radius = size * 0.22`)** matching `.agent-avatar-tile { border-radius: 20% }`, deterministic Town Nature swatch, crisp white optical initials.
- **Group Room Mosaic**: Soft warm backing square (`42×42`, `Radius(10)`) containing crisp non-overlapping rounded-square mini-tiles (`Radius(5)`):
  - 2 members: Diagonal pair (`20×20` top-left + `20×20` bottom-right) with clean inset spacing so both initials remain 100% unobstructed.
  - 3–4+ members: True `2×2` grid (`18×18` mini-tiles, `2px` gap; 4th slot displays `+N` when > 4 members).
- **Presence / Working Dot**: `8.5px` dot at bottom-right with `2px` parent-colored cutout halo — moss green (`Success`) when working, ochre amber (`Warning`) when waiting on approval.

### 5.6 Chat Timeline, Decision Cards & Composer

- **Own Message**: Right-aligned bubble (warm stone `#EFEEE8` + `#1A1A16` ink in Light; matte graphite `#272A32` + `#F5F5F7` ink in Dark), uniform `Radius(12)`, padding `8, 12`.
- **Agent / Peer Message**: Left-aligned `26×26` rounded-square avatar + `FontWeight(600)` author name + proportional timestamp; message body framed inside a soft neutral bubble (`#F2F2EC` light / `#191B20` dark, `Radius(12)`, padding `9, 13`), indented cleanly beneath the text column.
- **Decision cards** — Use a 12px radius, a fine border and a soft shadow. Mark pending decisions with an amber dot, place code on the terminal surface, and use primary ink for `Approve` and the danger color for `Deny`.
- **Composer** — A 16px radius, neutral hairline and subtle top edge frame the multiline input. Keep the voice control neutral. When a draft can be sent, use ink in Light and coral with dark ink in Dark.

### 5.7 Live Voice Sheet (Town Atelier Voice)

- **Acoustic Medallion**: Three whisper-fine warm concentric rings (`1px` hairline strokes) framing a sculpted primary-ink central orb (`56px` base diameter) that houses live vertical hairline waveform bars — echoing the Web composer's circular dark voice mark — with a subtle semantic outer ring (`Success` when agent speaks, `Danger` when muted, `Warning` when policy-blocked).
- **Waveform Strip**: 19–21 fine `2px` vertical acoustic lines mirroring `apps/web/src/features/rooms/chat/voice-mode/voice-mode.module.css` (warm ink for user speech, botanical `Lake` `#3D7D63`/`#7FC9A9` for agent speech).
- **Call Control Dock** (mirrors Web Voice Island `--app-voice-island` / `--app-voice-end`):
  - `Mute` and `Speaker`: Calm soft neutral circular buttons (`56×56`, warm `#F0F0EA` / `#1F2229`, `1px` border). Active state uses restrained primary ink ring/fill — never loud blue.
  - `End Call`: Solid crimson `#D42734` circle with crisp `#FFFFFF` hang-up icon — unmistakable telephony hierarchy.

### 5.8 Terminals & Quick Keys

- **Computer Selector**: `Height(32)` `Radius(8)` warm ink trigger with high-contrast online indicator dot (`#7BC45A` light mode on `#1A1A16`, `#167354` dark mode on `#F5F5F7`).
- **Blocked Status**: Always uses `ToneWarning` (ochre amber dot), never `ToneBrand` or blue.
- **Quick Approval Keys** (`Enter`, `Esc`, `↑`, `↓`, `y`, `n`, `Ctrl+C`): Tactile keycap styling (`Height(34)` `Radius(7)` with `1px` border inside `44×44` hit target); safe `Enter` elevated in primary ink, high-risk `Enter` styled neutrally and gated by confirmation sheet.

---

## 6. Layout, Spacing & Motion

- **Base Grid**: `4` DIP spacing unit (`t.Spacing = 4` comfortable, `2` compact).
- **Horizontal Page Margin**: `14–16` DIP on phones (`320–430` DIP); centered `ReadableMaxWidth` wrapper on foldables and tablets (`>= 600` DIP).
- **Card Padding**: `14–16` DIP (`12` DIP compact); section vertical gap `10–12` DIP.
- **Row Inset Dividers**: Start after the leading icon/avatar column (`66` DIP in Rooms, `60` DIP in Settings directory, `62` DIP in Documents).
- **Motion Curves** (Web CSS): Standard state changes `150ms cubic-bezier(0.4, 0, 0.2, 1)`; entrances `ease-out`; layout grid transitions `200ms`; chat bubble pop damped spring (`0.45s`, ~8% overshoot); button press `scale(0.97–0.985)`. Respect `prefers-reduced-motion` / `c.Preferences().ReduceMotion` everywhere.

---

## 7. Anti-Patterns (Never Do)

1. **No Royal Blue / AI Purple Chrome**: Never paint primary buttons, active tabs, underlines, unread pips, or navigation dock pills in `#1D4ED8`, neon cyan, or purple gradients.
2. **Use the neutral scale** — Keep structural surfaces on the paper or graphite ramp. Avoid pitch black, unrelated gray scales and colored shadows.
3. **No Pastel Rainbow Pill-Soup**: Never surround every status label with saturated colored capsules (`#EBF1FD`, `#FEECEC`, `#EAF7EE`). Use `.town-badge` (neutral fill + 6px dot).
4. **No Oversized Floating Dock Sausages**: Never wrap bottom tabs in heavily shadowed `Radius(29)` capsules with giant solid oval active blobs or overlapping icon badges.
5. **No Raw `44pt` Filled Compact Buttons**: Keep `44×44` DIP touch targets on the invisible outer container while rendering crisp `32–34` DIP visual toolbar buttons inside.
6. **No Generic Overlapping Circle Avatars**: Use `20%–22%` rounded squares and clean non-overlapping `2×2` / diagonal mini-tile mosaics for group rooms.
7. **No Colored Outer Glow Shadows**: Shadows remain faint, warm-neutral, and ground-hugging (`alpha <= 0.10` in Light).
8. **No Monospace Dates or Shouting `700` Bold Everywhere**: Reserve monospace strictly for code, terminal output, IDs, and paths; cap ordinary UI headings at `FontWeight(600)`.
9. **No Misaligned Stacked Segmented Controls**: Sibling inline controls (`Theme`, `Language`) must share identical widths and right/left edges.
10. **No Hardcoded Color Literals Outside Theme**: In `mobile/android/`, every color belongs in `TownTheme.kt`; in `mobile/ios/Packages/`, structural surfaces and actions bridge to `TownTheme.swift` (`TownColors` / `TownNaturePalette` — including `RoomChatView` own bubbles and `HubComponents` structural `hub*` roles, leaving only test-pinned dark system status accents), with zero `.teal` leaks or overlapping circle stacks in `BotsView.swift`.

---

## 8. Hybrid v2 ("Town Paper x Tactile Mobile") — Native Mobile Architecture

Locked direction for the shared Go core (`mobile/corebridge`) + native Android Jetpack Compose (`mobile/android/`) and native iOS SwiftUI (`mobile/ios/Packages/{LingerDesignSystem,LingerFeatures}`) clients, sharing 1:1 `TownColors` Matte Graphite dark tokens (`#07080A` / `#0D0E11` / `#121316` / `#191B20` / `#1F2229`), warm-stone `#EFEEE8` light own bubbles, and non-overlapping `2×2` rounded-square group mosaics (including iOS `BotsView`). Combines Desktop Town's flush warm-paper editorial restraint (**Town Paper**) with three high-leverage native mobile ergonomics (**Tactile Mobile**): swipe-to-act room rows with an ambient approval whisper bar, camera-first QR pairing with a rising sheet, and large editorial live voice captions over a floating call dock.

### 8.1 Flush Canvas & Zero Card-Soup Rules

Split the Light root canvas into two explicit roles rather than boxing every list inside bordered white cards:

- **`canvasFlush` (`#FDFDFC` Light / `#FFFFFF` Chat surface; `#07080A` Dark)**: Primary full-bleed surface for **Rooms**, **Room Chat**, and **Live Voice**. Rows separate via `0.5dp` inset hairlines (`#ECECE6` Light / `#202228` Dark) aligned with the leading text edge (`66dp` inset in Rooms). Zero outer card borders around message streams or the Rooms list.
- **`canvas` (`#F7F7F3` Light / `#07080A` Dark)**: Reserved strictly for grouped **Settings**, modal sheets, and secondary inspection screens where white `#FFFFFF` (`#121316` Dark) containers communicate grouping.

**Hybrid v2 Anti-Slop Ban List** (eliminates structural mismatches discovered against Desktop Town):

1. No outer `GroupedCard` box wrapping the Rooms list or 4 stacked SaaS onboarding cards on Connect.
2. No permanent `40dp` search field glued above the Rooms list; reveal search inline from the compact header icon.
3. No duplicated Catch-Up label on both left and right ends of the summary strip.
4. No single-letter colored square avatars for agents; always render the curated music character VectorDrawable (falling back to deterministic `hash * 31` assignment).
5. No repeated `44dp` metadata header row or always-visible bold `...` overflow button on every chat message; group consecutive same-author messages, use centered conversation time dividers, and trigger actions via long-press or swipe.
6. No `0.75dp` stroke border on peer chat bubbles and no asymmetric `4dp` bottom-right tail on own bubbles; both use uniform `12dp` radius (peer bubbles are borderless warm stone).
7. No always-expanded double `#1B1B18` JSON + diff slabs stacking inline inside chat approval cards; collapse command/diff details into an expandable row so `Skip` / `Approve` stay visible above the fold.
8. No horizontal strip of 4-6 labeled composer tool chips (`Photo`, `File`, `@Mention`, `/Skill`, `Voice`, `Polish`) and no rectangular text `Send` button; replicate Desktop's icon-only circular controls.

### 8.2 Bundled Visual Assets & Deterministic Agent Avatars

Generated repeatably by `node mobile/scripts/sync-android-assets.mjs` into `mobile/android/app/src/main/res/`:

- **81 Music Agent Avatars** (`apps/web/public/agent-avatars/*.svg` -> `res/drawable/avatar_<figure>.xml`):
  - Three families of 27 characters (`note_01..27`, `beat_01..27`, `band_01..27`), interleaved in canonical gallery order (`index % 3` in `["note", "beat", "band"]`, number `floor(index / 3) + 1`, matching `apps/web/src/features/rooms/members/agent-avatar.ts` and `mobile/corebridge/avatars.go` verbatim — order is hash-significant).
  - Converted directly from Web's `238x238` SVGs into native Android `48dp` VectorDrawables (`viewportWidth="238"`, `viewportHeight="238"`, preserving the rounded `rx="46"` `<clip-path>` and optional `<group>` translate/scale transforms, with every `android:pathData` verified under AAPT2's `32,767`-byte string limit; `938,840 B` raw XML). Retired 24 animal `.webp` files in `res/drawable-nodpi/` are deleted.
  - Released under this repository's license (`NOTICE` item 2, designed by SimplexAI).
  - Clip every tile inside `RoundedCornerShape(percent = 20)` (`border-radius: 20%`), paint the parsed `#RRGGBB` tile background, and draw the VectorDrawable edge-to-edge (`ContentScale.Fit`, `Alignment.Center`). Idle avatars remain still; subtle motion presets play only when active, held, or cheering and obey system reduce-motion.
  - **Key Resolution, Starter Exclusion & Legacy Compatibility**: Key formats are `figure:<name>:<RRGGBB>` and `image:<RRGGBB>`. Because `Actor` and `ActorRef` omit `avatar_key`, `mobile/corebridge` joins `actor.id` against loaded `TenantAgent` records (`avatar_key`, `avatar_image_url`) and falls back to unsigned 32-bit rolling hash `hash = (hash * 31 + leadingUtf16Unit) >>> 0` modulo `81` seeded with `actorId` (or trimmed display name, else `"agent"`), stepping past `STARTER_FIGURES` (`beat_27`, `note_14`) so derived avatars never duplicate workspace starter agents. Write validation (`IsValidAgentAvatarKey`) accepts only the 81 canonical music figures and `image:<RRGGBB>`, while read resolution (`ResolveAgentAvatar` / `TownAvatars.resolveEntry`) transparently upgrades legacy 24 animal keys (`figure:<animal>:<RRGGBB>` or `avatar_<animal>`) via the CIELAB-matched mapping in `apps/teamhub/migrations/00970_migrate_agent_avatars_to_music.sql` onto each music character's drawn background so `#060606` character artwork stays legible. Human actors share the same `20%` rounded-square tile with uploaded photo or 1-2 uppercase initials over 5 muted status tints using the same `hash * 31` rule.
- **Brand & Adaptive Launcher Assets**:
  - `drawable-nodpi/linger_brand_mark.png` from `apps/assets/logo/linux/256x256/linger.png` (in-app tile replacing hand-drawn `IconBrandMark`).
  - `mipmap-anydpi-v26/ic_launcher.xml` & `ic_launcher_round.xml` combining `@color/ic_launcher_background` (`#102A54`) + `drawable-nodpi/ic_launcher_foreground.png` (`mobile/resources/icon-foreground.png`, inset to the `66dp` safe circle), with full-bleed `mipmap-xxxhdpi/ic_launcher.png` (`mobile/resources/icon.png`) fallback.
  - Deep Cobalt (`#163E7A -> #0B1F42`) + Glacier White (`#F5F8FF`) + Electric Cyan (`#38BDF8`) stays strictly confined to launcher/brand marks (ignore legacy upstream amber tokens in Web CSS).

### 8.3 Iconography (`@hugeicons/core-free-icons`, Not `lucide-react`)

Desktop Web uses **`@hugeicons/core-free-icons`** across 303 source files; `lucide-react` is restricted to 2 legacy runtime activity views by `apps/web/src/test/architecture-boundaries.test.ts`.

- **Optical Stroke Rule** (`apps/web/src/components/ui/icon.tsx`): `strokeWidth = size >= 20 ? 1.5 : 2` on a `24x24` viewport with round caps and round joins.
- **Android Packaging**: `mobile/scripts/sync-android-assets.mjs` exports curated icons directly from `apps/web/node_modules/@hugeicons/core-free-icons` into `res/drawable/ic_town_*.xml` (`24dp` viewport, `android:strokeColor="#FF000000"`, converting SVG `<circle>`/`<rect>`/`<line>` primitives to `pathData`). Compose renders them via `Icon(painterResource(R.drawable.ic_town_*), tint = ...)` so theme tinting works cleanly without hand-drawn coordinate paths.

### 8.4 Typography & Android CJK Font Strategy

- **Primary Stack**: **Geist Variable** (Latin + Latin-Ext `.ttf` subset, `SIL OFL 1.1`, already listed in `NOTICE` item 5; ~60-85 KiB compressed APK delta) paired with Android's built-in **OS `Noto Sans CJK`** fallback (`minSdk = 26` natively supports OpenType `FontVariation.Settings`).
- **Calibrated Variable Weights**: Map Compose weights to Web's axis: `Normal = 400`, `Medium = 470`, `SemiBold = 580`, `Bold = 640`. Never synthesize fake bold. On mixed Latin + CJK runs, verify API 26-35 fallback selects true CJK `Regular`/`Medium` strokes and set `PlatformTextStyle(includeFontPadding = false)` on chat bubbles, chips, and badges.
- **Locale & Offline Rules**: **Never** bundle `Noto Sans SC` (~4.9 MiB woff2 / ~10-18 MiB TTF) on Android — system `/system/fonts/` already ships locale-aware `NotoSansCJK` (`zh-Hans`, `zh-Hant`, `ja`, `ko`). **Never** rely on Google Play Services Downloadable Fonts (fails offline and on non-GMS devices).
- **Display & Tabular Numerals**: Apply `fontFeatureSettings = "tnum"` on timestamps, unread counters, and telemetry metrics. Reserve `FontFamily.Monospace` strictly for code, diffs, terminal output, commands, and IDs. Optional Roboto Slab Variable (Latin subset, Apache 2.0) is restricted to rare editorial display headings.
- **Font Conversion Command** (when refreshing `res/font/geist_variable.ttf` from upstream `woff2`):
  ```bash
  # Requires Python fonttools[woff] (or homebrew woff2)
  python3 -c "from fontTools.ttLib import TTFont; f = TTFont('apps/web/node_modules/@fontsource-variable/geist/files/geist-latin-wght-normal.woff2'); f.flavor = None; f.save('mobile/android/app/src/main/res/font/geist_variable.ttf')"
  # Or merge latin + latin-ext from vercel/geist-font Geist[wght].ttf with pyftsubset:
  # pyftsubset Geist[wght].ttf --unicodes="U+0000-00FF,U+0100-024F,U+2000-206F,U+2190-21FF" --layout-features="kern,liga,tnum" --output-file=mobile/android/app/src/main/res/font/geist_variable.ttf
  ```
  Until `res/font/geist_variable.ttf` is generated in an environment with `fontTools` or `woff2_decompress`, `TownTheme` cleanly defaults `sansFamily` to `FontFamily.SansSerif` (`Roboto` + `Noto Sans CJK`).

### 8.5 Locked Screen Structural Contracts (Hybrid v2)

| Screen               | Surface                  | Core Structural Contract                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------- | ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Rooms**            | `canvasFlush`            | Airy top header (`22-24sp` SemiBold + quiet online dot + inline search & compose icon buttons). 5 underline filter links (`All`, `Unread`, `Working`, `Direct`, `Groups`, `1.5-2dp` active underline in ink for Light and coral for Dark). Quiet 1-line Catch-Up whisper row. Full-bleed flush rows with `0.5dp` text-edge inset hairlines, real music VectorDrawable portraits (`20%` rounded square; non-overlapping `2x2` / diagonal mini-tile clusters for group rooms). Native **`SwipeToDismissBox`** left-swipe reveal (`Pin`, `Mark read`). Subtle **floating ambient approval whisper strip** docked above the bottom bar whenever a decision awaits action (`Agent waiting · command >`). Classic flush **5-tab hairline bottom bar** (`Rooms`, `Live`, `Work`, `Library`, `More`) with quiet `3.6dp` active indicator dot (zero badge circles occluding icon strokes).                                                                                                                                                                                                                                                                        |
| **Room Chat**        | `#FFFFFF` / `#07080A`    | Flush header (`Back` + compact room avatar + title + member count + voice & overflow icons). Centered quiet conversation time dividers. 2-column message grid (`32-36dp` avatar track), consecutive same-author grouping, regular/medium (`400-470`) author labels, long-press/swipe message actions (no persistent `...`). **Borderless** neutral peer bubbles (`#F2F2EC` / `#191B20`), neutral own bubbles (warm stone `#EFEEE8` + `#1A1A16` ink in Light / `#272A32` + `#F5F5F7` ink in Dark) with `@mention` tint, uniform `12dp` radius, `8dp x 12dp` padding. Inline **approval row**: `CardPrompt` + single hairline `CardBox` with amber `6dp` status dot, 1-line summary, **collapsible command/diff preview** (`AnimatedVisibility`), and calm paired `Skip` / `Approve` actions above the fold. **Desktop-minimal floating composer** (`16dp` radius, `1dp` border): borderless multiline input, left `32dp` circular `+` button (opens photo/file/mention/skill sheet; typing `@`/`/` triggers inline pickers) + optional globe button, a neutral waveform button that switches to a `34dp` send button when a draft or attachment is ready. |
| **Connect**          | Dark viewfinder + Sheet  | Upper half: calm dark **camera-first QR viewfinder** (`QRScannerPlugin.kt` CameraX + ZXing, no GMS dependency) with rounded corner brackets, single whisper prompt, and `linger_brand_mark.png` pill. Lower half: rising borderless **`ModalBottomSheet`** (`#FFFFFF` / `#121316`) showing single clean nearby host row (`Studio Mac`, `LAN · TLS 1.3`, one-tap `Pair`), quiet flush rows for `6-digit Pairing Code`, `Tailscale / Manual URL`, and `Direct Login`, plus compact aligned `Theme` and `Language` switches.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **Live Voice**       | `canvasFlush`            | Centered large agent music VectorDrawable portrait (`20%` rounded square) framed by 3 whisper-thin warm concentric acoustic rings (`1dp` hairlines) and fine botanical Lake-green hairline waveform (`#3D7D63` / `#7FC9A9`). Frameless **large editorial live captions** (dimmed prior user line + crisp 2-line active agent caption; zero card box). Compact **Android 15 floating call dock** at bottom (`Mute`, `Speaker`, `Captions` tactile round controls + wide `#D42734` horizontal-handset `End` pill).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| **Live & Terminals** | `canvasFlush` / Terminal | Same flush Town Paper list grammar for pending approvals and running tasks (amber `6dp` dot for blocked/waiting). The terminal uses `#1B1B18` in Light and `#0D0E11` in Dark with light text and tactile keycaps (`Enter`, `Esc`, arrows, `y`, `n`, `Ctrl+C`) inside `44x44dp` outer hit targets.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |

### 8.6 Jetpack Compose `TownTheme` Token Mapping

Expose immutable semantic providers via `CompositionLocalProvider` (`LocalTownColors`, `LocalTownTypography`, `LocalTownShapes`, `LocalTownSpacing`) accessed through `TownTheme.{colors,typography,shapes,spacing}`:

- **Disable Material You Dynamic Color**: Never call `dynamicLightColorScheme()` or `dynamicDarkColorScheme()` — wallpaper tinting introduces purple/pink/teal UI chrome that breaks Town's achromatic ink-on-paper philosophy.
- **Wrap `MaterialTheme` Only as an Override Shield**: Map `primary` -> `ink` (`#1A1A16` / `#F5F5F7`), `onPrimary` -> `onPrimary` (`#FFFFFF` / `#07080A`), `secondary` / `surfaceVariant` -> `surfaceMuted` (`#F0F0EA` / `#1F2229`), `background` -> `canvas`, `surface` -> `surface`, `outline` -> `border`, `outlineVariant` -> `divider`, `error` -> `danger`, and **`surfaceTint = Color.Transparent`** (kills M3 tonal elevation wash on `Surface`, `ModalBottomSheet`, and `Dialog`).
- **Override M3 Shapes**: `extraSmall = 4.dp` (`badge`), `small = 6.dp` (`thumb`), `medium = 8.dp` (`control`), `large = 12.dp` (`card` / chat bubble), `extraLarge = 16.dp` (`composer` / sheet / dialog). Never inherit M3's `28.dp` dialogs or full-pill defaults.
- **Quiet Ripples**: Provide `LocalRippleConfiguration` tinted with `colors.ink` at low alpha (`pressed = 0.06f`, `focused/dragged = 0.08f`, `hovered = 0.04f`).
- **Web HSL vs Mobile AA Hex Split**: Keep `dot` roles aligned to raw `visual-theme.css` hues (`dangerDot = #C6370C / #FF8585`, `infoDot = #0975CE / #86BAFF`, `successDot = #437128 / #34D399`, `warningDot = #C77B00 / #F5BD66`) and pair them with AA-calibrated foreground text roles (`danger = #B8320A / #FF8585`, `info = #0969B8 / #86BAFF`, `success = #3A6622 / #5ED9AC`, `warning = #8F5400 / #F5BD66`, `inkMuted = #66655B / #A6AAB4`). Include all 11 botanical swatches in `TownNaturePalette` (restoring `Butter = #857200`).
- **Edge-to-Edge Window Theme**: Pair `ComponentActivity.enableEdgeToEdge()` with `Theme.LingerX` (`res/values/themes.xml` + `res/values-night/themes.xml`, inheriting `android:Theme.Material[.Light].NoActionBar`, transparent status/navigation bars, and `@color/town_canvas_flush` window background to prevent cold-start flashes).
