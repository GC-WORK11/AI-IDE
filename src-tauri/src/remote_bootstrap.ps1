$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$base = Join-Path ([Environment]::GetFolderPath('UserProfile')) '.monocode-host'
$version = @@VERSION@@
$release = @@RELEASE@@
$forceUpgrade = $env:MONOCODE_HOST_FORCE_UPGRADE -eq '1'
$hostPort = if ($env:MONOCODE_HOST_PORT) { [int] $env:MONOCODE_HOST_PORT } else { 3774 }
@@ACL@@

function Download-AI-IDE([string] $Url, [string] $Destination) {
  Add-Type -AssemblyName System.Net.Http
  [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
  $initialUri = [Uri] $Url
  $loopbackDownload = $initialUri.Scheme -eq 'http' -and $initialUri.Host -eq '127.0.0.1'
  if ($initialUri.Scheme -ne 'https' -and -not $loopbackDownload) { throw 'Host downloads require HTTPS, or loopback HTTP inside the SSH forward.' }
  $handler = New-Object Net.Http.HttpClientHandler
  $handler.AllowAutoRedirect = $false
  if ($loopbackDownload) { $handler.UseProxy = $false }
  $client = New-Object Net.Http.HttpClient($handler)
  $client.Timeout = [TimeSpan]::FromSeconds(180)
  try {
    $uri = [Uri] $Url
    for ($i = 0; $i -lt 10; $i++) {
      if ($uri.Scheme -ne 'https' -and -not ($loopbackDownload -and $uri.Scheme -eq 'http' -and $uri.Host -eq '127.0.0.1')) { throw 'Host downloads require HTTPS, or loopback HTTP inside the SSH forward.' }
      $response = $client.GetAsync($uri).GetAwaiter().GetResult()
      try {
        if ([int]$response.StatusCode -ge 300 -and [int]$response.StatusCode -lt 400) {
          if ($null -eq $response.Headers.Location) { throw 'Missing download redirect.' }
          if ($loopbackDownload) { throw 'Loopback host downloads must not redirect.' }
          $uri = New-Object Uri($uri, $response.Headers.Location)
          continue
        }
        $null = $response.EnsureSuccessStatusCode()
        [IO.File]::WriteAllBytes($Destination, $response.Content.ReadAsByteArrayAsync().GetAwaiter().GetResult())
        return
      } finally { $response.Dispose() }
    }
    throw 'Too many download redirects.'
  } finally { $client.Dispose(); $handler.Dispose() }
}

function Write-Utf8File([string] $Path, [string] $Value) {
  [IO.File]::WriteAllText($Path, $Value, (New-Object Text.UTF8Encoding($false)))
}

function Publish-File([string] $Source, [string] $Destination) {
  if (Test-Path -LiteralPath $Destination) {
    $backup = Join-Path (Split-Path -Parent $Source) ((Split-Path -Leaf $Destination) + '.previous-' + [Guid]::NewGuid().ToString('N'))
    [IO.File]::Replace($Source, $Destination, $backup)
  } else {
    [IO.File]::Move($Source, $Destination)
  }
}

function Host-Executable([string] $Runtime) {
  return Join-Path $Runtime 'node.exe'
}

function Host-Entry([string] $Runtime) {
  return Join-Path $Runtime 'host.mjs'
}

function Test-HostVersion([string] $Runtime) {
  $node = Host-Executable $Runtime
  $entry = Host-Entry $Runtime
  if (-not (Test-Path -LiteralPath $node) -or -not (Test-Path -LiteralPath $entry)) { return $false }
  try {
    $actual = & $node $entry --version 2>$null
    return $LASTEXITCODE -eq 0 -and (($actual | Select-Object -Last 1) -eq $version)
  } catch {
    return $false
  }
}

function Write-HostLauncher([string] $Runtime, [string] $Bin, [string] $Temporary) {
  $runtimeName = Split-Path -Leaf $Runtime
  # Keep the batch file ASCII; cmd's set /p would misread a UTF-8 profile path.
  # The runtime name itself is version/platform/checksum ASCII. Resolving it
  # relative to the launcher also keeps the host independent of profile moves.
  $launcher = "@echo off`r`nsetlocal DisableDelayedExpansion`r`n`"%~dp0..\runtime\$runtimeName\node.exe`" `"%~dp0..\runtime\$runtimeName\host.mjs`" %*`r`nexit /b %errorlevel%`r`n"
  $next = Join-Path $Temporary 'monocode-host.cmd'
  [IO.File]::WriteAllText($next, $launcher, [Text.Encoding]::ASCII)
  Publish-File $next (Join-Path $Bin 'monocode-host.cmd')
}

function Uninstall-HostService([string] $Runtime) {
  $node = Host-Executable $Runtime
  $entry = Host-Entry $Runtime
  if (-not (Test-Path -LiteralPath $node) -or -not (Test-Path -LiteralPath $entry)) { return $false }
  & $node $entry service uninstall | Out-Null
  return $LASTEXITCODE -eq 0
}

New-Item -ItemType Directory -Force -Path $base | Out-Null
Protect-MonoCodeDirectory $base
$lock = $null
$temporary = $null
try {
  # File sharing locks serialize separate SSH logons, too.
  for ($attempt = 0; $attempt -lt 240; $attempt++) {
    try {
      $lock = [IO.File]::Open((Join-Path $base 'install.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
      break
    } catch [IO.IOException] { Start-Sleep -Milliseconds 250 }
  }
  if ($null -eq $lock) { throw 'Another host installation is running. Try again shortly.' }

  $arch = $env:PROCESSOR_ARCHITEW6432
  if (-not $arch) { $arch = $env:PROCESSOR_ARCHITECTURE }
  switch (($arch + '').ToUpperInvariant()) {
    'AMD64' { $target = 'win32-x64' }
    'ARM64' { $target = 'win32-arm64' }
    default { throw 'AI-IDE Host requires x64 or ARM64 Windows.' }
  }
  $filename = "monocode-host-$target.zip"
  $expected = $null
  switch ($target) {
      @@CHECKSUM_CASES@@
      default { }
  }
  $runtimeRoot = Join-Path $base 'runtime'
  New-Item -ItemType Directory -Force -Path $runtimeRoot | Out-Null
  $bin = Join-Path $base 'bin'
  New-Item -ItemType Directory -Force -Path $bin | Out-Null
  $entry = Join-Path $bin 'monocode-host.cmd'
  $pointer = Join-Path $base 'runtime-path'
  $checksumMarker = Join-Path $base 'package-sha256'
  $rollbackPointer = Join-Path $base 'rollback-path'
  $existed = Test-Path -LiteralPath $entry

  $temporary = Join-Path $runtimeRoot ('.install-' + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $temporary | Out-Null

  # The small checksum probe happens on every reconnect. A missing checksum is
  # fatal for install/upgrade, while an already installed host may continue
  # through a transient release outage without being mutated.
  $checksum = Join-Path $temporary 'checksum'
  if ($null -eq $expected) {
    try {
      Download-AI-IDE "$release/$filename.sha256" $checksum
      $expected = ((Get-Content -LiteralPath $checksum -Raw).Trim() -split '\s+')[0]
      if ($expected -notmatch '^[a-fA-F0-9]{64}$') { $expected = $null }
    } catch {
      $expected = $null
    }
  }
  if ($null -ne $expected -and $expected -notmatch '^[a-fA-F0-9]{64}$') { $expected = $null }
  if ($null -eq $expected) {
    if (-not $existed -or $forceUpgrade) {
      throw "The Windows host package checksum for version $version is unavailable. Install a release that includes host packages."
    }
    [Console]::Error.WriteLine('Host package checksum is unavailable; using the already installed host without checking for drift.')
  }

  if ($null -ne $expected) { $expected = $expected.ToLowerInvariant() }
  $installedSha = $null
  if (Test-Path -LiteralPath $checksumMarker) {
    $installedSha = ((Get-Content -LiteralPath $checksumMarker -Raw).Trim() -split '\s+')[0]
  }
  $install = $false
  if (-not $existed -or $forceUpgrade) { $install = $true }
  elseif ($null -ne $expected -and $installedSha -ne $expected) { $install = $true }

  $previousRuntime = $null
  if (Test-Path -LiteralPath $pointer) {
    $previousRuntime = [IO.File]::ReadAllText($pointer).Trim()
  }
  $rollbackRuntime = $null
  if (Test-Path -LiteralPath $rollbackPointer) {
    $rollbackRuntime = [IO.File]::ReadAllText($rollbackPointer).Trim()
  }
  $runtime = $null

  if ($install) {
    if ($null -eq $expected) { throw "The Windows host package checksum for version $version is unavailable." }
    $archive = Join-Path $temporary $filename
    try {
      Download-AI-IDE "$release/$filename" $archive
    } catch { throw "The Windows host package for version $version could not be downloaded. Install a release with host packages. $($_.Exception.Message)" }
    if ((Get-FileHash -LiteralPath $archive -Algorithm SHA256).Hash -ne $expected) { throw 'AI-IDE Host package checksum mismatch.' }

    $runtime = Join-Path $runtimeRoot "$version-$target-$($expected.ToLowerInvariant())"
    if (-not (Test-HostVersion $runtime)) {
      $unpacked = Join-Path $temporary 'unpacked'
      Expand-Archive -LiteralPath $archive -DestinationPath $unpacked
      Write-Utf8File (Join-Path $unpacked '.aiid-sha256') $expected
      $actual = & (Join-Path $unpacked 'node.exe') (Join-Path $unpacked 'host.mjs') --version
      if ($LASTEXITCODE -ne 0 -or (($actual | Select-Object -Last 1) -ne $version)) { throw 'AI-IDE Host version mismatch.' }
      if (Test-Path -LiteralPath $runtime) {
        # Stop the old service before replacing a corrupt immutable directory.
        if ($existed -and $previousRuntime) { $null = Uninstall-HostService $previousRuntime }
        Remove-Item -LiteralPath $runtime -Recurse -Force
      }
      Move-Item -LiteralPath $unpacked -Destination $runtime
    }
    if (-not (Test-HostVersion $runtime)) { throw 'AI-IDE Host version mismatch.' }

    # Stop the mutable old service before publishing the new immutable runtime.
    if ($existed -and $previousRuntime) {
      if (-not (Uninstall-HostService $previousRuntime)) { throw 'Could not stop the old host service.' }
    }

    Write-Utf8File (Join-Path $temporary 'package-sha256') "$expected`n"
    Write-Utf8File (Join-Path $temporary 'runtime-path') "$runtime`n"
    Publish-File (Join-Path $temporary 'runtime-path') $pointer
    Write-HostLauncher $runtime $bin $temporary
  }

  $currentRuntime = [IO.File]::ReadAllText($pointer).Trim()
  function Restore-PreviousHost {
    if (-not $previousRuntime) { return $false }
    if ($runtime -and (Test-Path -LiteralPath (Host-Executable $runtime))) { $null = Uninstall-HostService $runtime }
    Write-Utf8File (Join-Path $temporary 'restore-runtime-path') "$previousRuntime`n"
    Publish-File (Join-Path $temporary 'restore-runtime-path') $pointer
    Write-HostLauncher $previousRuntime $bin $temporary
    $node = Host-Executable $previousRuntime
    $hostEntry = Host-Entry $previousRuntime
    if (-not (Test-Path -LiteralPath $node) -or -not (Test-Path -LiteralPath $hostEntry)) { return $false }
    & $node $hostEntry service install --port $hostPort | Out-Null
    return ($LASTEXITCODE -eq 0)
  }

  $launcher = Join-Path $bin 'monocode-host.cmd'
  & $launcher service install --port $hostPort | Out-Null
  if ($LASTEXITCODE -ne 0) {
    if ($install -and (Restore-PreviousHost)) {
      throw 'New host service setup failed; restored the previous host runtime.'
    }
    throw 'Host service setup failed. Check the error above and sign in to the Windows desktop as the SSH user.'
  }
  $connection = & $launcher connection-info
  if ($LASTEXITCODE -ne 0) {
    if ($install -and (Restore-PreviousHost)) {
      throw 'New host did not report a connection; restored the previous host runtime.'
    }
    throw 'The host did not report a connection.'
  }

  if ($install) {
    Publish-File (Join-Path $temporary 'package-sha256') $checksumMarker
    if ($previousRuntime -and $previousRuntime -ne $runtime) {
      Write-Utf8File (Join-Path $temporary 'rollback-path') "$previousRuntime`n"
      Publish-File (Join-Path $temporary 'rollback-path') $rollbackPointer
      $rollbackRuntime = $previousRuntime
    }
  }

  # Keep the verified current runtime and the single rollback runtime. Managed
  # immutable runtime directories end in their 64-character artifact hash;
  # stale crash tempdirs use .install-*.
  foreach ($item in Get-ChildItem -LiteralPath $runtimeRoot -Force -ErrorAction SilentlyContinue) {
    if ($item.FullName -eq $currentRuntime -or $item.FullName -eq $temporary) { continue }
    if ($rollbackRuntime -and $item.FullName -eq $rollbackRuntime) { continue }
    if ($item.Name -like '.install-*' -or $item.Name -match '-[0-9a-f]{64}$') {
      Remove-Item -LiteralPath $item.FullName -Recurse -Force
    }
  }
  Write-Output ($connection | Select-Object -Last 1)
} finally {
  if ($null -ne $lock) { $lock.Dispose() }
  if ($temporary -and (Test-Path -LiteralPath $temporary)) { Remove-Item -LiteralPath $temporary -Recurse -Force }
}
