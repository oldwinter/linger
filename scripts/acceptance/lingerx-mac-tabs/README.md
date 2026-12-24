# LingerX macOS migration selector check

Run from the fork root in an unlocked local GUI session with an existing
Accessibility grant, Swift and `/usr/bin/perl` installed. The Perl launcher
creates a private process group so the check can verify cleanup after an
Electron failure. Use the normal frozen workspace install and
`pnpm --filter @linger/desktop electron:install` for the pinned binary. The
check itself performs no installs or permission requests.

```sh
swift scripts/acceptance/lingerx-mac-tabs/check.swift --self-test
node scripts/acceptance/lingerx-mac-tabs/electron.mjs --self-test
git rev-parse HEAD
git status --short
swift scripts/acceptance/lingerx-mac-tabs/check.swift
```

The `--self-test` commands run without launching Electron or touching native
AX. They verify rejection of missing trust, missing GUI, wrong or dead
processes, writable or unconfirmed AXValue, stale AX read and AXPress error
classification, Perl process-group setup and fallback cleanup, exit-code
precedence on cleanup failures, and
Electron lifecycle, ack-timeout, and hit-test exit classification. Keep the
Git revision and working tree status with the native log. The last command
briefly focuses its own Electron window. Leave it focused. Exit 0
requires every native and DOM check and clean shutdown. Exit 1 reports a failed
check, child signal (with its signal number), or cleanup failure. Exit 2 means
**unverified**, including when ownership, sandbox, focus, interruption, ack
timeout or window identity cannot be confirmed.

The fixture exposes only the read-only Desktop preload field
`window.lingerDesktop.platform = "darwin"`. It mounts the real English Data &
Migration page without product CSS using an in-memory router and seven
synthetic Agents. A missing Desktop marker or browser tab selector fails the
check. The native parent requires one named AXGroup with two enabled AXButtons.
Only the current view has `AXARIACurrent=page`. Both AXValue capability queries
must succeed and report read-only. The current page marker avoids Chromium's
temporary reversal of a toggle's checked state on repeated AXPress.

Tab and Shift-Tab move focus independently of selection. Enter, Space, mouse
clicks and native AXPress switch views. Escape clears a no-match filter and
restores seven checked rows. On each view, the parent repeats AXPress on the
focused current button and immediately checks both native states and focus.
The renderer must receive the additional click. The page, selection and focus
are checked again after delivery and after 500 ms.

Keys and mouse events target only the owned WebContents. The parent reads
only its verified child's AX tree and presses only Control, Import and Export.
No file selection, transfer, native attribute writes, saved tree or desktop capture.

This covers safe interactions related to [#2069](https://github.com/oldwinter/linger/issues/2069).
It does not exercise the reported attribute write, the packaged app or crash
recovery. A pass cannot establish that the crash is fixed.
