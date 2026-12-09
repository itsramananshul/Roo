#!/usr/bin/env python3
"""Tests for published and prepared bundled extension staging."""

import hashlib
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from bos_build.core.context import Context
from bos_build.core.products import (
    BROWSEROS_AGENT_EXTENSION_ID,
    BROWSEROS_BUG_REPORTER_EXTENSION_ID,
    get_product_descriptor,
)
from bos_build.release.prepared_resources import (
    PreparedFile,
    PreparedResourcesManifest,
)
from bos_build.steps.extensions.bundled_extensions import (
    BundledExtensionsModule,
    ExtensionInfo,
)


MODULE = "bos_build.steps.extensions.bundled_extensions"
SOURCE_SHA = "2" * 40


class BundledExtensionsTest(unittest.TestCase):
    def test_published_manifest_can_be_read_from_exact_checkout(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            path = Path(temp) / "bundled-manifest.xml"
            path.write_text(
                """<?xml version="1.0"?>
<gupdate xmlns="http://www.google.com/update2/response" protocol="2.0">
  <app appid="bflpfmnmnokmjhmgnolecpppdbdophmk">
    <updatecheck codebase="https://cdn.browseros.com/extensions/agent-0.0.125.0.crx" version="0.0.125.0" />
  </app>
</gupdate>
""",
                encoding="utf-8",
            )

            extensions = BundledExtensionsModule()._fetch_and_parse_manifest(str(path))

        self.assertEqual(
            extensions,
            [
                ExtensionInfo(
                    BROWSEROS_AGENT_EXTENSION_ID,
                    "0.0.125.0",
                    "https://cdn.browseros.com/extensions/agent-0.0.125.0.crx",
                )
            ],
        )

    def test_published_mode_downloads_selected_manifest_entries(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            chromium = Path(temp)
            module = BundledExtensionsModule()

            def write(extension: ExtensionInfo, output: Path) -> None:
                (output / f"{extension.id}.crx").write_bytes(extension.id.encode())

            with (
                patch.object(
                    module,
                    "_fetch_and_parse_manifest",
                    return_value=self._all_extensions(),
                ) as fetch,
                patch.object(module, "_download_extension", side_effect=write),
            ):
                module.execute(self._ctx("browseros", chromium_src=chromium))

            fetch.assert_called_once()
            output = module._get_output_dir(
                self._ctx("browseros", chromium_src=chromium)
            )
            self.assertEqual(
                {path.stem for path in output.glob("*.crx")},
                {BROWSEROS_AGENT_EXTENSION_ID, BROWSEROS_BUG_REPORTER_EXTENSION_ID},
            )

    def test_source_mode_propagates_validation_failures_before_staging(self) -> None:
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            chromium = root / "chromium"
            chromium.mkdir()
            ctx = self._ctx(
                "browseros",
                chromium_src=chromium,
                resource_mode="source",
                prepared_resources=root / "prepared",
            )
            with patch(
                f"{MODULE}.validated_common_resources",
                side_effect=ValueError("Prepared-resource checksum mismatch"),
            ):
                with self.assertRaisesRegex(ValueError, "checksum"):
                    BundledExtensionsModule().execute(ctx)

            output = BundledExtensionsModule()._get_output_dir(ctx)
            self.assertFalse(output.exists())

    def _prepared_manifest(
        self,
        root: Path,
        product: str,
        product_id: str,
        product_version: str,
    ) -> PreparedResourcesManifest:
        extensions = root / product
        extensions.mkdir(parents=True, exist_ok=True)
        product_path = extensions / "product.crx"
        bug_path = extensions / "bug.crx"
        product_path.write_bytes(b"product-crx")
        bug_path.write_bytes(b"bug-crx")

        def prepared(path: Path, version: str, extension_id: str) -> PreparedFile:
            return PreparedFile(
                path=path.relative_to(root).as_posix(),
                size=path.stat().st_size,
                sha256=hashlib.sha256(path.read_bytes()).hexdigest(),
                version=version,
                extension_id=extension_id,
            )

        component = "agent"
        server = "server"
        onboarding = "app-onboard"
        return PreparedResourcesManifest(
            product=product,
            parent_sha="1" * 40,
            source_sha=SOURCE_SHA,
            browser_version="0.0.1",
            component_versions={
                server: "0.0.1",
                component: product_version,
                onboarding: "0.0.1",
            },
            files={
                "product_crx": prepared(product_path, product_version, product_id),
                "bug_reporter_crx": prepared(
                    bug_path, "52.0.0.0", BROWSEROS_BUG_REPORTER_EXTENSION_ID
                ),
            },
        )

    def _ctx(
        self,
        product: str,
        *,
        chromium_src: Path = Path("/chromium"),
        resource_mode: str = "published",
        prepared_resources: Path | None = None,
    ) -> Context:
        return Context(
            root_dir=Path("/repo/packages/browser"),
            chromium_src=chromium_src,
            architecture="arm64",
            build_type="release",
            chromium_version="1.0.0.0",
            browseros_build_offset="1",
            browseros_version_parts=(1, 0, 0, 0),
            browseros_chromium_version="1.0.0.1",
            semantic_version="0.0.1",
            product=get_product_descriptor(product),
            resource_mode=resource_mode,
            prepared_resources=prepared_resources,
            source_sha=SOURCE_SHA if resource_mode == "source" else "",
        )

    def _all_extensions(self) -> list[ExtensionInfo]:
        return [
            ExtensionInfo(
                BROWSEROS_AGENT_EXTENSION_ID,
                "0.0.115.0",
                "https://cdn.browseros.com/extensions/agent.crx",
            ),
            ExtensionInfo(
                BROWSEROS_BUG_REPORTER_EXTENSION_ID,
                "52.0.0.0",
                "https://cdn.browseros.com/extensions/bugreporter.crx",
            ),
        ]


if __name__ == "__main__":
    unittest.main()
