#!/usr/bin/env python3
"""Tests for the merge_universal step."""

import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from . import universal
from .universal import UNIVERSAL_ARCHITECTURES, MergeUniversalModule
from ...core.context import Context
from ...lib.testing import MockBrowserOSRoot
from ...core.resume import ResumeState, checkpoint_path, write_step_checkpoint
from ...core.step import Step, ValidationError, all_steps


UNIVERSAL_FULL_PLAN = (
    ("arm64", ("compile", "sign_macos", "package_macos")),
    ("x64", ("compile", "sign_macos", "package_macos")),
    ("universal", ("merge_universal", "sign_macos")),
)


class _SignStep(Step):
    name = "sign_macos"
    produces = ["signed_app"]


def _universal_ctx(chromium_src: Path) -> Context:
    package = MockBrowserOSRoot(
        chromium_src / "patches", chromium_version="158.0.8127.18"
    ).with_patch_store()
    return Context(
        chromium_src=chromium_src,
        patch_root=package.root,
        architecture="universal",
        build_type="release",
    )


def _arch_app(ctx: Context, arch: str) -> Path:
    """Expected input path, derived independently via the Context contract."""
    return Context(
        root_dir=ctx.root_dir,
        patch_root=ctx.patch_root,
        chromium_src=ctx.chromium_src,
        architecture=arch,
        build_type=ctx.build_type,
        product=ctx.product,
    ).get_app_path()


class MergeUniversalTestBase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.ctx = _universal_ctx(Path(tmp.name))

    def _create_arch_apps(self, arches=UNIVERSAL_ARCHITECTURES) -> list[Path]:
        apps = []
        for arch in arches:
            app = _arch_app(self.ctx, arch)
            app.mkdir(parents=True)
            apps.append(app)
        return apps


class ValidateTest(MergeUniversalTestBase):
    def test_rejects_non_universal_context(self):
        arch_ctx = Context(
            chromium_src=self.ctx.chromium_src,
            patch_root=self.ctx.patch_root,
            architecture="arm64",
            build_type="release",
        )
        with self.assertRaisesRegex(ValidationError, "universal"):
            MergeUniversalModule().validate(arch_ctx)

    def test_rejects_missing_arch_app_by_name(self):
        self._create_arch_apps(arches=("arm64",))
        with self.assertRaisesRegex(ValidationError, "x64"):
            MergeUniversalModule().validate(self.ctx)

    def test_passes_when_both_arch_apps_exist(self):
        self._create_arch_apps()
        MergeUniversalModule().validate(self.ctx)


class ProvenanceTest(MergeUniversalTestBase):
    def _state(self, digest: str = "candidate") -> ResumeState:
        return ResumeState(
            full_arch_plans=UNIVERSAL_FULL_PLAN,
            resume_from=None,
            candidate={"schema": "test"},
            candidate_digest=digest,
        )

    def _arch_ctx(self, arch: str, state: ResumeState) -> Context:
        ctx = Context(
            root_dir=self.ctx.root_dir,
            patch_root=self.ctx.patch_root,
            chromium_src=self.ctx.chromium_src,
            architecture=arch,
            build_type=self.ctx.build_type,
            product=self.ctx.product,
        )
        ctx.resume_state = state
        return ctx

    def _write_arch_checkpoints(self, state: ResumeState) -> None:
        self.ctx.resume_state = state
        for arch, steps in UNIVERSAL_FULL_PLAN[:2]:
            arch_ctx = self._arch_ctx(arch, state)
            app = _arch_app(self.ctx, arch)
            app.mkdir(parents=True, exist_ok=True)
            arch_ctx.artifact_registry.add("signed_app", app)
            write_step_checkpoint(arch_ctx, _SignStep(), steps)

    def test_valid_arch_provenance_passes(self):
        self._write_arch_checkpoints(self._state())

        MergeUniversalModule().validate(self.ctx)

    def test_candidate_mismatch_fails(self):
        self._write_arch_checkpoints(self._state("old"))
        self.ctx.resume_state = self._state("new")

        with self.assertRaisesRegex(ValidationError, "candidate"):
            MergeUniversalModule().validate(self.ctx)

    def test_architecture_mismatch_fails(self):
        state = self._state()
        self._write_arch_checkpoints(state)
        path = checkpoint_path(self.ctx, "sign_macos", "x64")
        document = json.loads(path.read_text(encoding="utf-8"))
        document["architecture"] = "arm64"
        path.write_text(json.dumps(document), encoding="utf-8")

        with self.assertRaisesRegex(ValidationError, "architecture mismatch"):
            MergeUniversalModule().validate(self.ctx)

    def test_modified_arch_app_fails(self):
        self._write_arch_checkpoints(self._state())
        changed = _arch_app(self.ctx, "x64") / "Contents" / "stale"
        changed.parent.mkdir(parents=True, exist_ok=True)
        changed.write_text("old")

        with self.assertRaisesRegex(ValidationError, "checksum mismatch"):
            MergeUniversalModule().validate(self.ctx)


