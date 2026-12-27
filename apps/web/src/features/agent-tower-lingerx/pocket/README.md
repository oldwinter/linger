# Pocket Ensemble in Live Studio

Open Live Studio, choose **3D**, select a Room and an Agent, then choose **See the desk**. **Put away** restores the cup for every desk of this Agent in the current workspace. **Visit 1F** keeps the return address. At the cabinet, open the sleeve or the music box. The buttons offer the same actions. The tower overview also has a **Pocket Ensemble** entrance.

Choose **Find me** to center the owner's portrait. The invited lead lasts for one show. On the stage, drag the crank or use the left and right arrow keys. Press Space to play or pause, 1–3 for solos, M to mute and R to reset. Change the season in the tower's theme menu to try each festival. Escape closes the roster before leaving the album. Without WebGL 2, use the album, local film or the link back to 2D Studio.

Press T or use the button beside the speaker icon. With sound on, its action depends on playback.

- **Test sound** plays a bell when the live stage is idle or paused.
- **Reload & play** reloads the idle or paused short film and starts or resumes playback. With **Less motion**, the soundtrack plays over a still poster.
- **Restore sound** retries audio during playback or if the short film fails to play.

While muted, pressing T or choosing **Muted** only shows “Unmute to hear the music.” Choose **Unmute** or press M to turn sound back on.

## Identity and ordering

Join by the exact figure ID in the avatar key. The picker interleaves note, beat and band at each number. The 9×9 thumbnail sheets group all 27 notes, then beats, then instruments. The photograph uses [its own seat map](album/seats.json). All positions below are one-based.

| Figure    | Picker | Sheet | Photograph | Row | Seat | Solo |
| --------- | -----: | ----: | ---------: | --: | ---: | ---: |
| `band_01` |      3 |    55 |         79 |   7 |    1 |    1 |
| `beat_12` |     35 |    39 |         80 |   7 |    2 |    2 |
| `note_01` |      1 |     1 |         81 |   7 |    3 |    3 |

In **Roster**, digits match the printed photo numbers `01`–`81`. Full-width digits work too. Typing `2` highlights `02` (Crescent Wave) ahead of `20`–`29`. Press Enter to select the highlighted player. Full figure IDs work as hidden search aliases. For example, `note_02` finds Double Flag (`01`) and `beat_12` finds Sunshine (`80`).

Uploaded images keep their original portrait and cup. A tint or outfit change preserves the figure ID. Desk preferences use the tenant and actor IDs and clear on sign-out.

## Assets and lifetime

- The original LingerX Music Minis R2 sculptures supply all 81 models. The trio keeps the original GLBs. The other 78 use Meshopt. See the [model notice](figures/NOTICE.txt) and the [tower asset notices](../assets/THIRD_PARTY_NOTICES.txt).
- The original Pocket Ensemble portrait book supplies the sleeve, full group photograph, calibrated seat silhouettes and source portraits for the two thumbnail densities. The original trio production supplies the stage, performance score, 12-second mix, poster and local fallback film. Keep the [Three.js license](theatre/THREE-LICENSE.txt) with the stage.
- The model registry contains bundled URLs. Each consumer loads the selected models on demand and owns disposal through `disposeTree`, including late arrivals. Keep the thumbnail entry independent of the lazy album and theatre. Covering the tower suspends its renderer. Leaving the theatre releases its audio, observers and graphics resources.

## Returning to work

Use the tenant, actor, Room, target and available task, work and decision IDs. Labels, sibling numbers and seat keys can change. The origin Room may differ from the decision's work Room. A desk visit only announces new pending reviews associated with that desk. Opening a review requires an explicit action and a unique pending card. After an absence, refresh the directory, roster, room activity, inbox and studio snapshot before restoring the selection. An ambiguous match falls back to the Room and a failed refresh to the overview.

## Verification

Run from the repository root.

```sh
pnpm --filter @linger/web test --maxWorkers=1 --no-file-parallelism src/features/agent-tower-lingerx src/features/agent-ops-canvas-lingerx src/features/live-studio src/test/design-system-guard.test.ts src/test/ui-polish-guard.test.ts
pnpm verify:quick
pnpm --filter @linger/web run build:assets
```

With synthetic data, repeat the route at desktop and phone widths. Change a sibling's task during playback, then add a review for the original task. Only the second change should prompt a return. Check the destination and keyboard focus without approving anything. Repeat with a lost permission, a slow inbox, a hidden tab, reduced motion and WebGL disabled.

On a small phone in landscape, choose **Headphone Note** as **Guest lead**. Check that **Enlarge figure** leaves the name and number readable. Enlarge the figure, then choose **Show group portrait**. All three leads and the full **Play with Headphone Note** button should fit and remain tappable.
