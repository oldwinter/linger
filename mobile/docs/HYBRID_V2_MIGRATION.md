# Hybrid v2 Migration Backlog

This backlog tracks porting the legacy MyGo Mobile App (`mobile/internal/screens`, `mobile/internal/shell`, `mobile/cmd/linger-mobile`) to the Hybrid v2 client: the shared Go core in `mobile/corebridge` with the native Android Compose UI in `mobile/android`. When every item below is ported or explicitly dropped, the release pipeline switches to the Compose APK and the legacy UI is deleted.

## How a feature is ported

1. **Core action.** If the feature needs data or a mutation that `corebridge` does not expose, add a `dispatchAction` case in `corebridge/bridge.go` that wraps the existing `internal/state` or `internal/api` call. Return screen-local data (such as a document tree or an issue detail) as `ActionResponse.Data`. Use a snapshot scope only for state that the whole app shares and that SSE invalidates. Cover the action in `corebridge/bridge_test.go`.
2. **Compose screen.** Add the screen under `android/app/src/main/kotlin/dev/oldwinter/lingerx/ui/screens/`. Keep feature state in a small feature controller instead of adding it to `LingerAppViewModel`. Put each feature's user-visible strings in its own `res/values/strings_<feature>.xml` with a same-named file in `res/values-zh-rCN/`. `scripts/check-hybrid-v2.sh` enforces file and key parity across all `strings*.xml` files.
3. **Verification.** Run `make -C mobile check-hybrid-v2` and `./gradlew :app:testDebugUnitTest :app:assembleDebug` from `mobile/android`.

Legend: core action ✓ means it already exists in `corebridge`; **new** means it must be added.

## Wave 1: Daily-use gaps where the core action already exists

| Feature                                                                               | Legacy source                                            | Core action                                                                          | Status                           |
| ------------------------------------------------------------------------------------- | -------------------------------------------------------- | ------------------------------------------------------------------------------------ | -------------------------------- |
| Live Run Watch: streamed presentation events, plan checklist, tool timeline, Stop Run | `screens/rooms/run_watch.go`                             | `run:<id>` scope, `runs.syncPresentation`, `runs.cancel` ✓; `runs.redeliver` **new** | Ported (no Run History sheet)    |
| Active runs and background tasks in Live, with Watch and Stop                         | `screens/live/live.go`                                   | `live` scope `active_runs`/`running_tasks`, `runs.cancelTask` ✓                      | Ported                           |
| Room chat banner for active run, opening Run Watch                                    | `screens/rooms/chat.go`                                  | room scope `run_statuses` ✓                                                          | Ported                           |
| Snooze or unsnooze approvals and terminals                                            | `screens/live/inbox.go`                                  | `inbox.snooze`, `inbox.unsnooze` ✓                                                   | Ported                           |
| Room Snooze / Rejoin swipe action                                                     | `screens/rooms/rooms.go`                                 | `rooms.setParticipation` ✓                                                           | Ported                           |
| Multi-host switcher                                                                   | `shell/host_switcher.go`                                 | `host.connect` ✓                                                                     | Ported                           |
| Rotate token, Unpair                                                                  | `screens/settings/settings.go`                           | `host.rotateToken`, `host.unpair` ✓                                                  | Ported                           |
| Composer Return Key Sends preference                                                  | `screens/settings/preferences.go`                        | `prefs.setComposerReturnSends` ✓                                                     | Ported                           |
| Offline cache stats and Clear                                                         | `screens/settings/preferences.go`                        | `settings` scope `cache_stats`, `cache.clear` ✓                                      | Ported                           |
| In-app update check, download, install                                                | `screens/settings/updates.go`, `shell/updater_banner.go` | `updater.check`/`download`/`install` ✓                                               | Partial: no global update banner |
| mDNS discovered hosts on Connect                                                      | `screens/connect/hub.go`                                 | `discovered` scope, `discovery.start` ✓                                              | Ported                           |
| Global search (messages and documents)                                                | `screens/library/library.go`                             | `search.query` ✓                                                                     | Ported                           |
| Biometric app lock                                                                    | `screens/settings/preferences.go`                        | `prefs.setBiometric`, `lifecycle.setBiometricLocked` ✓                               | Ported                           |
| Relay pairing and preferred route                                                     | `screens/connect/hub.go`                                 | `pair.withRelayUri`, `host.setPreferredRoute` ✓                                      | Ported                           |

## Wave 2: Chat fidelity

