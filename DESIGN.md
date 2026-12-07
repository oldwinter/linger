# LingerX Visual Design System ("Town")

> **Scope**: Authoritative cross-client visual style guide derived from the LingerX Web and Desktop clients (`apps/web/src/app/visual-theme.css`, `apps/web/src/app/globals.css`, `apps/web/src/app/live-studio.css`, `apps/web/src/features/herdr-core/xterm-theme.ts`, `apps/desktop/src/shell/`, and `apps/assets/logo/`) and mapped directly to the native Go Mobile App (`mobile/`).

---

## 1. Visual Theme & Atmosphere

LingerX uses the **Town** design system: a calm, editorial, paper-and-obsidian workspace where humans and personal agents collaborate inside Rooms.

- **Mood**: Quiet architectural stationery in Light mode; warm matte obsidian in Dark mode. Confident, low-glare, and distraction-free — more like a well-lit design studio notebook than an alert-heavy developer dashboard.
- **Density**: **Daily App Balanced (5/10)** — generous reading margins around messages and documents, compact crisp chrome for headers, segmented tracks, and metadata tags.
- **Chromatic Philosophy — No Brand-Colored UI Chrome**: Town deliberately avoids painting buttons, tab underlines, dock capsules, or neutral pills with a loud brand accent. Primary actions, active selections, and focus cues speak in **ink against paper** (`#1A1A16` on warm ivory in Light; `#E8E7E2` on warm obsidian in Dark).
- **Color Enters Only With Meaning**:
  1. **App Identity Mark** — Deep Cobalt gradient (`#163E7A` → `#0B1F42`) + Glacier White (`#F5F8FF`) L-curve + Electric Cyan (`#38BDF8`) orb, strictly reserved for app launcher icons, splash screens, and onboarding/lock mastheads.
  2. **Semantic Status** — 6px circular dots inside neutral muted badges, unread count pips, destructive boundaries, and active voice hang-up buttons.
  3. **Nature Entity Palette** — Desaturated botanical tones for agent/room avatar tiles, file-type chips, wiki entity markers, telemetry segments, and directory icons.
- **Light / Dark Parity**: Both modes share the same warm olive-ivory neutral axis (`hue 50°–75°`). Neither mode uses pure `#000000` black or cold blue-grey slate (`#F4F6F9` / `#0B0B0C`).

---

## 2. Color Palette & Semantic Roles

### 2.1 Surfaces & Neutrals

Every neutral carries a subtle warm undertone derived from `apps/web/src/app/visual-theme.css`.

| Role                      | Web / Desktop Token (`visual-theme.css`)      | Town Light (Web → Hex)   | Town Light (Mobile Hex)                | Town Dark (Hex) | Functional Usage                                                                            |
| ------------------------- | --------------------------------------------- | ------------------------ | -------------------------------------- | --------------- | ------------------------------------------------------------------------------------------- |
| **Window Canvas**         | `--town-background`                           | `60 20% 99%` `#FDFDFC`   | `#F7F7F3`                              | `#161614`       | Root window canvas; Mobile uses `#F7F7F3` so white cards read cleanly without heavy shadows |
| **Sidebar / Nav Chrome**  | `--town-sidebar`                              | `75 23% 96.5%` `#F7F8F4` | `#FFFFFF` (tab bar) / `#F3F3EE` (rail) | `#191917`       | Persistent rail, sidebar, and flush bottom navigation bar                                   |
| **Card / Input Surface**  | `--town-card` / `--town-popover`              | `0 0% 100%` `#FFFFFF`    | `#FFFFFF`                              | `#1E1E1B`       | Grouped lists, decision cards, dialogs, inputs, composer island                             |
| **Muted / Soft Surface**  | `--town-muted`                                | `60 16% 95%` `#F4F4F0`   | `#F0F0EA`                              | `#262622`       | Segmented control tracks, `.town-badge` fill, agent bubbles, inset panels                   |
| **Hover / Active Row**    | `--town-muted / 0.7` / `--town-sidebar-muted` | `#EDEEE8`                | `#EAEAE3`                              | `#2C2C27`       | Hover states, selected navigation pill, raised dark segment thumb                           |
| **Pressed Surface**       | —                                             | `#E2E2DA`                | `#E2E2DA`                              | `#33332D`       | Tactile press feedback on interactive rows and buttons                                      |
| **Border (Default)**      | `--town-border` / `--town-input`              | `72 9% 92%` `#ECECE9`    | `#E6E6DF`                              | `#2E2E2A`       | 1px structural card outlines, input frames, navigation hairlines                            |
| **Border (Strong/Hover)** | `--town-border-hover`                         | `72 9% 85%` `#DBDCD5`    | `#D5D5CC`                              | `#3E3E38`       | Button outlines, hovered inputs, active timeline dividers                                   |
| **Inset Divider**         | `--town-border`                               | `#ECECE9`                | `#ECECE6`                              | `#292925`       | 1px internal row separators aligned after the leading icon/avatar                           |

