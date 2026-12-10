#!/usr/bin/env python3
"""Tests for product payload manifest patches."""

import re
import unittest

from ...lib.paths import get_package_root


PATCHES = get_package_root() / "chromium_patches"


def _patched_source(relative_path: str) -> str:
    """Reconstruct the changed source regions from a unified diff."""
    source_lines: list[str] = []
    in_hunk = False

    for line in (PATCHES / relative_path).read_text().splitlines():
        if line.startswith("@@"):
            in_hunk = True
            continue
        if not in_hunk:
            continue
        if line.startswith("diff --git "):
            in_hunk = False
            continue
        if line.startswith(("+", " ")):
            source_lines.append(line[1:])

    return "\n".join(source_lines)


def _source_literals(source: str) -> set[str]:
    return set(re.findall(r'"([^"\n]+\.(?:crx|json))"', source))


class ProductPayloadManifestPatchTest(unittest.TestCase):
    def test_windows_manifest_carries_the_roo_server_layout(self) -> None:
        manifest = _patched_source("chrome/installer/mini_installer/chrome.release")
        roo_block = "\n".join(
            (
                "RooServer\\default\\resources\\*.*: %(VersionDir)s\\RooServer\\default\\resources\\",
                "RooServer\\default\\resources\\bin\\*.*: %(VersionDir)s\\RooServer\\default\\resources\\bin\\",
                "RooServer\\default\\resources\\bin\\third_party\\*.*: %(VersionDir)s\\RooServer\\default\\resources\\bin\\third_party\\",
                "RooServer\\default\\resources\\db\\migrations\\*.*: %(VersionDir)s\\RooServer\\default\\resources\\db\\migrations\\",
                "RooServer\\default\\resources\\db\\migrations\\meta\\*.*: %(VersionDir)s\\RooServer\\default\\resources\\db\\migrations\\meta\\",
            )
        )

        self.assertIn(roo_block, manifest)
        self.assertNotIn("BrowserOSServer", manifest)
        self.assertNotIn("BrowserClawServer", manifest)

    def test_windows_manifest_carries_bundled_extensions(self) -> None:
        manifest = _patched_source("chrome/installer/mini_installer/chrome.release")

        self.assertIn(
            "roo_extensions\\*.*: %(VersionDir)s\\roo_extensions\\",
            manifest.splitlines(),
        )

    def test_gn_sources_bundle_only_the_manifest(self) -> None:
        build = _patched_source("chrome/browser/roo/bundled_extensions/BUILD.gn")
        assignment = re.search(
            r"_bundled_extensions_sources = \[(?P<body>.*?)\]",
            build,
            re.DOTALL,
        )
        self.assertIsNotNone(assignment)
        assert assignment is not None

        self.assertEqual(
            _source_literals(assignment.group("body")), {"bundled_extensions.json"}
        )
        self.assertNotIn("browseros_product", build)


if __name__ == "__main__":
    unittest.main()
