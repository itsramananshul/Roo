diff --git a/chrome/browser/ui/startup/startup_browser_creator_browsertest.cc b/chrome/browser/ui/startup/startup_browser_creator_browsertest.cc
index d1ae1302ec065cf59ce441e6661a06cf8bbef36c..8ee655e7d7b150687a98b9d021b53554330868b4 100644
--- a/chrome/browser/ui/startup/startup_browser_creator_browsertest.cc
+++ b/chrome/browser/ui/startup/startup_browser_creator_browsertest.cc
@@ -53,6 +53,7 @@
 #include "chrome/browser/profiles/profile_test_util.h"
 #include "chrome/browser/profiles/profile_window.h"
 #include "chrome/browser/profiles/profiles_state.h"
+#include "chrome/browser/roo/core/roo_switches.h"
 #include "chrome/browser/search/search.h"
 #include "chrome/browser/sessions/app_session_service_factory.h"
 #include "chrome/browser/sessions/exit_type_service.h"
@@ -1577,7 +1578,13 @@ IN_PROC_BROWSER_TEST_F(StartupBrowserCreatorTest, PRE_UpdateWithTwoProfiles) {
       browser2, embedded_test_server()->GetURL("/form.html")));
   CloseBrowserSynchronously(browser2);
 
-  // Set different startup preferences for the 2 profiles.
+  // Exercise both startup choices when the update relaunch honors prefs.
+#if BUILDFLAG(IS_MAC) || BUILDFLAG(IS_WIN)
+  SessionStartupPref::SetStartupPref(
+      &profile1, SessionStartupPref(SessionStartupPref::DEFAULT));
+  SessionStartupPref::SetStartupPref(
+      &profile2, SessionStartupPref(SessionStartupPref::LAST));
+#else
   std::vector<GURL> urls1;
   urls1.push_back(chrome_test_utils::GetTestUrl(
       base::FilePath(base::FilePath::kCurrentDirectory),
@@ -1586,14 +1593,13 @@ IN_PROC_BROWSER_TEST_F(StartupBrowserCreatorTest, PRE_UpdateWithTwoProfiles) {
   urls2.push_back(chrome_test_utils::GetTestUrl(
       base::FilePath(base::FilePath::kCurrentDirectory),
       base::FilePath(FILE_PATH_LITERAL("title2.html"))));
-
-  // Set different startup preferences for the 2 profiles.
   SessionStartupPref pref1(SessionStartupPref::URLS);
   pref1.urls = urls1;
   SessionStartupPref::SetStartupPref(&profile1, pref1);
   SessionStartupPref pref2(SessionStartupPref::URLS);
   pref2.urls = urls2;
   SessionStartupPref::SetStartupPref(&profile2, pref2);
+#endif
 
   profile1.GetPrefs()->CommitPendingWrite();
   profile2.GetPrefs()->CommitPendingWrite();
@@ -1614,23 +1620,24 @@ IN_PROC_BROWSER_TEST_F(StartupBrowserCreatorTest, UpdateWithTwoProfiles) {
   Profile& profile2 = profiles::testing::CreateProfileSync(
       profile_manager, dest_path.Append(FILE_PATH_LITERAL("New Profile 2")));
 
-  // Simulate a launch after a browser update.
+  // Simulate a launch after a browser update, including the restart switch.
   base::CommandLine dummy(base::CommandLine::NO_PROGRAM);
+  dummy.AppendSwitch(switches::kRestoreLastSession);
   StartupBrowserCreator browser_creator;
   std::vector<Profile*> last_opened_profiles;
   last_opened_profiles.push_back(&profile1);
   last_opened_profiles.push_back(&profile2);
 
   base::RunLoop run_loop;
-  testing::SessionsRestoredWaiter restore_waiter(run_loop.QuitClosure(), 2);
+  constexpr bool kRestoreBothProfiles = !BUILDFLAG(IS_MAC) && !BUILDFLAG(IS_WIN);
+  testing::SessionsRestoredWaiter restore_waiter(
+      run_loop.QuitClosure(), kRestoreBothProfiles ? 2 : 1);
   browser_creator.Start(dummy, profile_manager->user_data_dir(),
                         {&profile1, StartupProfileMode::kBrowserWindow},
                         last_opened_profiles);
   run_loop.Run();
 
-  // The startup URLs are ignored, and instead the last open sessions are
-  // restored.
-  EXPECT_TRUE(profile1.restored_last_session());
+  EXPECT_EQ(kRestoreBothProfiles, profile1.restored_last_session());
   EXPECT_TRUE(profile2.restored_last_session());
 
   BrowserWindowInterface* new_browser = nullptr;
@@ -1639,8 +1646,13 @@ IN_PROC_BROWSER_TEST_F(StartupBrowserCreatorTest, UpdateWithTwoProfiles) {
   ASSERT_TRUE(new_browser);
   TabStripModel* tab_strip = new_browser->GetTabStripModel();
   ASSERT_EQ(1, tab_strip->count());
-  EXPECT_EQ("/empty.html",
-            tab_strip->GetWebContentsAt(0)->GetLastCommittedURL().GetPath());
+  if (kRestoreBothProfiles) {
+    EXPECT_EQ("/empty.html",
+              tab_strip->GetWebContentsAt(0)->GetLastCommittedURL().GetPath());
+  } else {
+    EXPECT_EQ(chrome::ChromeUINewTabURLAsGURL(),
+              tab_strip->GetWebContentsAt(0)->GetVisibleURL());
+  }
 
   ASSERT_EQ(1u, ProfileBrowserCollection::GetForProfile(&profile2)->GetSize());
   new_browser = FindOneOtherBrowserForProfile(&profile2, nullptr);
@@ -1651,6 +1663,86 @@ IN_PROC_BROWSER_TEST_F(StartupBrowserCreatorTest, UpdateWithTwoProfiles) {
             tab_strip->GetWebContentsAt(0)->GetLastCommittedURL().GetPath());
 }
 
+// The first start after an update closed Roo restores every profile that was
+// open, although both are set to open a new tab. The second profile was also
+// stopped by force.
+IN_PROC_BROWSER_TEST_F(StartupBrowserCreatorTest, PRE_RestoreTabsOnce) {
+  ProfileManager* profile_manager = g_browser_process->profile_manager();
+  ASSERT_TRUE(embedded_test_server()->Start());
+  DisableWhatsNewPage();
+
+  const struct {
+    const base::FilePath::CharType* name;
+    const char* page;
+  } kProfiles[] = {{FILE_PATH_LITERAL("New Profile 1"), "/empty.html"},
+                   {FILE_PATH_LITERAL("New Profile 2"), "/form.html"}};
+  for (const auto& entry : kProfiles) {
+    Profile& profile = profiles::testing::CreateProfileSync(
+        profile_manager, profile_manager->user_data_dir().Append(entry.name));
+    // Don't delete the profile too early.
+    ScopedProfileKeepAlive keep_alive(&profile,
+                                      ProfileKeepAliveOrigin::kBrowserWindow);
+    SessionStartupPref::SetStartupPref(
+        &profile, SessionStartupPref(SessionStartupPref::DEFAULT));
+    BrowserWindowInterface* window = CreateBrowserWindow(
+        BrowserWindowCreateParams(BrowserWindowInterface::TYPE_NORMAL, &profile,
+                                  /*from_user_gesture=*/true));
+    chrome::NewTab(window, NewTabTypes::kNoUserAction);
+    ASSERT_TRUE(ui_test_utils::NavigateToURL(
+        window, embedded_test_server()->GetURL(entry.page)));
+    CloseBrowserSynchronously(window);
+    profile.GetPrefs()->CommitPendingWrite();
+  }
+}
+
+IN_PROC_BROWSER_TEST_F(StartupBrowserCreatorTest, RestoreTabsOnce) {
+  ProfileManager* profile_manager = g_browser_process->profile_manager();
+  base::FilePath dest_path = profile_manager->user_data_dir();
+  Profile& profile1 = profiles::testing::CreateProfileSync(
+      profile_manager, dest_path.Append(FILE_PATH_LITERAL("New Profile 1")));
+  Profile& profile2 = profiles::testing::CreateProfileSync(
+      profile_manager, dest_path.Append(FILE_PATH_LITERAL("New Profile 2")));
+  ExitTypeService::GetInstanceForProfile(&profile2)
+      ->SetLastSessionExitTypeForTest(ExitType::kCrashed);
+
+  base::CommandLine* process_line = base::CommandLine::ForCurrentProcess();
+  process_line->AppendSwitch(browseros::kRestoreTabsOnce);
+  base::CommandLine launch_line(base::CommandLine::NO_PROGRAM);
+  launch_line.AppendSwitch(browseros::kRestoreTabsOnce);
+  StartupBrowserCreator browser_creator;
+  std::vector<Profile*> last_opened_profiles = {&profile1, &profile2};
+  base::RunLoop run_loop;
+  testing::SessionsRestoredWaiter restore_waiter(run_loop.QuitClosure(), 2);
+  browser_creator.Start(launch_line, dest_path,
+                        {&profile1, StartupProfileMode::kBrowserWindow},
+                        last_opened_profiles);
+  run_loop.Run();
+
+  // Later windows and a self-restart follow the startup setting again.
+  EXPECT_FALSE(process_line->HasSwitch(browseros::kRestoreTabsOnce));
+
+  const char* const kPages[] = {"/empty.html", "/form.html"};
+  for (size_t i = 0; i < last_opened_profiles.size(); ++i) {
+    Profile* profile = last_opened_profiles[i];
+    EXPECT_TRUE(profile->restored_last_session());
+    ASSERT_EQ(1u, ProfileBrowserCollection::GetForProfile(profile)->GetSize());
+    BrowserWindowInterface* window =
+        FindOneOtherBrowserForProfile(profile, nullptr);
+    ASSERT_TRUE(window);
+    TabStripModel* tab_strip = window->GetTabStripModel();
+    ASSERT_EQ(1, tab_strip->count());
+    EXPECT_EQ(kPages[i],
+              tab_strip->GetWebContentsAt(0)->GetLastCommittedURL().GetPath());
+    // The setting itself is untouched.
+    EXPECT_EQ(SessionStartupPref::DEFAULT,
+              SessionStartupPref::GetStartupPref(profile->GetPrefs()).type);
+    EXPECT_EQ(
+        SessionStartupPref::DEFAULT,
+        StartupBrowserCreator::GetSessionStartupPref(*process_line, profile)
+            .type);
+  }
+}
+
 IN_PROC_BROWSER_TEST_F(StartupBrowserCreatorTest,
                        ProfilesWithoutPagesNotLaunched) {
   ASSERT_TRUE(embedded_test_server()->Start());
