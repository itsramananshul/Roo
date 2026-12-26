diff --git a/chrome/browser/win/jumplist_updater.cc b/chrome/browser/win/jumplist_updater.cc
index 9a46ac482280dff79baa4d2c4815a2d465b9df0a..718d446eeb46d561489a981358f0cf5d7d0b22e2 100644
--- a/chrome/browser/win/jumplist_updater.cc
+++ b/chrome/browser/win/jumplist_updater.cc
@@ -13,6 +13,7 @@
 
 #include "base/command_line.h"
 #include "base/files/file_path.h"
+#include "base/files/file_util.h"
 #include "base/path_service.h"
 #include "base/strings/string_util.h"
 #include "base/strings/utf_string_conversions.h"
@@ -22,6 +23,21 @@
 
 namespace {
 
+// Roo.exe sits next to the browser's folder and starts the browser together
+// with the agent server. A link that starts the browser itself would open Roo
+// without its agent whenever Roo is not running yet. The shortcuts menu of an
+// installed web app stays with the browser, like the app's own shortcut:
+// Roo.exe does not pass an app's switches on.
+base::FilePath GetLinkTarget(const base::FilePath& browser_path,
+                             ShellLinkItem* item) {
+  if (item->GetCommandLine()->HasSwitch(switches::kAppId)) {
+    return browser_path;
+  }
+  const base::FilePath launcher_path =
+      browser_path.DirName().DirName().Append(L"Roo.exe");
+  return base::PathExists(launcher_path) ? launcher_path : browser_path;
+}
+
 // Creates an IShellLink object using the provided class factory.
 // An IShellLink object is almost the same as an application shortcut, and it
 // requires three items: the absolute path to an application, an argument
@@ -40,7 +56,8 @@ bool AddShellLink(IClassFactory* shell_link_factory,
   // Set the application path.
   // We should exit this function when this call fails because it doesn't make
   // any sense to add a shortcut that we cannot execute.
-  result = link->SetPath(application_path.value().c_str());
+  result = link->SetPath(
+      GetLinkTarget(application_path, item.get()).value().c_str());
   if (FAILED(result))
     return false;
 
