diff --git a/chrome/browser/ui/startup/startup_browser_creator.cc b/chrome/browser/ui/startup/startup_browser_creator.cc
index 661831f8e98d65b9e2b4767f3424b49701be4665..9def4cca74e3d98175a1818254e24408b921303f 100644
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
@@ -929,25 +932,29 @@ SessionStartupPref StartupBrowserCreator::GetSessionStartupPref(
     pref.type = SessionStartupPref::DEFAULT;
   }
 
-  // The switches::kRestoreLastSession command line switch is used to restore
-  // sessions after a browser self restart (e.g. after a Chrome upgrade).
-  // However, new profiles can be created from a browser process that has this
-  // switch so do not set the session pref to SessionStartupPref::LAST for
-  // those as there is nothing to restore.
-  bool restore_last_session = ShouldRestoreLastSession(command_line);
-  if ((restore_last_session || did_restart) && !profile->IsNewProfile()) {
-    pref.type = SessionStartupPref::LAST;
-  }
+  // On Mac and Windows, use the profile's configured startup behavior even
+  // when the browser or updater relaunches it.
+  if constexpr (!BUILDFLAG(IS_MAC) && !BUILDFLAG(IS_WIN)) {
+    // The switches::kRestoreLastSession command line switch is used to restore
+    // sessions after a browser self restart (e.g. after a Chrome upgrade).
+    // However, new profiles can be created from a browser process that has this
+    // switch so do not set the session pref to SessionStartupPref::LAST for
+    // those as there is nothing to restore.
+    bool restore_last_session = ShouldRestoreLastSession(command_line);
+    if ((restore_last_session || did_restart) && !profile->IsNewProfile()) {
+      pref.type = SessionStartupPref::LAST;
+    }
 
-  // A browser starting for a profile being unlocked should always restore.
-  if (!profile->IsGuestSession()) {
-    ProfileAttributesEntry* entry =
-        g_browser_process->profile_manager()
-            ->GetProfileAttributesStorage()
-            .GetProfileAttributesWithPath(profile->GetPath());
+    // A browser starting for a profile being unlocked should always restore.
+    if (!profile->IsGuestSession()) {
+      ProfileAttributesEntry* entry =
+          g_browser_process->profile_manager()
+              ->GetProfileAttributesStorage()
+              .GetProfileAttributesWithPath(profile->GetPath());
 
-    if (entry && entry->IsSigninRequired()) {
-      pref.type = SessionStartupPref::LAST;
+      if (entry && entry->IsSigninRequired()) {
+        pref.type = SessionStartupPref::LAST;
+      }
     }
   }
   if ((pref.ShouldRestoreLastSession() && !pref.ShouldOpenUrls()) &&
@@ -1438,9 +1445,7 @@ void StartupBrowserCreator::ProcessLastOpenedProfiles(
     }
 #endif
 
-    // Don't launch additional profiles which would only open a new tab
-    // page. When restarting after an update, all profiles will reopen last
-    // open pages.
+    // Don't launch additional profiles which would only open a new tab page.
     SessionStartupPref startup_pref =
         GetSessionStartupPref(command_line, profile);
     if (profile != last_used_profile &&
