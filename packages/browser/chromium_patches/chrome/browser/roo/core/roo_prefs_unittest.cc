diff --git a/chrome/browser/roo/core/roo_prefs_unittest.cc b/chrome/browser/roo/core/roo_prefs_unittest.cc
new file mode 100644
index 0000000000000000000000000000000000000000..3fe007349a187575fc6082e789010f6a8b257c22
--- /dev/null
+++ b/chrome/browser/roo/core/roo_prefs_unittest.cc
@@ -0,0 +1,255 @@
+// Copyright 2026 The Chromium Authors
+// Use of this source code is governed by a BSD-style license that can be
+// found in the LICENSE file.
+
+#include "chrome/browser/roo/core/roo_prefs.h"
+
+#include "build/build_config.h"
+#include "chrome/common/pref_names.h"
+#include "components/bookmarks/browser/bookmark_utils.h"
+#include "components/bookmarks/common/bookmark_pref_names.h"
+#include "components/pref_registry/pref_registry_syncable.h"
+#include "components/prefs/testing_pref_service.h"
+#include "components/sync_preferences/testing_pref_service_syncable.h"
+#include "testing/gtest/include/gtest/gtest.h"
+
+#if BUILDFLAG(IS_LINUX)
+#include "ui/color/system_theme.h"
+#endif
+
+namespace browseros {
+namespace {
+
+void RegisterPrefs(sync_preferences::TestingPrefServiceSyncable* pref_service) {
+  bookmarks::RegisterProfilePrefs(pref_service->registry());
+  RegisterProfilePrefs(pref_service->registry());
+}
+
+constexpr char kDefaultThemeId[] = "";
+constexpr char kUserColorThemeId[] = "user_color_theme_id";
+
+// Mirrors the subset of ThemeService::RegisterProfilePrefs that
+// SyncDefaultTheme reads and writes.
+void RegisterThemePrefs(
+    sync_preferences::TestingPrefServiceSyncable* pref_service) {
+  pref_service->registry()->RegisterIntegerPref(::prefs::kUserColor, 0);
+  pref_service->registry()->RegisterStringPref(::prefs::kCurrentThemeID,
+                                               kDefaultThemeId);
+  pref_service->registry()->RegisterIntegerPref(::prefs::kBrowserColorVariant,
+                                                0);
+#if BUILDFLAG(IS_LINUX)
+  pref_service->registry()->RegisterIntegerPref(
+      ::prefs::kSystemTheme, static_cast<int>(ui::SystemTheme::kGtk));
+#endif
+}
+
+TEST(RooPrefsTest, ShowTabGroupsInBookmarkBarDefaultsToHidden) {
+  sync_preferences::TestingPrefServiceSyncable pref_service;
+  RegisterPrefs(&pref_service);
+
+  EXPECT_FALSE(pref_service.GetBoolean(prefs::kShowTabGroupsInBookmarkBar));
+}
+
+// Values saved before the rename to Roo move to the matching roo.* prefs.
+TEST(RooPrefsTest, MigrateLegacyPrefsMovesStoredValues) {
+  sync_preferences::TestingPrefServiceSyncable pref_service;
+  RegisterPrefs(&pref_service);
+  RegisterLegacyPrefsForMigration(pref_service.registry());
+  base::DictValue legacy;
+  legacy.SetByDottedPath("onboarding_completed", true);
+  legacy.SetByDottedPath("default_provider_id", "provider-1");
+  legacy.SetByDottedPath("unknown_pref", 5);
+  pref_service.SetDict("browseros", std::move(legacy));
+
+  MigrateLegacyPrefs(&pref_service);
+
+  EXPECT_TRUE(pref_service.GetBoolean(prefs::kOnboardingCompleted));
+  EXPECT_EQ("provider-1", pref_service.GetString(prefs::kDefaultProviderId));
+  EXPECT_FALSE(pref_service.FindPreference("browseros")->HasUserSetting());
+}
+
+TEST(RooPrefsTest, AppearanceLookDoesNotChangeFeatureChoices) {
+  sync_preferences::TestingPrefServiceSyncable pref_service;
+  RegisterPrefs(&pref_service);
+  EXPECT_TRUE(UsesNewLook(&pref_service));
+  pref_service.SetBoolean(prefs::kShowLLMChat, false);
+  pref_service.SetBoolean(prefs::kAppearancePinnedTiles, false);
+  pref_service.SetString(prefs::kAppearanceLook, "classic");
+
+  EXPECT_FALSE(UsesNewLook(&pref_service));
+  EXPECT_FALSE(ShouldShowLLMChat(&pref_service));
+  EXPECT_FALSE(pref_service.GetBoolean(prefs::kAppearancePinnedTiles));
+  EXPECT_TRUE(IsVerticalTabsEnabled(&pref_service));
+}
+
+TEST(RooPrefsTest, MissingAppearancePreferenceUsesClassicRendering) {
+  TestingPrefServiceSimple pref_service;
+  EXPECT_FALSE(UsesNewLook(&pref_service));
+  EXPECT_FALSE(UsesNewLook(nullptr));
+}
+
+TEST(RooPrefsTest, MigrateLegacyPrefsKeepsNewValues) {
+  sync_preferences::TestingPrefServiceSyncable pref_service;
+  RegisterPrefs(&pref_service);
+  RegisterLegacyPrefsForMigration(pref_service.registry());
+  pref_service.SetString(prefs::kDefaultProviderId, "new");
+  base::DictValue legacy;
+  legacy.SetByDottedPath("default_provider_id", "old");
+  // A value of the wrong type is dropped instead of copied.
+  legacy.SetByDottedPath("vertical_tabs_enabled", "yes");
+  pref_service.SetDict("browseros", std::move(legacy));
+
+  MigrateLegacyPrefs(&pref_service);
+
+  EXPECT_EQ("new", pref_service.GetString(prefs::kDefaultProviderId));
+  EXPECT_TRUE(pref_service.FindPreference(prefs::kVerticalTabsEnabled)
+                  ->IsDefaultValue());
+  EXPECT_FALSE(pref_service.FindPreference("browseros")->HasUserSetting());
+}
+
+TEST(RooPrefsTest, MigrateLegacyPrefsMovesNestedLocalStateValues) {
+  TestingPrefServiceSimple local_state;
+  local_state.registry()->RegisterIntegerPref("roo.server.cdp_port", 0);
+  RegisterLegacyPrefsForMigration(local_state.registry());
+  base::DictValue legacy;
+  legacy.SetByDottedPath("server.cdp_port", 9110);
+  local_state.SetDict("browseros", std::move(legacy));
+
+  MigrateLegacyPrefs(&local_state);
+
+  EXPECT_EQ(9110, local_state.GetInteger("roo.server.cdp_port"));
+  EXPECT_FALSE(local_state.FindPreference("browseros")->HasUserSetting());
+}
+
+TEST(RooPrefsTest,
+     SyncShowTabGroupsInBookmarkBarPrefAppliesRooDefault) {
+  sync_preferences::TestingPrefServiceSyncable pref_service;
+  RegisterPrefs(&pref_service);
+  pref_service.SetBoolean(prefs::kShowTabGroupsInBookmarkBar, false);
+
+  ASSERT_TRUE(pref_service
+                  .FindPreference(bookmarks::prefs::kShowTabGroupsInBookmarkBar)
+                  ->IsDefaultValue());
+  SyncShowTabGroupsInBookmarkBarPref(&pref_service);
+
+  EXPECT_FALSE(
+      pref_service.GetBoolean(bookmarks::prefs::kShowTabGroupsInBookmarkBar));
+}
+
+TEST(RooPrefsTest,
+     SyncShowTabGroupsInBookmarkBarPrefPreservesUserOverride) {
+  sync_preferences::TestingPrefServiceSyncable pref_service;
+  RegisterPrefs(&pref_service);
+  pref_service.SetBoolean(prefs::kShowTabGroupsInBookmarkBar, true);
+  pref_service.SetBoolean(bookmarks::prefs::kShowTabGroupsInBookmarkBar, false);
+
+  ASSERT_FALSE(
+      pref_service
+          .FindPreference(bookmarks::prefs::kShowTabGroupsInBookmarkBar)
+          ->IsDefaultValue());
+  SyncShowTabGroupsInBookmarkBarPref(&pref_service);
+
+  EXPECT_FALSE(
+      pref_service.GetBoolean(bookmarks::prefs::kShowTabGroupsInBookmarkBar));
+}
+
+TEST(RooPrefsTest,
+     SyncShowTabGroupsInBookmarkBarPrefLeavesMatchingDefaultUntouched) {
+  sync_preferences::TestingPrefServiceSyncable pref_service;
+  RegisterPrefs(&pref_service);
+  pref_service.SetBoolean(prefs::kShowTabGroupsInBookmarkBar, true);
+
+  const PrefService::Preference* upstream_pref = pref_service.FindPreference(
+      bookmarks::prefs::kShowTabGroupsInBookmarkBar);
+  ASSERT_TRUE(upstream_pref->IsDefaultValue());
+  ASSERT_TRUE(
+      pref_service.GetBoolean(bookmarks::prefs::kShowTabGroupsInBookmarkBar));
+
+  SyncShowTabGroupsInBookmarkBarPref(&pref_service);
+
+  EXPECT_TRUE(upstream_pref->IsDefaultValue());
+  EXPECT_TRUE(
+      pref_service.GetBoolean(bookmarks::prefs::kShowTabGroupsInBookmarkBar));
+}
+
+TEST(RooPrefsTest,
+     ApplyShowTabGroupsInBookmarkBarPrefUpdatesUpstreamPref) {
+  sync_preferences::TestingPrefServiceSyncable pref_service;
+  RegisterPrefs(&pref_service);
+
+  pref_service.SetBoolean(prefs::kShowTabGroupsInBookmarkBar, false);
+  ApplyShowTabGroupsInBookmarkBarPref(&pref_service);
+  EXPECT_FALSE(
+      pref_service.GetBoolean(bookmarks::prefs::kShowTabGroupsInBookmarkBar));
+
+  pref_service.SetBoolean(prefs::kShowTabGroupsInBookmarkBar, true);
+  ApplyShowTabGroupsInBookmarkBarPref(&pref_service);
+  EXPECT_TRUE(
+      pref_service.GetBoolean(bookmarks::prefs::kShowTabGroupsInBookmarkBar));
+}
+
+TEST(RooPrefsTest, SyncDefaultThemeSeedsUserColorOnFreshProfile) {
+  sync_preferences::TestingPrefServiceSyncable pref_service;
+  RegisterThemePrefs(&pref_service);
+
+  SyncDefaultTheme(&pref_service);
+
+  EXPECT_FALSE(pref_service.FindPreference(::prefs::kUserColor)
+                   ->IsDefaultValue());
+  EXPECT_EQ(kUserColorThemeId,
+            pref_service.GetString(::prefs::kCurrentThemeID));
+}
+
+TEST(RooPrefsTest, SyncDefaultThemeKeepsChosenUserColor) {
+  sync_preferences::TestingPrefServiceSyncable pref_service;
+  RegisterThemePrefs(&pref_service);
+  pref_service.SetInteger(::prefs::kUserColor, 0x112233);
+  pref_service.SetString(::prefs::kCurrentThemeID, kUserColorThemeId);
+
+  SyncDefaultTheme(&pref_service);
+
+  EXPECT_EQ(0x112233, pref_service.GetInteger(::prefs::kUserColor));
+}
+
+#if BUILDFLAG(IS_LINUX)
+TEST(RooPrefsTest, SyncDefaultThemeKeepsChosenGtkTheme) {
+  sync_preferences::TestingPrefServiceSyncable pref_service;
+  RegisterThemePrefs(&pref_service);
+  pref_service.SetInteger(::prefs::kSystemTheme,
+                          static_cast<int>(ui::SystemTheme::kGtk));
+
+  SyncDefaultTheme(&pref_service);
+
+  EXPECT_TRUE(pref_service.FindPreference(::prefs::kUserColor)
+                  ->IsDefaultValue());
+  EXPECT_EQ(kDefaultThemeId, pref_service.GetString(::prefs::kCurrentThemeID));
+}
+
+TEST(RooPrefsTest, SyncDefaultThemeKeepsChosenQtTheme) {
+  sync_preferences::TestingPrefServiceSyncable pref_service;
+  RegisterThemePrefs(&pref_service);
+  pref_service.SetInteger(::prefs::kSystemTheme,
+                          static_cast<int>(ui::SystemTheme::kQt));
+
+  SyncDefaultTheme(&pref_service);
+
+  EXPECT_TRUE(pref_service.FindPreference(::prefs::kUserColor)
+                  ->IsDefaultValue());
+  EXPECT_EQ(kDefaultThemeId, pref_service.GetString(::prefs::kCurrentThemeID));
+}
+
+TEST(RooPrefsTest, SyncDefaultThemeSeedsAfterResetToClassic) {
+  sync_preferences::TestingPrefServiceSyncable pref_service;
+  RegisterThemePrefs(&pref_service);
+  pref_service.SetInteger(::prefs::kSystemTheme,
+                          static_cast<int>(ui::SystemTheme::kDefault));
+
+  SyncDefaultTheme(&pref_service);
+
+  EXPECT_EQ(kUserColorThemeId,
+            pref_service.GetString(::prefs::kCurrentThemeID));
+}
+#endif  // BUILDFLAG(IS_LINUX)
+
+}  // namespace
+}  // namespace browseros
