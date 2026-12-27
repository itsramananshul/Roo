# Checks that an all-users install's Start menu shortcut gets a per-user copy
# with the browser's taskbar id, so a taskbar pin starts Roo.exe. Compiles the
# launcher against Start menu, desktop and roaming folders in a new temporary
# folder; the real folders, shortcuts and registry are left alone.
#   powershell -NoProfile -ExecutionPolicy Bypass -File all-users-shortcuts.ps1
$ErrorActionPreference = 'Stop'
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$root = Join-Path ([IO.Path]::GetTempPath()) ('roo-all-users-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
$app = Join-Path $root 'app'
$seen = Join-Path $root 'seen.txt'
$failed = 0
New-Item -ItemType Directory -Force "$app\browser", "$app\server\resources\bin", "$root\programs", "$root\common-programs", "$root\desktop", "$root\appdata", "$root\localappdata" | Out-Null
try {
    $source = [IO.File]::ReadAllText((Join-Path $PSScriptRoot '..\launcher\RooLauncher.cs')).
        Replace('@ROO_VERSION_QUAD@', '0.0.0.0').Replace('@ROO_VERSION@', '0.0.0').
        Replace('@CHROMIUM_VERSION@', '0').Replace('@ROO_EXTENSION_ID@', 'test')
    # The real launcher also checks this user's browser registration.
    $step = 'RouteBrowserRegistrationThroughLauncher();'
    if (-not $source.Contains($step)) { throw "cannot switch off $step" }
    $source = $source.Replace($step, '')
    $folders = @{
        'Environment.GetFolderPath(Environment.SpecialFolder.Programs)' = 'programs'
        'Environment.GetFolderPath(Environment.SpecialFolder.CommonPrograms)' = 'common-programs'
        'Environment.GetFolderPath(Environment.SpecialFolder.DesktopDirectory)' = 'desktop'
        'Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData)' = 'appdata'
        'Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData)' = 'localappdata'
    }
    foreach ($find in $folders.Keys) {
        # Before the fix the launcher never looks in the common Start menu.
        if ($find -like '*CommonPrograms*' -and -not $source.Contains($find)) { continue }
        if (-not $source.Contains($find)) { throw "cannot redirect $find" }
        $source = $source.Replace($find, '@"' + (Join-Path $root $folders[$find]) + '"')
    }
    [IO.File]::WriteAllText("$root\Launcher.cs", $source)
    [IO.File]::WriteAllText("$root\Browser.cs", @'
using System.IO;
class P { static void Main() {
  File.WriteAllText(System.Environment.GetEnvironmentVariable("ROO_TEST_SEEN"), "opened");
} }
'@)
    & $csc /nologo /target:winexe "/out:$app\Roo.exe" "$root\Launcher.cs"
    if ($LASTEXITCODE) { throw 'the launcher does not compile' }
    & $csc /nologo /target:winexe "/out:$app\browser\RooNav.exe" "$root\Browser.cs"
    if ($LASTEXITCODE) { throw 'the stand-in browser does not compile' }
    Copy-Item "$app\browser\RooNav.exe" "$app\server\resources\bin\roo-server.exe"

    $wsh = New-Object -ComObject WScript.Shell
    $shared = $wsh.CreateShortcut("$root\common-programs\Roo.lnk")
    $shared.TargetPath = "$app\Roo.exe"
    $shared.WorkingDirectory = $app
    $shared.Save()

    $env:ROO_TEST_SEEN = $seen
    $env:ROO_DATA_ROOT = "$root\data"
    $env:ROO_PROFILE_DIR = "$root\data\profile"
    $env:ROO_NO_DIALOG = '1'
    $start = @{ FilePath = "$app\Roo.exe"; PassThru = $true }
    $p = Start-Process @start
    if (-not $p.WaitForExit(20000)) { Stop-Process -Id $p.Id; throw 'the launcher did not exit' }

    $own = "$root\programs\Roo.lnk"
    $exists = Test-Path -LiteralPath $own
    $target = ''
    $appId = ''
    if ($exists) {
        $target = $wsh.CreateShortcut($own).TargetPath
        $shell = New-Object -ComObject Shell.Application
        $item = $shell.NameSpace("$root\programs").ParseName('Roo.lnk')
        $appId = [string]$item.ExtendedProperty('System.AppUserModel.ID')
    }
    $log = try { [IO.File]::ReadAllText("$root\data\logs\launcher.log") } catch { '' }
    $want = if ($log -match 'browser taskbar id (\S+)') { $Matches[1] } else { '' }
    function Check([string]$Name, [bool]$Ok, [string]$Note) {
        if ($Ok) { Write-Host "PASS $Name" } else { Write-Host "FAIL $Name`n     $Note"; $script:failed++ }
    }
    Check 'a per-user Start menu shortcut is made' $exists 'no Roo.lnk in the user Start menu'
    Check 'it starts Roo.exe' ($target -ieq "$app\Roo.exe") $target
    Check 'it carries the browser taskbar id' ($want -and $appId -eq $want) "shortcut '$appId', browser '$want'"
} finally {
    Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
}
if ($failed) { Write-Host "$failed failed"; exit 1 }
Write-Host 'all passed'
