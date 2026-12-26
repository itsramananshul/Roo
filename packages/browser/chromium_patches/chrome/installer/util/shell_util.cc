diff --git a/chrome/installer/util/shell_util.cc b/chrome/installer/util/shell_util.cc
index fabd1fbc1e162d20081d896d26b339179f5e302c..21f2f52b54a0e14c67c8f7f05e0bf65a118c3881 100644
--- a/chrome/installer/util/shell_util.cc
+++ b/chrome/installer/util/shell_util.cc
@@ -20,7 +20,9 @@
 #include <algorithm>
 #include <limits>
 #include <memory>
+#include <optional>
 #include <string>
+#include <string_view>
 #include <utility>
 
 #include "base/command_line.h"
@@ -148,6 +150,30 @@ std::wstring GetApplicationName(const base::FilePath& chrome_exe) {
                        ShellUtil::GetCurrentInstallationSuffix(chrome_exe)});
 }
 
+// Roo's installer registers Roo in Windows (packaging/windows/roo.iss) so that
+// links open through Roo.exe. Registering this browser as well would add a
+// second Roo to Windows Settings. Returns whether that registration is for this
+// user only, or nullopt if there is none.
+std::optional<bool> IsInstallerRegistrationPerUser() {
+  for (HKEY root : {HKEY_CURRENT_USER, HKEY_LOCAL_MACHINE}) {
+    if (RegKey(root, ShellUtil::kRegRegisteredApplications, KEY_QUERY_VALUE)
+            .HasValue(L"Roo")) {
+      return root == HKEY_CURRENT_USER;
+    }
+  }
+  return std::nullopt;
+}
+
+// Opens the "Default apps" page of Windows 11 for Roo.
+bool LaunchRooDefaultAppsSettings(const base::FilePath& chrome_exe) {
+  const std::optional<bool> per_user = IsInstallerRegistrationPerUser();
+  return per_user.has_value()
+             ? base::win::LaunchSettingsDefaultApps(L"Roo", *per_user)
+             : base::win::LaunchSettingsDefaultApps(
+                   GetApplicationName(chrome_exe),
+                   InstallUtil::IsPerUserInstall());
+}
+
 // This class is used to initialize and cache a base 32 encoding of the md5 hash
 // of this user's sid preceded by a dot.
 // This is guaranteed to be unique on the machine and 27 characters long
@@ -976,7 +1002,9 @@ ShellUtil::DefaultState ProbeCurrentDefaultHandlers(
     if (FAILED(hr))
       return ShellUtil::NOT_DEFAULT;
     const bool is_pdf = type == AT_FILEEXTENSION && identifier == L".pdf";
+    // "RooHTML" is Roo as its installer registers it (packaging/windows/roo.iss).
     if (browser_prog_id.compare(current_app) == 0 ||
+        std::wstring_view(current_app.get()) == L"RooHTML" ||
         (is_pdf && pdf_prog_id.compare(current_app) == 0)) {
       continue;
     }
@@ -1897,8 +1925,12 @@ bool ShellUtil::ShowMakeChromeDefaultSystemUI(
   if (!install_static::SupportsSetAsDefaultBrowser())
     return false;
 
-  if (!RegisterChromeBrowser(chrome_exe, std::wstring(), true))
+  const bool registered_by_installer =
+      IsInstallerRegistrationPerUser().has_value();
+  if (!registered_by_installer &&
+      !RegisterChromeBrowser(chrome_exe, std::wstring(), true)) {
     return false;
+  }
 
   bool succeeded = true;
   bool is_default = (GetChromeDefaultState() == IS_DEFAULT);
@@ -1908,15 +1940,14 @@ bool ShellUtil::ShowMakeChromeDefaultSystemUI(
     if (is_win11_or_greater) {
       // Launch the Windows Apps Settings dialog and navigate to the settings
       // page for Chrome.
-      succeeded = base::win::LaunchSettingsDefaultApps(
-          GetApplicationName(chrome_exe), InstallUtil::IsPerUserInstall());
+      succeeded = LaunchRooDefaultAppsSettings(chrome_exe);
     }
     if (!is_win11_or_greater || !succeeded) {
       // Launch the Windows Apps Settings dialog.
       succeeded = base::win::LaunchDefaultAppsSettingsModernDialog(L"http");
     }
   }
-  if (succeeded && is_default)
+  if (succeeded && is_default && !registered_by_installer)
     RegisterChromeAsDefaultXPStyle(CURRENT_USER, chrome_exe);
   return succeeded;
 }
@@ -1936,7 +1967,8 @@ ShellUtil::ShowSystemUIResult ShellUtil::ShowSetDefaultForFileExtensionSystemUI(
          base::FilePath::CompareEqualIgnoreCase(file_extension, L".pdf"));
   // If Chrome is not eligible to become the default handler, do nothing.
   if (!install_static::SupportsSetAsDefaultBrowser() ||
-      !RegisterChromeBrowser(chrome_exe, std::wstring(), true)) {
+      (!IsInstallerRegistrationPerUser().has_value() &&
+       !RegisterChromeBrowser(chrome_exe, std::wstring(), true))) {
     return ShellUtil::ShowSystemUIResult::kNotShown;
   }
   // If Chrome is already the default handler, do nothing.
@@ -1952,8 +1984,7 @@ ShellUtil::ShowSystemUIResult ShellUtil::ShowSetDefaultForFileExtensionSystemUI(
   // On Windows 10, fall back to the "Choose default apps by file type" page.
   const bool fallback_succeeded =
       base::win::GetVersion() >= base::win::Version::WIN11
-          ? base::win::LaunchSettingsDefaultApps(
-                GetApplicationName(chrome_exe), InstallUtil::IsPerUserInstall())
+          ? LaunchRooDefaultAppsSettings(chrome_exe)
           : base::win::LaunchSettingsUri(
                 L"page=SettingsPageAppsDefaults"
                 L"&target=SettingsPageAppsDefaultsFileExtensionView");
