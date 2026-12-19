# Organize local files in LingerX Desktop

Open **Settings → Computers**, select **this computer**, then choose **System → Organize local files**. The signed-in owner of this computer must be able to reach the configured TeamHub for the session check.

1. Choose a folder in the system picker. The preview groups top-level files by extension and shows every original name and proposed relative destination. Files stay in place during preview.
2. Edit a group's subfolder and optional prefix, or turn off replacing spaces with hyphens. Uncheck a group or a file to leave it in place. **Refresh preview** after an edit. **Save rules** also refreshes the preview and remembers the group settings across folders for this account on this computer. Individual exclusions last for this batch only.
3. Resolve marked conflicts or exclude those files. Select **Review moves** and check the folder and sample changes in the system dialog. Cancel leaves the folder unchanged. Confirm to move the reviewed files.
4. **Stop** interrupts the job. After a stop or restart, choose the same folder again and find **Batch history**. Use **Resume** to finish the remaining moves, or **Undo batch** to restore the files already moved. Starting undo retires any pending forward moves in that batch.
5. If the original name is occupied or a moved file changed, undo leaves it alone and continues with the other files. Check the marked entries. After clearing an original-name conflict, use **Retry undo**. Keep later edits and handle changed files manually. Empty subfolders are left in place.

## Scope and storage

- A preview covers up to 100 regular files and 512 MiB in total. Repeat with another preview for additional files. Subdirectories, dotfiles, symbolic links, hard-linked files, unreadable entries and unsupported names are skipped. Use a local, fully downloaded folder. The local filesystem may fetch online-only placeholders when reading files.
- The helper reads files for a local SHA-256 comparison. It never runs a file, submits content to a model or grants an Agent access. The origin-checked Desktop IPC accepts a picker request, group rules, exclusions and opaque identifiers. Desktop retains the selected root and the exact executable plan. Folder paths, filenames and digests are omitted from the TeamHub session check.
- Rules and per-folder batch records live in the Desktop user data directory under `file-organizer`, scoped by server, tenant, owner and computer. Records include relative names, file fingerprints and per-file outcomes, with no file contents. Moving or replacing the selected folder may make its old history unavailable. Undo requires the original data and is not a backup.
- The bundled `linger-computer-daemon file-organizer` is a one-shot local stdin/stdout helper. There is no remote TeamHub endpoint, public `linger` command or voice action to authorize moves. Older shells omit the entry. The shell and local helper must both support this protocol.
- The helper checks the entire forward plan before the first move and checks each file again immediately before its rename. A changed file requires a fresh preview. Avoid concurrent writers. Directory handles constrain each rename and the OS rejects replacement atomically. Unsupported filesystems fail closed. A private per-folder lock serializes each batch, and a journal records intent and result around each rename. Recovery compares both names with the recorded fingerprint before deciding whether the rename completed.

## Isolated verification

Run `go test -p 1 ./internal/fileorganizer` from `apps/computer/local-daemon`. For a manual check, choose a new temporary folder containing copies of disposable files only. Try `a b.txt` and `a-b.txt` to trigger a collision. Exclude one and refresh. Edit the other after preview and verify the move stops. Preview again, move two files, then create a new file at one original name before undoing. Verify that the new file survives, the other original returns and retry restores only the outstanding item once its name is free.
