; Inno Setup 6 script for Roo's per-user Windows installer.
;
; build-windows.ps1 compiles it with:
;   ISCC /DRooVersion=<x.y.z> /DRooVersionQuad=<x.y.z.0> /DStageDir=<build\stage\Roo> /DOutputDir=<dist> roo.iss
;
; Per-user: no administrator rights, installs to %LOCALAPPDATA%\Programs\Roo.
; Roo's own data lives in %LOCALAPPDATA%\Roo (the launcher's data root) and
; is kept on uninstall. Silent install: Roo-<ver>-x64-setup.exe /VERYSILENT
; (the in-app updater adds /SUPPRESSMSGBOXES /NORESTART /SP-).

#ifndef RooVersion
  #error Define RooVersion (ISCC /DRooVersion=x.y.z)
#endif
#ifndef RooVersionQuad
  #define RooVersionQuad RooVersion + ".0"
#endif
#ifndef StageDir
  #error Define StageDir, the staged app folder (build\stage\Roo)
#endif
#ifndef OutputDir
  #define OutputDir "dist"
#endif

[Setup]
; Same AppId as the earlier Roo installers, so this one upgrades them in place.
AppId={{6C1D0F5E-8A3B-4E7A-9D2F-3B7C1A5E9F42}
AppName=Roo
AppVersion={#RooVersion}
AppVerName=Roo {#RooVersion}
AppPublisher=Roo
AppCopyright=Copyright 2026 Roo contributors
DefaultDirName={localappdata}\Programs\Roo
DefaultGroupName=Roo
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
OutputDir={#OutputDir}
OutputBaseFilename=Roo-{#RooVersion}-x64-setup
SetupIconFile={#StageDir}\roo.ico
UninstallDisplayIcon={app}\Roo.exe
UninstallDisplayName=Roo
VersionInfoVersion={#RooVersionQuad}
VersionInfoProductVersion={#RooVersionQuad}
VersionInfoProductTextVersion={#RooVersion}
VersionInfoCompany=Roo
VersionInfoProductName=Roo
VersionInfoDescription=Roo Setup
VersionInfoCopyright=Copyright 2026 Roo contributors
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes
RestartApplications=no
SetupLogging=yes

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[InstallDelete]
; Leftovers of Roo 0.0.168 and earlier (a PowerShell/VBScript launcher around
; an app\ folder), and the previous version's browser, server and extension, so
; no stale file survives an upgrade.
Type: filesandordirs; Name: "{app}\app"
Type: files; Name: "{app}\launch.ps1"
Type: files; Name: "{app}\Roo.vbs"
Type: filesandordirs; Name: "{app}\browser"
Type: filesandordirs; Name: "{app}\server"
Type: filesandordirs; Name: "{app}\extension"
Type: dirifempty; Name: "{app}\data"

[Files]
Source: "{#StageDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
; Roo.exe sets System.AppUserModel.ID on these shortcuts the first time it runs
; (the browser windows' taskbar id depends on the Windows account), so the
; Start menu entry and the open windows share one taskbar button.
Name: "{autoprograms}\Roo"; Filename: "{app}\Roo.exe"; WorkingDir: "{app}"; IconFilename: "{app}\roo.ico"
Name: "{autodesktop}\Roo"; Filename: "{app}\Roo.exe"; WorkingDir: "{app}"; IconFilename: "{app}\roo.ico"; Tasks: desktopicon

[Run]
Filename: "{app}\Roo.exe"; Description: "{cm:LaunchProgram,Roo}"; Flags: nowait postinstall skipifsilent

[UninstallRun]
; Stop Roo (launcher, browser, server) before its files are removed.
Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -Command ""$d = '{app}\'; Get-Process | Where-Object {{ $_.Path -and $_.Path.StartsWith($d, [StringComparison]::OrdinalIgnoreCase) } | Stop-Process -Force -ErrorAction SilentlyContinue"""; Flags: runhidden waituntilterminated; RunOnceId: "StopRoo"
