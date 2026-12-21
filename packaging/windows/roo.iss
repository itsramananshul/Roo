; Inno Setup 6 script for Roo's Windows installer.
;
; build-windows.ps1 compiles it with:
;   ISCC /DRooVersion=<x.y.z> /DRooVersionQuad=<x.y.z.0> /DStageDir=<build\stage\Roo> /DOutputDir=<dist> roo.iss
;
; Default is per-user: no administrator rights, installs to
; %LOCALAPPDATA%\Programs\Roo (Inno's {autopf} resolves to {userpf}).
; The setup mode dialog also offers "Install for all users", which elevates
; via UAC and installs to C:\Program Files\Roo ({commonpf}) with browser
; registration under HKLM. Roo's own data always lives in %LOCALAPPDATA%\Roo
; (the launcher's data root) and is kept on uninstall in either mode.
; Silent install: Roo-<ver>-x64-setup.exe /VERYSILENT (the in-app updater
; adds /SUPPRESSMSGBOXES /NORESTART /SP- /CURRENTUSER or /ALLUSERS).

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
; {autopf} maps to %LOCALAPPDATA%\Programs in per-user mode and to
; C:\Program Files in all-users mode.
DefaultDirName={autopf}\Roo
DefaultGroupName=Roo
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
; Show Inno's standard "Install for me only (recommended) / Install for all
; users" choice, and accept /ALLUSERS and /CURRENTUSER for silent installs
; and the updater. Existing installs keep their mode and folder on upgrade
; (Inno's default UsePreviousPrivileges=yes), so per-user stays per-user and
; no second copy is installed.
PrivilegesRequiredOverridesAllowed=dialog commandline
UsePreviousPrivileges=yes
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
OutputDir={#OutputDir}
OutputBaseFilename=Roo-{#RooVersion}-x64-setup
SetupIconFile={#StageDir}\roo.ico
UninstallDisplayIcon={app}\Roo.exe
; Tell Explorer that icons changed (SHChangeNotify SHCNE_ASSOCCHANGED) when
; setup ends. ie4uinit -show below refreshes shortcuts, but a running Roo
; taskbar button kept the old white-square panda after the 0.0.188 upgrade.
ChangesAssociations=yes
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
WizardImageFile={#SourcePath}installer\wizard-large-100.bmp,{#SourcePath}installer\wizard-large-150.bmp,{#SourcePath}installer\wizard-large-200.bmp
WizardSmallImageFile={#SourcePath}installer\wizard-small-100.bmp,{#SourcePath}installer\wizard-small-150.bmp,{#SourcePath}installer\wizard-small-200.bmp
DisableWelcomePage=no
LicenseFile={#SourcePath}..\..\LICENSE
InfoBeforeFile={#SourcePath}installer\privacy.txt
; [Code] closes a running Roo first (stop-roo.ps1); Restart Manager stays as
; a fallback for any other program holding a file.
CloseApplications=yes
RestartApplications=no
SetupLogging=yes

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Messages]
WelcomeLabel2=This will install [name/ver] on your computer.%n%nRoo is a browser with an AI agent that can read pages, click, type and fill forms for you. It runs on your computer: there is no Roo account and no Roo cloud.%n%nIf Roo is open, Setup closes it for you before installing.
WizardLicense=License Agreement
LicenseLabel=Roo is free software under the GNU Affero General Public License, version 3. Please read it before continuing.
LicenseLabel3=Please read the license below. You must accept its terms before continuing with the installation.
WizardInfoBefore=Privacy
InfoBeforeLabel=How Roo handles your data. Please read it before continuing.
InfoBeforeClickLabel=When you are ready to continue, click Next.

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
; Used only while Setup runs (see [Code]); never installed.
Source: "{#SourcePath}installer\stop-roo.ps1"; Flags: dontcopy
Source: "{#StageDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
; Roo.exe sets System.AppUserModel.ID on these shortcuts the first time it runs
; (the browser windows' taskbar id depends on the Windows account), so the
; Start menu entry and the open windows share one taskbar button.
Name: "{autoprograms}\Roo"; Filename: "{app}\Roo.exe"; WorkingDir: "{app}"; IconFilename: "{app}\roo.ico"
Name: "{autodesktop}\Roo"; Filename: "{app}\Roo.exe"; WorkingDir: "{app}"; IconFilename: "{app}\roo.ico"; Tasks: desktopicon

[Registry]
; Registers Roo as a web browser, so Settings > Apps > Default apps lists it.
; HKA writes under HKLM for an all-users install (needed by 1Password's
; browser detection) and under HKCU for a per-user install. Windows lets only
; the user choose the default browser; Roo's Settings > Default browser opens
; that page. Links go through Roo.exe, which starts Roo with its server or
; hands the link to the running browser.
Root: HKA; Subkey: "Software\Classes\RooHTML"; ValueType: string; ValueName: ""; ValueData: "Roo HTML Document"; Flags: uninsdeletekey
Root: HKA; Subkey: "Software\Classes\RooHTML"; ValueType: string; ValueName: "URL Protocol"; ValueData: ""
Root: HKA; Subkey: "Software\Classes\RooHTML\Application"; ValueType: string; ValueName: "ApplicationName"; ValueData: "Roo"
Root: HKA; Subkey: "Software\Classes\RooHTML\Application"; ValueType: string; ValueName: "ApplicationIcon"; ValueData: "{app}\roo.ico,0"
Root: HKA; Subkey: "Software\Classes\RooHTML\Application"; ValueType: string; ValueName: "ApplicationCompany"; ValueData: "Roo"
Root: HKA; Subkey: "Software\Classes\RooHTML\Application"; ValueType: string; ValueName: "ApplicationDescription"; ValueData: "Roo is a browser with an AI agent that works in your signed-in tabs."
Root: HKA; Subkey: "Software\Classes\RooHTML\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: "{app}\roo.ico,0"
Root: HKA; Subkey: "Software\Classes\RooHTML\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\Roo.exe"" --single-argument %1"
Root: HKA; Subkey: "Software\Clients\StartMenuInternet\Roo"; ValueType: string; ValueName: ""; ValueData: "Roo"; Flags: uninsdeletekey
Root: HKA; Subkey: "Software\Clients\StartMenuInternet\Roo\Capabilities"; ValueType: string; ValueName: "ApplicationName"; ValueData: "Roo"
Root: HKA; Subkey: "Software\Clients\StartMenuInternet\Roo\Capabilities"; ValueType: string; ValueName: "ApplicationIcon"; ValueData: "{app}\roo.ico,0"
Root: HKA; Subkey: "Software\Clients\StartMenuInternet\Roo\Capabilities"; ValueType: string; ValueName: "ApplicationDescription"; ValueData: "Roo is a browser with an AI agent that works in your signed-in tabs."
Root: HKA; Subkey: "Software\Clients\StartMenuInternet\Roo\Capabilities\StartMenu"; ValueType: string; ValueName: "StartMenuInternet"; ValueData: "Roo"
Root: HKA; Subkey: "Software\Clients\StartMenuInternet\Roo\Capabilities\URLAssociations"; ValueType: string; ValueName: "http"; ValueData: "RooHTML"
Root: HKA; Subkey: "Software\Clients\StartMenuInternet\Roo\Capabilities\URLAssociations"; ValueType: string; ValueName: "https"; ValueData: "RooHTML"
Root: HKA; Subkey: "Software\Clients\StartMenuInternet\Roo\Capabilities\FileAssociations"; ValueType: string; ValueName: ".htm"; ValueData: "RooHTML"
Root: HKA; Subkey: "Software\Clients\StartMenuInternet\Roo\Capabilities\FileAssociations"; ValueType: string; ValueName: ".html"; ValueData: "RooHTML"
Root: HKA; Subkey: "Software\Clients\StartMenuInternet\Roo\Capabilities\FileAssociations"; ValueType: string; ValueName: ".shtml"; ValueData: "RooHTML"
Root: HKA; Subkey: "Software\Clients\StartMenuInternet\Roo\Capabilities\FileAssociations"; ValueType: string; ValueName: ".xht"; ValueData: "RooHTML"
Root: HKA; Subkey: "Software\Clients\StartMenuInternet\Roo\Capabilities\FileAssociations"; ValueType: string; ValueName: ".xhtml"; ValueData: "RooHTML"
Root: HKA; Subkey: "Software\Clients\StartMenuInternet\Roo\Capabilities\FileAssociations"; ValueType: string; ValueName: ".pdf"; ValueData: "RooHTML"
Root: HKA; Subkey: "Software\Clients\StartMenuInternet\Roo\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: "{app}\roo.ico,0"
Root: HKA; Subkey: "Software\Clients\StartMenuInternet\Roo\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\Roo.exe"""
Root: HKA; Subkey: "Software\RegisteredApplications"; ValueType: string; ValueName: "Roo"; ValueData: "Software\Clients\StartMenuInternet\Roo\Capabilities"; Flags: uninsdeletevalue
Root: HKA; Subkey: "Software\Classes\.htm\OpenWithProgids"; ValueType: string; ValueName: "RooHTML"; ValueData: ""; Flags: uninsdeletevalue
Root: HKA; Subkey: "Software\Classes\.html\OpenWithProgids"; ValueType: string; ValueName: "RooHTML"; ValueData: ""; Flags: uninsdeletevalue
Root: HKA; Subkey: "Software\Classes\.pdf\OpenWithProgids"; ValueType: string; ValueName: "RooHTML"; ValueData: ""; Flags: uninsdeletevalue

[Run]
; The browser runs its network service (and other utilities) in an app
; container sandbox, which can only start programs the app-container SIDs may
; read. Chrome's own installer grants them; without it every start logs
; "Sandbox cannot access executable" and the network service is restarted.
Filename: "{sys}\icacls.exe"; Parameters: """{app}"" /grant *S-1-15-2-1:(OI)(CI)(RX) *S-1-15-2-2:(OI)(CI)(RX) /Q"; Flags: runhidden waituntilterminated; StatusMsg: "Setting folder permissions..."
; Windows caches the icons of shortcuts and taskbar buttons, so after an upgrade
; from a build with another icon it could keep showing the old one. This makes
; Explorer reload them (silent installs and updates included).
Filename: "{sys}\ie4uinit.exe"; Parameters: "-show"; Flags: runhidden waituntilterminated skipifdoesntexist; StatusMsg: "Refreshing icons..."
Filename: "{app}\Roo.exe"; Description: "{cm:LaunchProgram,Roo}"; Flags: nowait postinstall skipifsilent

[UninstallRun]
; Stop Roo (launcher, browser, server) before its files are removed.
; PsAppDir escapes the folder for the single-quoted PowerShell string.
Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -Command ""$d = '{code:PsAppDir}\'; Get-Process | Where-Object {{ $_.Path -and $_.Path.StartsWith($d, [StringComparison]::OrdinalIgnoreCase) } | Stop-Process -Force -ErrorAction SilentlyContinue"""; Flags: runhidden waituntilterminated; RunOnceId: "StopRoo"

[Code]
// {app} for use inside a single-quoted PowerShell string, where an apostrophe
// is written twice.
function PsAppDir(Param: String): String;
begin
  Result := ExpandConstant('{app}');
  StringChangeEx(Result, '''', '''''', True);
end;

// Runs stop-roo.ps1 against the install folder; returns its exit code, or -1
// when PowerShell could not be started.
function RunStopRoo(const Extra: String): Integer;
var
  Script: String;
  Code: Integer;
begin
  ExtractTemporaryFile('stop-roo.ps1');
  Script := ExpandConstant('{tmp}\stop-roo.ps1');
  if Exec(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'),
      '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "' +
      Script + '" -Dir "' + ExpandConstant('{app}') + '"' + Extra,
      '', SW_HIDE, ewWaitUntilTerminated, Code) then
    Result := Code
  else
    Result := -1;
end;

procedure AddMemo(var Memo: String; const Part, NewLine: String);
begin
  if Part = '' then Exit;
  if Memo <> '' then Memo := Memo + NewLine + NewLine;
  Memo := Memo + Part;
end;

// The Ready page says Roo will be closed, so it is no surprise.
function UpdateReadyMemo(Space, NewLine, MemoUserInfoInfo, MemoDirInfo, MemoTypeInfo,
  MemoComponentsInfo, MemoGroupInfo, MemoTasksInfo: String): String;
begin
  // On an upgrade the folder page is skipped and MemoDirInfo is empty, so
  // sections are joined only when there is something before them.
  Result := '';
  AddMemo(Result, MemoDirInfo, NewLine);
  AddMemo(Result, MemoGroupInfo, NewLine);
  AddMemo(Result, MemoTasksInfo, NewLine);
  if RunStopRoo(' -Check') = 2 then
    AddMemo(Result, 'Roo is open:' + NewLine + Space +
      'Setup will close it before installing. Your tabs are restored the next time it starts.', NewLine);
end;

// Close a running Roo before any file is replaced, so the user never has to.
function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := '';
  if RunStopRoo('') = 1 then
    Result := 'Roo is still running and could not be closed. Close Roo, then click Back and Next to try again.';
end;
