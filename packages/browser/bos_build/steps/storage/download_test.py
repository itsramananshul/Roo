#!/usr/bin/env python3
"""Tests for BrowserOS resource artifact downloads."""

import hashlib
import json
import os
import stat
import tempfile
import unittest
import zipfile
from pathlib import Path
from types import SimpleNamespace
from typing import cast
from unittest.mock import patch

import yaml
from bos_build.core.context import Context
from bos_build.core.products import get_product_descriptor
from bos_build.steps.storage.download import (
    ARTIFACT_METADATA_NAME,
    DownloadResourcesModule,
    extract_artifact_zip,
    managed_binary_families,
    resolve_resource_key,
)


class ExtractArtifactZipTest(unittest.TestCase):
    def test_extracts_declared_files_and_writes_metadata(self) -> None:
        executable_files = {
            "resources/bin/browseros_server": b"server-binary",
            "resources/bin/third_party/lima/bin/limactl": b"limactl-binary",
            "resources/bin/third_party/linux/helper": b"linux-helper",
        }
        data_files = {
            (
                "resources/bin/third_party/lima/share/lima/"
                "lima-guestagent.Linux-aarch64.gz"
            ): b"guest-agent",
            "resources/vm/browseros-vm.yaml": b"vm-template",
        }
        files = executable_files | data_files

        with tempfile.TemporaryDirectory() as temp_dir:
            temp_path = Path(temp_dir)
            archive_path = temp_path / "artifact.zip"
            destination = temp_path / "output"
            self._write_artifact_zip(
                archive_path,
                files,
                file_modes={
                    relative_path: 0o755 for relative_path in executable_files
                }
                | {relative_path: 0o644 for relative_path in data_files},
            )

            extracted_paths = extract_artifact_zip(archive_path, destination)

            self.assertEqual(len(extracted_paths), len(files))
            metadata_path = destination / ARTIFACT_METADATA_NAME
            self.assertTrue(metadata_path.exists())

            for relative_path, content in files.items():
                extracted_path = destination / relative_path
                self.assertEqual(extracted_path.read_bytes(), content)

                if os.name != "nt":
                    mode = os.stat(extracted_path).st_mode
                    if relative_path in data_files:
                        self.assertFalse(
                            mode & stat.S_IXUSR,
                            f"{relative_path} should not be executable",
                        )
                        continue

                    self.assertTrue(
                        mode & stat.S_IXUSR,
                        f"{relative_path} should be executable",
                    )

    def test_extracts_zip_members_without_unix_modes(self) -> None:
        files = {
            "resources/bin/browseros_server": b"server-binary",
        }

        with tempfile.TemporaryDirectory() as temp_dir:
            temp_path = Path(temp_dir)
            archive_path = temp_path / "artifact.zip"
            destination = temp_path / "output"
            self._write_artifact_zip(archive_path, files)

            extracted_paths = extract_artifact_zip(archive_path, destination)

            self.assertEqual(len(extracted_paths), len(files))
            extracted_path = destination / "resources/bin/browseros_server"
            self.assertEqual(extracted_path.read_bytes(), b"server-binary")

            if os.name != "nt":
                mode = os.stat(extracted_path).st_mode
                self.assertTrue(mode & stat.S_IRUSR)
                self.assertFalse(mode & stat.S_IXUSR)

    def test_rejects_missing_declared_files(self) -> None:
        files = {
            "resources/bin/browseros_server": b"server-binary",
        }
        metadata_override = {
            "version": "0.0.67",
            "target": "darwin-arm64",
            "generatedAt": "2026-03-06T16:19:09.676Z",
            "files": [
                {
                    "path": "resources/bin/browseros_server",
                    "sha256": hashlib.sha256(files["resources/bin/browseros_server"]).hexdigest(),
                    "size": len(files["resources/bin/browseros_server"]),
                },
                {
                    "path": "resources/bin/third_party/rg",
                    "sha256": hashlib.sha256(b"missing").hexdigest(),
                    "size": len(b"missing"),
                },
            ],
        }

        with tempfile.TemporaryDirectory() as temp_dir:
            temp_path = Path(temp_dir)
            archive_path = temp_path / "artifact.zip"
            self._write_artifact_zip(archive_path, files, metadata_override)

            with self.assertRaisesRegex(RuntimeError, "missing declared file"):
                extract_artifact_zip(archive_path, temp_path / "output")

    def test_rejects_checksum_mismatches(self) -> None:
        files = {
            "resources/bin/browseros_server": b"server-binary",
        }
        metadata_override = {
            "version": "0.0.67",
            "target": "darwin-arm64",
            "generatedAt": "2026-03-06T16:19:09.676Z",
            "files": [
                {
                    "path": "resources/bin/browseros_server",
                    "sha256": hashlib.sha256(b"not-the-file").hexdigest(),
                    "size": len(files["resources/bin/browseros_server"]),
                }
            ],
        }

        with tempfile.TemporaryDirectory() as temp_dir:
            temp_path = Path(temp_dir)
            archive_path = temp_path / "artifact.zip"
            self._write_artifact_zip(archive_path, files, metadata_override)

            with self.assertRaisesRegex(RuntimeError, "checksum mismatch"):
                extract_artifact_zip(archive_path, temp_path / "output")

    def test_rejects_non_object_metadata_root(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            temp_path = Path(temp_dir)
            archive_path = temp_path / "artifact.zip"

            with zipfile.ZipFile(archive_path, "w", zipfile.ZIP_DEFLATED) as archive:
                archive.writestr(ARTIFACT_METADATA_NAME, json.dumps(["not-a-dict"]))

            with self.assertRaisesRegex(RuntimeError, "JSON object"):
                extract_artifact_zip(archive_path, temp_path / "output")

    def _write_artifact_zip(
        self,
        archive_path: Path,
        files: dict[str, bytes],
        metadata_override: dict | None = None,
        file_modes: dict[str, int] | None = None,
    ) -> None:
        metadata = metadata_override or self._build_metadata(files)

        with zipfile.ZipFile(archive_path, "w", zipfile.ZIP_DEFLATED) as archive:
            archive.writestr(ARTIFACT_METADATA_NAME, json.dumps(metadata))
            for relative_path, content in files.items():
                info = zipfile.ZipInfo(relative_path)
                mode = (file_modes or {}).get(relative_path)
                if mode is not None:
                    info.external_attr = mode << 16
                archive.writestr(info, content)

    def _build_metadata(self, files: dict[str, bytes]) -> dict:
        return {
            "version": "0.0.67",
            "target": "darwin-arm64",
            "generatedAt": "2026-03-06T16:19:09.676Z",
            "files": [
                {
                    "path": relative_path,
                    "sha256": hashlib.sha256(content).hexdigest(),
                    "size": len(content),
                }
                for relative_path, content in files.items()
            ],
        }


class ManagedBinaryFamiliesTest(unittest.TestCase):
    def test_collects_families_from_binaries_destinations(self) -> None:
        # Arch-suffixed and family-root destinations both resolve to their
        # family; destinations outside resources/binaries/ are ignored.
        config = {
            "download_operations": [
                {
                    "name": "Server arm64",
                    "destination": "resources/binaries/browseros_server/darwin-arm64",
                },
                {
                    "name": "Server x64",
                    "destination": "resources/binaries/browseros_server/darwin-x64",
                },
                {
                    "name": "Onboard",
                    "destination": "resources/binaries/browseros_onboarding",
                },
                {
                    "name": "Elsewhere",
                    "destination": "resources/other/thing",
                },
            ]
        }

        with tempfile.TemporaryDirectory() as temp_dir:
            config_path = Path(temp_dir) / "download_resources.yaml"
            config_path.write_text(yaml.safe_dump(config))

            self.assertEqual(
                {"browseros_server", "browseros_onboarding"},
                managed_binary_families(config_path),
            )

    def test_missing_file_returns_empty_set(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            missing = Path(temp_dir) / "does-not-exist.yaml"
            self.assertEqual(set(), managed_binary_families(missing))

    def test_config_without_download_operations_returns_empty_set(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            config_path = Path(temp_dir) / "download_resources.yaml"
            config_path.write_text("some_other_key: true\n")
            self.assertEqual(set(), managed_binary_families(config_path))

    def test_malformed_yaml_returns_empty_set(self) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            config_path = Path(temp_dir) / "download_resources.yaml"
            config_path.write_text("download_operations: [unclosed\n")
            self.assertEqual(set(), managed_binary_families(config_path))

class ResourceVersionOverrideTest(unittest.TestCase):
    def test_execute_passes_versioned_key_to_r2_downloader(self) -> None:
        self._assert_execute_download_key(
            override="0.4.2",
            expected=(
                "artifacts/server/0.4.2/"
                "browseros-server-resources-linux-x64.zip"
            ),
        )

    def test_execute_passes_latest_key_when_override_is_empty(self) -> None:
        self._assert_execute_download_key(
            override="",
            expected=(
                "artifacts/server/latest/"
                "browseros-server-resources-linux-x64.zip"
            ),
        )

    def test_matching_family_with_malformed_key_fails_closed(self) -> None:
        context = self._context(browseros="1.2.3")

        with self.assertRaisesRegex(ValueError, "artifacts/server/latest"):
            resolve_resource_key("artifacts/server/latest", context)

        with self.assertRaisesRegex(ValueError, "expected latest selector"):
            resolve_resource_key("artifacts/server/current/server.zip", context)

    def _context(
        self,
        *,
        browseros: str = "",
        onboard: str = "",
    ) -> Context:
        return cast(
            Context,
            SimpleNamespace(
                env=SimpleNamespace(
                    browseros_server_resource_version=browseros,
                    onboarding_resource_version=onboard,
                )
            ),
        )

    def _assert_execute_download_key(self, *, override: str, expected: str) -> None:
        with tempfile.TemporaryDirectory() as temp_dir:
            root_dir = Path(temp_dir)
            config_path = root_dir / "download_resources.yaml"
            config_path.write_text(
                yaml.safe_dump(
                    {
                        "download_operations": [
                            {
                                "name": "BrowserOS Server Resources - Linux x64",
                                "r2_key": (
                                    "artifacts/server/latest/"
                                    "browseros-server-resources-linux-x64.zip"
                                ),
                                "destination": (
                                    "resources/binaries/browseros_server/linux-x64"
                                ),
                                "download_type": "artifact_zip",
                                "os": ["linux"],
                                "arch": ["x64"],
                            }
                        ]
                    }
                )
            )
            context = cast(
                Context,
                SimpleNamespace(
                    root_dir=root_dir,
                    architecture="x64",
                    plan_architectures=(),
                    build_type="release",
                    product=get_product_descriptor("browseros"),
                    env=SimpleNamespace(
                        r2_bucket="browseros",
                        browseros_server_resource_version=override,
                        onboarding_resource_version="",
                    ),
                    get_download_resources_config=lambda: config_path,
                ),
            )
            client = object()

            with (
                patch(
                    "bos_build.steps.storage.download.get_platform",
                    return_value="linux",
                ),
                patch(
                    "bos_build.steps.storage.download.get_r2_client",
                    return_value=client,
                ),
                patch(
                    "bos_build.steps.storage.download.download_file_from_r2",
                    return_value=True,
                ) as download,
                patch(
                    "bos_build.steps.storage.download.extract_artifact_zip",
                    return_value=[],
                ),
            ):
                DownloadResourcesModule().execute(context)

            download.assert_called_once()
            args = download.call_args.args
            self.assertIs(args[0], client)
            self.assertEqual(args[1], expected)
            self.assertEqual(args[3], "browseros")


class DownloadResourceConfigTest(unittest.TestCase):
    def _real_download_operations(self) -> list[dict]:
        config_path = (
            Path(__file__).resolve().parents[2] / "config" / "download_resources.yaml"
        )
        with open(config_path, "r") as f:
            return yaml.safe_load(f)["download_operations"]

    def _filter_operations(
        self,
        operations: list[dict],
        platform: str,
        architecture: str,
        product: str = "browseros",
        plan_architectures: tuple = (),
    ) -> list[dict]:
        ctx = cast(
            Context,
            SimpleNamespace(
                architecture=architecture,
                plan_architectures=plan_architectures,
                build_type="release",
                product=get_product_descriptor(product),
            ),
        )
        with patch("bos_build.steps.storage.download.get_platform", return_value=platform):
            return DownloadResourcesModule()._filter_operations(operations, ctx)


if __name__ == "__main__":
    unittest.main()
