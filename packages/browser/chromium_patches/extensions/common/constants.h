diff --git a/extensions/common/constants.h b/extensions/common/constants.h
index a4f2e4e3ce44dac3fb19a3e25cb6ef477b9525ce..88de3f863a4d49fd51cd2b3f67d208ce377cff4b 100644
--- a/extensions/common/constants.h
+++ b/extensions/common/constants.h
@@ -12,6 +12,7 @@
 #include "base/containers/span.h"
 #include "base/files/file_path.h"
 #include "base/time/time.h"
+#include "build/build_config.h"
 #include "build/chromeos_buildflags.h"
 #include "extensions/common/extensions_export.h"
 
@@ -169,6 +170,13 @@ inline constexpr char kScriptsDatabaseUMAClientName[] = "Scripts";
 inline constexpr char kMimeTypeJpeg[] = "image/jpeg";
 inline constexpr char kMimeTypePng[] = "image/png";
 
+// Roo Assistant keeps its original ID when it moves into the browser.
+inline constexpr char kRooAssistantExtensionId[] =
+    "iabchgbhjfnkjmbmhcncfjmjbdiomica";
+inline constexpr char kRooAssistantExtensionDirectory[] = "roo_assistant";
+inline constexpr bool kHasRooAssistantComponent =
+    BUILDFLAG(IS_MAC) || BUILDFLAG(IS_WIN);
+
 // The extension id of the Web Store component application.
 inline constexpr char kWebStoreAppId[] = "ahfgeienlihckogmohjhadlkjgocpleb";
 