### 2.2 Ink & Primary Action Roles

| Role               | Web Token                         | Town Light Hex            | Town Dark Hex | Contrast Notes                                   |
| ------------------ | --------------------------------- | ------------------------- | ------------- | ------------------------------------------------ |
| **Primary Ink**    | `--town-foreground`               | `#1A1A16`                 | `#E8E7E2`     | `16.2:1` on Light canvas, `14.6:1` on Dark       |
| **Secondary Ink**  | `--town-secondary-foreground`     | `#414038`                 | `#D4D3CC`     | `.town-badge` text, secondary emphasis (`>9:1`)  |
| **Muted Ink**      | `--town-muted-foreground`         | `#66655B` (Web `#737266`) | `#A3A29A`     | Descriptions, inactive tabs (`>=5.1:1` on muted) |
| **Subtle Ink**     | —                                 | `#7A796E`                 | `#7D7C74`     | Timestamps, quiet metadata, disclosure chevrons  |
| **Primary Action** | `--town-primary` / `--app-action` | `#1A1A16`                 | `#E8E7E2`     | Primary CTA fills, active underline, send button |
| **On Primary**     | `--town-primary-foreground`       | `#FFFFFF`                 | `#161614`     | Label/icon inside primary ink buttons            |
| **Action Pressed** | `--town-border-heavy`             | `#30302B`                 | `#D2D1CA`     | Pressed primary button fill                      |

### 2.3 Semantic Status Roles

Light-mode foreground tokens are darkened slightly on Mobile where needed so text on soft tinted banners (`8%–11%` fill) reliably clears **WCAG AA (>= 4.5:1)**.

| Semantic Role         | Web Token            | Light Raw / Dot           | Light Accessible Text | Light Tinted Surface   | Dark Token / Text | Dark Tinted Surface     | Usage                                                           |
| --------------------- | -------------------- | ------------------------- | --------------------- | ---------------------- | ----------------- | ----------------------- | --------------------------------------------------------------- |
| **Info / Mention**    | `--town-info`        | `#0975CE`                 | `#0969B8`             | `rgba(9,117,206,0.09)` | `#58B2FA`         | `rgba(71,167,245,0.14)` | Links, `@mentions`, running progress, HTTPS                     |
| **Success / Online**  | `--town-success`     | `#437128`                 | `#3A6622`             | `rgba(67,113,40,0.10)` | `#7BC45A`         | `rgba(117,190,85,0.14)` | Online hosts, TLS pinned, active work, done                     |
| **Warning / Pending** | `--town-warning`     | `#C77B00`                 | `#8F5400`             | `rgba(199,123,0,0.11)` | `#FAB22E`         | `rgba(250,178,46,0.14)` | Pending approvals, blocked terminals, plain HTTP                |
| **Danger / Unread**   | `--town-destructive` | `#C6370C`                 | `#B8320A`             | `rgba(198,55,12,0.08)` | `#F47453`         | `rgba(240,101,66,0.14)` | Destructive actions, errors, urgent Needs You, room unread pips |
| **Voice End Call**    | `--app-voice-end`    | `#D42734` (Web `#E52E3B`) | `#FFFFFF` on fill     | —                      | `#D42734`         | `#FFFFFF` on fill       | Live Voice call hang-up circle                                  |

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

- **Own Message Bubble**:
  - Light: `#1A1A16` fill, `#FFFFFF` text (`--chat-own-bubble-bg: var(--app-ink)`)
  - Dark: `#E8E7E2` fill, `#161614` text (with inverted nested theme for readable links/markdown)
- **Agent / Peer Message Bubble**:
  - Light: `#F2F2EC` fill (`hsl(60 16% 95% / 0.7)` over `#FFFFFF`), `#1A1A16` text
  - Dark: `#23231F` fill, `#E8E7E2` text
