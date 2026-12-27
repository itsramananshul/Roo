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
; Silent install: Roo-<ver>-x64-setup.exe /VERYSILENT /SUPPRESSMSGBOXES (the
; in-app updater adds /NORESTART /SP- /CURRENTUSER or /ALLUSERS).

#ifndef RooVersion
  #error Define RooVersion (ISCC /DRooVersion=x.y.z)
#endif
#ifndef RooVersionQuad
  #define RooVersionQuad RooVersion + ".0"
#endif
; build-windows.ps1 defines RestoresTabs when the packed browser can do it.
#ifdef RestoresTabs
  #define TabsText " Your tabs are restored the next time it starts."
#else
  #define TabsText ""
#endif
#ifndef StageDir
  #error Define StageDir, the staged app folder (build\stage\Roo)
#endif
#if !FileExists(StageDir + "\roo-files.txt")
  #error Run installer\write-file-list.ps1 on StageDir first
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
; and the updater, which names the mode of the Roo it updates. Roo 0.0.195's
; updater names none: with /SUPPRESSMSGBOXES that means "for me only", without
; a question.
PrivilegesRequiredOverridesAllowed=dialog commandline
; "no": ask even when Roo is already installed. With "yes" Setup repeats the
; earlier choice without asking, so someone whose Roo is installed only for
; them would never be offered "Install for all users". [Code] keeps the two
; kinds of install from ending up side by side.
UsePreviousPrivileges=no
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
; One Setup at a time, and Roo.exe can tell a running update from one that was
; cut off (SetupMutexName in RooLauncher.cs).
SetupMutex=RooSetup-6C1D0F5E-8A3B-4E7A-9D2F-3B7C1A5E9F42,Global\RooSetup-6C1D0F5E-8A3B-4E7A-9D2F-3B7C1A5E9F42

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

[Files]
; Used only while Setup runs (see [Code]); never installed.
Source: "{#StageDir}\roo-files.txt"; Flags: dontcopy
Source: "{#StageDir}\Roo.exe"; Flags: dontcopy
Source: "{#SourcePath}installer\stop-roo.ps1"; Flags: dontcopy
Source: "{#SourcePath}installer\remove-per-user-roo.ps1"; Flags: dontcopy
Source: "{#StageDir}\Roo.exe"; DestDir: "{app}"; Flags: ignoreversion; AfterInstall: FlushRooExe
Source: "{#StageDir}\*"; DestDir: "{app}"; Excludes: "\roo-files.txt,\Roo.exe"; Flags: ignoreversion recursesubdirs createallsubdirs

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
; PsAppDir escapes the folder for the single-quoted PowerShell string. The
; uninstaller itself runs from that folder too: stopping it would make Windows
; report a failed uninstall (exit code -1).
Filename: "{sys}\WindowsPowerShell\v1.0\powershell.exe"; Parameters: "-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -Command ""$d = '{code:PsAppDir}\'; Get-Process | Where-Object {{ $_.Path -and $_.Path.StartsWith($d, [StringComparison]::OrdinalIgnoreCase) -and $_.Name -notlike 'unins*' } | Stop-Process -Force -ErrorAction SilentlyContinue"""; Flags: runhidden waituntilterminated; RunOnceId: "StopRoo"

[Code]
#include "installer\versions.iss"

