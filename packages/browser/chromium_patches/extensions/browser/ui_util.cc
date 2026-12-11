diff --git a/extensions/browser/ui_util.cc b/extensions/browser/ui_util.cc
index c732fe330454977c0da07315bcc9e9caad123731..e63c3e90f63b9a48be2cff840006d9423a0956da 100644
--- a/extensions/browser/ui_util.cc
+++ b/extensions/browser/ui_util.cc
@@ -8,6 +8,7 @@
 #include "base/files/file_path.h"
 #include "base/strings/utf_string_conversions.h"
 #include "base/values.h"
+#include "extensions/common/constants.h"
 #include "extensions/common/extension.h"
 #include "extensions/common/manifest_constants.h"
 #include "extensions/common/mojom/manifest.mojom.h"
@@ -46,6 +47,9 @@ bool ShouldDisplayInExtensionSettings(Manifest::Type type,
 }
 
 bool ShouldDisplayInExtensionSettings(const Extension& extension) {
+  if (kHasRooAssistantComponent && extension.id() == kRooAssistantExtensionId) {
+    return false;
+  }
   return ShouldDisplayInExtensionSettings(extension.GetType(),
                                           extension.location());
 }