- **Monospace Terminal / Diff Plate** (aligned with warm obsidian hue `60°`, zero cold blue-slate cast):
  - Light plate (code/terminal frame inside white cards): `#1B1B18` body, `#23231F` header, `#2E2E2A` border, `#ECEBE5` ink, `#A3A29A` muted ink
  - Dark plate: `#11110F` body, `#191917` header, `#2B2B27` border, `#E8E7E2` ink, `#96958D` muted ink
  - Diff accents: Add `#75BE55`, Delete `#F06542`, Hunk `#58B2FA`
  - Web `xterm.js` Light canvas alternative: `#FCFCFA` bg / `#1A1916` fg (`xterm-theme.ts`).

---

## 3. Typography Rules

### 3.1 Font Stacks

- **Web / Desktop Sans**: `Geist Variable`, OS Han fallback (`PingFang SC`, `Noto Sans SC Variable` when `data-han-font="sc"`), `ui-sans-serif`, `system-ui`, `-apple-system`, `sans-serif`.
- **Web Editorial Display Slab** (auth hero & special editorial headings only): `Roboto Slab Variable`, `Georgia`, OS Han sans fallback (never Songti next to sans UI).
- **Monospace**: `JetBrains Mono`, `SF Mono`, `Menlo`, `ui-monospace`, `Consolas`, `monospace`.
- **Mobile Native (`mygo`)**: OS native sans (`SF Pro` / `Roboto` / `PingFang SC` / `Noto Sans CJK`) and `"monospace"` exclusively for code, terminal output, commands, diffs, work-item numbers (`#12`), and URLs/paths. **Never** use `"monospace"` for prose timestamps (`Jan 15`) where fixed-width spaces look awkwardly stretched.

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
- Prefer sentence case on section labels, controls, and descriptions — avoid ALL-CAPS shouting labels.

---

## 4. Radii, Borders & Elevation

Town favors **crisp architectural corners** over oversized puffy balloons:

| Element                                | Web Token / Value            | Mobile Radius (DIP)            | Border / Shadow (Light)                                                    | Border / Shadow (Dark)                                    |
| -------------------------------------- | ---------------------------- | ------------------------------ | -------------------------------------------------------------------------- | --------------------------------------------------------- |
| **`.town-badge` / Micro Tag**          | `4px` (`--radius-sm`)        | `6`                            | None (flat `#F0F0EA` fill)                                                 | None (flat `#262622` fill)                                |
| **Segmented Active Thumb**             | `6px` (`--radius-md`)        | `6`                            | `0 1px 2px rgba(26,26,22,0.07)`                                            | `0.75px #383832`, inset top sheen                         |
| **Inputs, Buttons, Quick Keys**        | `6–8px` (`--radius-lg`)      | `8–9`                          | `1px #DCDCD3` (secondary/input); `0 1px 2px rgba(26,26,22,0.10)` (primary) | `1px #33332D` (secondary/input)                           |
| **Segmented Control Track**            | `8px` (`--radius-lg`)        | `8–9`                          | Flat `#EFEFEA`                                                             | `#1E1E1B` + `1px #2E2E2A`                                 |
| **Search Field**                       | `8px`                        | `10`                           | `1px #E2E2DA` on `#FFFFFF`                                                 | `1px #2E2E2A` on `#1E1E1B`                                |
| **Cards, Grouped Lists, Chat Bubbles** | `12px` (`--radius-xl`)       | `12`                           | `1px #E6E6DF` + whisper `0 1px 3px rgba(26,26,22,0.04)`                    | `1px #2E2E2A` + subtle `rgba(255,255,255,0.04)` top inset |
| **Composer Island / Panels / Sheets**  | `16px` (`--radius-2xl`)      | `14–16`                        | `1px #DEDED6` + soft `0 2px 10px rgba(26,26,22,0.055)`                     | `1px #32322D` + subtle top inset                          |
| **Avatars & Icon Tiles**               | `20%` (`.agent-avatar-tile`) | `size * 0.22` (rounded square) | Subtle inset edge highlight                                                | Subtle inset edge highlight                               |
| **Unread Pips & Voice Call Circles**   | `999px`                      | `size / 2`                     | Cutout halo matching parent surface                                        | Cutout halo matching parent surface                       |

**Rule**: Never cast colored neon/blue drop shadows under buttons or heavy grey drop shadows under flat lists. Elevation is communicated first by background contrast (`#FFFFFF` on `#F7F7F3`), second by `1px` warm hairlines (`#E6E6DF`), and only whisper-light bottom drop shadows.

---

## 5. Component Specifications

### 5.1 Buttons & Compact Touch Targets

Every interactive control on Mobile maintains a **`>= 44×44` DIP** accessible hit target (`theme.TouchTarget`), **without inflating visual chrome to 44 DIP tall**:

