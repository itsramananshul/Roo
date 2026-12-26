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
// Deleting the mark is the one step that switches to the new version. It comes
// after every file was copied and checked, and before anything is deleted.
// README.md lists what can be on the disk when an update is cut off.

const
  PartCount = 4;
  Mark = '.complete';
  FileList = 'roo-files.txt'; // the files of the version being installed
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

// Replaces Target in one step: it is never missing.
function ReplaceWithCopy(const Source, Target: String): Boolean;
begin
  Result := FileCopy(Source, Target + '.new', False);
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

// Hands the file to the disk now, so that a power cut after the switch to the
// new version cannot leave it empty.
procedure FlushFile(const Name: String);
var
  Handle: THandle;
begin
  Handle := CreateFile(Name, GENERIC_WRITE, FILE_SHARE_ALL, 0, OPEN_EXISTING, 0, 0);
  if Handle = INVALID_HANDLE_VALUE then Exit;
  FlushFileBuffers(Handle);
  CloseHandle(Handle);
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
// with everything back in its place, when a file is in use.
function SetPreviousAside(const App: String): Boolean;
var
  Kept, Name: String;
  I: Integer;
begin
  Kept := FreeFolder(App, 'roo-previous');
  Result := CreateDir(Kept);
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

// Deletes what no version needs any more. A folder is renamed before anything
// in it is deleted; if that fails it is left for the next Setup.
procedure DeleteOldFolders(const App: String);
var
  Folders: TStringList;
  Found: TFindRec;
  Old: String;
  I: Integer;
begin
  Folders := TStringList.Create;
  try
    if FindFirst(App + '\roo-*', Found) then try
      repeat
        if (Found.Attributes and FILE_ATTRIBUTE_DIRECTORY <> 0) and
            ((Pos('roo-previous-', Found.Name) = 1) or (Pos('roo-old-', Found.Name) = 1)) then
          Folders.Add(App + '\' + Found.Name);
      until not FindNext(Found);
    finally
      FindClose(Found);
    end;
    for I := 0 to Folders.Count - 1 do begin
      Old := Folders[I];
      if FileExists(Old + Mark) then Continue; // the complete version
      if Pos(App + '\roo-previous-', Old) = 1 then begin
        Old := FreeFolder(App, 'roo-old');
        if not RenameFile(Folders[I], Old) then Continue;
      end;
      DelTree(Old, True, True, True);
    end;
  finally
    Folders.Free;
  end;
end;

// Reads "<size> <path>"; returns False for a list that is not whole.
function LoadFileList(const Name: String; var Lines: TArrayOfString): Boolean;
begin
  Result := LoadStringsFromFile(Name, Lines) and (GetArrayLength(Lines) > 1);
  if Result then Result := Lines[GetArrayLength(Lines) - 1] = 'end';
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
