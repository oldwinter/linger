# LingerX macOS migration tab check

Run from the fork root in an unlocked local GUI session with an existing
Accessibility grant, Swift and `/usr/bin/perl` installed. The Perl launcher
creates a private process group so the check can verify cleanup after an
Electron failure. Use the normal frozen workspace install and
`pnpm --filter @linger/desktop electron:install` for the pinned binary. The
check itself performs no installs or permission requests.

```sh
swift scripts/acceptance/lingerx-mac-tabs/check.swift --self-test
node scripts/acceptance/lingerx-mac-tabs/electron.mjs --self-test
swift scripts/acceptance/lingerx-mac-tabs/check.swift
```

The `--self-test` commands run without launching Electron or touching native
AX. They verify rejection of missing trust, missing GUI, wrong or dead
processes, stale AX read and AXPress error classification, Perl process-group
setup and fallback cleanup, exit-code precedence on cleanup failures, and
Electron lifecycle, ack-timeout, and hit-test exit classification. The third
command briefly focuses its own Electron window. Leave it focused. Exit 0
requires every native and DOM check and clean shutdown. Exit 1 reports a failed
check, child signal (with its signal number), or cleanup failure. Exit 2 means
**unverified**, including when ownership, sandbox, focus, interruption, ack
timeout or window identity cannot be confirmed.

This mounts the real English Data & Migration page and both views without
product CSS, using an in-memory router and seven synthetic Agents. It checks
a plain button via AXPress, keyboard focus versus selection, filter and clear,
AXPress on Import, and mouse clicks on both tabs. Keys and clicks target the
owned WebContents. The Swift parent only reads its verified child's AX tree
and presses the two allowlisted controls. No file selection, transfer,
native attribute writes, saved tree or desktop capture.

This covers safe interactions related to [#2069](https://github.com/oldwinter/linger/issues/2069).
It does not exercise the reported attribute write, the packaged app or crash
recovery. A pass cannot establish that the crash is fixed.