- **Full-Width / Form Buttons** (`PrimaryTouchButton`, `SecondaryTouchButton`, `DangerTouchButton`): `MinHeight(44)`, `Radius(9)`, horizontal padding `16`.
  - **Primary**: Solid primary ink (`#1A1A16` / `#E8E7E2`), inverse text, whisper shadow in Light.
  - **Secondary**: Clean surface (`#FFFFFF` / `#242420`), `1px` border (`#DCDCD3` / `#34342F`), primary ink text.
  - **Danger**: Restrained transparent/whisper-tinted fill (`rgba(198,55,12,0.06)` / `rgba(240,101,66,0.12)`), `1px` vermilion border (`32%–38%` alpha), accessible vermilion text.
- **Compact Toolbar Buttons** (`CompactPrimaryButton`, `CompactSecondaryButton`, `CompactIconButton`): Transparent `MinHeight(44)` outer hit-zone wrapping a crisp **`Height(32)` `Radius(8)`** visible button (`34×34` `Radius(9)` for icon buttons). Prevents bulky oversized buttons (`+ New`, `+ Launch`, `PIN Pair`, `Inspect`) from overwhelming section headers.

### 5.2 Town Badges (`.town-badge`)

- **`StatusDotPill`**: Neutral warm muted fill (`#F0F0EA` light / `#262622` dark), `Radius(6)`, compact padding (`3, 8`), **secondary neutral text (`#414038` / `#D4D3CC`)**, and a single crisp **`6px` semantic dot**. Eliminates pastel rainbow pill-soup.
- **`StatusPill`** (dotless tag): `Radius(6)`, neutral muted fill for metadata (`Markdown`, `Tool: shell.exec`, accounts); subtle restrained tint only when categorical distinction is necessary.

### 5.3 Segmented Controls & Underline Tabs

- **`SegmentedControl`** (2–4 items): Mirrors `apps/web/src/components/ui/segmented-tabs.tsx`. Warm muted track (`Radius(8)`), `3px` padding, raised crisp active thumb (`Height(32)`, `Radius(6)`, `#FFFFFF` / `#2C2C27`, **primary ink text** — never colored blue).
- **`AppearanceQuickCard`**: Theme and Language inline segmented tracks share an **identical fixed width** with equal-width segments so stacked settings rows align vertically down their left and right edges.
- **`FilterPillBar` / `CompactFilterPillBar`** (underline tabs): Mirrors `apps/web/src/components/ui/underline-tabs.tsx`. `1px` bottom hairline divider, muted inactive labels, primary ink active label (`FontWeight(600)`), crisp `2px` primary ink underline indicator.

### 5.4 Navigation Shell (Mobile)

- **Phone Bottom Tab Bar**: Flush architectural rail (`#FFFFFF` light / `#191917` dark) spanning edge-to-edge above the safe-area bottom inset with a single `1px` top hairline (`#E6E6DF` / `#2B2B27`). No detached shadowed sausage pill.
  - **Active State**: Soft warm muted icon backing (`44×28`, `Radius(9)`, `#F0F0EA` / `#262622`), duotone active icon + `FontWeight(600)` label in primary ink.
  - **Badges**: `14px` miniature pills pinned cleanly to the **upper-right outside the icon glyph** (`x = center + 7`, `y = top - 1`) with a `1.5px` halo cutout matching the exact surface underneath so badges never strike through icon strokes.
  - **Urgency Split**: Passive unread counts (`Rooms`, `Work`) and passive active-run dots use calm primary ink (`Brand`); blocking `Needs You` approvals/blocked terminals (`Live`) use warm vermilion (`Danger`).
- **Foldable / Tablet Left Nav Rail**: `--town-sidebar` (`#F3F3EE` / `#191917`), `1px` right hairline, LingerX cobalt/cyan `IconBrandMark` tile at top, matching soft warm active item tiles (`Radius(9)`).

### 5.5 Avatars & Group Room Mosaics

- **Single Entity (`AvatarBadge`)**: **Rounded square (`Radius = size * 0.22`)** matching `.agent-avatar-tile { border-radius: 20% }`, deterministic Town Nature swatch, crisp white optical initials.
- **Group Room Mosaic**: Soft warm backing square (`42×42`, `Radius(10)`) containing crisp non-overlapping rounded-square mini-tiles (`Radius(5)`):
  - 2 members: Diagonal pair (`20×20` top-left + `20×20` bottom-right) with clean inset spacing so both initials remain 100% unobstructed.
  - 3–4+ members: True `2×2` grid (`18×18` mini-tiles, `2px` gap; 4th slot displays `+N` when > 4 members).
