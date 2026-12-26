// Copyright 2026 Roo contributors
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Keeps one complete version of Roo on the disk at every moment of an update,
// and a mark that says which one it is. Part of [Code] in roo.iss; Roo.exe
// reads the same names (RestorePreviousVersion in RooLauncher.cs).
//
//   roo-previous-N           the old version's folders, renamed out of the way,
//                            with a copy of its Roo.exe
//   roo-previous-N.complete  the mark. While it exists the old version is the
//                            complete one: each of its folders is in
//                            roo-previous-N or, if it is not there, still in its
//                            own place. Without the mark the version in its own
//                            place is the complete one and roo-previous-N is
//                            never used again, however much of it is left.
//   roo-old-N                waits to be deleted; never used.
//
// The chosen folder can hold files of the user, also in a folder that has one of
// Roo's names. Only files that Roo's Setup installed are ever replaced or
// deleted; everything else goes back to its place. Two lists say which files are
// Roo's: roo-files.txt in roo-previous-N and roo-old-N for what is in that
// folder, and new-files.txt in roo-previous-N for the version being installed.
//
// Deleting the mark is the one step that switches to the new version. It comes
// after every file was copied and checked, and before anything is deleted.
// README.md lists what can be on the disk when an update is cut off.

const
  PartCount = 4;
  Mark = '.complete';
  FileList = 'roo-files.txt'; // "<size> <path>" lines, then "end"
  NewFileList = 'new-files.txt';
  Megabyte = 1048576;
  ReserveBytes = 104857600; // the updater in the app keeps the same (disk-space.ts)
  MOVEFILE_REPLACE_EXISTING = 1;
  MOVEFILE_WRITE_THROUGH = 8;
  GENERIC_WRITE = $40000000;
  FILE_SHARE_ALL = 7;
  OPEN_EXISTING = 3;
  INVALID_HANDLE_VALUE = -1;

function MoveFileEx(const FromName, ToName: String; Flags: DWORD): BOOL;
  external 'MoveFileExW@kernel32.dll stdcall';
function CreateFile(const Name: String; Access, Share, Security, Disposition, Flags, Template: DWORD): THandle;
  external 'CreateFileW@kernel32.dll stdcall';
function FlushFileBuffers(Handle: THandle): BOOL;
  external 'FlushFileBuffers@kernel32.dll stdcall';
function CloseHandle(Handle: THandle): BOOL;
  external 'CloseHandle@kernel32.dll stdcall';

function RooPart(I: Integer): String;
begin
  case I of
    0: Result := 'browser';
    1: Result := 'server';
    2: Result := 'extension';
  else
    Result := 'app'; // only Roo 0.0.168 and earlier, which also had a Roo.vbs
  end;
end;

// A virus scanner or a search indexer can hold a file for a moment.
function RenamePatiently(const FromName, ToName: String): Boolean;
var
  Tries: Integer;
begin
  Result := RenameFile(FromName, ToName);
  for Tries := 1 to 20 do begin
    if Result then Exit;
    Sleep(500);
    Result := RenameFile(FromName, ToName);
  end;
  if not Result then Log('could not rename ' + FromName + ' to ' + ToName);
end;

// Hands the file to the disk now, so that a power cut cannot leave it empty.
procedure FlushFile(const Name: String);
var
  Handle: THandle;
begin
  Handle := CreateFile(Name, GENERIC_WRITE, FILE_SHARE_ALL, 0, OPEN_EXISTING, 0, 0);
  if Handle = INVALID_HANDLE_VALUE then Exit;
  FlushFileBuffers(Handle);
  CloseHandle(Handle);
end;

// Without a whole Roo.exe nothing can put the previous version back.
procedure FlushRooExe;
begin
  FlushFile(ExpandConstant('{app}\Roo.exe'));
end;

// Replaces Target in one step: it is never missing.
function ReplaceWithCopy(const Source, Target: String): Boolean;
begin
  Result := FileCopy(Source, Target + '.new', False);
  if Result then FlushFile(Target + '.new');
  if Result then Result := MoveFileEx(Target + '.new', Target, MOVEFILE_REPLACE_EXISTING or MOVEFILE_WRITE_THROUGH);
  if not Result then begin
    Log('could not replace ' + Target);
    DeleteFile(Target + '.new');
  end;
end;

function SameFile(const A, B: String): Boolean;
begin
  Result := False;
  try
    Result := GetSHA256OfFile(A) = GetSHA256OfFile(B);
  except
  end;
