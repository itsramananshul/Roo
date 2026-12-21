#!/usr/bin/env python3
"""Roo, the one product this build makes."""

from pathlib import Path

from ...core.products import ProductDescriptor
from ..server_binaries import ServerBundle, SignSpec

# Product names in the branded string files become Roo; the company is Roo.
ROO_STRING_REPLACEMENTS = (
    (
        r"The Chromium Authors. All rights reserved.",
        "The Roo Authors. All rights reserved.",
    ),
    (r"Google LLC. All rights reserved.", "The Roo Authors. All rights reserved."),
    (r"The Chromium Authors", "Roo"),
    (r"Google Chrome", "Roo"),
    (r"(Google)(?! Play)", "Roo"),
    (r"Chromium", "Roo"),
    (r"Chrome", "Roo"),
    # The profile menu is Title Case on every desktop; Windows otherwise
    # picks Chromium's sentence-case strings and drifts from macOS.
    (r"Other Roo profiles", "Other Roo Profiles"),
    (r"Manage Roo profiles", "Manage Roo Profiles"),
    (r"Add Roo profile", "Add Roo Profile"),
)

BROWSEROS_PRODUCT = ProductDescriptor.define(
    # The build-system id stays "browseros" so the product's chromium_files
    # and patch layout keep their paths; everything shipped says Roo.
    id="browseros",
    display_name="Roo",
    company="Roo",
    mac_bundle_domain="com.roo",
    homepage_url="https://github.com/itsramananshul/Roo",
    support_url="https://github.com/itsramananshul/Roo",
    bugtracker_url="https://github.com/itsramananshul/Roo/issues",
    windows_installer_guid="{5d8d08af-2df9-4da2-86c1-eac353a0ca32}",
    summary="Roo browser",
    description="Roo is a web browser built on Chromium.",
    string_replacements=ROO_STRING_REPLACEMENTS,
)

BROWSEROS_SERVER_BUNDLE = ServerBundle(
    id="browseros-server",
    name="Roo server",
    product_ids=("browseros",),
    chromium_output_root="RooServer",
    local_resources_root=Path("resources/binaries/roo_server"),
    chromium_resources_root=Path("chrome/browser/roo/server/resources"),
    macos_bundle_resources_root=Path(
        "Contents/Resources/RooServer/default/resources"
    ),
    windows_bundle_resources_root=Path("RooServer/default/resources"),
    macos_binaries={
        "roo-server": SignSpec(
            "roo-server", "runtime", "browseros-executable-entitlements.plist"
        ),
        "bun": SignSpec("bun", "runtime", "browseros-executable-entitlements.plist"),
        "rg": SignSpec("rg", "runtime"),
    },
    windows_binaries=("roo-server.exe",),
    source_builder="bun",
    source_component="server",
    runtime_binary_name="roo-server",
)