- **Presence / Working Dot**: `8.5px` dot at bottom-right with `2px` parent-colored cutout halo — moss green (`Success`) when working, ochre amber (`Warning`) when waiting on approval.

### 5.6 Chat Timeline, Decision Cards & Composer

- **Own Message**: Right-aligned warm ink bubble (`#1A1A16` light / `#E8E7E2` dark), `Radius(12, 12, 4, 12)`, padding `9, 13`.
- **Agent / Peer Message**: Left-aligned `26×26` rounded-square avatar + `FontWeight(600)` author name + proportional timestamp; message body framed inside a soft warm stone bubble (`#F2F2EC` light / `#23231F` dark, `Radius(12)`, padding `9, 13`), indented cleanly beneath the text column.
- **Decision Cards**: Standalone crisp card (`#FFFFFF` / `#1E1E1B`, `Radius(12)`, `1px` warm border, whisper lift shadow), pending status shown via amber-dot `.town-badge`, warm obsidian code/diff plate (`Radius(8)`), ink primary `Approve` + outlined vermilion `Deny`.
- **Composer Island**: Crisp white/obsidian frame (`Radius(14)`, `1px` warm border, soft lift shadow), clean borderless multiline input, quiet `Radius(7)` tool chips on the left (`Photo`, `File`, `@Mention`, `/Skill`, `Voice`), solid warm ink `Send` button (`Height(32)`, `Radius(8)`) on the right.

### 5.7 Live Voice Sheet (Town Atelier Voice)

- **Acoustic Medallion**: Three whisper-fine warm concentric rings (`1px` hairline strokes) framing a sculpted primary-ink central orb (`56px` base diameter) that houses live vertical hairline waveform bars — echoing the Web composer's circular dark voice mark — with a subtle semantic outer ring (`Success` when agent speaks, `Danger` when muted, `Warning` when policy-blocked).
- **Waveform Strip**: 19–21 fine `2px` vertical acoustic lines mirroring `apps/web/src/features/rooms/chat/voice-mode/voice-mode.module.css` (warm ink for user speech, botanical `Lake` `#3D7D63`/`#7FC9A9` for agent speech).
- **Call Control Dock** (mirrors Web Voice Island `--app-voice-island` / `--app-voice-end`):
  - `Mute` and `Speaker`: Calm soft neutral circular buttons (`56×56`, warm `#F0F0EA` / `#262622`, `1px` border). Active state uses restrained primary ink ring/fill — never loud blue.
  - `End Call`: Solid crimson `#D42734` circle with crisp `#FFFFFF` hang-up icon — unmistakable telephony hierarchy.

### 5.8 Terminals & Quick Keys

- **Computer Selector**: `Height(32)` `Radius(8)` warm ink trigger with high-contrast online indicator dot (`#7BC45A` light mode on `#1A1A16`, `#3A6622` dark mode on `#E8E7E2`).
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
2. **No Cold Blue-Grey or Pitch Black Surfaces**: Never use `#F4F6F9`, Tailwind cold Slate/Gray, or pure `#000000`. Stay on Town's warm olive-ivory / warm obsidian axis.
3. **No Pastel Rainbow Pill-Soup**: Never surround every status label with saturated colored capsules (`#EBF1FD`, `#FEECEC`, `#EAF7EE`). Use `.town-badge` (neutral fill + 6px dot).
4. **No Oversized Floating Dock Sausages**: Never wrap bottom tabs in heavily shadowed `Radius(29)` capsules with giant solid oval active blobs or overlapping icon badges.
5. **No Raw `44pt` Filled Compact Buttons**: Keep `44×44` DIP touch targets on the invisible outer container while rendering crisp `32–34` DIP visual toolbar buttons inside.
6. **No Generic Overlapping Circle Avatars**: Use `20%–22%` rounded squares and clean non-overlapping `2×2` / diagonal mini-tile mosaics for group rooms.
7. **No Colored Outer Glow Shadows**: Shadows remain faint, warm-neutral, and ground-hugging (`alpha <= 0.10` in Light).
8. **No Monospace Dates or Shouting `700` Bold Everywhere**: Reserve monospace strictly for code, terminal output, IDs, and paths; cap ordinary UI headings at `FontWeight(600)`.
9. **No Misaligned Stacked Segmented Controls**: Sibling inline controls (`Theme`, `Language`) must share identical widths and right/left edges.
10. **No Hardcoded Color Literals Outside Theme**: In `mobile/`, every color belongs in `mobile/internal/theme` (enforced by `TestNoMagicColorsOutsideThemePackage`).
