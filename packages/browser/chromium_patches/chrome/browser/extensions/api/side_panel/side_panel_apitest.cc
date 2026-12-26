diff --git a/chrome/browser/extensions/api/side_panel/side_panel_apitest.cc b/chrome/browser/extensions/api/side_panel/side_panel_apitest.cc
index e36131fb068b3f8d9bff403eb75754af93110a23..a064c65f68024f9c06321fca463361cf5c57d6eb 100644
--- a/chrome/browser/extensions/api/side_panel/side_panel_apitest.cc
+++ b/chrome/browser/extensions/api/side_panel/side_panel_apitest.cc
@@ -4,12 +4,15 @@
 
 #include <optional>
 
+#include "base/memory/scoped_refptr.h"
+#include "chrome/browser/extensions/api/side_panel/side_panel_api.h"
 #include "chrome/browser/extensions/api/side_panel/side_panel_service.h"
 #include "chrome/browser/extensions/extension_apitest.h"
 #include "chrome/browser/extensions/extension_service.h"
 #include "chrome/browser/profiles/profile.h"
 #include "components/version_info/channel.h"
 #include "content/public/test/browser_test.h"
+#include "extensions/browser/api_test_utils.h"
 #include "extensions/browser/disable_reason.h"
 #include "extensions/browser/extension_host_test_helper.h"
 #include "extensions/browser/extension_registrar.h"
@@ -145,4 +148,21 @@ IN_PROC_BROWSER_TEST_F(SidePanelApiTest, OpenPanelErrors) {
 IN_PROC_BROWSER_TEST_F(SidePanelApiTest, ClosePanelErrors) {
   ASSERT_TRUE(RunExtensionTest("side_panel/close_panel_errors"));
 }
+
+// Another extension can't open its panel by itself through rooToggle() either.
+IN_PROC_BROWSER_TEST_F(SidePanelApiWithExtensionTest,
+                       RooToggleOpensOnlyWithUserGesture) {
+  const Extension* extension = GetExtension();
+  ASSERT_TRUE(extension);
+  for (const char* args :
+       {R"([{"tabId": 1}])", R"([{"tabId": 1, "open": true}])"}) {
+    auto function = base::MakeRefCounted<SidePanelRooToggleFunction>();
+    function->set_extension(extension);
+    EXPECT_EQ(
+        "`sidePanel.rooToggle()` may only open the panel in response to a "
+        "user gesture.",
+        api_test_utils::RunFunctionAndReturnError(function.get(), args,
+                                                  profile()));
+  }
+}
 }  // namespace extensions