// {app} for use inside a single-quoted PowerShell string, where an apostrophe
// or typographic single quote (U+2018 to U+201B) is written twice.
function PsAppDir(Param: String): String;
begin
  Result := ExpandConstant('{app}');
  StringChangeEx(Result, '''', '''''', True);
  StringChangeEx(Result, #$2018, #$2018#$2018, True);
  StringChangeEx(Result, #$2019, #$2019#$2019, True);
  StringChangeEx(Result, #$201A, #$201A#$201A, True);
  StringChangeEx(Result, #$201B, #$201B#$201B, True);
end;

const
  UninstallKey = 'Software\Microsoft\Windows\CurrentVersion\Uninstall\{6C1D0F5E-8A3B-4E7A-9D2F-3B7C1A5E9F42}_is1';

// Looks for a Roo installed for one user only, in the registry of every user
// who is signed in (an elevated Setup can run with another Windows account).
// With a folder: only one that is installed in or above that folder.
function PerUserRooFound(const Folder: String): Boolean;
var
  Users: TArrayOfString;
  Dir: String;
  I: Integer;
begin
  Result := False;
  if not RegGetSubkeyNames(HKEY_USERS, '', Users) then Exit;
  for I := 0 to GetArrayLength(Users) - 1 do
    if RegQueryStringValue(HKEY_USERS, Users[I] + '\' + UninstallKey, 'Inno Setup: App Path', Dir) then
      if (Folder = '') or (Pos(Lowercase(AddBackslash(Dir)), Lowercase(AddBackslash(Folder))) = 1) then
        Result := True;
end;

// "For me only" next to an all-users Roo would add a second copy. A per-user
// Roo that is already there can still be updated.
function InitializeSetup: Boolean;
begin
  Result := IsAdminInstallMode or RegKeyExists(HKCU, UninstallKey) or not RegKeyExists(HKLM, UninstallKey);
  if not Result then
    SuppressibleMsgBox('Roo is already installed for all users of this computer.' + #13#10#13#10 +
      'To update it, run Setup again and choose "Install for all users".', mbError, MB_OK, IDOK);
end;

// Runs remove-per-user-roo.ps1 as the user who started Setup; returns its exit
// code, or -1 when it could not be started. The text is passed instead of the
// file, because that user may not be allowed to read an elevated Setup's
// temporary folder.
function RunRemovePerUserRoo(const Extra: String): Integer;
var
  Text: AnsiString;
  Code: Integer;
begin
  Result := -1;
  ExtractTemporaryFile('remove-per-user-roo.ps1');
  if not LoadStringFromFile(ExpandConstant('{tmp}\remove-per-user-roo.ps1'), Text) then Exit;
  if ExecAsOriginalUser(ExpandConstant('{sys}\WindowsPowerShell\v1.0\powershell.exe'),
      '-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -Command "& {' + #13#10 +
      String(Text) + #13#10 + '} -New ''' + PsAppDir('') + ''' -Key ''' + UninstallKey + '''' + Extra + '"',
      '', SW_HIDE, ewWaitUntilTerminated, Code) then
    Result := Code;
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
      'Setup will close it before installing.{#TabsText}', NewLine);
  if IsAdminInstallMode and PerUserRooFound('') then begin
    AddMemo(Result, 'Roo is also installed for one user only:' + NewLine + Space +
      'If it is yours, Setup removes that copy after installing. Your profile, chats and settings are kept.', NewLine);
    if RunRemovePerUserRoo(' -Check') = 2 then
      AddMemo(Result, 'Roo is open:' + NewLine + Space +
        'Setup will close it after installing.{#TabsText}', NewLine);
  end;
end;

const
  FilesInUse = 'Another program is using Roo''s files. Close it, then click Back and Next to try again.';

var
  Updating: Boolean; // the installed version is set aside
  Finished: Boolean; // the new version is the complete one
  Problem: String; // why it is not, although every file was copied

// Close a running Roo before any file is replaced, so the user never has to.
// Everything that can stop Setup is found out here: the installed version is
// complete and in its own place whenever this returns a message.
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  App: String;
  Installed, Folders: TStringList;
  IsUpdate: Boolean;
begin
  Result := '';
  App := ExpandConstant('{app}');
  // Removing the per-user copy later would delete the new files.
  if IsAdminInstallMode and PerUserRooFound(App) then begin
    Result := 'This folder belongs to a Roo that is installed for one user only. Choose another folder.';
    Exit;
  end;
  ExtractTemporaryFile(FileList);
  ExtractTemporaryFile('Roo.exe');
  Result := MissingSpace(App);
  if Result <> '' then Exit;
  if RunStopRoo('') = 1 then begin
    Result := 'Roo is still running and could not be closed. Close Roo, then click Back and Next to try again.';
    Exit;
  end;
  // An earlier update was cut off.
  if not RestorePrevious(App) then begin
    Result := FilesInUse;
    Exit;
  end;
  DeleteOldFolders(App);
  IsUpdate := FileExists(App + '\Roo.exe') or FileExists(App + '\Roo.vbs') or FileExists(App + '\browser\RooNav.exe');
  Installed := NewNames;
  Folders := NewNames;
  try
    if IsUpdate then ReadInstalledFiles(App, Installed, Folders);
    if not KeepUsersFiles(App, Installed) then begin
      Result := FilesInUse;
      Exit;
    end;
    if not IsUpdate then Exit;
    Updating := SetPreviousAside(App, Installed);
    if Updating then Exit;
    Result := FilesInUse;
    UndoKeepUsersFiles;
    DeleteOldFolders(App);
  finally
    Folders.Free;
    Installed.Free;
  end;
end;

// Setup failed or was cancelled.
procedure DeinitializeSetup;
begin
  if Finished then Exit;
  if Updating and RestorePrevious(ExpandConstant('{app}')) then DeleteOldFolders(ExpandConstant('{app}'));
  UndoKeepUsersFiles;
end;

// Inno Setup counts the copying as a success, so the caller has to be told.
function GetCustomSetupExitCode: Integer;
begin
  Result := 0;
  if Problem <> '' then Result := 1;
end;

procedure CurPageChanged(CurPageID: Integer);
var
  Added: Integer;
begin
  if (CurPageID <> wpFinished) or (Problem = '') then Exit;
  WizardForm.FinishedHeadingLabel.Caption := 'Roo was not installed';
  WizardForm.FinishedLabel.Caption := Problem;
  // The label keeps the height of Inno's own text, which would hide the end of a longer one.
  Added := WizardForm.FinishedLabel.AdjustHeight;
  WizardForm.RunList.Top := WizardForm.RunList.Top + Added;
  WizardForm.RunList.Height := WizardForm.RunList.Height - Added;
end;

// Roo.exe copies the common Start menu shortcut into the user's own Start
// menu so a taskbar pin can be stamped. Remove that copy on uninstall, but
// only when it starts this install's Roo.exe; a shortcut of the user's own is
// left alone.
procedure RemoveOwnStartMenuShortcut;
var
  Shell, Link: Variant;
  Path, Target: String;
begin
  Path := ExpandConstant('{userprograms}\Roo.lnk');
  if not FileExists(Path) then Exit;
  try
    Shell := CreateOleObject('WScript.Shell');
    Link := Shell.CreateShortcut(Path);
    Target := Link.TargetPath;
  except
    Log('could not read shortcut ' + Path);
    Exit;
  end;
  if Lowercase(Target) <> Lowercase(ExpandConstant('{app}\Roo.exe')) then Exit;
  if DeleteFile(Path) then Log('removed ' + Path) else Log('could not remove ' + Path);
end;

// Everything {app} holds of an update that was cut off, before the uninstaller
// removes the files it knows.
procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
begin
  if CurUninstallStep <> usUninstall then Exit;
  if IsAdminInstallMode then RemoveOwnStartMenuShortcut;
  if RestorePrevious(ExpandConstant('{app}')) then DeleteOldFolders(ExpandConstant('{app}'));
end;

// ssPostInstall comes only after a complete install: when Setup is cancelled,
// refused by Windows or fails, the per-user copy is not touched.
procedure CurStepChanged(CurStep: TSetupStep);
var
  App: String;
  Code: Integer;
begin
  if CurStep <> ssPostInstall then Exit;
  App := ExpandConstant('{app}');
  Problem := CheckNewFiles(App);
  if (Problem = '') and not FinishUpdate(App) then Problem := 'Another program is using Roo''s files.';
  if Problem <> '' then begin
    // The per-user copy below stays too.
    if not Updating then Problem := Problem + #13#10#13#10 + 'Run Setup again to install Roo.'
    else if RestorePrevious(App) then Problem := Problem + #13#10#13#10 + 'The version of Roo that you had is back in its place.'
    else Problem := Problem + #13#10#13#10 + 'The version of Roo that you had comes back the next time you start Roo.';
    SuppressibleMsgBox('Roo was not installed.' + #13#10#13#10 + Problem, mbCriticalError, MB_OK, IDOK);
    Exit;
  end;
  Finished := True;
  DeleteOldFolders(App);
  // Roo 0.0.168 and earlier: a PowerShell/VBScript launcher around an app folder.
  if Updating and FileExists(App + '\Roo.vbs') then begin
    DeleteFile(App + '\Roo.vbs');
    DeleteFile(App + '\launch.ps1');
    RemoveDir(App + '\data'); // only when empty
  end;
  if not IsAdminInstallMode then Exit;
  Code := RunRemovePerUserRoo('');
  Log('remove-per-user-roo.ps1: ' + IntToStr(Code));
  if (Code = 1) or ((Code <> 0) and PerUserRooFound('')) then
    SuppressibleMsgBox('Roo is installed for all users. A copy installed for one user only is still on this computer, because Setup could not remove it.' + #13#10#13#10 +
      'To remove it, sign in as that user and open Windows Settings, Installed apps. The profile, chats and settings are kept.',
      mbInformation, MB_OK, IDOK);
end;
