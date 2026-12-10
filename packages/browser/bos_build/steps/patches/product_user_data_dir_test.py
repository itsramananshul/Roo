#!/usr/bin/env python3
"""Tests for product user-data directory patches."""

import hashlib
import re
import subprocess
import tempfile
import unittest
from pathlib import Path

from ...lib.paths import get_package_root


PATCHES = get_package_root() / "chromium_patches"


def _patch(relative_path: str) -> str:
    return (PATCHES / relative_path).read_text()


def _patched_install_modes() -> str:
    """Apply the real identity patch to its pinned upstream fixture, offline.

    Unified-diff context can truncate unchanged COM initializers. Validate the
    complete resulting header so shared upstream IIDs remain covered alongside
    product-specific registrations, regardless of hunk boundaries.
    """
    relative_path = "chrome/install_static/chromium_install_modes.h"
    patch = _patch(relative_path)
    fixture = Path(__file__).with_name("fixtures") / "chromium_install_modes.h.txt"
    # Git may check out text with CRLF on Windows; blob IDs describe LF bytes.
    upstream = fixture.read_text(encoding="utf-8").encode("utf-8")
    # Bind the fixture to the patch preimage, so an upstream refresh cannot
    # silently validate against an older header that still happens to apply.
    blob = hashlib.sha1(
        b"blob " + str(len(upstream)).encode() + b"\0" + upstream,
        usedforsecurity=False,
    ).hexdigest()
    if f"\nindex {blob}.." not in patch:
        raise AssertionError("refresh the install modes fixture for this patch base")

    # Only this disposable directory is writable; no Chromium checkout or
    # network is needed by the existing identity assertions.
    with tempfile.TemporaryDirectory() as temporary:
        destination = Path(temporary) / relative_path
        destination.parent.mkdir(parents=True)
        destination.write_bytes(upstream)
        result = subprocess.run(
            ["git", "apply", "-"],
            input=patch.encode("utf-8"),
            cwd=temporary,
            capture_output=True,
        )
        if result.returncode:
            raise AssertionError(
                f"install identity patch failed: {result.stderr.decode('utf-8')}"
            )
        return destination.read_text()


def _product_identity(source: str) -> str:
    """Return the Roo install identity initializer."""
    match = re.search(
        r"inline constexpr ProductInstallIdentity kProductInstallIdentity = \{\n"
        r"(?P<identity>.*?)\n\};",
        source,
        re.DOTALL,
    )
    if match is None:
        raise AssertionError("missing Roo install identity")
    return match.group("identity")


def _field_initializer(source: str, field: str) -> str:
    """Return a field's string literal or GUID aggregate initializer."""
    match = re.search(
        rf"\.{re.escape(field)}\s*=\s*"
        r'(?P<value>L?"[^"]*"|\{.*?\}\s*\}),',
        source,
        re.DOTALL,
    )
    if match is None:
        raise AssertionError(f"missing initializer for {field}")
    value = match.group("value")
    return value if value.startswith(('L"', '"')) else re.sub(r"\s+", "", value)


def _guid(initializer: str) -> str:
    """Return a GUID initializer in canonical text form."""
    literal = re.search(r"\{([0-9A-Fa-f-]{36})\}", initializer)
    if literal is not None:
        return literal.group(1).upper()

    values = [int(token, 16) for token in re.findall(r"0x[0-9A-Fa-f]+", initializer)]
    if len(values) != 11:
        raise AssertionError(f"invalid GUID initializer: {initializer}")
    return (
        f"{values[0]:08X}-{values[1]:04X}-{values[2]:04X}-"
        f"{values[3]:02X}{values[4]:02X}-"
        + "".join(f"{value:02X}" for value in values[5:])
    )


