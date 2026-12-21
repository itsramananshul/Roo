diff --git a/chrome/browser/ui/startup/startup_browser_creator_browsertest.cc b/chrome/browser/ui/startup/startup_browser_creator_browsertest.cc
index d1ae1302ec065cf59ce441e6661a06cf8bbef36c..c6cf364cff58e7f36ed6a7d245aad5fa1eb4060b 100644
--- a/chrome/browser/ui/startup/startup_browser_creator_browsertest.cc
+++ b/chrome/browser/ui/startup/startup_browser_creator_browsertest.cc
@@ -1577,7 +1577,13 @@ IN_PROC_BROWSER_TEST_F(StartupBrowserCreatorTest, PRE_UpdateWithTwoProfiles) {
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
@@ -1586,14 +1592,13 @@ IN_PROC_BROWSER_TEST_F(StartupBrowserCreatorTest, PRE_UpdateWithTwoProfiles) {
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
@@ -1614,23 +1619,24 @@ IN_PROC_BROWSER_TEST_F(StartupBrowserCreatorTest, UpdateWithTwoProfiles) {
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
@@ -1639,8 +1645,13 @@ IN_PROC_BROWSER_TEST_F(StartupBrowserCreatorTest, UpdateWithTwoProfiles) {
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
