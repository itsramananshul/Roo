diff --git a/chrome/browser/ui/startup/startup_browser_creator.cc b/chrome/browser/ui/startup/startup_browser_creator.cc
index 661831f8e98d65b9e2b4767f3424b49701be4665..cb59f4ea684a7c4d9b569d6b4fb78ae64e3a497b 100644
--- a/chrome/browser/ui/startup/startup_browser_creator.cc
+++ b/chrome/browser/ui/startup/startup_browser_creator.cc
@@ -57,6 +57,7 @@
 #include "chrome/browser/profiles/profile_observer.h"
 #include "chrome/browser/profiles/profile_window.h"
 #include "chrome/browser/profiles/profiles_state.h"
+#include "chrome/browser/roo/core/roo_switches.h"
 #include "chrome/browser/search_engines/template_url_service_factory.h"
 #include "chrome/browser/sessions/exit_type_service.h"
 #include "chrome/browser/signin/signin_util.h"
@@ -217,7 +218,8 @@ StartupProfileMode GetStartupProfileMode(
     const base::CommandLine& command_line) {
   // Skip the profile picker when Chrome is restarted (e.g. after an update) so
   // that the session can be restored.
-  if (StartupBrowserCreator::WasRestarted()) {
+  if (StartupBrowserCreator::WasRestarted() ||
+      command_line.HasSwitch(browseros::kRestoreTabsOnce)) {
     return StartupProfileMode::kBrowserWindow;
   }
 
@@ -700,9 +702,14 @@ bool StartupBrowserCreator::Start(const base::CommandLine& cmd_line,
                                   StartupProfileInfo profile_info,
                                   const Profiles& last_opened_profiles) {
   TRACE_EVENT0("startup", "StartupBrowserCreator::Start");
-  return ProcessCmdLineImpl(cmd_line, cur_dir,
-                            chrome::startup::IsProcessStartup::kYes,
-                            profile_info, last_opened_profiles);
+  const bool launched = ProcessCmdLineImpl(
+      cmd_line, cur_dir, chrome::startup::IsProcessStartup::kYes, profile_info,
+      last_opened_profiles);
+  // Only this start restores: windows opened later and a browser that restarts
+  // itself, which reuses this command line, follow the startup setting again.
+  base::CommandLine::ForCurrentProcess()->RemoveSwitch(
+      browseros::kRestoreTabsOnce);
+  return launched;
 }
 
 // static
@@ -733,6 +740,9 @@ void StartupBrowserCreator::LaunchBrowser(
 
   if (!IsSilentLaunchEnabled(command_line, profile)) {
 #if BUILDFLAG(ENABLE_DICE_SUPPORT)
+    // Roo has no sign-in first run: its extension opens its own setup page.
+    g_browser_process->local_state()->SetBoolean(prefs::kFirstRunFinished,
+                                                 true);
     auto* fre_service = FirstRunServiceFactory::GetForBrowserContext(profile);
     if (fre_service && fre_service->ShouldOpenFirstRun()) {
       // Show the FRE and let `OpenNewWindowForFirstRun()` handle the browser
@@ -929,27 +939,36 @@ SessionStartupPref StartupBrowserCreator::GetSessionStartupPref(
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
+  // The exception is the first start after an update closed Roo.
+  if (command_line.HasSwitch(browseros::kRestoreTabsOnce) &&
+      !profile->IsNewProfile()) {
+    pref.type = SessionStartupPref::LAST;
+  }
   if ((pref.ShouldRestoreLastSession() && !pref.ShouldOpenUrls()) &&
       (profile->IsGuestSession() || profile->IsOffTheRecord())) {
     // We don't store session information when incognito. If the user has
@@ -1438,9 +1457,7 @@ void StartupBrowserCreator::ProcessLastOpenedProfiles(
     }
 #endif
 
-    // Don't launch additional profiles which would only open a new tab
-    // page. When restarting after an update, all profiles will reopen last
-    // open pages.
+    // Don't launch additional profiles which would only open a new tab page.
     SessionStartupPref startup_pref =
         GetSessionStartupPref(command_line, profile);
     if (profile != last_used_profile &&
@@ -1601,7 +1618,10 @@ bool HasPendingUncleanExit(Profile* profile) {
              ExitType::kCrashed &&
          !ProfileLaunchObserver::HasBeenLaunchedAndBrowserOpen(profile) &&
          !base::CommandLine::ForCurrentProcess()->HasSwitch(
-             switches::kHideCrashRestoreBubble);
+             switches::kHideCrashRestoreBubble) &&
+         // The update stopped the browser, so this was no crash.
+         !base::CommandLine::ForCurrentProcess()->HasSwitch(
+             browseros::kRestoreTabsOnce);
 }
 
 StartupProfilePathInfo GetStartupProfilePath(
