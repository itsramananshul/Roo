diff --git a/chrome/browser/chrome_browser_main_win.cc b/chrome/browser/chrome_browser_main_win.cc
index 14bf87c503bb167c79f838b82fcf4810ddede740..2604a391a4e7c3095372b5af432217a6c997f0ea 100644
--- a/chrome/browser/chrome_browser_main_win.cc
+++ b/chrome/browser/chrome_browser_main_win.cc
@@ -58,6 +58,7 @@
 #include "chrome/browser/active_use_util.h"
 #include "chrome/browser/browser_features.h"
 #include "chrome/browser/browser_process.h"
+#include "chrome/browser/buildflags.h"
 #include "chrome/browser/first_run/first_run.h"
 #include "chrome/browser/first_run/upgrade_util.h"
 #include "chrome/browser/first_run/upgrade_util_win.h"
@@ -66,6 +67,7 @@
 #include "chrome/browser/platform_experience/prefs.h"
 #include "chrome/browser/profiles/profile_manager.h"
 #include "chrome/browser/profiles/profile_shortcut_manager.h"
+#include "chrome/browser/roo/core/roo_switches.h"
 #include "chrome/browser/shell_integration_win.h"
 #include "chrome/browser/ui/accessibility_util.h"
 #include "chrome/browser/ui/simple_message_box.h"
@@ -137,6 +139,10 @@
 #include "chrome/browser/platform_experience/installer/installer_win.h"
 #endif  // BUILDFLAG(GOOGLE_CHROME_BRANDING)
 
+#if BUILDFLAG(ENABLE_WINSPARKLE)
+#include "chrome/browser/win/winsparkle_glue.h"
+#endif  // BUILDFLAG(ENABLE_WINSPARKLE)
+
 namespace {
 
 typedef HRESULT (STDAPICALLTYPE* RegisterApplicationRestartProc)(
@@ -660,6 +666,11 @@ int ChromeBrowserMainPartsWin::PostCreateThreads() {
 }
 
 void ChromeBrowserMainPartsWin::PostMainMessageLoopRun() {
+#if BUILDFLAG(ENABLE_WINSPARKLE)
+  // Shut WinSparkle down while the task system is still alive.
+  winsparkle_glue::Cleanup();
+#endif
+
   base::ImportantFileWriterCleaner::GetInstance().Stop();
 
   ChromeBrowserMainParts::PostMainMessageLoopRun();
@@ -720,6 +731,12 @@ void ChromeBrowserMainPartsWin::PostBrowserStart() {
 
   InitializeChromeElf();
 
+#if BUILDFLAG(ENABLE_WINSPARKLE)
+  // Start the WinSparkle auto-updater. Must come after browser start so its
+  // first automatic check (and any update UI) runs behind a visible browser.
+  winsparkle_glue::Initialize();
+#endif
+
 #if BUILDFLAG(USE_GOOGLE_UPDATE_INTEGRATION)
   if constexpr (kShouldRecordActiveUse) {
     did_run_updater_.emplace();
@@ -944,6 +961,8 @@ base::CommandLine ChromeBrowserMainPartsWin::GetRestartCommandLine(
 
   // Remove switches that should never be conveyed to the restart.
   switches.erase(switches::kFromInstaller);
+  // This runs before the start that restores the tabs has used up the switch.
+  switches.erase(browseros::kRestoreTabsOnce);
 
   // Add remaining switches, but not non-switch arguments.
   for (const auto& it : switches)
