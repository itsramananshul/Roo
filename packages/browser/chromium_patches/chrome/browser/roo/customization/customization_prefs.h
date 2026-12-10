diff --git a/chrome/browser/roo/customization/customization_prefs.h b/chrome/browser/roo/customization/customization_prefs.h
new file mode 100644
index 0000000000000000000000000000000000000000..b2f2c9f7d4446037c7033db962d1419526908969
--- /dev/null
+++ b/chrome/browser/roo/customization/customization_prefs.h
@@ -0,0 +1,20 @@
+// Copyright 2026 The Chromium Authors
+// Use of this source code is governed by a BSD-style license that can be
+// found in the LICENSE file.
+
+#ifndef CHROME_BROWSER_ROO_CUSTOMIZATION_CUSTOMIZATION_PREFS_H_
+#define CHROME_BROWSER_ROO_CUSTOMIZATION_CUSTOMIZATION_PREFS_H_
+
+namespace user_prefs {
+class PrefRegistrySyncable;
+}  // namespace user_prefs
+
+namespace browseros {
+
+// Registers the profile prefs in customization_pref_names.h.
+void RegisterCustomizationProfilePrefs(
+    user_prefs::PrefRegistrySyncable* registry);
+
+}  // namespace browseros
+
+#endif  // CHROME_BROWSER_ROO_CUSTOMIZATION_CUSTOMIZATION_PREFS_H_
