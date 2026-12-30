# Automations on narrow screens · [#3046](https://github.com/oldwinter/linger/issues/3046)

The primary action and all tab labels now fit without horizontal scrolling. Header actions wrap as needed. The existing two-column tab layout puts Look Around on the next row on mobile. Desktop retains one row of actions and one row of tabs.

| Source in oldwinter/linger | Commit                                     | Production manifest SHA-256                                        |
| -------------------------- | ------------------------------------------ | ------------------------------------------------------------------ |
| Before · fork main         | `3b959f4621785f4e7e309308ddc98343d76992d0` | `ac3b791d4394103d019732844ddba5d148b3ec252b63dd502c56113fa633c27b` |
| After · local candidate    | `c7054f4e5917e3e656d1f5c45554d84e3f2feadd` | `eaff884048e3d8847815b68e1f0eeeefad581c35e90d261739fb7d50df49dbd5` |

Both builds used `pnpm --filter @linger/web run build:assets`. The candidate tree is `05a9bebe1e2ca774244ed4a5450e6cd81909678e`. The initial CSS totals 419,913 bytes in both builds and both files match byte for byte.

## English · light

![320 by 568](compare-320.png)

![360 by 800](compare-360.png)

| Width      | New automation clipped, box / text | Look Around clipped, box / text | Horizontal overflow in main / header / tabs / document |
| ---------- | ---------------------------------- | ------------------------------- | ------------------------------------------------------ |
| 320 before | 63.56 / 51.56                      | 15.16 / 7.16                    | 74 / 90 / 18 / 0                                       |
| 320 after  | 0 / 0                              | 0 / 0                           | 0 / 0 / 0 / 0                                          |
| 360 before | 23.56 / 11.56                      | 0 / 0                           | 34 / 50 / 0 / 0                                        |
| 360 after  | 0 / 0                              | 0 / 0                           | 0 / 0 / 0 / 0                                          |

All values are CSS pixels at initial scroll position. Refresh and Show Assistant How were fully visible in both revisions. The visible part of each control responded even on the failing baseline. On the candidate the entire button, icon and label fit. At both English mobile sizes the primary button moved from x 243–383.56 to 16–156.56 and y 117.59 to 169.59. The two additional rows move the filter section down by 84 px.

## Reproduction

1. Serve the production Web client on loopback. Use an isolated Chromium 149.0.7827.55 context at DPR 1, with touch on mobile or mouse on desktop. MockTeamHub provides a synthetic account, rooms, agents and an empty automations list. Map its fixture tenant to `tenant-qa`. Disable service workers, external requests and WebSockets.
2. Set language and theme before navigating to `/t/tenant-qa/automations`. Wait for summary stats and loaded fonts. Use the header CTA, not the empty-state button. Check rectangles, text ranges, intersection bounds, hit testing and scroll widths before any interaction.
3. Reload before each action. Tap or click the visible center without scrolling. Check a new successful routines GET, Teach Task studio, target picker and the selected Look Around panel. No automation is created.
4. Focus Refresh. Tab through Show Assistant How, New automation and the first tab. Press End, ArrowRight, ArrowLeft and Home. Confirm focus, focus-visible state and selected tab. Both builds passed all four actions and eight focus checkpoints per combination. The old 320px English track scrolled 15 px on End. The candidate needed no horizontal scrolling in any case.
5. These are scripted browser checks with synthetic data. Physical devices, live services, grouping and dialog internals are outside this check.

## Capture index

The initial English light mobile screenshots from the failing build match the earlier read-only captures byte for byte. Each comparison places the original screenshots side by side at their native size. [Measurements](matrix.json) include rectangles, clipped widths, overflow, action results and keyboard details. Run `shasum -a 256 -c SHA256SUMS` in this evidence tree to verify the files.

| Viewport   | Language | Theme | Before                                        | After                                       | Keyboard focus after                      |
| ---------- | -------- | ----- | --------------------------------------------- | ------------------------------------------- | ----------------------------------------- |
| 320 × 568  | en       | light | [before](before/320-en-light-initial.png)     | [after](after/320-en-light-initial.png)     | [focus](after/320-en-light-focus.png)     |
| 320 × 568  | en       | dark  | [before](before/320-en-dark-initial.png)      | [after](after/320-en-dark-initial.png)      | [focus](after/320-en-dark-focus.png)      |
| 320 × 568  | zh-CN    | light | [before](before/320-zh-CN-light-initial.png)  | [after](after/320-zh-CN-light-initial.png)  | [focus](after/320-zh-CN-light-focus.png)  |
| 320 × 568  | zh-CN    | dark  | [before](before/320-zh-CN-dark-initial.png)   | [after](after/320-zh-CN-dark-initial.png)   | [focus](after/320-zh-CN-dark-focus.png)   |
| 360 × 800  | en       | light | [before](before/360-en-light-initial.png)     | [after](after/360-en-light-initial.png)     | [focus](after/360-en-light-focus.png)     |
| 360 × 800  | en       | dark  | [before](before/360-en-dark-initial.png)      | [after](after/360-en-dark-initial.png)      | [focus](after/360-en-dark-focus.png)      |
| 360 × 800  | zh-CN    | light | [before](before/360-zh-CN-light-initial.png)  | [after](after/360-zh-CN-light-initial.png)  | [focus](after/360-zh-CN-light-focus.png)  |
| 360 × 800  | zh-CN    | dark  | [before](before/360-zh-CN-dark-initial.png)   | [after](after/360-zh-CN-dark-initial.png)   | [focus](after/360-zh-CN-dark-focus.png)   |
| 1440 × 900 | en       | light | [before](before/1440-en-light-initial.png)    | [after](after/1440-en-light-initial.png)    | [focus](after/1440-en-light-focus.png)    |
| 1440 × 900 | en       | dark  | [before](before/1440-en-dark-initial.png)     | [after](after/1440-en-dark-initial.png)     | [focus](after/1440-en-dark-focus.png)     |
| 1440 × 900 | zh-CN    | light | [before](before/1440-zh-CN-light-initial.png) | [after](after/1440-zh-CN-light-initial.png) | [focus](after/1440-zh-CN-light-focus.png) |
| 1440 × 900 | zh-CN    | dark  | [before](before/1440-zh-CN-dark-initial.png)  | [after](after/1440-zh-CN-dark-initial.png)  | [focus](after/1440-zh-CN-dark-focus.png)  |

## English light mobile actions

| Size and build | Refresh                                    | Teach                                  | Create                                   | Look Around                          | Focus                                  |
| -------------- | ------------------------------------------ | -------------------------------------- | ---------------------------------------- | ------------------------------------ | -------------------------------------- |
| 320 before     | [refresh](before/320-en-light-refresh.png) | [teach](before/320-en-light-teach.png) | [create](before/320-en-light-create.png) | [look](before/320-en-light-look.png) | [focus](before/320-en-light-focus.png) |
| 320 after      | [refresh](after/320-en-light-refresh.png)  | [teach](after/320-en-light-teach.png)  | [create](after/320-en-light-create.png)  | [look](after/320-en-light-look.png)  | [focus](after/320-en-light-focus.png)  |
| 360 before     | [refresh](before/360-en-light-refresh.png) | [teach](before/360-en-light-teach.png) | [create](before/360-en-light-create.png) | [look](before/360-en-light-look.png) | [focus](before/360-en-light-focus.png) |
| 360 after      | [refresh](after/360-en-light-refresh.png)  | [teach](after/360-en-light-teach.png)  | [create](after/360-en-light-create.png)  | [look](after/360-en-light-look.png)  | [focus](after/360-en-light-focus.png)  |
