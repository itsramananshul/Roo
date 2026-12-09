#!/usr/bin/env python3
"""Target-aware local server resource tests."""

import hashlib
import json
import os
import tempfile
import unittest
from pathlib import Path

from bos_build.release.server_resources import (
    ServerResourceBuilder,
    server_build_command,
    target_ids_for_lane,
    validate_server_resources,
)


SOURCE_SHA = "2" * 40


def _metadata(version: str, target: str, files: dict[str, bytes]) -> dict:
    return {
        "version": version,
        "target": target,
        "files": [
            {
                "path": path,
                "size": len(content),
                "sha256": hashlib.sha256(content).hexdigest(),
            }
            for path, content in sorted(files.items())
        ],
    }


class ServerTargetTest(unittest.TestCase):
    def test_lane_targets_cover_release_matrix_and_universal_macos(self) -> None:
        self.assertEqual(target_ids_for_lane("linux", "x64"), ("linux-x64",))
        self.assertEqual(target_ids_for_lane("windows", "x64"), ("windows-x64",))
        self.assertEqual(
            target_ids_for_lane("macos", "universal"),
            ("darwin-arm64", "darwin-x64"),
        )

    def test_browseros_delegates_each_target_to_bun_builder(self) -> None:
        root = Path("/repo/packages/roo-agent")
        for target in (
            "linux-x64",
            "windows-x64",
            "darwin-arm64",
            "darwin-x64",
        ):
            with self.subTest(target=target):
                command, artifact = server_build_command(
                    "browseros", target, root, root / "target"
                )
                self.assertEqual(
                    command,
                    (
                        "bun",
                        "scripts/build/server.ts",
                        f"--target={target}",
                        "--no-upload",
                    ),
                )
                self.assertEqual(artifact, root / "dist/prod/server" / target)

class ServerResourceBuilderTest(unittest.TestCase):
    def setUp(self) -> None:
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.repo = Path(self.temp.name)
        self.agent = self.repo / "packages/roo-agent"
        self.browseros = self.repo / "packages/browser"
        self.agent.mkdir(parents=True)
        self.browseros.mkdir(parents=True)
        server_manifest = self.agent / "apps/server/package.json"
        server_manifest.parent.mkdir(parents=True)
        server_manifest.write_text('{"version":"0.0.128"}\n')

    def test_bun_build_validates_builder_artifact_and_stages_current_target(self) -> None:
        output = self.agent / "dist/prod/server/linux-x64"
        files = {"resources/bin/roo-server": b"bun-server"}

        def run(command, cwd, env):
            for relative, content in files.items():
                path = output / relative
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(content)
            (output / "artifact-metadata.json").write_text(
                json.dumps(_metadata("0.0.128", "linux-x64", files))
            )

        builder = ServerResourceBuilder(
            self.repo,
            host_platform="linux",
            run=run,
            which=lambda name: f"/usr/bin/{name}",
        )
        result = builder.prepare(
            product="browseros",
            target="linux-x64",
            version="0.0.128",
            source_sha=SOURCE_SHA,
        )

        self.assertEqual(
            (result.destination / "resources/bin/roo-server").read_bytes(),
            b"bun-server",
        )
        self.assertEqual(
            json.loads((result.destination / "artifact-metadata.json").read_text())[
                "sourceSha"
            ],
            SOURCE_SHA,
        )

    def test_validation_rejects_version_source_and_checksum_drift(self) -> None:
        destination = self.browseros / "resources/binaries/browseros_server/linux-x64"
        binary = destination / "resources/bin/roo-server"
        binary.parent.mkdir(parents=True)
        binary.write_bytes(b"server")
        binary.chmod(0o755)
        document = _metadata(
            "0.0.128", "linux-x64", {"resources/bin/roo-server": b"server"}
        )
        document["sourceSha"] = SOURCE_SHA
        (destination / "artifact-metadata.json").write_text(json.dumps(document))

        validate_server_resources(
            destination,
            product="browseros",
            target="linux-x64",
            version="0.0.128",
            source_sha=SOURCE_SHA,
        )
        binary.write_bytes(b"tamper")
        with self.assertRaisesRegex(ValueError, "checksum"):
            validate_server_resources(
                destination,
                product="browseros",
                target="linux-x64",
                version="0.0.128",
                source_sha=SOURCE_SHA,
            )


if __name__ == "__main__":
    unittest.main()