class ProductUserDataDirPatchTest(unittest.TestCase):
    def test_mac_profile_root_comes_from_roo_buildflags(self) -> None:
        build = _patch("chrome/BUILD.gn")
        plist = _patch("chrome/app/app-Info.plist")
        buildflags = _patch("chrome/browser/roo/buildflags.gni")

        self.assertIn('import("//chrome/browser/roo/buildflags.gni")', build)
        self.assertIn(
            '"BROWSEROS_PRODUCT_DIR_NAME=$browseros_product_dir_name"', build
        )
        self.assertRegex(
            plist,
            re.compile(
                r"\+\t<key>CrProductDirName</key>\n"
                r"\+\t<string>\$\{BROWSEROS_PRODUCT_DIR_NAME\}</string>"
            ),
        )
        self.assertIn('+browseros_product_dir_name = "Roo Browser"\n', buildflags)
        self.assertNotIn("browserclaw", buildflags.lower())

    def test_linux_profile_root_is_roo(self) -> None:
        linux_paths = _patch("chrome/common/chrome_paths_linux.cc")

        self.assertRegex(
            linux_paths,
            re.compile(
                r" #else\n"
                r'-  std::string data_dir_basename = "chromium";\n'
                r'\+  std::string data_dir_basename = "roo-browser";'
            ),
        )
        self.assertNotIn("BROWSEROS_PRODUCT_BROWSERCLAW", linux_paths)

    def test_windows_profile_root_is_roo(self) -> None:
        install_modes = _patched_install_modes()

        self.assertIn(
            'inline constexpr wchar_t kProductPathName[] = L"Roo";', install_modes
        )
        self.assertNotIn("BROWSEROS_PRODUCT_BROWSERCLAW", install_modes)
        self.assertNotIn("GetProduct", install_modes)
        self.assertNotIn("browseros_product.h", install_modes)

    def test_windows_install_identity_is_complete(self) -> None:
        install_modes = _patched_install_modes()
        identity = _product_identity(install_modes)
        identity_struct = re.search(
            r"struct ProductInstallIdentity \{(?P<body>.*?)\n\};",
            install_modes,
            re.DOTALL,
        )

        self.assertIsNotNone(identity_struct)
        assert identity_struct is not None
        self.assertNotIn("app_guid", identity_struct.group("body"))
        self.assertNotIn("elevator_iid", identity_struct.group("body"))
        self.assertNotIn("tracing_service_iid", identity_struct.group("body"))
        self.assertNotIn(
            "legacy_command_execute_clsid", identity_struct.group("body")
        )
        self.assertEqual(
            install_modes.count(
                "inline constexpr ProductInstallIdentity kProductInstallIdentity"
            ),
            1,
        )

        expected_fields = {
            "base_app_name": 'L"Roo"',
            "base_app_id": 'L"Roo-Browser"',
            "browser_prog_id_prefix": 'L"RooBrHTML"',
            "browser_prog_id_description": 'L"Roo HTML Document"',
            "direct_launch_url_scheme": '"roo-browser"',
            "pdf_prog_id_prefix": 'L"RooBrPDF"',
            "pdf_prog_id_description": 'L"Roo PDF Document"',
            "active_setup_guid": 'L"{E9E65674-914E-4A29-83A9-A98D407446EC}"',
        }
        for field, value in expected_fields.items():
            with self.subTest(field=field):
                self.assertEqual(_field_initializer(identity, field), value)

        self.assertIn('L"924012147-"', identity)

        for field in (
            "base_app_name",
            "base_app_id",
            "browser_prog_id_prefix",
            "browser_prog_id_description",
            "direct_launch_url_scheme",
            "pdf_prog_id_prefix",
            "pdf_prog_id_description",
            "active_setup_guid",
            "toast_activator_clsid",
            "elevator_clsid",
            "tracing_service_clsid",
            "sandbox_sid_prefix",
        ):
            self.assertIn(f"kProductInstallIdentity.{field}", install_modes)

    def test_windows_install_clsids_are_roo_specific(self) -> None:
        install_modes = _patched_install_modes()
        identity = _product_identity(install_modes)

        expected_clsids = {
            "toast_activator_clsid": "D0A19C03-EE25-463B-B38F-08516D2B1A79",
            "elevator_clsid": "0AC4EA74-A61A-4807-AFE5-03701D2B97DD",
            "tracing_service_clsid": "9F3CA910-142B-4C2C-A61E-B2335E2E67FD",
        }
        for field, expected_clsid in expected_clsids.items():
            with self.subTest(field=field):
                self.assertEqual(
                    _guid(_field_initializer(identity, field)), expected_clsid
                )

    def test_windows_install_shared_identity_matches_implemented_interfaces(
        self,
    ) -> None:
        install_modes = _patched_install_modes()
        identity = _product_identity(install_modes)

        self.assertEqual(install_modes.count('.app_guid = L"",'), 1)
        self.assertNotRegex(install_modes, r'\.app_guid\s*=\s*L"\{')
        self.assertNotIn("elevator_iid", identity)
        self.assertNotIn("tracing_service_iid", identity)

        expected_iids = {
            "elevator_iid": "BB19A0E5-00C6-4966-94B2-5AFEC6FED93A",
            # Chromium 155's ISystemTraceSessionChromium; the previous IID is
            # retained upstream only for cleanup. See fixtures/README.md.
            "tracing_service_iid": "E0B03E2D-7682-4D83-B9FF-4574AF720500",
        }
        for field, expected_iid in expected_iids.items():
            with self.subTest(field=field):
                self.assertEqual(install_modes.count(f".{field} ="), 1)
                self.assertEqual(
                    _guid(_field_initializer(install_modes, field)), expected_iid
                )


if __name__ == "__main__":
    unittest.main()
