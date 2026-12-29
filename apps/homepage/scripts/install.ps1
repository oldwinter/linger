# LingerX Desktop one-line installer for Windows x64 (PowerShell 5.1 & 7).
# Usage: powershell -c "irm https://lingerx.oldwinter.top/install.ps1 | iex"
#
# Environment variables:
#   LINGERX_RELEASES_URL  Metadata host (default: https://lingerx.oldwinter.top)
#   LINGERX_MIRROR_URL    Optional HTTPS mirror prefix for GitHub downloads
#   LINGERX_VERSION       Optional pinned semver (e.g. 0.13.0 or v0.13.0)
#   LINGERX_INSTALL_DIR   Optional custom installation path
#   LINGERX_DRY_RUN       Set to 1 to print the verified install plan without writing

& {
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'

    # Ensure TLS 1.2+ on Windows PowerShell 5.1.
    try {
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
    } catch {
        # PowerShell 7+ manages TLS automatically.
    }

    function Write-LingerInfo {
        param([string]$Message)
        Write-Host ("[lingerx] " + $Message)
    }

    function Test-LoopbackHttp {
        param([string]$UrlText)
        if ([string]::IsNullOrEmpty($UrlText)) { return $false }
        return ($UrlText -cmatch '\Ahttp://(127\.0\.0\.1|localhost)(:[1-9][0-9]{0,4})?(/[A-Za-z0-9._:/-]*)?\z')
    }

    function Assert-SafeUrl {
        param(
            [string]$UrlText,
            [bool]$AllowLoopback,
            [string]$Label
        )
        if ([string]::IsNullOrEmpty($UrlText)) {
            throw ($Label + " is empty.")
        }
        # Strict whole-string whitelist anchored with \A...\z (never $, which matches trailing \n in .NET).
        $matchesHttps = ($UrlText -cmatch '\Ahttps://[A-Za-z0-9._:/-]+\z')
        $matchesLoopback = ($AllowLoopback -and (Test-LoopbackHttp -UrlText $UrlText))
        if (-not $matchesHttps -and -not $matchesLoopback) {
            if (-not $UrlText.StartsWith('https://')) {
                throw ($Label + " must use https:// (got: " + $UrlText + ").")
            }
            throw ("Invalid " + $Label + " (control bytes or unsafe characters rejected): " + $UrlText)
        }
        if ($UrlText.Contains('..')) {
            throw ("Invalid " + $Label + " (path traversal rejected): " + $UrlText)
        }
        $uri = $null
        if (-not [System.Uri]::TryCreate($UrlText, [System.UriKind]::Absolute, [ref]$uri)) {
            throw ("Invalid " + $Label + ": " + $UrlText)
        }
        if ([string]::IsNullOrEmpty($uri.Host) -or -not [string]::IsNullOrEmpty($uri.UserInfo)) {
            throw ($Label + " must have a valid host without embedded credentials.")
        }
        if ($uri.Scheme -eq 'https') {
            return $uri
        }
        if ($AllowLoopback -and $uri.Scheme -eq 'http' -and ($uri.Host -eq '127.0.0.1' -or $uri.Host -eq 'localhost')) {
            return $uri
        }
        throw ($Label + " must use https:// (got: " + $UrlText + ").")
    }

    function Get-FileSha256Hex {
        param([string]$FilePath)
        $sha = [System.Security.Cryptography.SHA256]::Create()
        $stream = [System.IO.File]::OpenRead($FilePath)
        try {
            $hashBytes = $sha.ComputeHash($stream)
            return ([System.BitConverter]::ToString($hashBytes).Replace('-', '').ToLowerInvariant())
        } finally {
            $stream.Dispose()
            $sha.Dispose()
        }
    }

    function Assert-SafeZipArchive {
        param([string]$ZipPath)
        Add-Type -AssemblyName System.IO.Compression.FileSystem
        $archive = [System.IO.Compression.ZipFile]::OpenRead($ZipPath)
        try {
            if ($archive.Entries.Count -eq 0) {
                throw "Downloaded ZIP archive is empty."
            }
            foreach ($entry in $archive.Entries) {
                $name = $entry.FullName
                if ($name.StartsWith('/') -or $name.StartsWith('\') -or $name -match '^[A-Za-z]:') {
                    throw ("Refusing archive with absolute entry path: " + $name)
                }
                $segments = $name -split '[/\\]'
                foreach ($seg in $segments) {
                    if ($seg -eq '..') {
                        throw ("Refusing archive with path traversal entry: " + $name)
                    }
                }
            }
        } finally {
            $archive.Dispose()
        }
    }

    function Broadcast-EnvironmentChange {
        $sig = @'
[DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
public static extern IntPtr SendMessageTimeoutW(
    IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam,
    uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);
'@
        try {
            if (-not ('LingerXNative.User32' -as [type])) {
                Add-Type -Namespace 'LingerXNative' -Name 'User32' -MemberDefinition $sig -ErrorAction Stop | Out-Null
            }
            $result = [UIntPtr]::Zero
            [void][LingerXNative.User32]::SendMessageTimeoutW(
                [IntPtr]0xffff,
                [uint32]0x001A,
                [UIntPtr]::Zero,
                'Environment',
                [uint32]0x0002,
                [uint32]5000,
                [ref]$result
            )
        } catch {
            # Non-fatal if user32 broadcast is unavailable in restricted sessions.
        }
    }

    function Ensure-UserPathEntry {
        param([string]$BinDir)
        $cleanBin = $BinDir.Trim()
        if ([string]::IsNullOrEmpty($cleanBin)) { return $false }
        $targetNorm = $cleanBin.TrimEnd('\', '/').ToLowerInvariant()
        $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $true)
        if ($null -eq $key) {
            throw "Failed to open HKCU\Environment registry key."
        }
        try {
            $raw = [string]$key.GetValue('Path', '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
            $parts = @()
            if (-not [string]::IsNullOrEmpty($raw)) {
                foreach ($part in $raw.Split(';')) {
                    $trimmed = $part.Trim()
                    if ([string]::IsNullOrEmpty($trimmed)) { continue }
                    if ($trimmed.TrimEnd('\', '/').ToLowerInvariant() -eq $targetNorm) {
                        return $false
                    }
                    $parts += $trimmed
                }
            }
            $parts += $cleanBin
            $next = ($parts -join ';')
            $key.SetValue('Path', $next, [Microsoft.Win32.RegistryValueKind]::ExpandString)
        } finally {
            $key.Close()
        }
        Broadcast-EnvironmentChange
        return $true
    }

    function Set-RegistryDefaultAndValues {
        param(
            [string]$SubKey,
            [hashtable]$StringValues,
            [hashtable]$DwordValues
        )
        $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey($SubKey)
        if ($null -eq $key) {
            throw ("Failed to create registry key HKCU\" + $SubKey)
        }
        try {
            if ($null -ne $StringValues) {
                foreach ($entry in $StringValues.GetEnumerator()) {
                    $key.SetValue([string]$entry.Key, [string]$entry.Value, [Microsoft.Win32.RegistryValueKind]::String)
                }
            }
            if ($null -ne $DwordValues) {
                foreach ($entry in $DwordValues.GetEnumerator()) {
                    $key.SetValue([string]$entry.Key, [int]$entry.Value, [Microsoft.Win32.RegistryValueKind]::DWord)
                }
            }
        } finally {
            $key.Close()
        }
    }

    # 1. Detect Windows architecture accurately even under 32-bit WOW64 PowerShell.
    $arch = $env:PROCESSOR_ARCHITEW6432
    if ([string]::IsNullOrWhiteSpace($arch)) {
        $arch = $env:PROCESSOR_ARCHITECTURE
    }
    if ($arch -ne 'AMD64') {
        throw ("Unsupported Windows architecture '" + $arch + "'. LingerX Desktop currently supports Windows x64 (AMD64).")
    }

    # 2. Resolve and validate environment overrides (validate raw values before trimming trailing slashes).
    $rawReleasesUrl = if ([string]::IsNullOrEmpty($env:LINGERX_RELEASES_URL)) {
        'https://lingerx.oldwinter.top'
    } else {
        $env:LINGERX_RELEASES_URL
    }
    $allowLoopback = Test-LoopbackHttp -UrlText $rawReleasesUrl
    [void](Assert-SafeUrl -UrlText $rawReleasesUrl -AllowLoopback $allowLoopback -Label 'LINGERX_RELEASES_URL')
    $releasesUrl = $rawReleasesUrl.TrimEnd('/')

    $mirrorUrl = ''
    if (-not [string]::IsNullOrEmpty($env:LINGERX_MIRROR_URL)) {
        [void](Assert-SafeUrl -UrlText $env:LINGERX_MIRROR_URL -AllowLoopback $false -Label 'LINGERX_MIRROR_URL')
        $mirrorUrl = $env:LINGERX_MIRROR_URL.TrimEnd('/')
    }

    $cleanVer = ''
    $metadataUrl = $releasesUrl + '/latest.json'
    if (-not [string]::IsNullOrEmpty($env:LINGERX_VERSION)) {
        $cleanVer = $env:LINGERX_VERSION
        if ($cleanVer.StartsWith('v')) {
            $cleanVer = $cleanVer.Substring(1)
        }
        if ($cleanVer -cnotmatch '\A\d+\.\d+\.\d+(-[0-9A-Za-z][0-9A-Za-z.-]*)?\z' -or $cleanVer.Contains('..')) {
            throw ("Invalid LINGERX_VERSION (expected semver like 0.13.0 or v0.13.0): " + $env:LINGERX_VERSION)
        }
        $metadataUrl = $releasesUrl + '/latest.json?version=v' + $cleanVer
    }

    $installDir = if (-not [string]::IsNullOrWhiteSpace($env:LINGERX_INSTALL_DIR)) {
        $env:LINGERX_INSTALL_DIR.Trim()
    } elseif (-not [string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
        Join-Path (Join-Path $env:LOCALAPPDATA 'Programs') 'LingerX'
    } else {
        Join-Path (Join-Path $env:USERPROFILE 'AppData\Local\Programs') 'LingerX'
    }

    $dryRunRaw = if ($null -ne $env:LINGERX_DRY_RUN) { $env:LINGERX_DRY_RUN.Trim().ToLowerInvariant() } else { '' }
    $isDryRun = ($dryRunRaw -eq '1' -or $dryRunRaw -eq 'true' -or $dryRunRaw -eq 'yes')

    $curlCmd = Get-Command 'curl.exe' -ErrorAction SilentlyContinue
    if ($null -eq $curlCmd) {
        throw "curl.exe is required (included with Windows 10 1803+ and Windows 11)."
    }
    $curlExe = $curlCmd.Source

    # 3. Fetch verified release metadata from /latest.json directly into memory (zero disk writes during dry-run).
    $workDir = $null
    try {
        $metaHost = ([System.Uri]$metadataUrl).Authority
        Write-LingerInfo ("Fetching release metadata from " + $metaHost + " ...")
        $rawMetadata = @(& $curlExe -fsSL --retry 3 --retry-delay 2 $metadataUrl)
        if ($LASTEXITCODE -ne 0) {
            throw ("curl.exe failed to fetch metadata from " + $metadataUrl + " (exit code " + $LASTEXITCODE + ").")
        }
        $metadataJson = [string]::Join("`n", [string[]]$rawMetadata)
        if ([string]::IsNullOrWhiteSpace($metadataJson)) {
            throw ("Release metadata response from " + $metadataUrl + " was empty.")
        }

        $meta = $metadataJson | ConvertFrom-Json
        $version = [string]$meta.version
        if ($version -cnotmatch '\A\d+\.\d+\.\d+(-[0-9A-Za-z][0-9A-Za-z.-]*)?\z') {
            throw ("Release metadata returned invalid version: " + $version)
        }
        if ($cleanVer -and $version -cne $cleanVer) {
            throw ("Requested v" + $cleanVer + " but release metadata returned v" + $version)
        }
        $assetUrl = [string]$meta.windows_x86_64_url
        if ([string]::IsNullOrEmpty($assetUrl)) {
            throw "Release metadata does not include windows_x86_64_url."
        }
        $expectedSha = ([string]$meta.windows_x86_64_sha256).ToLowerInvariant()
        $assetSize = $meta.windows_x86_64_size

        [void](Assert-SafeUrl -UrlText $assetUrl -AllowLoopback $allowLoopback -Label 'asset URL')
        if ($expectedSha -cnotmatch '\A[0-9a-f]{64}\z') {
            throw "Release metadata is missing a valid SHA-256 digest for windows-x86_64."
        }

        $downloadUrl = $assetUrl
        if (-not [string]::IsNullOrEmpty($mirrorUrl) -and $assetUrl.StartsWith('https://github.com/')) {
            $downloadUrl = $mirrorUrl + '/' + $assetUrl
        }
        $downloadHost = ([System.Uri]$downloadUrl).Authority
        if (-not [string]::IsNullOrEmpty($mirrorUrl)) {
            Write-LingerInfo ("Mirror active; download host: " + $downloadHost)
        }

        # 4. Dry-run exits cleanly after printing the full transparent install plan.
        if ($isDryRun) {
            Write-Host "LingerX install plan (dry run - no files will be modified):"
            Write-Host ("  Version:      v" + $version)
            Write-Host "  Target:       windows-x86_64"
            Write-Host ("  Download URL: " + $downloadUrl)
            Write-Host ("  Download host:" + $downloadHost)
            Write-Host ("  Size (bytes): " + $assetSize)
            Write-Host ("  SHA-256:      " + $expectedSha)
            Write-Host ("  Install path: " + $installDir)
            Write-Host ("  User data:    " + (Join-Path $env:USERPROFILE '.lingerx') + " (preserved untouched)")
            return
        }

        # 5. Create temporary staging directory only after dry-run check, then download & verify SHA-256 fail-closed.
        $workDir = Join-Path ([System.IO.Path]::GetTempPath()) ("lingerx-install-" + [System.Guid]::NewGuid().ToString('N'))
        New-Item -ItemType Directory -Path $workDir -Force | Out-Null

        $zipPath = Join-Path $workDir ("LingerX-" + $version + "-windows-x64-portable.zip")
        Write-LingerInfo ("Downloading LingerX v" + $version + " (windows-x86_64) from " + $downloadHost + " ...")
        & $curlExe -fSL --retry 3 --retry-delay 2 -o $zipPath $downloadUrl
        if ($LASTEXITCODE -ne 0) {
            throw ("curl.exe failed to download " + $downloadUrl + " (exit code " + $LASTEXITCODE + ").")
        }

        $actualSha = Get-FileSha256Hex -FilePath $zipPath
        if ($actualSha -ne $expectedSha) {
            throw ("SHA-256 verification failed (expected " + $expectedSha + ", got " + $actualSha + "); aborting without installing.")
        }
        Write-LingerInfo ("SHA-256 verified (" + $actualSha + ").")

        # 6. Validate archive entries against traversal, then extract via System32\tar.exe (fallback Expand-Archive).
        Assert-SafeZipArchive -ZipPath $zipPath

        $extractDir = Join-Path $workDir 'extract'
        New-Item -ItemType Directory -Path $extractDir -Force | Out-Null

        $tarExe = Join-Path $env:SystemRoot 'System32\tar.exe'
        $extracted = $false
        if (Test-Path -LiteralPath $tarExe) {
            & $tarExe -xf $zipPath -C $extractDir
            if ($LASTEXITCODE -eq 0) {
                $extracted = $true
            }
        }
        if (-not $extracted) {
            Remove-Item -LiteralPath $extractDir -Recurse -Force -ErrorAction SilentlyContinue
            New-Item -ItemType Directory -Path $extractDir -Force | Out-Null
            Expand-Archive -LiteralPath $zipPath -DestinationPath $extractDir -Force
        }

        # Support both flat ZIP root (LingerX.exe) and single top-level folder wrapper (LingerX\LingerX.exe).
        $stagedRoot = $null
        if (Test-Path -LiteralPath (Join-Path $extractDir 'LingerX.exe')) {
            $stagedRoot = $extractDir
        } else {
            $topDirs = @(Get-ChildItem -LiteralPath $extractDir -Directory)
            foreach ($dir in $topDirs) {
                if (Test-Path -LiteralPath (Join-Path $dir.FullName 'LingerX.exe')) {
                    $stagedRoot = $dir.FullName
                    break
                }
            }
        }
        if ($null -eq $stagedRoot) {
            throw "Extracted archive does not contain LingerX.exe."
        }

        # 7. Graceful stop of existing instance + atomic rename-to-.old swap.
        $existingExe = Join-Path $installDir 'LingerX.exe'
        if (Test-Path -LiteralPath $existingExe) {
            try {
                Start-Process -FilePath $existingExe -ArgumentList '--quit', '--keep-services' -WindowStyle Hidden -Wait -ErrorAction SilentlyContinue
            } catch {
                # Best-effort graceful stop before rename-to-.old upgrade.
            }
        }

        $parentDir = Split-Path -Parent $installDir
        if (-not [string]::IsNullOrEmpty($parentDir) -and -not (Test-Path -LiteralPath $parentDir)) {
            New-Item -ItemType Directory -Path $parentDir -Force | Out-Null
        }

        $stageSibling = $installDir + '.new.' + $PID
        $oldBackup = $installDir + '.old'
        if (Test-Path -LiteralPath $stageSibling) {
            Remove-Item -LiteralPath $stageSibling -Recurse -Force
        }
        if (Test-Path -LiteralPath $oldBackup) {
            Remove-Item -LiteralPath $oldBackup -Recurse -Force -ErrorAction SilentlyContinue
            if (Test-Path -LiteralPath $oldBackup) {
                $oldBackup = $installDir + '.old.' + $PID
            }
        }

        try {
            Move-Item -LiteralPath $stagedRoot -Destination $stageSibling -ErrorAction Stop
        } catch {
            # Cross-volume TEMP -> installDir fallback.
            Copy-Item -LiteralPath $stagedRoot -Destination $stageSibling -Recurse -Force
        }

        $hadExisting = Test-Path -LiteralPath $installDir
        if ($hadExisting) {
            Move-Item -LiteralPath $installDir -Destination $oldBackup
        }
        try {
            Move-Item -LiteralPath $stageSibling -Destination $installDir
        } catch {
            if ($hadExisting -and (Test-Path -LiteralPath $oldBackup) -and -not (Test-Path -LiteralPath $installDir)) {
                Move-Item -LiteralPath $oldBackup -Destination $installDir -ErrorAction SilentlyContinue
            }
            throw
        }
        if ($hadExisting -and (Test-Path -LiteralPath $oldBackup)) {
            Remove-Item -LiteralPath $oldBackup -Recurse -Force -ErrorAction SilentlyContinue
        }

        # 8. Write CLI wrappers (bin\lingerx.cmd & bin\linger.cmd) and per-user uninstaller.
        $exePath = Join-Path $installDir 'LingerX.exe'
        $binDir = Join-Path $installDir 'bin'
        New-Item -ItemType Directory -Path $binDir -Force | Out-Null
        $cmdWrapper = "@echo off`r`nsetlocal DisableDelayedExpansion`r`n`"%~dp0..\resources\computer\linger-computer-daemon.exe`" cli %*`r`n"
        [System.IO.File]::WriteAllText((Join-Path $binDir 'lingerx.cmd'), $cmdWrapper, [System.Text.Encoding]::ASCII)
        [System.IO.File]::WriteAllText((Join-Path $binDir 'linger.cmd'), $cmdWrapper, [System.Text.Encoding]::ASCII)

        $uninstallScriptPath = Join-Path $installDir 'uninstall-lingerx.cmd'
        $removePathPs = '$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey(''Environment'', $true); if ($k) { $raw = [string]$k.GetValue(''Path'', '''', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); $target = $env:LINGERX_BIN_DIR.Trim().TrimEnd(''\'',''/'').ToLowerInvariant(); $kept = @($raw.Split('';'') | Where-Object { $_ -ne '''' -and $_.Trim().TrimEnd(''\'',''/'').ToLowerInvariant() -ne $target }); $next = $kept -join '';''; if ($next -ne $raw) { $k.SetValue(''Path'', $next, [Microsoft.Win32.RegistryValueKind]::ExpandString) }; $k.Close() }'
        $uninstallLines = @(
            '@echo off',
            'setlocal DisableDelayedExpansion',
            'set "INSTALL_DIR=%~dp0"',
            'if "%INSTALL_DIR:~-1%"=="\" set "INSTALL_DIR=%INSTALL_DIR:~0,-1%"',
            'if exist "%INSTALL_DIR%\LingerX.exe" (',
            '  "%INSTALL_DIR%\LingerX.exe" --quit --keep-services >nul 2>&1',
            ')',
            'reg delete "HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\LingerX" /f >nul 2>&1',
            'reg delete "HKCU\Software\Classes\lingerx" /f >nul 2>&1',
            'reg delete "HKCU\Software\Classes\linger" /f >nul 2>&1',
            'reg delete "HKCU\Software\Microsoft\Windows\CurrentVersion\Run" /v "dev.oldwinter.lingerx.desktop" /f >nul 2>&1',
            'set "LINGERX_BIN_DIR=%INSTALL_DIR%\bin"',
            ('powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command "' + $removePathPs + '" >nul 2>&1'),
            'del /f /q "%APPDATA%\Microsoft\Windows\Start Menu\Programs\LingerX.lnk" >nul 2>&1',
            'set "LINGERX_UNINSTALL_DIR=%INSTALL_DIR%"',
            'cd /d "%TEMP%" >nul 2>&1',
            'start "" /b cmd /d /s /c "for /L %%i in (1,1,10) do (ping -n 2 127.0.0.1 >nul 2>&1 & rmdir /s /q "%%LINGERX_UNINSTALL_DIR%%" 2>nul & if not exist "%%LINGERX_UNINSTALL_DIR%%" exit /b 0)"'
        )
        [System.IO.File]::WriteAllText($uninstallScriptPath, (($uninstallLines -join "`r`n") + "`r`n"), [System.Text.Encoding]::ASCII)

        # 9. Register HKCU Uninstall entry, lingerx:// & linger:// protocols, Start Menu shortcut, and User PATH.
        $uninstallCmd = 'cmd.exe /c "' + $uninstallScriptPath + '"'
        Set-RegistryDefaultAndValues `
            -SubKey 'Software\Microsoft\Windows\CurrentVersion\Uninstall\LingerX' `
            -StringValues @{
                DisplayName          = 'LingerX'
                DisplayVersion       = $version
                Publisher            = 'LingerX'
                InstallLocation      = $installDir
                DisplayIcon          = $exePath
                UninstallString      = $uninstallCmd
                QuietUninstallString = $uninstallCmd
            } `
            -DwordValues @{
                NoModify = 1
                NoRepair = 1
            }

        foreach ($proto in @(
            @{ Scheme = 'lingerx'; Description = 'URL:LingerX Protocol' },
            @{ Scheme = 'linger'; Description = 'URL:Linger Protocol' }
        )) {
            $classRoot = 'Software\Classes\' + $proto.Scheme
            Set-RegistryDefaultAndValues -SubKey $classRoot -StringValues @{ '' = $proto.Description; 'URL Protocol' = '' } -DwordValues $null
            Set-RegistryDefaultAndValues -SubKey ($classRoot + '\DefaultIcon') -StringValues @{ '' = ($exePath + ',0') } -DwordValues $null
            Set-RegistryDefaultAndValues -SubKey ($classRoot + '\shell\open\command') -StringValues @{ '' = ('"' + $exePath + '" -- "%1"') } -DwordValues $null
        }

        if (-not [string]::IsNullOrWhiteSpace($env:APPDATA)) {
            $startMenuPrograms = Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs'
            New-Item -ItemType Directory -Path $startMenuPrograms -Force | Out-Null
            $lnkPath = Join-Path $startMenuPrograms 'LingerX.lnk'
            $wsh = New-Object -ComObject WScript.Shell
            $shortcut = $wsh.CreateShortcut($lnkPath)
            $shortcut.TargetPath = $exePath
            $shortcut.WorkingDirectory = $installDir
            $shortcut.IconLocation = $exePath
            $shortcut.Save()
        }

        [void](Ensure-UserPathEntry -BinDir $binDir)

        Write-LingerInfo ("Installed LingerX v" + $version + " to " + $installDir + " (user data in %USERPROFILE%\.lingerx preserved).")
        Write-LingerInfo "Launch LingerX from the Start Menu or run: lingerx"
    } finally {
        if ($workDir -and (Test-Path -LiteralPath $workDir)) {
            Remove-Item -LiteralPath $workDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}
