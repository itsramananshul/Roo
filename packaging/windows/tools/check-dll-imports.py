#!/usr/bin/env python3
"""Fail when a program folder needs a DLL that a clean Windows does not have.

    check-dll-imports.py <folder>

Reads the import and delay-import tables of every .exe and .dll in the folder.
Each DLL they name must be in the folder too or be part of Windows 10 itself.
Starting the program on the build PC cannot show this: Visual Studio has
already put its runtime DLLs into that PC's System32.
"""

import os
import struct
import sys

# Part of every Windows 10 and 11 (besides the api-ms-win-* API sets). Add a
# name only if Windows itself installs it: msvcp140.dll, vcruntime140*.dll and
# vcomp140.dll come with the Visual C++ Redistributable, not with Windows.
WINDOWS_DLLS = {
    'advapi32.dll', 'bcrypt.dll', 'crypt32.dll', 'dbghelp.dll', 'gdi32.dll',
    'imm32.dll', 'kernel32.dll', 'msvcrt.dll', 'ntdll.dll', 'ole32.dll',
    'oleaut32.dll', 'setupapi.dll', 'shell32.dll', 'shlwapi.dll',
    'ucrtbase.dll', 'user32.dll', 'version.dll', 'winmm.dll', 'ws2_32.dll',
}


def imported_dlls(data):
    """The lower-case names of the DLLs a PE file imports."""
    pe = struct.unpack_from('<I', data, 0x3C)[0]
    if data[:2] != b'MZ' or data[pe:pe + 4] != b'PE\0\0':
        raise ValueError('not a Windows program or library')
    section_count = struct.unpack_from('<H', data, pe + 6)[0]
    optional_size = struct.unpack_from('<H', data, pe + 20)[0]
    optional = pe + 24
    if struct.unpack_from('<H', data, optional)[0] != 0x20B:
        raise ValueError('not a 64-bit program or library')
    directory_count = struct.unpack_from('<I', data, optional + 108)[0]
    sections = [
        struct.unpack_from('<4I', data, optional + optional_size + 40 * i + 8)
        for i in range(section_count)
    ]

    def offset(rva):
        for _, address, raw_size, raw_offset in sections:
            if address <= rva < address + raw_size:
                return rva - address + raw_offset
        raise ValueError(f'address {rva:#x} is in no section')

    names = set()
    # Directory 1: imports, 20-byte entries, the name's address at 12.
    # Directory 13: delay imports, 32-byte entries, the name's address at 4.
    for directory, entry_size, name_field in ((1, 20, 12), (13, 32, 4)):
        if directory >= directory_count:
            continue
        table = struct.unpack_from('<I', data, optional + 112 + 8 * directory)[0]
        if not table:
            continue
        entry = offset(table)
        while True:
            name = struct.unpack_from('<I', data, entry + name_field)[0]
            if not name:
                break
            start = offset(name)
            names.add(data[start:data.index(b'\0', start)].decode('ascii').lower())
            entry += entry_size
    return names


def missing_dlls(folder):
    """Maps each DLL that is neither in the folder nor in Windows to its users."""
    files = sorted(f for f in os.listdir(folder) if f.lower().endswith(('.exe', '.dll')))
    if not files:
        raise ValueError(f'no programs or libraries in {folder}')
    present = {f.lower() for f in files}
    missing = {}
    for file in files:
        with open(os.path.join(folder, file), 'rb') as f:
            data = f.read()
        try:
            names = imported_dlls(data)
        except (ValueError, struct.error) as error:
            raise ValueError(f'{file}: {error}') from error
        for name in names:
            if name in present or name in WINDOWS_DLLS or name.startswith('api-ms-win-'):
                continue
            missing.setdefault(name, []).append(file)
    return missing


def main():
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    try:
        missing = missing_dlls(sys.argv[1])
    except ValueError as error:
        sys.exit(f'check-dll-imports: {error}')
    for name, users in sorted(missing.items()):
        print(f'{name} is missing; needed by {", ".join(users)}')
    if missing:
        sys.exit(1)
    print('Every imported DLL is in the folder or part of Windows')


if __name__ == '__main__':
    main()
