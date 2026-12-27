# Checks that an all-users install's Start menu shortcut gets a per-user copy
# with the browser's taskbar id, so a taskbar pin starts Roo.exe and the open
# window belongs to the pin. Compiles the launcher against Start menu, desktop
# and roaming folders in a new temporary folder; the real folders, shortcuts and
# registry are left alone.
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

    # The ids Chromium gives its windows (shell_util.cc), worked out here and not
    # read from the launcher: with the account for one user, without it in
    # Program Files.
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $hash = [Security.Cryptography.MD5]::Create().ComputeHash([Text.Encoding]::ASCII.GetBytes($sid))
    $bits = -join ($hash | ForEach-Object { [Convert]::ToString($_, 2).PadLeft(8, '0') })
    $bits = $bits.PadRight([Math]::Ceiling($bits.Length / 5) * 5, '0')
    $account = -join (0..($bits.Length / 5 - 1) | ForEach-Object { 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'[[Convert]::ToInt32($bits.Substring($_ * 5, 5), 2)] })
    $perUser = "Roo-Browser.$account"
    if ($perUser.Length -gt 31) { $perUser = $perUser.Substring(0, 15) + $perUser.Substring($perUser.Length - 16) }

    $env:ROO_TEST_SEEN = $seen
    $env:ROO_DATA_ROOT = "$root\data"
    $env:ROO_PROFILE_DIR = "$root\data\profile"
    $env:ROO_NO_DIALOG = '1'
    function Check([string]$Name, [bool]$Ok, [string]$Note) {
        if ($Ok) { Write-Host "PASS $Name" } else { Write-Host "FAIL $Name`n     $Note"; $script:failed++ }
    }
    function Read-Id([string]$Folder, [string]$File) {
        $item = (New-Object -ComObject Shell.Application).NameSpace($Folder).ParseName($File)
        return [string]$item.ExtendedProperty('System.AppUserModel.ID')
    }
    $own = "$root\programs\Roo.lnk"
    $pins = "$root\appdata\Microsoft\Internet Explorer\Quick Launch\User Pinned\TaskBar"
    New-Item -ItemType Directory -Force $pins | Out-Null
    Copy-Item -LiteralPath "$root\common-programs\Roo.lnk" "$pins\Roo.lnk"
    # For one user first, then in Program Files: a pin that already has the
    # other id must get the right one.
    foreach ($case in @(@('one user', "$root\elsewhere", "$perUser.profile.Default"), @('all users', $root, 'Roo-Browser.profile.Default'))) {
        $before = $env:ProgramFiles
        try {
            $env:ProgramFiles = $case[1]
            $p = Start-Process -FilePath "$app\Roo.exe" -PassThru
        } finally { $env:ProgramFiles = $before }
        if (-not $p.WaitForExit(20000)) { Stop-Process -Id $p.Id; throw 'the launcher did not exit' }
        $exists = Test-Path -LiteralPath $own
        $target = if ($exists) { $wsh.CreateShortcut($own).TargetPath } else { '' }
        $menuId = if ($exists) { Read-Id "$root\programs" 'Roo.lnk' } else { '' }
        $pinId = Read-Id $pins 'Roo.lnk'
        Check "$($case[0]): a per-user Start menu shortcut is made" $exists 'no Roo.lnk in the user Start menu'
        Check "$($case[0]): it starts Roo.exe" ($target -ieq "$app\Roo.exe") $target
        Check "$($case[0]): it carries the browser taskbar id" ($menuId -ceq $case[2]) "shortcut '$menuId', browser '$($case[2])'"
        Check "$($case[0]): the taskbar pin carries it too" ($pinId -ceq $case[2]) "pin '$pinId', browser '$($case[2])'"
    }
} finally {
    Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
}
if ($failed) { Write-Host "$failed failed"; exit 1 }
Write-Host 'all passed'
