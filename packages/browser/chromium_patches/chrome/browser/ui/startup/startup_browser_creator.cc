diff --git a/chrome/browser/ui/startup/startup_browser_creator.cc b/chrome/browser/ui/startup/startup_browser_creator.cc
index 661831f8e98d65b9e2b4767f3424b49701be4665..709b29c4dd5df25a6af22d594f23daf730de8561 100644
--- a/chrome/browser/ui/startup/startup_browser_creator.cc
+++ b/chrome/browser/ui/startup/startup_browser_creator.cc
@@ -733,6 +733,9 @@ void StartupBrowserCreator::LaunchBrowser(
 
   if (!IsSilentLaunchEnabled(command_line, profile)) {
 #if BUILDFLAG(ENABLE_DICE_SUPPORT)
+    // Roo has no sign-in first run: its extension opens its own setup page.
+    g_browser_process->local_state()->SetBoolean(prefs::kFirstRunFinished,
+                                                 true);
     auto* fre_service = FirstRunServiceFactory::GetForBrowserContext(profile);
     if (fre_service && fre_service->ShouldOpenFirstRun()) {
       // Show the FRE and let `OpenNewWindowForFirstRun()` handle the browser
