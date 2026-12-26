#!/usr/bin/env python3
"""Tests for branding string replacements against a mock checkout."""

import tempfile
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path
from types import SimpleNamespace
from typing import cast

from .string_replaces import (
    StringReplacesModule,
    apply_string_replacements_impl,
    message_id,
)
from ...core.context import Context
from ...core.step import ValidationError
from ...lib.testing import MockBrowserOSRoot, MockChromium, make_context


class ApplyStringReplacementsTest(unittest.TestCase):
    def setUp(self):
        self._chromium_tmp = tempfile.TemporaryDirectory()
        self._root_tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._chromium_tmp.cleanup)
        self.addCleanup(self._root_tmp.cleanup)
        self.chromium = MockChromium(Path(self._chromium_tmp.name))
        self.root = MockBrowserOSRoot(Path(self._root_tmp.name))
        self.ctx = make_context(self.chromium, self.root)

    def test_rebrands_target_files(self):
        self.chromium.with_branding_files()

        self.assertTrue(apply_string_replacements_impl(self.ctx))

        content = (
            self.chromium.src / "chrome" / "app" / "chromium_strings.grd"
        ).read_text()
        self.assertNotIn("Google Chrome", content)
        self.assertNotIn("Chromium", content)
        self.assertIn("Roo", content)
        self.assertIn("The Roo Authors. All rights reserved.", content)

    def test_google_play_is_preserved(self):
        self.chromium.with_branding_files()

        self.assertTrue(apply_string_replacements_impl(self.ctx))

        content = (
            self.chromium.src / "chrome" / "app" / "chromium_strings.grd"
        ).read_text()
        self.assertIn("Google Play", content)
        self.assertNotIn("Roo Play", content)

    def test_google_itself_keeps_its_name(self):
        path = "chrome/app/chromium_strings.grd"
        self.chromium.add_file(
            path,
            "<grit><message>Text you type in Chromium is sent to Google. Use "
            "your Google Account in Google Chrome. Open Chrome Web Store."
            "</message></grit>",
        )

        self.assertTrue(apply_string_replacements_impl(self.ctx))

        self.assertEqual(
            (self.chromium.src / path).read_text(),
            "<grit><message>Text you type in Roo is sent to Google. Use "
            "your Google Account in Roo. Open Chrome Web Store."
            "</message></grit>",
        )

    def test_both_target_files_are_processed(self):
        self.chromium.with_branding_files()

        self.assertTrue(apply_string_replacements_impl(self.ctx))

        grdp = (
            self.chromium.src / "chrome" / "app" / "settings_chromium_strings.grdp"
        ).read_text()
        self.assertNotIn("Google Chrome", grdp)
        self.assertIn("Roo", grdp)

    def test_missing_target_file_is_tolerated(self):
        self.chromium.add_file(
            "chrome/app/chromium_strings.grd", "<grit>Google Chrome</grit>\n"
        )
        # settings_chromium_strings.grdp intentionally absent

        self.assertTrue(apply_string_replacements_impl(self.ctx))

        content = (
            self.chromium.src / "chrome" / "app" / "chromium_strings.grd"
        ).read_text()
        self.assertIn("Roo", content)

    def test_all_targets_missing_still_succeeds(self):
        self.assertTrue(apply_string_replacements_impl(self.ctx))

    def test_non_target_files_untouched(self):
        self.chromium.with_branding_files()
        other = self.chromium.add_file(
            "chrome/app/google_chrome_strings.grd", "<grit>Chromium</grit>\n"
        )

        self.assertTrue(apply_string_replacements_impl(self.ctx))

        self.assertEqual(other.read_text(), "<grit>Chromium</grit>\n")

    def test_renamed_messages_keep_their_translations(self):
        # Translations are found by a fingerprint of the English text, so a
        # renamed message needs its translation under the new fingerprint.
        self.chromium.add_file(
            "chrome/app/chromium_strings.grd",
            """<grit>
  <translations>
    <file path="resources/chromium_strings_de.xtb" lang="de" />
  </translations>
  <release>
    <messages>
      <message name="IDS_A" desc="Google Chrome">
        Welcome to Chromium
      </message>
      <message name="IDS_B" desc="unchanged">
        Task Manager
      </message>
      <message name="IDS_D" desc="keeps its spaces">
        ''' It starts with Chromium. '''
      </message>
      <part file="settings_chromium_strings.grdp" />
    </messages>
  </release>
</grit>
""",
        )
        self.chromium.add_file(
            "chrome/app/settings_chromium_strings.grdp",
            """<grit-part>
  <message name="IDS_C" desc="d">
    About <ph name="PRODUCT">$1<ex>Chromium</ex></ph> Chromium
  </message>
</grit-part>
""",
        )
        old_a = message_id("Welcome to Chromium")
        old_c = message_id("About PRODUCT Chromium")
        old_d = message_id("It starts with Chromium.")
        xtb = self.chromium.add_file(
            "chrome/app/resources/chromium_strings_de.xtb",
            f"""<?xml version="1.0" ?>
<translationbundle lang="de">
<translation id="{old_a}">Willkommen bei Chromium</translation>
<translation id="{old_c}">Info zu <ph name="PRODUCT" /> Chromium</translation>
<translation id="{old_d}">Es startet mit Chromium.</translation>
</translationbundle>
""",
        )

        self.assertTrue(apply_string_replacements_impl(self.ctx))

        translations = {
            node.get("id"): "".join(node.itertext())
            for node in ET.parse(xtb).getroot().iter("translation")
        }
        self.assertEqual(
            translations.get(message_id("Welcome to Roo")),
            "Willkommen bei Roo",
        )
        self.assertEqual(
            translations.get(message_id("About PRODUCT Roo")), "Info zu  Roo"
        )
        self.assertEqual(
            translations.get(message_id("It starts with Roo.")),
            "Es startet mit Roo.",
        )

    def test_shared_text_names_the_browser_but_keeps_google_services(self):
        shared = self.chromium.add_file(
            "components/password_manager_strings.grdp",
            """<grit-part>
  <message name="IDS_A" desc="d">
    Google Chrome is trying to fill your password. Saved in Google Wallet
  </message>
  <message name="IDS_B" desc="d">Relaunch Chromium</message>
  <message name="IDS_C" desc="d">Synced across your ChromiumOS devices</message>
</grit-part>
""",
        )

        self.assertTrue(apply_string_replacements_impl(self.ctx))

        content = shared.read_text()
        self.assertIn("Roo is trying to fill your password", content)
        self.assertIn("Saved in Google Wallet", content)
        self.assertIn("Relaunch Roo", content)
        self.assertIn("your ChromiumOS devices", content)

    def test_message_id_matches_grit(self):
        # IDS_FIRST_RUN_DIALOG_WINDOW_TITLE in chromium_strings_de.xtb.
        self.assertEqual(
            message_id("Welcome to Chromium"), "5862307444128926510"
        )


class StringReplacesModuleValidateTest(unittest.TestCase):
    def test_missing_chromium_src_raises_validation_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            ctx = cast(
                Context, SimpleNamespace(chromium_src=Path(tmp) / "missing")
            )
            with self.assertRaises(ValidationError):
                StringReplacesModule().validate(ctx)


if __name__ == "__main__":
    unittest.main()
