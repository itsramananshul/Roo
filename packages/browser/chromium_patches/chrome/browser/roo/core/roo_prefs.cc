diff --git a/chrome/browser/roo/core/roo_prefs.cc b/chrome/browser/roo/core/roo_prefs.cc
new file mode 100644
index 0000000000000000000000000000000000000000..3e627f4073529f34942d7c8ab4f49a065690f2e2
--- /dev/null
+++ b/chrome/browser/roo/core/roo_prefs.cc
@@ -0,0 +1,214 @@
+// Copyright 2025 The Chromium Authors
+// Use of this source code is governed by a BSD-style license that can be
+// found in the LICENSE file.
+
+#include "chrome/browser/roo/core/roo_prefs.h"
+
+#include <string>
+
+#include "base/values.h"
+#include "build/build_config.h"
+#include "chrome/browser/roo/core/roo_constants.h"
+#include "chrome/browser/roo/core/roo_product.h"
+#include "chrome/browser/ui/actions/chrome_action_id.h"
+#include "chrome/common/pref_names.h"
+#include "components/bookmarks/common/bookmark_pref_names.h"
+#include "components/pref_registry/pref_registry_syncable.h"
+#include "components/prefs/pref_registry_simple.h"
+#include "third_party/skia/include/core/SkColor.h"
+#include "ui/base/mojom/themes.mojom.h"
+
+#if BUILDFLAG(IS_LINUX)
+#include "ui/color/system_theme.h"
+#endif
+
+namespace browseros {
+
+namespace {
+
+// Preferences were stored under this root before the rename to Roo.
+constexpr char kLegacyPrefRoot[] = "browseros";
+constexpr char kPrefRoot[] = "roo";
+
+void MigrateLegacyBranch(PrefService* prefs,
+                         const base::DictValue& branch,
+                         const std::string& new_path) {
+  for (const auto [key, value] : branch) {
+    const std::string path = new_path + "." + key;
+    const PrefService::Preference* pref = prefs->FindPreference(path);
+    if (pref) {
+      if (!pref->HasUserSetting() && value.type() == pref->GetType()) {
+        prefs->Set(path, value);
+      }
+      continue;
+    }
+    if (value.is_dict()) {
+      MigrateLegacyBranch(prefs, value.GetDict(), path);
+    }
+  }
+}
+
+}  // namespace
+
+void RegisterLegacyPrefsForMigration(PrefRegistrySimple* registry) {
+  registry->RegisterDictionaryPref(kLegacyPrefRoot);
+}
+
+void MigrateLegacyPrefs(PrefService* prefs) {
+  const PrefService::Preference* legacy =
+      prefs->FindPreference(kLegacyPrefRoot);
+  if (!legacy || !legacy->HasUserSetting()) {
+    return;
+  }
+  const base::DictValue branch = prefs->GetDict(kLegacyPrefRoot).Clone();
+  MigrateLegacyBranch(prefs, branch, kPrefRoot);
+  prefs->ClearPref(kLegacyPrefRoot);
+}
+
+void RegisterProfilePrefs(user_prefs::PrefRegistrySyncable* registry) {
+  // Registered defaults apply to fresh profiles. Explicit pin/label choices
+  // from earlier builds and managed preferences still take precedence.
+  registry->RegisterBooleanPref(prefs::kShowLLMChat, true);
+  registry->RegisterBooleanPref(prefs::kShowAssistant, true);
+  registry->RegisterBooleanPref(prefs::kShowToolbarLabels, true);
+  registry->RegisterBooleanPref(prefs::kVerticalTabsEnabled, true);
+  registry->RegisterStringPref(prefs::kAppearanceLook, "new");
+  registry->RegisterBooleanPref(prefs::kAppearancePinnedTiles, true);
+  registry->RegisterBooleanPref(prefs::kAppearanceGroupCards, true);
+  registry->RegisterBooleanPref(prefs::kAppearanceAddressHover, true);
+  registry->RegisterBooleanPref(prefs::kAppearanceProfileColors, false);
+  registry->RegisterIntegerPref(prefs::kAppearanceProfileColor, 0x65B288);
+  registry->RegisterIntegerPref(prefs::kAppearanceProfileIntensity, 24);
+  registry->RegisterBooleanPref(prefs::kAppearanceProfileSwipe, true);
+  registry->RegisterBooleanPref(prefs::kAppearanceProfileShortcuts, true);
+  registry->RegisterBooleanPref(prefs::kShowTabGroupsInBookmarkBar, false);
+
+  registry->RegisterStringPref(prefs::kProviders, "");
+  registry->RegisterStringPref(prefs::kCustomProviders, "[]");
+  registry->RegisterStringPref(prefs::kDefaultProviderId, "");
+
+  registry->RegisterBooleanPref(prefs::kNtpFocusContent, false);
+  registry->RegisterBooleanPref(prefs::kOnboardingCompleted, false);
+  registry->RegisterDictionaryPref(prefs::kExtensionInstallGrace);
+  // Roo's agents work in the background by default.
+  registry->RegisterBooleanPref(prefs::kAutomationNeverStealsFocus, true);
+}
+
+bool ShouldShowLLMChat(PrefService* pref_service) {
+  return pref_service->GetBoolean(prefs::kShowLLMChat);
+}
+
+bool ShouldShowAssistant(PrefService* pref_service) {
+  return pref_service->GetBoolean(prefs::kShowAssistant);
+}
+
+bool ShouldShowToolbarLabels(PrefService* pref_service) {
+  return pref_service->GetBoolean(prefs::kShowToolbarLabels);
+}
+
+bool UsesNewLook(const PrefService* pref_service) {
+  return pref_service && pref_service->FindPreference(prefs::kAppearanceLook) &&
+         pref_service->GetString(prefs::kAppearanceLook) == "new";
+}
+
+bool IsVerticalTabsEnabled(PrefService* pref_service) {
+  return pref_service->GetBoolean(prefs::kVerticalTabsEnabled);
+}
+
+bool ShouldShowTabGroupsInBookmarkBar(PrefService* pref_service) {
+  return pref_service->GetBoolean(prefs::kShowTabGroupsInBookmarkBar);
+}
+
+void SyncVerticalTabsPref(PrefService* pref_service) {
+  const bool browseros_enabled =
+      pref_service->GetBoolean(prefs::kVerticalTabsEnabled);
+  const PrefService::Preference* upstream_pref =
+      pref_service->FindPreference(::prefs::kVerticalTabsEnabled);
+  if (upstream_pref && upstream_pref->IsDefaultValue()) {
+    pref_service->SetBoolean(::prefs::kVerticalTabsEnabled, browseros_enabled);
+  }
+}
+
+void ApplyShowTabGroupsInBookmarkBarPref(PrefService* pref_service) {
+  pref_service->SetBoolean(bookmarks::prefs::kShowTabGroupsInBookmarkBar,
+                           ShouldShowTabGroupsInBookmarkBar(pref_service));
+}
+
+void SyncShowTabGroupsInBookmarkBarPref(PrefService* pref_service) {
+  const bool browseros_enabled = ShouldShowTabGroupsInBookmarkBar(pref_service);
+  const PrefService::Preference* upstream_pref = pref_service->FindPreference(
+      bookmarks::prefs::kShowTabGroupsInBookmarkBar);
+  if (upstream_pref && upstream_pref->IsDefaultValue() &&
+      pref_service->GetBoolean(bookmarks::prefs::kShowTabGroupsInBookmarkBar) !=
+          browseros_enabled) {
+    ApplyShowTabGroupsInBookmarkBarPref(pref_service);
+  }
+}
+
+namespace {
+
+// Picking GTK or Qt clears the user color, so a cleared color alone does not
+// mean the profile is still on the default theme.
+bool UsesSystemTheme(PrefService* pref_service) {
+#if BUILDFLAG(IS_LINUX)
+  const PrefService::Preference* system_theme_pref =
+      pref_service->FindPreference(::prefs::kSystemTheme);
+  return system_theme_pref && !system_theme_pref->IsDefaultValue() &&
+         system_theme_pref->GetValue()->GetInt() !=
+             static_cast<int>(ui::SystemTheme::kDefault);
+#else
+  return false;
+#endif
+}
+
+}  // namespace
+
+void SyncDefaultTheme(PrefService* pref_service) {
+  if (UsesSystemTheme(pref_service)) {
+    return;
+  }
+  const PrefService::Preference* user_color_pref =
+      pref_service->FindPreference(::prefs::kUserColor);
+  if (user_color_pref && user_color_pref->IsDefaultValue()) {
+    pref_service->SetInteger(::prefs::kUserColor,
+                             static_cast<int>(SkColorSetRGB(136, 136, 136)));
+    pref_service->SetString(::prefs::kCurrentThemeID, "user_color_theme_id");
+    pref_service->SetInteger(
+        ::prefs::kBrowserColorVariant,
+        static_cast<int>(ui::mojom::BrowserColorVariant::kNeutral));
+  }
+}
+
+bool IsNtpFocusContentEnabled(PrefService* pref_service) {
+  return pref_service->GetBoolean(prefs::kNtpFocusContent);
+}
+
+bool AutomationNeverStealsFocus(PrefService* pref_service) {
+  return pref_service->GetBoolean(prefs::kAutomationNeverStealsFocus);
+}
+
+const char* GetVisibilityPrefForAction(actions::ActionId id) {
+  switch (id) {
+    case kActionSidePanelShowThirdPartyLlm:
+      return prefs::kShowLLMChat;
+    case kActionRooAgent:
+      return prefs::kShowAssistant;
+    default:
+      return nullptr;
+  }
+}
+
+bool ShouldShowToolbarAction(actions::ActionId id, PrefService* pref_service) {
+  const char* pref_key = GetVisibilityPrefForAction(id);
+  if (!pref_key) {
+    return true;
+  }
+  return pref_service->GetBoolean(pref_key);
+}
+
+bool ShouldPinBrowserOSExtension(const std::string& extension_id,
+                                 PrefService*) {
+  return IsBrowserOSPinnedExtension(extension_id);
+}
+
+}  // namespace browseros
