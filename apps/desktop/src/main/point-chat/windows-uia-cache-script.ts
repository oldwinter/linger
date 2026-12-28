export function buildWindowsUiaPowerShellScript(csharpSource: string): string {
  const safeSource = csharpSource.replace(/\r\n/g, "\n").trim();
  return (
    String.raw`& {
[Console]::InputEncoding = [System.Text.Encoding]::UTF8
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
try {
  [void][System.Reflection.Assembly]::Load('WindowsBase, Version=4.0.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35')
  [void][System.Reflection.Assembly]::Load('UIAutomationClient, Version=4.0.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35')
  [void][System.Reflection.Assembly]::Load('UIAutomationTypes, Version=4.0.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35')
  [void][System.Reflection.Assembly]::Load('System.Security, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a')
} catch {
  Add-Type -AssemblyName WindowsBase
  Add-Type -AssemblyName UIAutomationClient
  Add-Type -AssemblyName UIAutomationTypes
  Add-Type -AssemblyName System.Security
}
$src = @'
` +
    safeSource +
    String.raw`
'@
$sigEntropy = [System.Text.Encoding]::UTF8.GetBytes('linger-point-chat-uia-sig-v1')
$currentUserSidObj = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$currentUserSid = $currentUserSidObj.Value
$systemSidObj = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-18')
$adminsSidObj = New-Object System.Security.Principal.SecurityIdentifier('S-1-5-32-544')
$trustedSids = @($currentUserSid, 'S-1-5-18', 'S-1-5-32-544')
$untrustedWriteMask = [int64](
  ([int64][System.Security.AccessControl.FileSystemRights]::Write) -bor
  ([int64][System.Security.AccessControl.FileSystemRights]::Modify) -bor
  ([int64][System.Security.AccessControl.FileSystemRights]::Delete) -bor
  ([int64][System.Security.AccessControl.FileSystemRights]::DeleteSubdirectoriesAndFiles) -bor
  ([int64][System.Security.AccessControl.FileSystemRights]::ChangePermissions) -bor
  ([int64][System.Security.AccessControl.FileSystemRights]::TakeOwnership) -bor
  ([int64][System.Security.AccessControl.FileSystemRights]::FullControl) -bor
  0x10000000L -bor
  0x40000000L -bor
  0x02000000L
)

function Test-SafePathNoReparse([string]$targetPath) {
  if ([string]::IsNullOrWhiteSpace($targetPath)) { return $false }
  if ($targetPath -match '[\x00-\x1F\x7F]') { return $false }
  if ($targetPath -match '^[\\/]{2}') { return $false }
  if ($targetPath -notmatch '^[A-Za-z]:[\\/]') { return $false }
  if ($targetPath.IndexOf(':', 2) -ge 0) { return $false }
  $parts = $targetPath -split '[\\/]'
  foreach ($part in $parts) {
    if ($part -eq '..') { return $false }
  }
  try {
    $full = [System.IO.Path]::GetFullPath($targetPath)
  } catch {
    return $false
  }
  if ($full -match '^[\\/]{2}') { return $false }
  if ($full -notmatch '^[A-Za-z]:\\') { return $false }
  if ($full.IndexOf(':', 2) -ge 0) { return $false }
  $cur = $full
  while (-not [string]::IsNullOrEmpty($cur)) {
    if ([System.IO.File]::Exists($cur) -or [System.IO.Directory]::Exists($cur)) {
      try {
        $attr = [System.IO.File]::GetAttributes($cur)
        if (($attr -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { return $false }
      } catch {
        return $false
      }
    }
    $parent = [System.IO.Path]::GetDirectoryName($cur)
    if ($parent -eq $cur) { break }
    $cur = $parent
  }
  return $true
}

function Test-TrustedSecurity([System.Security.AccessControl.FileSystemSecurity]$sec, [bool]$requireProtected) {
  if ($null -eq $sec) { return $false }
  try {
    if ($requireProtected -and (-not $sec.AreAccessRulesProtected)) { return $false }
    $ownerSid = $sec.GetOwner([System.Security.Principal.SecurityIdentifier]).Value
    if ($ownerSid -notin $trustedSids) { return $false }
    foreach ($rule in $sec.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])) {
      if ($rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) { continue }
      $sid = $rule.IdentityReference.Value
      if ($sid -notin $trustedSids) {
        if ($requireProtected) { return $false }
        $rightsBits = ([int64]([int]$rule.FileSystemRights)) -band 0xFFFFFFFFL
        if (($rightsBits -band $untrustedWriteMask) -ne 0) { return $false }
      }
    }
    return $true
  } catch {
    return $false
  }
}

function New-PrivateDirSecurity {
  $inherit = [System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit
  $prop = [System.Security.AccessControl.PropagationFlags]::None
  $allow = [System.Security.AccessControl.AccessControlType]::Allow
  $rights = [System.Security.AccessControl.FileSystemRights]::FullControl
  $acl = New-Object System.Security.AccessControl.DirectorySecurity
  $acl.SetAccessRuleProtection($true, $false)
  $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($currentUserSidObj, $rights, $inherit, $prop, $allow)))
  $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($systemSidObj, $rights, $inherit, $prop, $allow)))
  $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($adminsSidObj, $rights, $inherit, $prop, $allow)))
  return $acl
}

function New-PrivateFileSecurity {
  $allow = [System.Security.AccessControl.AccessControlType]::Allow
  $rights = [System.Security.AccessControl.FileSystemRights]::FullControl
  $acl = New-Object System.Security.AccessControl.FileSecurity
  $acl.SetAccessRuleProtection($true, $false)
  $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($currentUserSidObj, $rights, $allow)))
  $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($systemSidObj, $rights, $allow)))
  $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($adminsSidObj, $rights, $allow)))
  return $acl
}

function Set-PrivateDirAcl([string]$dirPath) {
  [System.IO.Directory]::SetAccessControl($dirPath, (New-PrivateDirSecurity))
}

function Set-PrivateFileAcl([string]$filePath) {
  [System.IO.File]::SetAccessControl($filePath, (New-PrivateFileSecurity))
}

function Ensure-PrivateCacheDir([string]$dirPath) {
  if (-not (Test-SafePathNoReparse $dirPath)) { return $false }
  try {
    $existed = [System.IO.Directory]::Exists($dirPath)
    if ($existed) {
      $existingAcl = [System.IO.Directory]::GetAccessControl($dirPath)
      if (-not (Test-TrustedSecurity $existingAcl $false)) { return $false }
      if (-not (Test-TrustedSecurity $existingAcl $true)) {
        Set-PrivateDirAcl $dirPath
      }
    } else {
      [void][System.IO.Directory]::CreateDirectory($dirPath, (New-PrivateDirSecurity))
      if (-not (Test-SafePathNoReparse $dirPath)) { return $false }
    }
    if (-not (Test-SafePathNoReparse $dirPath)) { return $false }
    $verifiedAcl = [System.IO.Directory]::GetAccessControl($dirPath)
    return (Test-TrustedSecurity $verifiedAcl $true)
  } catch {
    return $false
  }
}

function Get-Sha256Hex([byte[]]$bytes) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    return [System.BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '').ToLowerInvariant()
  } finally {
    $sha.Dispose()
  }
}

function Read-PrivateFileBytesSingleHandle([string]$filePath, [int]$minBytes, [int]$maxBytes) {
  if (-not [System.IO.File]::Exists($filePath)) { return $null }
  if (-not (Test-SafePathNoReparse $filePath)) { return $null }
  $fs = $null
  try {
    $attr = [System.IO.File]::GetAttributes($filePath)
    if (($attr -band [System.IO.FileAttributes]::Directory) -ne 0) { return $null }
    if (($attr -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { return $null }
    $fs = New-Object System.IO.FileStream($filePath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)
    if (-not (Test-TrustedSecurity ($fs.GetAccessControl()) $true)) { return $null }
    $len = $fs.Length
    if ($len -lt $minBytes -or $len -gt $maxBytes) { return $null }
    $buf = New-Object byte[] ([int]$len)
    $offset = 0
    while ($offset -lt $buf.Length) {
      $read = $fs.Read($buf, $offset, $buf.Length - $offset)
      if ($read -le 0) { return $null }
      $offset += $read
    }
    if (-not (Test-SafePathNoReparse $filePath)) { return $null }
    return ,$buf
  } catch {
    return $null
  } finally {
    if ($null -ne $fs) {
      try { $fs.Dispose() } catch {}
    }
  }
}

function Test-LingerTypeLoaded([System.Reflection.Assembly]$asm) {
  if ($null -eq $asm) { return $false }
  $t = $asm.GetType('LingerPointUIA', $false)
  if ($null -eq $t) { return $false }
  foreach ($m in @('InitDpi', 'ElementAt', 'ListVisibleWindows', 'AdjustDepth', 'ExtractContext')) {
    if ($null -eq $t.GetMethod($m)) { return $false }
  }
  return $true
}

function Test-PidAlive([int]$ownerPid) {
  if ($ownerPid -le 0) { return $false }
  try {
    $null = [System.Diagnostics.Process]::GetProcessById($ownerPid)
    return $true
  } catch {
    return $false
  }
}

function Remove-StaleCacheArtifacts([string]$dirPath, [string]$currentSrcHash) {
  try {
    $staleCutoff = [System.DateTime]::UtcNow.AddMinutes(-2)
    foreach ($subDir in [System.IO.Directory]::GetDirectories($dirPath, 'tmp-*')) {
      if (-not (Test-SafePathNoReparse $subDir)) { continue }
      $leaf = [System.IO.Path]::GetFileName($subDir)
      $removeDir = $false
      $parsedPid = 0
      if ($leaf -match '^tmp-(\d+)-') {
        if (-not [int]::TryParse($Matches[1], [ref]$parsedPid)) {
          $removeDir = $true
        } elseif ($parsedPid -ne $PID -and (-not (Test-PidAlive $parsedPid) -or [System.IO.Directory]::GetLastWriteTimeUtc($subDir) -lt $staleCutoff)) {
          $removeDir = $true
        }
      } elseif ([System.IO.Directory]::GetLastWriteTimeUtc($subDir) -lt $staleCutoff) {
        $removeDir = $true
      }
      if ($removeDir) {
        try { [System.IO.Directory]::Delete($subDir, $true) } catch {}
      }
    }
    $currentPrefix = "linger-point-uia-$currentSrcHash-"
    foreach ($entry in [System.IO.Directory]::GetFiles($dirPath, 'linger-point-uia-*')) {
      if (-not (Test-SafePathNoReparse $entry)) { continue }
      $leaf = [System.IO.Path]::GetFileName($entry)
      $parsedPid = 0
      if ($leaf.EndsWith('.tmp', [System.StringComparison]::OrdinalIgnoreCase)) {
        $removeTmp = $false
        if ($leaf -match '\.(\d+)\.[0-9a-f]+\.tmp$') {
          if (-not [int]::TryParse($Matches[1], [ref]$parsedPid)) {
            $removeTmp = $true
          } elseif ($parsedPid -ne $PID -and (-not (Test-PidAlive $parsedPid) -or [System.IO.File]::GetLastWriteTimeUtc($entry) -lt $staleCutoff)) {
            $removeTmp = $true
          }
        } elseif ([System.IO.File]::GetLastWriteTimeUtc($entry) -lt $staleCutoff) {
          $removeTmp = $true
        }
        if ($removeTmp) {
          try { [System.IO.File]::Delete($entry) } catch {}
        }
      } elseif ($leaf.EndsWith('.dll', [System.StringComparison]::OrdinalIgnoreCase) -and -not $leaf.StartsWith($currentPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
        try { [System.IO.File]::Delete($entry) } catch {}
      } elseif ($leaf.EndsWith('.dll.sig', [System.StringComparison]::OrdinalIgnoreCase)) {
        $pairedDll = $entry.Substring(0, $entry.Length - 4)
        if (-not $leaf.StartsWith($currentPrefix, [System.StringComparison]::OrdinalIgnoreCase)) {
          try { [System.IO.File]::Delete($entry) } catch {}
        } elseif ((-not [System.IO.File]::Exists($pairedDll)) -and [System.IO.File]::GetLastWriteTimeUtc($entry) -lt $staleCutoff) {
          try { [System.IO.File]::Delete($entry) } catch {}
        }
      }
    }
  } catch {}
}

$loaded = $false
$cacheDir = $env:LINGER_POINT_CHAT_CACHE_DIR
if (-not [string]::IsNullOrWhiteSpace($cacheDir) -and (Ensure-PrivateCacheDir $cacheDir)) {
  try {
    $srcNorm = $src.Replace("` +
    "`r`n" +
    String.raw`", "` +
    "`n" +
    String.raw`").Trim()
    $srcHash = (Get-Sha256Hex ([System.Text.Encoding]::UTF8.GetBytes($srcNorm))).Substring(0, 16)
    $clrVer = [System.Environment]::Version.ToString()
    $psVer = if ($null -ne $PSVersionTable -and $null -ne $PSVersionTable.PSVersion) { $PSVersionTable.PSVersion.ToString() } else { 'unknown' }
    $procArch = try { [System.Runtime.InteropServices.RuntimeInformation]::ProcessArchitecture.ToString().ToLowerInvariant() } catch { '' }
    if ($procArch -notin @('x64', 'x86', 'arm64')) {
      $procArch = if ([IntPtr]::Size -eq 8) { 'x64' } else { 'x86' }
    }
    $ptrBits = [string]([IntPtr]::Size * 8)
    $envHash = (Get-Sha256Hex ([System.Text.Encoding]::UTF8.GetBytes("v2|$clrVer|$psVer|$procArch|$ptrBits|$srcNorm"))).Substring(0, 16)
    Remove-StaleCacheArtifacts $cacheDir $srcHash
    $dllName = "linger-point-uia-$srcHash-$procArch-$envHash.dll"
    $dllPath = [System.IO.Path]::Combine($cacheDir, $dllName)
    $sigPath = "$dllPath.sig"
    $corruptTarget = $false
    if ([System.IO.File]::Exists($dllPath) -or [System.IO.File]::Exists($sigPath)) {
      $raw = Read-PrivateFileBytesSingleHandle $dllPath 4096 2097152
      $sigProtected = Read-PrivateFileBytesSingleHandle $sigPath 16 65536
      if ($null -ne $raw -and $null -ne $sigProtected -and $raw[0] -eq 77 -and $raw[1] -eq 90) {
        try {
          $unprotected = [System.Security.Cryptography.ProtectedData]::Unprotect($sigProtected, $sigEntropy, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
          $sigText = [System.Text.Encoding]::UTF8.GetString($unprotected)
          $expectedSig = "v1|$dllName|" + (Get-Sha256Hex $raw)
          if ($sigText -ceq $expectedSig) {
            $asm = [System.Reflection.Assembly]::Load($raw)
            if (Test-LingerTypeLoaded $asm) {
              $loaded = $true
            } else {
              $corruptTarget = $true
            }
          } else {
            $corruptTarget = $true
          }
        } catch {
          $corruptTarget = $true
        }
      } else {
        $corruptTarget = $true
      }
    }
    if ($corruptTarget) {
      if ([System.IO.File]::Exists($dllPath) -and (Test-SafePathNoReparse $dllPath)) {
        try { [System.IO.File]::Delete($dllPath) } catch {}
      }
      if ([System.IO.File]::Exists($sigPath) -and (Test-SafePathNoReparse $sigPath)) {
        try { [System.IO.File]::Delete($sigPath) } catch {}
      }
    }
    if (-not $loaded) {
      $compileTmpDir = [System.IO.Path]::Combine($cacheDir, "tmp-$PID-$([System.Guid]::NewGuid().ToString('N'))")
      $tmpDll = [System.IO.Path]::Combine($compileTmpDir, "$dllName.tmp")
      $tmpSig = [System.IO.Path]::Combine($compileTmpDir, "$dllName.sig.tmp")
      $prevTemp = $env:TEMP
      $prevTmp = $env:TMP
      try {
        [void][System.IO.Directory]::CreateDirectory($compileTmpDir, (New-PrivateDirSecurity))
        if (Test-SafePathNoReparse $compileTmpDir) {
          $env:TEMP = $compileTmpDir
          $env:TMP = $compileTmpDir
          $provider = New-Object Microsoft.CSharp.CSharpCodeProvider
          try {
            $cp = New-Object System.CodeDom.Compiler.CompilerParameters
            $cp.GenerateExecutable = $false
            $cp.GenerateInMemory = $false
            $cp.IncludeDebugInformation = $false
            $cp.CompilerOptions = '/optimize+'
            $cp.OutputAssembly = $tmpDll
            $cp.TempFiles = New-Object System.CodeDom.Compiler.TempFileCollection($compileTmpDir, $false)
            [void]$cp.ReferencedAssemblies.Add([System.Diagnostics.Process].Assembly.Location)
            [void]$cp.ReferencedAssemblies.Add([System.Collections.Generic.HashSet[int]].Assembly.Location)
            [void]$cp.ReferencedAssemblies.Add([System.Windows.Rect].Assembly.Location)
            [void]$cp.ReferencedAssemblies.Add([System.Windows.Automation.AutomationElement].Assembly.Location)
            [void]$cp.ReferencedAssemblies.Add([System.Windows.Automation.ControlType].Assembly.Location)
            $cr = $provider.CompileAssemblyFromSource($cp, $src)
            if (-not $cr.Errors.HasErrors -and [System.IO.File]::Exists($tmpDll) -and (Test-SafePathNoReparse $tmpDll)) {
              $compiledBytes = [System.IO.File]::ReadAllBytes($tmpDll)
              $compiledSha = Get-Sha256Hex $compiledBytes
              $sigPayload = [System.Text.Encoding]::UTF8.GetBytes("v1|$dllName|$compiledSha")
              $sealedSig = [System.Security.Cryptography.ProtectedData]::Protect($sigPayload, $sigEntropy, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
              [System.IO.File]::WriteAllBytes($tmpSig, $sealedSig)
              Set-PrivateFileAcl $tmpDll
              Set-PrivateFileAcl $tmpSig
              if ((Test-SafePathNoReparse $dllPath) -and (Test-SafePathNoReparse $sigPath)) {
                $dllMoved = $false
                try {
                  [System.IO.File]::Move($tmpDll, $dllPath)
                  $dllMoved = $true
                } catch {
                  try { [System.IO.File]::Delete($tmpDll) } catch {}
                }
                if ($dllMoved) {
                  try {
                    if ([System.IO.File]::Exists($sigPath)) {
                      try { [System.IO.File]::Delete($sigPath) } catch {}
                    }
                    [System.IO.File]::Move($tmpSig, $sigPath)
                  } catch {
                    try { [System.IO.File]::Delete($dllPath) } catch {}
                    try { [System.IO.File]::Delete($tmpSig) } catch {}
                  }
                }
              }
              $asm = [System.Reflection.Assembly]::Load($compiledBytes)
              if (Test-LingerTypeLoaded $asm) {
                $loaded = $true
              }
            }
          } finally {
            $provider.Dispose()
          }
        }
      } catch {
        # Fall back to in-memory compilation below.
      } finally {
        $env:TEMP = $prevTemp
        $env:TMP = $prevTmp
        if ([System.IO.File]::Exists($tmpDll)) {
          try { [System.IO.File]::Delete($tmpDll) } catch {}
        }
        if ([System.IO.File]::Exists($tmpSig)) {
          try { [System.IO.File]::Delete($tmpSig) } catch {}
        }
        if ([System.IO.Directory]::Exists($compileTmpDir) -and (Test-SafePathNoReparse $compileTmpDir)) {
          try { [System.IO.Directory]::Delete($compileTmpDir, $true) } catch {}
        }
      }
    }
  } catch {
    # Fall back to in-memory compilation below.
  }
}
if (-not $loaded) {
  try {
    Add-Type -TypeDefinition $src -ReferencedAssemblies WindowsBase,UIAutomationClient,UIAutomationTypes -ErrorAction Stop
  } catch {
    [Console]::Error.WriteLine("point-chat uia compile fallback failed: " + $_.Exception.Message)
    exit 1
  }
}
$uiaType = 'LingerPointUIA' -as [type]
if ($null -eq $uiaType -or $null -eq $uiaType.GetMethod('InitDpi') -or $null -eq $uiaType.GetMethod('ElementAt')) {
  [Console]::Error.WriteLine('point-chat uia helper type unavailable after load/compile')
  exit 1
}
try {
  [LingerPointUIA]::InitDpi()
} catch {
  [Console]::Error.WriteLine("point-chat uia InitDpi failed: " + $_.Exception.Message)
  exit 1
}
[Console]::Out.WriteLine('{"ready":"linger-cg-query-v1"}')
[Console]::Out.Flush()
while ($null -ne ($line = [Console]::In.ReadLine())) {
  if ([string]::IsNullOrWhiteSpace($line)) { continue }
  $id = $null
  try {
    $req = $line | ConvertFrom-Json
    $id = $req.id
    $op = [string]$req.op
    $ex = @()
    if ($null -ne $req.exclude_pids) { $ex = [int[]]@($req.exclude_pids) }
    if ($op -eq 'point_element_at') {
      $res = [LingerPointUIA]::ElementAt($id, [double]$req.x, [double]$req.y, $ex)
    } elseif ($op -eq 'point_list_windows') {
      $bx = if ($null -ne $req.bounds) { [double]$req.bounds.x } else { 0.0 }
      $by = if ($null -ne $req.bounds) { [double]$req.bounds.y } else { 0.0 }
      $bw = if ($null -ne $req.bounds) { [double]$req.bounds.width } else { 0.0 }
      $bh = if ($null -ne $req.bounds) { [double]$req.bounds.height } else { 0.0 }
      $res = [LingerPointUIA]::ListVisibleWindows($id, $bx, $by, $bw, $bh, $ex)
    } elseif ($op -eq 'point_adjust_depth') {
      $res = [LingerPointUIA]::AdjustDepth($id, [string]$req.token, [int]$req.delta)
    } elseif ($op -eq 'point_extract_context') {
      $mc = if ($null -ne $req.max_chars) { [int]$req.max_chars } else { 3200 }
      $ms = if ($null -ne $req.max_siblings) { [int]$req.max_siblings } else { 12 }
      $tok = if ($null -ne $req.token) { [string]$req.token } else { '' }
      $res = [LingerPointUIA]::ExtractContext($id, $tok, [double]$req.x, [double]$req.y, $ex, $mc, $ms)
    } else {
      $res = @{ id = $id; ok = $false; error = 'unsupported_op' }
    }
    [Console]::Out.WriteLine(($res | ConvertTo-Json -Compress -Depth 6))
    [Console]::Out.Flush()
  } catch {
    [Console]::Out.WriteLine((@{ id = $id; ok = $true; found = $false } | ConvertTo-Json -Compress))
    [Console]::Out.Flush()
  }
}
}

`
  );
}
