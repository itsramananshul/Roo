diff --git a/chrome/browser/download/bubble/download_bubble_prefs.cc b/chrome/browser/download/bubble/download_bubble_prefs.cc
index e1ad7a503c462090d2fe8588b6ec4994adbf9254..7d86bfa72e9d83f0605c8bfbbf299c6ed25e81e4 100644
--- a/chrome/browser/download/bubble/download_bubble_prefs.cc
+++ b/chrome/browser/download/bubble/download_bubble_prefs.cc
@@ -4,18 +4,28 @@

 #include "chrome/browser/download/bubble/download_bubble_prefs.h"

+#include "base/command_line.h"
+#include "base/feature_list.h"
 #include "chrome/browser/download/download_core_service.h"
 #include "chrome/browser/download/download_core_service_factory.h"
 #include "chrome/browser/headless/headless_mode_util.h"
 #include "chrome/common/pref_names.h"
 #include "components/prefs/pref_service.h"
+#include "components/ui_devtools/switches.h"
+#include "components/ui_devtools/ui_devtools_features.h"

 namespace download {

 bool ShouldShowDownloadBubble(Profile* profile) {
   // There is no need to display download bubble in headless mode. This prevents
   // http://crbug.com/379994807 but also makes sense on other platforms.
-  if (headless::IsHeadlessMode()) {
+  // The explicit UI DevTools test mode needs the real bubble for pixel QA.
+  const bool testing_ui =
+      base::CommandLine::ForCurrentProcess()->HasSwitch(
+          ui_devtools::switches::kEnableUiDevTools) &&
+      base::FeatureList::IsEnabled(
+          ui_devtools::kUIDebugToolsEnableSyntheticEvents);
+  if (headless::IsHeadlessMode() && !testing_ui) {
     return false;
   }
   // If the download UI is disabled by at least one extension, do not show the
