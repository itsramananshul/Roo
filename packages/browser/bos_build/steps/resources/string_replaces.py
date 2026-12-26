#!/usr/bin/env python3
"""String replacement module for BrowserOS build system"""

import hashlib
import re
import xml.etree.ElementTree as ET
from ...core.step import Step, ValidationError, step
from ...core.context import Context
from ...lib.utils import log_info, log_success, log_error, log_warning


@step("string_replaces", phase="prep")
class StringReplacesModule(Step):
    produces = []
    requires = []
    description = "Apply branding string replacements in Chromium"

    def validate(self, ctx: Context) -> None:
        if not ctx.chromium_src.exists():
            raise ValidationError(f"Chromium source not found: {ctx.chromium_src}")

    def execute(self, ctx: Context) -> None:
        log_info("\n🔤 Applying string replacements...")
        if not apply_string_replacements_impl(ctx):
            raise RuntimeError("Failed to apply string replacements")


# List of files to apply replacements to
target_files = [
    "chrome/app/chromium_strings.grd",
    "chrome/app/settings_chromium_strings.grdp",
    "components/components_chromium_strings.grd",
    "extensions/strings/extensions_chromium_strings.grdp",
]

# Shared text that names the browser itself. Only that name is replaced here:
# these files also speak of Google's own services.
shared_files = [
    "components/autofill_payments_strings.grdp",
    "components/autofill_strings.grdp",
    "components/management_strings.grdp",
    "components/new_or_sad_tab_strings.grdp",
    "components/page_info_strings.grdp",
    "components/password_manager_strings.grdp",
    "components/reset_password_strings.grdp",
    "components/search_engine_choice_strings.grdp",
    "components/security_interstitials_strings.grdp",
    "components/ssl_errors_strings.grdp",
    "components/privacy_sandbox_strings.grd",
    "chrome/app/password_manager_ui_strings.grdp",
]

# .grdp files are parts of a .grd, which lists the translations.
translation_owners = {
    **{
        path: "components/components_strings.grd"
        for path in shared_files
        if path.startswith("components/") and path.endswith(".grdp")
    },
    "chrome/app/password_manager_ui_strings.grdp": (
        "chrome/app/generated_resources.grd"
    ),
    "chrome/app/settings_chromium_strings.grdp": "chrome/app/chromium_strings.grd",
    "extensions/strings/extensions_chromium_strings.grdp": (
        "extensions/strings/extensions_strings.grd"
    ),
}


def message_id(text: str, meaning: str = "") -> str:
    """The id grit gives a message (tools/grit/grit/extern/tclib.py)."""

    def fingerprint(value: str) -> int:
        number = int(hashlib.md5(value.encode("utf-8")).hexdigest()[:16], 16)
        return number - (1 << 64) if number >> 63 else number

    result = fingerprint(text)
    if meaning:
        result = fingerprint(meaning) + (result << 1) + (1 if result < 0 else 0)
    return str(result & 0x7FFFFFFFFFFFFFFF)


def _message_ids(content: str) -> list[str]:
    """Message ids of a .grd or .grdp, in file order."""
    ids = []
    for message in ET.fromstring(content.encode("utf-8")).iter("message"):
        text = message.text or ""
        for child in message:
            if child.tag == "ph":
                text += child.get("name", "").upper()
            text += child.tail or ""
        # Three quotes keep whitespace at an end; grit leaves both out of the id.
        text = text.strip().removeprefix("'''").removesuffix("'''").strip()
        ids.append(message_id(text, message.get("meaning", "")))
    return ids


def _keep_translations(
    ctx: Context,
    file_path: str,
    original: str,
    content: str,
    replacements: tuple[tuple[str, str], ...],
) -> None:
    """Give renamed messages their translations back.

    Translations are looked up by a fingerprint of the English text, so without
    this every renamed message is shown in English in every other language.
    """
    owner = ctx.chromium_src / translation_owners.get(file_path, file_path)
    if not owner.exists():
        return
    renamed = {
        old: new
        for old, new in zip(_message_ids(original), _message_ids(content))
        if old != new
    }
    updated = 0
    for file in ET.parse(owner).getroot().iterfind("translations/file"):
        xtb = owner.parent / file.get("path", "")
        if not xtb.exists():
            continue
        text = xtb.read_text(encoding="utf-8")
        known = set(re.findall(r'<translation id="(\d+)"', text))
        added = []
        for old, body in re.findall(
            r'<translation id="(\d+)">(.*?)</translation>', text, re.DOTALL
        ):
            new = renamed.get(old)
            if new is None or new in known:
                continue
            for pattern, replacement in replacements:
                body = re.sub(pattern, replacement, body)
            added.append(f'<translation id="{new}">{body}</translation>\n')
            known.add(new)
        if added:
            end = text.rindex("</translationbundle>")
            text = text[:end] + "".join(added) + text[end:]
            xtb.write_text(text, encoding="utf-8")
            updated += 1
    log_info(f"    Kept the translations of renamed messages in {updated} languages")


def apply_string_replacements_impl(ctx: Context) -> bool:
    """Internal implementation for applying string replacements"""

    success = True
    browser_name = ((r"Google Chrome|Chromium(?!OS)", ctx.product.display_name),)

    for file_path in target_files + shared_files:
        replacements = (
            browser_name
            if file_path in shared_files
            else ctx.product.string_replacements
        )
        full_path = ctx.chromium_src / file_path

        if not full_path.exists():
            log_warning(f"  ⚠️  File not found: {file_path}")
            continue

        log_info(f"  • Processing: {file_path}")

        try:
            # Read the file content
            with open(full_path, "r", encoding="utf-8") as f:
                content = f.read()

            original_content = content
            replacement_count = 0

            # Apply each replacement
            for pattern, replacement in replacements:
                matches = len(re.findall(pattern, content))
                if matches > 0:
                    content = re.sub(pattern, replacement, content)
                    replacement_count += matches
                    log_info(f"    ✓ Replaced {matches} occurrences of '{pattern}'")

            # Write back if changes were made
            if content != original_content:
                with open(full_path, "w", encoding="utf-8") as f:
                    f.write(content)
                _keep_translations(
                    ctx, file_path, original_content, content, replacements
                )
                log_success(f"    Updated with {replacement_count} total replacements")
            else:
                log_info("    No replacements needed")

        except Exception as e:
            log_error(f"    Error processing {file_path}: {e}")
            success = False

    if success:
        log_success("String replacements completed")
    else:
        log_error("String replacements failed")

    return success
