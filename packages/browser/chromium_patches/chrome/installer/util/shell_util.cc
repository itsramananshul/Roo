diff --git a/chrome/installer/util/shell_util.cc b/chrome/installer/util/shell_util.cc
index fabd1fbc1e162d20081d896d26b339179f5e302c..e3bd3e25863d72ab8924994716122cccb661111e 100644
--- a/chrome/installer/util/shell_util.cc
+++ b/chrome/installer/util/shell_util.cc
@@ -21,6 +21,7 @@
 #include <limits>
 #include <memory>
 #include <string>
+#include <string_view>
 #include <utility>
 
 #include "base/command_line.h"
@@ -976,7 +977,9 @@ ShellUtil::DefaultState ProbeCurrentDefaultHandlers(
     if (FAILED(hr))
       return ShellUtil::NOT_DEFAULT;
     const bool is_pdf = type == AT_FILEEXTENSION && identifier == L".pdf";
+    // "RooHTML" is Roo as its installer registers it (packaging/windows/roo.iss).
     if (browser_prog_id.compare(current_app) == 0 ||
+        std::wstring_view(current_app.get()) == L"RooHTML" ||
         (is_pdf && pdf_prog_id.compare(current_app) == 0)) {
       continue;
     }
