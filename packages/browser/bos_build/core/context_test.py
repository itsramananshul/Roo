#!/usr/bin/env python3
"""Tests for Context app path resolution."""

import tempfile
import unittest
from pathlib import Path
from typing import cast
from unittest import mock

from . import context as context_mod
from .context import Context
from ..lib.testing import MockBrowserOSRoot
from .products import (
    BROWSEROS_AGENT_EXTENSION_ID,
    BROWSEROS_BUG_REPORTER_EXTENSION_ID,
    ProductDescriptor,
    get_product_descriptor,
)


class GetAppPathTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.package = MockBrowserOSRoot(Path(temp.name))

    def _context(self, **kwargs):
        return Context(root_dir=self.package.root, **kwargs)

    def test_extensions_manifest_url_uses_dedicated_bundled_manifest(self):
        ctx = self._context(
            chromium_src=Path("/nonexistent-src"),
            architecture="arm64",
            build_type="release",
        )

        self.assertEqual(
            ctx.get_extensions_manifest_url(),
            "https://cdn.browseros.com/extensions/bundled-manifest.xml",
        )

    def test_resource_mode_defaults_to_published(self):
        ctx = self._context(
            chromium_src=Path("/nonexistent-src"),
            architecture="arm64",
            build_type="release",
        )

        self.assertEqual(ctx.resource_mode, "published")
        self.assertIsNone(ctx.prepared_resources)

    def test_source_identity_is_carried_without_mutating_it(self):
        prepared = Path("/tmp/prepared")
        ctx = self._context(
            chromium_src=Path("/nonexistent-src"),
            architecture="arm64",
            build_type="release",
            resource_mode="source",
            prepared_resources=prepared,
            source_sha="a" * 40,
        )

        self.assertEqual(ctx.resource_mode, "source")
        self.assertEqual(ctx.prepared_resources, prepared)
        self.assertEqual(ctx.source_sha, "a" * 40)

    def test_arch_build_ignores_stale_universal_app(self):
        # Regression: a leftover out/Default_universal app must never hijack
        # an arch-specific build's sign/package stages.
        with tempfile.TemporaryDirectory() as tmp:
            chromium_src = Path(tmp)
            ctx = self._context(
                chromium_src=chromium_src,
                architecture="arm64",
                build_type="release",
            )

            stale_universal = (
                chromium_src
                / "out"
                / "Default_browseros_universal"
                / ctx.BROWSEROS_APP_NAME
            )
            stale_universal.mkdir(parents=True)

            fresh_arm64 = chromium_src / ctx.out_dir / ctx.BROWSEROS_APP_NAME
            fresh_arm64.mkdir(parents=True, exist_ok=True)

            self.assertEqual(ctx.get_app_path(), fresh_arm64)

    def test_universal_architecture_resolves_universal_out_dir(self):
        ctx = self._context(
            chromium_src=Path("/nonexistent-src"),
            architecture="universal",
            build_type="release",
        )

        expected = Path("/nonexistent-src") / ctx.out_dir / ctx.BROWSEROS_APP_NAME
        self.assertTrue(str(ctx.out_dir).endswith("Default_browseros_universal"))
        self.assertEqual(ctx.get_app_path(), expected)

    def test_debug_gn_args_allow_override_and_package_all(self):
        ctx = self._context(
            chromium_src=Path("/nonexistent-src"),
            architecture="x64",
            build_type="debug",
        )

        self.assertEqual(
            ctx.get_product_gn_args(),
            [
                'browseros_product = "browseros"',
                "browseros_allow_runtime_product_override = true",
                "browseros_package_all_server_resources = true",
            ],
        )

if __name__ == "__main__":
    unittest.main()