| Feature                                                                                      | Legacy source                   | Core action                                                                                               | Status |
| -------------------------------------------------------------------------------------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------- | ------ |
| Markdown rendering in messages                                                               | `components/markdown*.go`       | none                                                                                                      | Ported |
| Image attachments with lightbox                                                              | `screens/rooms/chat.go`         | `media.fetch` ✓                                                                                           | Ported |
| Photo and file upload chips                                                                  | `screens/rooms/chat.go`         | `rooms.uploadAttachment`, `rooms.cancelUpload` ✓                                                          | Ported |
| Emoji reactions, message pin, forward                                                        | `screens/rooms/chat.go`         | `rooms.react`/`unreact`, `rooms.pinMessage`/`unpinMessage`/`listPins`, `rooms.forwardMessage` ✓           | Ported |
| Threads                                                                                      | `screens/rooms/chat.go`         | `rooms.openThread` ✓                                                                                      | Ported |
| All 12 Decision Card kinds with dedicated layouts, zoomable `runtime_permission` screenshots | `components/decision_cards*.go` | `rooms.decideCard` ✓, `decisions.screenshot` ✓ (`GetDecisionScreenshot`)                                  | Ported |
| Mail Canvas approval                                                                         | `screens/rooms/chat.go`         | `mail.get`, `mail.send`, `mail.decline` ✓ (`GetMailCanvas`, `SendMailCanvas`, `DeclineMailCanvas`)        | Ported |
| Sandboxed `html_fragment` preview                                                            | `screens/rooms/chat.go`         | none (WebView with JS disabled)                                                                           | Ported |
| `/Skill` picker                                                                              | `screens/rooms/chat.go`         | `library` scope `skill_manifests` ✓                                                                       | Ported |
| Room Inspector: settings, members, pins, documents, `team.md`, history shares                | `screens/rooms/inspector.go`    | `rooms.inspect`, `rooms.update`, `rooms.{add,remove}Member`, `rooms.{create,revoke}Share` ✓               | Ported |
| Room sections (Organize) and archive                                                         | `screens/rooms/organize.go`     | `rooms.archive`, `rooms.section.{create,rename,delete,assign,move,toggleCollapse}`, `rooms.setSortMode` ✓ | Ported |
| Jury Verdict                                                                                 | `screens/rooms/jury_verdict.go` | `rooms.juryVerdict`, `rooms.juryGuard`, `rooms.juryDebate` ✓ (`PostRoomJuryVerdict`)                      | Ported |

## Wave 3: Work and Library depth

| Feature                                                                          | Legacy source               | Core action                                                                                                            | Status |
| -------------------------------------------------------------------------------- | --------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------ |
| Issue filters (Mine, Open, In Progress, Resolved, Archived)                      | `screens/work/issues.go`    | `work.listFiltered` ✓ (`ListWorkItemsFiltered`)                                                                        | Ported |
| Issue create, detail, assignees, comments, timeline, task execution              | `screens/work/issues.go`    | `work.{create,update,transition,archive,unarchive,detail,assign,unassign}`, `work.comment.{create,update,delete}` ✓    | Ported |
| Routine create/edit schedule, Run Now, delete                                    | `screens/work/routines.go`  | `work.routine.{list,create,update,runNow,delete}` ✓                                                                    | Ported |
| Pocket Notes Structure Note and Send to Another Me                               | `screens/work/pocket.go`    | `work.pocket.{list,save,delete,structure,sendToAnotherMe}` ✓ (edge model + outbox + `GetAnotherMe` / `OpenDirectRoom`) | Ported |
| Document trees (My, Shared, Room)                                                | `screens/library/docs.go`   | `docs.tree` ✓ (`GetMyDocumentTreeTyped`, `GetMySharedDocumentTreeTyped`, `ListRoomDocuments`)                          | Ported |
| Document reader (Markdown, code, image, HTML), versions, comments, share, upload | `screens/library/docs.go`   | `docs.{get,versionContent,restoreHistory,create,update,delete,upload,previewSession}`, `docs.comments.*` ✓             | Ported |
| Personal Wiki graph and page detail                                              | `screens/library/wiki.go`   | `wiki.load`, `wiki.refresh`, `wiki.page` ✓ (`GetPersonalWikiGraphData`, `GetPersonalWikiPreview`)                      | Ported |
| Memory journals, voice capture transcript, question-to-task                      | `screens/library/memory.go` | `memory.list`, `memory.entry`, `memory.capture.{get,transcript,stop,retry,ask,sendQuestionTask,audio}` ✓               | Ported |

## Wave 4: Operations

