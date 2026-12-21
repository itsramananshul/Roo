diff --git a/chrome/browser/extensions/api/settings_private/prefs_util.cc b/chrome/browser/extensions/api/settings_private/prefs_util.cc
index 3b2361d90cb07d2cd657c53f9b2723ceb9faeead..c8c293024308c5edc1676e4f3f7ee65b89044fc7 100644
--- a/chrome/browser/extensions/api/settings_private/prefs_util.cc
+++ b/chrome/browser/extensions/api/settings_private/prefs_util.cc
@@ -31,2 +31,3 @@
 #include "chrome/browser/profiles/profile.h"
+#include "chrome/browser/roo/core/roo_prefs.h"
 #include "chrome/browser/safe_browsing/generated_safe_browsing_pref.h"
@@ -223,2 +224,6 @@ const PrefsUtil::TypedPrefMap& PrefsUtil::GetAllowlistedKeys() {

+  // Settings observes the Look already selected in Roo.
+  (*s_allowlist)[browseros::prefs::kAppearanceLook] =
+      settings_api::PrefType::kString;
+
   // Miscellaneous
@@ -1261,2 +1266,6 @@ const PrefsUtil::TypedPrefMap& PrefsUtil::GetAllowlistedKeys() {
       settings_api::PrefType::kBoolean;
+  (*s_allowlist)[::prefs::kImportDialogExtensions] =
+      settings_api::PrefType::kBoolean;
+  (*s_allowlist)[::prefs::kImportDialogCookies] =
+      settings_api::PrefType::kBoolean;
 #endif  // BUILDFLAG(IS_CHROMEOS)
@@ -1545,2 +1554,12 @@ std::optional<settings_api::PrefObject> PrefsUtil::GetPref(

+  // BrowserOS: a pref forced from the command line (e.g. by
+  // --disable-browseros-features) can't be changed but has no controller to
+  // name. Marking it enforced greys its row out without a policy icon. This
+  // runs before the recommendation check because a forced value overrides any
+  // recommended one; extension-controlled prefs keep their indicator below.
+  if (pref && !pref->IsUserModifiable() && !pref->IsExtensionControlled()) {
+    pref_object->enforcement = settings_api::Enforcement::kEnforced;
+    return pref_object;
+  }
+
   // A pref is recommended if it has a recommended value, regardless of whether
@@ -1803,2 +1822,6 @@ bool PrefsUtil::IsPrefSupervisorControlled(const std::string& pref_name) {
 bool PrefsUtil::IsPrefUserModifiable(const std::string& pref_name) {
+  if (pref_name == browseros::prefs::kAppearanceLook) {
+    return false;
+  }
+
   if (IsSettingReadOnly(pref_name)) {