class ExecuteTest(MergeUniversalTestBase):
    def test_merges_arch_apps_into_universal_app_path(self):
        arm64_app, x64_app = self._create_arch_apps()
        with mock.patch.object(
            universal, "merge_architectures", return_value=True
        ) as merge:
            MergeUniversalModule().execute(self.ctx)

        merge.assert_called_once_with(
            arch1_path=arm64_app,
            arch2_path=x64_app,
            output_path=self.ctx.get_app_path(),
            universalizer_script=self.ctx.root_dir
            / "bos_build/steps/package/universalizer_patched.py",
        )
        self.assertEqual(
            self.ctx.artifact_registry.get("built_app"), self.ctx.get_app_path()
        )

    def test_raises_when_merge_fails(self):
        self._create_arch_apps()
        with mock.patch.object(universal, "merge_architectures", return_value=False):
            with self.assertRaisesRegex(RuntimeError, "merge"):
                MergeUniversalModule().execute(self.ctx)
        self.assertFalse(self.ctx.artifact_registry.has("built_app"))


class PreflightTest(MergeUniversalTestBase):
    def test_passes_against_vendored_universalizer(self):
        MergeUniversalModule().preflight(self.ctx)

    def test_rejects_missing_universalizer(self):
        missing = self.ctx.chromium_src / "missing_universalizer.py"
        with mock.patch.object(
            universal, "_universalizer_script", return_value=missing
        ):
            with self.assertRaisesRegex(ValidationError, "not found"):
                MergeUniversalModule().preflight(self.ctx)


class ServerBundleSkewTest(unittest.TestCase):
    """The merge-time guard against version-skewed per-arch server bundles."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def _write_bundle(
        self,
        family: str,
        arch_dir: str,
        version: str,
        generated_at: str = "2026-01-01T00:00:00.000Z",
    ) -> None:
        arch_path = self.root / "resources" / "binaries" / family / arch_dir
        arch_path.mkdir(parents=True)
        (arch_path / "artifact-metadata.json").write_text(
            json.dumps(
                {"version": version, "generatedAt": generated_at, "files": []}
            )
        )

    def test_matching_versions_pass(self):
        self._write_bundle("browseros_server", "darwin-arm64", "0.0.10")
        self._write_bundle("browseros_server", "darwin-x64", "0.0.10")

        universal._assert_server_bundles_aligned(self.root, "browseros")  # no raise

class RegistrationTest(unittest.TestCase):
    def test_step_metadata(self):
        cls = all_steps()["merge_universal"]
        self.assertIs(cls, MergeUniversalModule)
        self.assertEqual(cls.phase, "build")
        self.assertEqual(cls.platforms, ("macos",))
        self.assertTrue(cls.optional)
        self.assertEqual(cls.env, ())
        self.assertEqual(cls.produces, ["built_app"])
        self.assertEqual(cls.requires, [])


if __name__ == "__main__":
    unittest.main()