| Feature                                                        | Legacy source             | Core action                                                                                                                                 | Status |
| -------------------------------------------------------------- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- | ------ |
| Agent detail, editor, create, delete, templates                | `screens/live/agents.go`  | `ops.agents.{list,create,update,delete}` ✓                                                                                                  | Ported |
| Agent Skill bindings                                           | `screens/live/agents.go`  | `ops.agents.skills.{list,set}` ✓                                                                                                            | Ported |
| Local Computers: health, permissions, browser link, skill scan | `screens/live/compute.go` | `live` scope `computers` ✓; `ops.compute.refresh`, `ops.computer.{permissions,grants,browser,skills,remove}` ✓                              | Ported |
| Local Models: download, load, unload, remove, recheck          | `screens/live/compute.go` | `live` scope `local_models` ✓; `ops.models.{act,recheck}` ✓ (`ActOnLocalModelWithOptions`, `RecheckLocalModels`)                            | Ported |
| Model Source / BYOK switch, test, model browser                | `screens/live/compute.go` | `ops.modelSource.{switch,test,byokModels}` ✓ (`SwitchModelSource`, `TestLocalComputerModelSourceTyped`, `ListLocalComputerByokModelsTyped`) | Ported |
| Terminals list, detail, launch (herdr)                         | `screens/terminals/*`     | `terminals.{list,read,attach.{start,stop},sendPrompt,sendKeys,interrupt,kill,remove,launch}` ✓ (`internal/herdr`)                           | Ported |
| Workspace files and Git view                                   | `screens/workspace/*`     | `workspace.{list,tree,file,git}` ✓ (`ListCompanionWorkspaces`, `GetCompanionWorkspaceTree/File/Git`)                                        | Ported |

## Wave 5: Settings depth, voice, and secondary surfaces

| Feature                                                        | Legacy source                            | Core action                                                | Status            |
| -------------------------------------------------------------- | ---------------------------------------- | ---------------------------------------------------------- | ----------------- |
| My Rules (Promote, Pin, Edit, Mandate, Delete)                 | `screens/settings/rules.go`              | `settings.rules.{list,promote,pin,edit,mandate,delete}` ✓ (`*ProactiveRule*Book`)                                                                                     | Ported                                                                   |
| Account profile, personal profile, insights                    | `screens/settings/profile.go`            | `settings.profile.{get,saveAccount,savePersonal,deleteInsight}` ✓                                                                                                     | Ported                                                                   |
| Connectors, agent grants, Web Search keys, voice provider keys | `screens/settings/integrations.go`       | `settings.integrations.{get,checkConnection,toggleAutoReminders,disconnectConnection,grants.{list,set},search.{saveKey,deleteKey,setDefault},voice.saveKey}` ✓        | Ported                                                                   |
| Edge AI (on-device small models) controls and reindex          | `screens/settings/preferences.go`        | `settings.edge.{get,setEnabled,setPrefs,loadModel,unloadModel,probeBridge,reindex}` ✓                                                                                 | Ported                                                                   |
| Privacy Router                                                 | `screens/settings/privacy_router.go`     | `settings.privacy.{overview,updatePolicy,decide}` ✓                                                                                                                   | Ported                                                                   |
| Diagnostics export                                             | `screens/settings/settings.go`           | `diagnostics` scope ✓                                      | Ported            |
| Paired devices list and revoke                                 | `screens/settings/settings.go`           | `settings` scope `companion_devices` ✓; revoke **new**     | Ported            |
| Real microphone streaming for Live Voice                       | `internal/voice`, `screens/voice`        | `voice.prepareSession` ✓; needs `livekit-android`          | Pending           |
| Push notifications (FCM)                                       | `internal/pushbridge`                    | `push.*` ✓, `settings.push.get` ✓, `push.configure` ✓ (`PushBridgeHost` local channels & deep-link tap hook)                                                          | Partial: GMS-free settings & local channel bridge (FCM requires google-services.json) |
| Briefing                                                       | `screens/briefing`                       | **new** (`voice_companion.go`)                             | Pending           |
| QuickTalk                                                      | `screens/quicktalk`                      | **new**                                                    | Pending           |
| Pinned widget cards                                            | `screens/pinnedcards`                    | **new** (`AppStore.*PinnedWidget`)                         | Pending           |
| Live Studio (Stage, Theater, Timelapse)                        | `screens/live/studio_*.go`               | **new**                                                    | Candidate to drop |
| System telemetry and Speech                                    | `screens/live/telemetry.go`, `speech.go` | **new**                                                    | Candidate to drop |
| Agent package trial                                            | `screens/live/package_trial.go`          | **new**                                                    | Candidate to drop |
| Life Alchemy                                                   | `screens/library/life_alchemy*.go`       | **new**                                                    | Candidate to drop |
| Edge Assistant overlay                                         | `shell/edge_assistant.go`                | **new**                                                    | Candidate to drop |

## Wave 6: Cutover

- Switch `.github/workflows/release.yml` from `mygo build -platform android/arm64` to the Gradle release build of `mobile/android`.
- Decide the Android application ID. The legacy APK uses `dev.oldwinter.lingerx.mobile` and the Compose APK uses `dev.oldwinter.lingerx`, so installed users cannot upgrade in place unless the IDs match.
- Decide the iOS plan. Only the legacy client builds for iOS today.
- Delete the legacy UI: `internal/{screens,shell,components,theme,layout,androide2e,e2e}`, `cmd/linger-mobile`, `cmd/android-e2e`, `mygo.json`, the `!corebridge` backend files, and the MyGo CI jobs. Then drop the `corebridge` build tag.