end;

// Returns False for a list that is not whole.
function LoadFileList(const Name: String; var Lines: TArrayOfString): Boolean;
begin
  Result := LoadStringsFromFile(Name, Lines) and (GetArrayLength(Lines) > 1);
  if Result then Result := Lines[GetArrayLength(Lines) - 1] = 'end';
end;

// Names without regard to capitals, each one once.
function NewNames: TStringList;
begin
  Result := TStringList.Create;
  Result.Sorted := True;
end;

// Adds a file, relative to {app}, and the folders it is in.
procedure AddRooFile(Files, Folders: TStringList; Name: String);
begin
  Files.Add(Name);
  Name := ExtractFileDir(Name);
  while Name <> '' do begin
    Folders.Add(Name);
    Name := ExtractFileDir(Name);
  end;
end;

function ReadFileList(const Name: String; Files, Folders: TStringList): Boolean;
var
  Lines: TArrayOfString;
  I: Integer;
begin
  Result := LoadFileList(Name, Lines);
  if not Result then Exit;
  for I := 0 to GetArrayLength(Lines) - 2 do
    AddRooFile(Files, Folders, Copy(Lines[I], Pos(' ', Lines[I]) + 1, Length(Lines[I])));
end;

// Setup's own uninstall log, {app}\unins000.dat, names every file that any
// version of Roo installed here. After a header it consists of blocks (size, not
// size, checksum, data); their data together is a row of records (kind, flags,
// size, data). A log that does not read well to its very end counts for nothing.
const
  LogHeader = 448;
  LogAppId = 65; // where the header has the program's AppId
  LogEndOffset = 329; // where the header has the size of the log
  LogDeleteFolder = $81;
  LogDeleteFile = $82;

var
  LogData: AnsiString;
  LogPos, LogBlockEnd: Integer;
  LogOk: Boolean;

function LogInteger(P: Integer): Integer;
begin
  Result := Ord(LogData[P]) or (Ord(LogData[P + 1]) shl 8) or (Ord(LogData[P + 2]) shl 16) or (Ord(LogData[P + 3]) shl 24);
end;

procedure LogSkip(Count: Integer);
var
  Step: Integer;
begin
  if Count < 0 then LogOk := False;
  while LogOk and (Count > 0) do begin
    if LogPos = LogBlockEnd then begin
      LogOk := LogPos + 12 <= Length(LogData);
      if LogOk then LogOk := (LogInteger(LogPos) > 0) and (LogInteger(LogPos + 4) = not LogInteger(LogPos)) and
        (LogInteger(LogPos) <= Length(LogData) - LogPos - 11);
      if not LogOk then Exit;
      LogBlockEnd := LogPos + 12 + LogInteger(LogPos);
      LogPos := LogPos + 12;
    end;
    Step := LogBlockEnd - LogPos;
    if Step > Count then Step := Count;
    LogPos := LogPos + Step;
    Count := Count - Step;
  end;
end;

function LogNumber(Bytes: Integer): Integer;
var
  I: Integer;
begin
  Result := 0;
  for I := 0 to Bytes - 1 do begin
    LogSkip(1);
    if not LogOk then Exit;
    Result := Result or (Ord(LogData[LogPos - 1]) shl (8 * I));
  end;
end;

function ReadUninstallLog(const Name, App: String; Files, Folders: TStringList): Boolean;
var
  Kind, Size, Bytes, I: Integer;
  AppId, Path: String;
