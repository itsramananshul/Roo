# Checks tools/check-dll-imports.py on small made-up programs. Runs anywhere:
#   python3 packaging/windows/tests/dll-imports.py
import importlib.util
import os
import struct
import tempfile
import unittest

TOOL = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'tools', 'check-dll-imports.py')
spec = importlib.util.spec_from_file_location('check_dll_imports', TOOL)
check = importlib.util.module_from_spec(spec)
spec.loader.exec_module(check)


def program(imports=(), delayed=()):
    """A 64-bit PE file with only headers and import tables."""
    address, raw = 0x1000, 0x200
    tables = [(imports, 20, 12), (delayed, 32, 4)]
    names_at = sum(size * (len(names) + 1) for names, size, _ in tables)
    body, strings, starts = b'', b'', []
    for names, size, field in tables:
        starts.append(address + len(body) if names else 0)
        for name in names:
            entry = bytearray(size)
            struct.pack_into('<I', entry, field, address + names_at + len(strings))
            body += entry
            strings += name.encode() + b'\0'
        body += bytes(size)
    body += strings
    optional = bytearray(240)
    struct.pack_into('<H', optional, 0, 0x20B)
    struct.pack_into('<I', optional, 108, 16)
    struct.pack_into('<I', optional, 112 + 8 * 1, starts[0])
    struct.pack_into('<I', optional, 112 + 8 * 13, starts[1])
    dos = b'MZ' + bytes(0x3A) + struct.pack('<I', 0x40)
    header = b'PE\0\0' + struct.pack('<HHIIIHH', 0x8664, 1, 0, 0, 0, len(optional), 0)
    section = b'.rdata\0\0' + struct.pack('<4I', len(body), address, len(body), raw) + bytes(16)
    return (dos + header + optional + section).ljust(raw, b'\0') + body


class DllImports(unittest.TestCase):
    def missing(self, files):
        with tempfile.TemporaryDirectory() as folder:
            for name, data in files.items():
                with open(os.path.join(folder, name), 'wb') as f:
                    f.write(data)
            return check.missing_dlls(folder)

    def test_reports_runtime_files_that_windows_does_not_have(self):
        found = self.missing({
            'whisper-cli.exe': program(['KERNEL32.dll', 'whisper.dll', 'MSVCP140.dll']),
            'whisper.dll': program(['api-ms-win-crt-heap-l1-1-0.dll'], delayed=['VCOMP140.DLL']),
        })
        self.assertEqual(found, {'msvcp140.dll': ['whisper-cli.exe'], 'vcomp140.dll': ['whisper.dll']})

    def test_accepts_runtime_files_in_the_folder(self):
        found = self.missing({
            'whisper-cli.exe': program(['MSVCP140.dll']),
            'msvcp140.dll': program(['KERNEL32.dll', 'VCRUNTIME140.dll']),
            'vcruntime140.dll': program(['KERNEL32.dll']),
        })
        self.assertEqual(found, {})

    def test_refuses_a_file_it_cannot_read(self):
        with self.assertRaisesRegex(ValueError, 'broken.dll'):
            self.missing({'broken.dll': b'not a program'.ljust(100, b' ')})


if __name__ == '__main__':
    unittest.main()
