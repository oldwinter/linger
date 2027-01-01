# Local Installation Windows Security and Private Paths

Verbatim reference extracted from `packages/local-installation/AGENTS.md` covering `windowsPrivatePath`, `windowsPrivateLocation`, daemon/PowerShell workers, `atomicPrivate`, Windows PostgreSQL token/manifests, and kit file permissions.

On Windows `windowsPrivatePath` makes a private target strictly owner-only with
a protected DACL (`owner + SYSTEM` FullControl), rejecting UNC paths, reparse
points/links on the target or any existing ancestor directory
(`UNSAFE_PARENT_LINK`), foreign target ownership (accepting
`BUILTIN\Administrators` when the current user is an administrator via active
or UAC-linked token), inherited access, and shared access on the target itself.
Ancestor directories are checked only for links/reparse points and container
type, not ancestor ownership or ACLs, so nested folders on Windows data drives
such as `D:\program\Linger` are accepted. The Daemon's `privatefs` follows the
same policy while holding ancestor directory handles open without
`FILE_SHARE_DELETE` during target open to prevent concurrent rename races.
`windowsPrivateLocation` runs the same check non-destructively without creating
folders or changing ACLs. When `linger-computer-daemon.exe` is available,
Windows private-path validation (`validate-private-path`) and process/listener
snapshots (`process-snapshot`) run through a persistent NDJSON
`linger-computer-daemon.exe platform --worker` process (stripping
`LINGER_NATIVE_PROCESS_LEASE` and automatically falling back to the persistent
PowerShell worker / `netstat.exe` when the daemon binary is absent or older).
The PowerShell fallback script checks
`$ExecutionContext.SessionState.LanguageMode` first, emits Win32 P/Invoke stubs
in memory via `Reflection.Emit` instead of compiling C# through `Add-Type`, and
reports the offending ancestor path or SID or sanitized exception/worker
diagnostics (never raw stderr prose). A refusal leaves the installer as its
code and reason (`windowsPrivateRefusal`, keeping legacy parent-owner/access
reason codes recognized for backward-compatible parsing), never as its words:
in the `startFailure` line on stdout when the installer manager cannot start,
in the `--user-keys` outcome, and in the `--inspect` failure outcome
(`inspectSetup` propagates the `WINDOWS_PRIVATE_PATH_UNSAFE` refusal instead of
wrapping it as `LOCALMODELS_SETUP_UNAVAILABLE`). Repair skips propagation when
the protected DACL already grants inheritable FullControl to the owner and
SYSTEM on a directory, or FullControl to both on a file. Private paths with
partial rights still receive the full repair. Rewriting a directory DACL
propagates to its existing children and can time out on a large cache tree.

Launch the fixed private-path scripts with PowerShell `-Command`. Encoding
the whole script lengthens the Windows command line and can stall startup.
Keep paths and operation parameters in the JSON sent over stdin only.

`atomicPrivate` closes and removes its temporary file on failed writes or
syncs as well as failed publication. A failed replacement keeps the previous
private file available, without leaving partial configuration copies behind.

On Windows `postgres.exe` refuses a token with Administrators enabled. When
the installer runs elevated (Run as administrator, the built-in
Administrator), its supervisor starts `postgres` through a fixed PowerShell
program (`windows-restricted-token.ts`) from a copy of its own token with
Administrators and Power Users disabled, as `pg_ctl` does; `initdb` already
does this itself. The wrapper creates `postgres` suspended, assigns it to an
anonymous non-inheritable Win32 Job Object configured with
`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` (no breakaway) before resuming, and calls
`TerminateJobObject` in `finally`, so stopping the wrapper atomically cleans up
`postgres` and every forked backend grandchild without PPID-snapshot races.
`postgres` stays the supervisor's descendant, so its lease
tree, log and stop work as before. What an elevated process creates is owned
by Administrators; `windowsPrivatePath` accepts that owner as well as the
user when the user is an administrator (Administrators enabled in the token
or in the elevated token UAC links to it, as Git for Windows decides), since
an administrator can take ownership of any file. A standard user is refused.

On Windows the installer stages UTF-8 application manifests beside the bundled
PostgreSQL tools before recording their file hashes. This lets `initdb`
relaunch itself and start `postgres` when the profile path contains characters
outside the system code page. This copy uses the `<archive digest>-utf8`
component directory so older installers can still verify their own cache.
Both copies use the same instance data directory and the same executable path
in the supervisor's configuration hash. A matching live server keeps its
connections during the upgrade. Its next start uses the UTF-8 copy.

On Linux, bundled and downloaded kits are owner-writable: `0700` for
folders and executables, `0600` for other files. Setup and quit reopen sealed
kit versions under the publication lock without removing older interpreters.
An inaccessible retained kit does not block setup or quit; if setup holds the
lock, quit verifies the pinned kit without changing its permissions or stamps.
Keep source mtimes in sync with shipped CPython
timestamp caches: isolated Python children ignore `PYTHONDONTWRITEBYTECODE`
and would otherwise replace verified bytecode. macOS kits remain read-only.

Verified Windows kit files carry the read-only attribute before publication or
reuse so Python children cannot replace their checked bytecode. The separate
model data and tool state remain writable. Setup can replace a damaged kit
from its pinned archive; quit and uninstall do not download or execute a kit
that fails verification.