begin
  LogOk := LoadStringFromFile(Name, LogData) and (Length(LogData) > LogHeader);
  if LogOk then LogOk := (Copy(LogData, 1, 28) = 'Inno Setup Uninstall Log (b)') and (LogInteger(LogEndOffset) = Length(LogData));
  // Another program can be installed in the same folder. Its files are not Roo's.
  AppId := Copy('{#SetupSetting("AppId")}', 2, 128); // written there with two {
  if LogOk and (Copy(LogData, LogAppId, Length(AppId)) <> AppId) then begin
    LogData := '';
    Result := True;
    Exit;
  end;
  LogPos := LogHeader + 1;
  LogBlockEnd := LogPos;
  while LogOk and (LogPos <= Length(LogData)) do begin
    Kind := LogNumber(2);
    LogSkip(4);
    Size := LogNumber(4);
    if (Kind = LogDeleteFile) or (Kind = LogDeleteFolder) then begin
      // The path comes first: $FE, minus its size in bytes, UTF-16.
      if LogNumber(1) <> $FE then LogOk := False;
      Bytes := -LogNumber(4);
      if (Bytes <= 0) or (Bytes > Size - 5) then LogOk := False;
      Path := '';
      if LogOk then for I := 1 to Bytes div 2 do Path := Path + Chr(LogNumber(2));
      Size := Size - 5 - Bytes;
      if CompareText(Copy(Path, 1, Length(App) + 1), App + '\') = 0 then begin
        Path := Copy(Path, Length(App) + 2, Length(Path));
        if Kind = LogDeleteFile then AddRooFile(Files, Folders, Path) else Folders.Add(Path);
      end;
    end;
    LogSkip(Size);
  end;
  LogData := '';
  Result := LogOk;
end;

// The files that Roo's Setup installed in {app}, now or earlier. Without a
// usable log only the names of the new version's files are known to be Roo's;
// everything else stays.
procedure ReadInstalledFiles(const App: String; Files, Folders: TStringList);
var
  Found: TFindRec;
  Ok: Boolean;
begin
  Ok := FindFirst(App + '\unins*.dat', Found);
  if Ok then try
    repeat
      Ok := ReadUninstallLog(App + '\' + Found.Name, App, Files, Folders);
    until not Ok or not FindNext(Found);
  finally
    FindClose(Found);
  end;
  if Ok and (Files.Count > 0) then Exit;
  Log('no usable list of the installed files');
  Files.Clear;
  Folders.Clear;
  ReadFileList(ExpandConstant('{tmp}\') + FileList, Files, Folders);
end;

function SaveFileList(const Name: String; Files: TStringList): Boolean;
var
  Lines: TArrayOfString;
  I: Integer;
begin
  SetArrayLength(Lines, Files.Count + 1);
  for I := 0 to Files.Count - 1 do Lines[I] := '- ' + Files[I];
  Lines[Files.Count] := 'end';
  Result := SaveStringsToUTF8File(Name, Lines, False);
  if Result then FlushFile(Name);
end;

function Exists(const Name: String): Boolean;
begin
  Result := FileExists(Name) or DirExists(Name);
end;

// A free name next to Name: 'notes (kept).txt'.
function KeptName(const Name: String): String;
var
  Base, Ext: String;
  N: Integer;
begin
  Ext := ExtractFileExt(Name);
  Base := Copy(Name, 1, Length(Name) - Length(Ext));
  Result := Base + ' (kept)' + Ext;
  N := 2;
  while Exists(Result) do begin
    Result := Base + ' (kept ' + IntToStr(N) + ')' + Ext;
    N := N + 1;
  end;
end;

var
  KeptFrom, KeptAs: TStringList; // files of the user that stood in Roo's way

// Gives the user's files their names back, when Roo is not installed after all.
procedure UndoKeepUsersFiles;
var
  I: Integer;
begin
  if KeptFrom = nil then Exit;
  for I := KeptFrom.Count - 1 downto 0 do
    if not Exists(KeptFrom[I]) then RenameFile(KeptAs[I], KeptFrom[I]);
  KeptFrom.Clear;
  KeptAs.Clear;
end;

// Renames each file of the user that has the name of a new file of Roo.
// Installed has Roo's own files.
function KeepUsersFiles(const App: String; Installed: TStringList): Boolean;
var
  Lines: TArrayOfString;
  Name: String;
  I: Integer;
begin
  KeptFrom := TStringList.Create;
  KeptAs := TStringList.Create;
  Result := LoadFileList(ExpandConstant('{tmp}\') + FileList, Lines);
  for I := 0 to GetArrayLength(Lines) - 2 do begin
    Name := Copy(Lines[I], Pos(' ', Lines[I]) + 1, Length(Lines[I]));
    if not Result or (Installed.IndexOf(Name) >= 0) or not Exists(App + '\' + Name) then Continue;
    KeptFrom.Add(App + '\' + Name);
    KeptAs.Add(KeptName(App + '\' + Name));
    Result := RenamePatiently(App + '\' + Name, KeptAs[KeptAs.Count - 1]);
    Log('kept as ' + KeptAs[KeptAs.Count - 1]);
  end;
  if not Result then UndoKeepUsersFiles;
end;

// The folder whose mark says that it holds the complete version, or ''.
function MarkedPrevious(const App: String): String;
var
  Found: TFindRec;
begin
  Result := '';
  if not FindFirst(App + '\roo-previous-*' + Mark, Found) then Exit;
  Result := App + '\' + Copy(Found.Name, 1, Length(Found.Name) - Length(Mark));
  FindClose(Found);
end;

// True for the names that FreeFolder gives, so not for a user's 'roo-old-photos'.
function IsOldFolder(Name: String): Boolean;
begin
  if Pos('roo-previous-', Name) = 1 then Delete(Name, 1, Length('roo-previous-'))
  else if Pos('roo-old-', Name) = 1 then Delete(Name, 1, Length('roo-old-'))
  else Name := '';
  Result := StrToIntDef(Name, 0) > 0;
end;

function FreeFolder(const App, Name: String): String;
var
  N: Integer;
begin
  N := 1;
  repeat
    Result := App + '\' + Name + '-' + IntToStr(N);
    N := N + 1;
  until not DirExists(Result) and not FileExists(Result) and not FileExists(Result + Mark);
end;

// Puts the version that the mark names back in its own place, then removes the
// mark. Cut off at any point, it can simply be run again.
function RestorePrevious(const App: String): Boolean;
var
  Kept, Old, Name: String;
  I: Integer;
begin
  Kept := MarkedPrevious(App);
  Result := Kept = '';
  if Result then Exit;
  Old := FreeFolder(App, 'roo-old');
  if not CreateDir(Old) then Exit;
  // On a full disk the list cannot be copied, but it can be moved.
  if not FileCopy(Kept + '\' + NewFileList, Old + '\' + FileList, False) then begin
    DeleteFile(Old + '\' + FileList);
    RenameFile(Kept + '\' + NewFileList, Old + '\' + FileList);
  end;
  for I := 0 to PartCount - 1 do begin
    Name := '\' + RooPart(I);
    // What stands in the place of a moved folder is the unfinished new version.
    if (DirExists(Kept + Name) or DirExists(Kept + Name + '-none')) and DirExists(App + Name) then
      if not RenamePatiently(App + Name, Old + Name) then Exit;
    if DirExists(Kept + Name) then
      if not RenamePatiently(Kept + Name, App + Name) then Exit;
  end;
  if FileExists(Kept + '\Roo.exe') and not SameFile(Kept + '\Roo.exe', App + '\Roo.exe') then
    if not ReplaceWithCopy(Kept + '\Roo.exe', App + '\Roo.exe') then Exit;
  Result := DeleteFile(Kept + Mark);
  Log('put the previous version back: ' + IntToStr(Ord(Result)));
end;

// Moves the installed version out of the way of the new one. Returns False,
// with everything back in its place, when a file is in use. Installed has the
// files of Roo.
function SetPreviousAside(const App: String; Installed: TStringList): Boolean;
var
  Kept, Name: String;
  I: Integer;
begin
  Kept := FreeFolder(App, 'roo-previous');
  Result := CreateDir(Kept) and SaveFileList(Kept + '\' + FileList, Installed) and
    FileCopy(ExpandConstant('{tmp}\') + FileList, Kept + '\' + NewFileList, False);
  if Result and FileExists(App + '\Roo.exe') then
    Result := FileCopy(App + '\Roo.exe', Kept + '\Roo.exe', False) and SameFile(App + '\Roo.exe', Kept + '\Roo.exe');
  for I := 0 to 2 do
    if Result and not DirExists(App + '\' + RooPart(I)) then
      Result := CreateDir(Kept + '\' + RooPart(I) + '-none');
  if not Result then begin
    DelTree(Kept, True, True, True); // only copies so far
    Exit;
  end;
  FlushFile(Kept + '\Roo.exe');
  FlushFile(Kept + '\' + NewFileList);

  Result := SaveStringToFile(Kept + Mark, 'This folder holds the complete version of Roo until the update is finished.' + #13#10, False);
  // The new Roo.exe goes first: it knows the mark, so it can bring the previous
  // version back if the update is cut off from here on.
  if Result then Result := ReplaceWithCopy(ExpandConstant('{tmp}\Roo.exe'), App + '\Roo.exe');
  for I := 0 to PartCount - 1 do begin
    Name := '\' + RooPart(I);
    if Result and DirExists(App + Name) and ((I < 3) or FileExists(App + '\Roo.vbs')) then
      Result := RenamePatiently(App + Name, Kept + Name);
  end;
  if not Result then RestorePrevious(App);
end;

// The switch: from here on the new version is the complete one.
function FinishUpdate(const App: String): Boolean;
var
  Kept: String;
  Tries: Integer;
begin
  Kept := MarkedPrevious(App);
  Result := Kept = '';
  for Tries := 1 to 20 do begin
    if Result then Exit;
    Result := DeleteFile(Kept + Mark);
    if not Result then Sleep(500);
  end;
end;

// Moves something of the user back to its place.
function GiveBack(const FromName, ToName: String; IsLink: Boolean): Boolean;
begin
  Result := not IsLink and DirExists(ToName) and RemoveDir(FromName); // only an empty folder
  if Result then Exit;
  ForceDirectories(ExtractFileDir(ToName));
  if Exists(ToName) then Result := RenameFile(FromName, KeptName(ToName))
  else Result := RenameFile(FromName, ToName);
  Log('gave back ' + ToName + ': ' + IntToStr(Ord(Result)));
end;

// Deletes Old\Name if it is Roo's and gives everything else back. A folder of
// Roo goes when it is empty. Without MayDelete it only gives back. Returns False
// while something is left.
function DeleteRooFiles(const App, Old, Name: String; Files, Folders: TStringList; MayDelete: Boolean): Boolean;
var
  Found: TFindRec;
  Names: TStringList;
  IsFolder, IsLink: Boolean;
  I: Integer;
begin
  Result := not FindFirst(Old + '\' + Name, Found);
  if Result then Exit;
  FindClose(Found);
  IsFolder := Found.Attributes and FILE_ATTRIBUTE_DIRECTORY <> 0;
  IsLink := Found.Attributes and FILE_ATTRIBUTE_REPARSE_POINT <> 0;
  if not IsFolder and (Files.IndexOf(Name) >= 0) then
    Result := MayDelete and DelTree(Old + '\' + Name, False, True, False)
  else if not IsFolder or IsLink or (Folders.IndexOf(Name) < 0) then
    Result := GiveBack(Old + '\' + Name, App + '\' + Name, IsLink)
  else begin
    Result := True;
    Names := TStringList.Create;
    try
      if FindFirst(Old + '\' + Name + '\*', Found) then try
        repeat
          if (Found.Name <> '.') and (Found.Name <> '..') then Names.Add(Name + '\' + Found.Name);
        until not FindNext(Found);
      finally
        FindClose(Found);
      end;
      for I := 0 to Names.Count - 1 do
        if not DeleteRooFiles(App, Old, Names[I], Files, Folders, MayDelete) then Result := False;
    finally
      Names.Free;
    end;
    if Result then Result := RemoveDir(Old + '\' + Name);
  end;
end;

// Deletes what no version needs any more. A folder is renamed before anything
// in it is deleted; if that fails it is left for the next Setup, and only the
// user's files go back now.
procedure DeleteOldFolders(const App: String);
var
  Folders, RooFiles, RooFolders: TStringList;
  Found: TFindRec;
  Old: String;
  I, Part: Integer;
  Empty, MayDelete: Boolean;
begin
  Folders := TStringList.Create;
  RooFiles := NewNames;
  RooFolders := NewNames;
  try
    if FindFirst(App + '\roo-*', Found) then try
      repeat
        if (Found.Attributes and FILE_ATTRIBUTE_DIRECTORY <> 0) and IsOldFolder(Found.Name) then
          Folders.Add(App + '\' + Found.Name);
      until not FindNext(Found);
    finally
      FindClose(Found);
    end;
    for I := 0 to Folders.Count - 1 do begin
      Old := Folders[I];
      if FileExists(Old + Mark) then Continue; // the complete version
      RooFiles.Clear;
      RooFolders.Clear;
      // Without its list nothing in a folder is known to be Roo's.
      if not ReadFileList(Old + '\' + FileList, RooFiles, RooFolders) then begin
        Log('no list of the files in ' + Old);
        DeleteFile(Old + '\' + FileList);
        RemoveDir(Old); // only when empty
        Continue;
      end;
      MayDelete := True;
      if Pos(App + '\roo-previous-', Old) = 1 then begin
        Old := FreeFolder(App, 'roo-old');
        MayDelete := RenameFile(Folders[I], Old);
        if not MayDelete then Old := Folders[I];
      end;
      Empty := True;
      for Part := 0 to PartCount - 1 do
        if not DeleteRooFiles(App, Old, RooPart(Part), RooFiles, RooFolders, MayDelete) then Empty := False;
      if not Empty then Continue;
      // The rest that Setup or Roo.exe put there. The list goes last.
      for Part := 0 to PartCount - 1 do RemoveDir(Old + '\' + RooPart(Part) + '-none');
      DeleteFile(Old + '\Roo.exe');
      DeleteFile(Old + '\' + NewFileList);
      DeleteFile(Old + '\' + FileList);
      RemoveDir(Old);
    end;
  finally
    RooFolders.Free;
    RooFiles.Free;
    Folders.Free;
  end;
end;

function FolderBytes(const Folder: String): Int64;
var
  Found: TFindRec;
  Size: Int64;
begin
  Result := 0;
  if FindFirst(Folder + '\*', Found) then try
    repeat
      if (Found.Name = '.') or (Found.Name = '..') or (Found.Attributes and FILE_ATTRIBUTE_REPARSE_POINT <> 0) then Continue;
      if Found.Attributes and FILE_ATTRIBUTE_DIRECTORY <> 0 then Result := Result + FolderBytes(Folder + '\' + Found.Name)
      else if FileSize64(Folder + '\' + Found.Name, Size) then Result := Result + Size;
    until not FindNext(Found);
  finally
    FindClose(Found);
  end;
end;

// What Setup deletes before it copies anything: the rest of an earlier update.
function LeftoverBytes(const App: String): Int64;
var
  Found: TFindRec;
  Kept, Name: String;
  I: Integer;
begin
  Result := 0;
  Kept := MarkedPrevious(App);
  if FindFirst(App + '\roo-*', Found) then try
    repeat
      if (Found.Attributes and FILE_ATTRIBUTE_DIRECTORY <> 0) and (App + '\' + Found.Name <> Kept) and IsOldFolder(Found.Name) then
        Result := Result + FolderBytes(App + '\' + Found.Name);
    until not FindNext(Found);
  finally
    FindClose(Found);
  end;
  if Kept = '' then Exit;
  // An unfinished new version stands in the place of each moved folder.
  for I := 0 to PartCount - 1 do begin
    Name := '\' + RooPart(I);
    if DirExists(Kept + Name) or DirExists(Kept + Name + '-none') then Result := Result + FolderBytes(App + Name);
  end;
end;

// The new version is copied while the installed one is still there. Returns a
// message when the disk has no room for it. Changes nothing.
function MissingSpace(const App: String): String;
var
  Lines: TArrayOfString;
  Needed, Free, Total: Int64;
  I: Integer;
begin
  Result := '';
  if not LoadFileList(ExpandConstant('{tmp}\') + FileList, Lines) then Exit;
  if not GetSpaceOnDisk64(ExtractFileDrive(App), Free, Total) then Exit;
  Needed := ReserveBytes;
  for I := 0 to GetArrayLength(Lines) - 2 do
    Needed := Needed + StrToInt64(Copy(Lines[I], 1, Pos(' ', Lines[I]) - 1));
  if Free < Needed then Free := Free + LeftoverBytes(App);
  if Free >= Needed then Exit;
  Needed := (Needed + Megabyte - 1) div Megabyte;
  Free := Free div Megabyte;
  Result := 'Not enough free space on drive ' + ExtractFileDrive(App) + '. Roo needs ' + IntToStr(Needed) +
    ' MB, and ' + IntToStr(Free) + ' MB is free. Free up another ' + IntToStr(Needed - Free) +
    ' MB, then click Back and Next to try again.';
end;

// Runs before the switch: each new file must be there with its full size (a virus
// scanner can remove one) and really on the disk. Returns what is wrong, or ''.
function CheckNewFiles(const App: String): String;
var
  Lines: TArrayOfString;
  I, Space: Integer;
  Name: String;
  Size: Int64;
begin
  Result := 'Setup''s list of files is damaged.';
  if not LoadFileList(ExpandConstant('{tmp}\') + FileList, Lines) then Exit;
  for I := 0 to GetArrayLength(Lines) - 2 do begin
    Space := Pos(' ', Lines[I]);
    Name := App + '\' + Copy(Lines[I], Space + 1, Length(Lines[I]));
    Result := 'This file is missing or not complete, although Setup installed it: ' + Name + #13#10 +
      'A security program may have removed it.';
    if not FileSize64(Name, Size) then Exit;
    if IntToStr(Size) <> Copy(Lines[I], 1, Space - 1) then Exit;
    FlushFile(Name);
  end;
  Result := '';
end;
