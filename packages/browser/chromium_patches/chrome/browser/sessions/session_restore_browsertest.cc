diff --git a/chrome/browser/sessions/session_restore_browsertest.cc b/chrome/browser/sessions/session_restore_browsertest.cc
index fbfa850c9de7bca23764dca6f5445fdbac59cad7..ba38f86cca1a753f5d30a1ad5c5005b3f91cdd2d 100644
--- a/chrome/browser/sessions/session_restore_browsertest.cc
+++ b/chrome/browser/sessions/session_restore_browsertest.cc
@@ -3503,14 +3503,8 @@ IN_PROC_BROWSER_TEST_F(SessionRestoreTest,
 // not have the right amount of data in it. This should still result in a
 // restore.
 //
-// The test is split in to two parts. An empty one whose sole purpose is to
-// ensure on the second run the profile is not marked as new. This is necessary
-// as the startup flow won't honor kRestoreLastSession for a new profile.
-// The real test copies the file and verifies restore.
+// The PRE_ test enables session restore before the test that verifies the file.
 class SessionRestoreWithIncompleteFileTest : public InProcessBrowserTest {
-  void SetUpCommandLine(base::CommandLine* command_line) override {
-    command_line->AppendSwitch(switches::kRestoreLastSession);
-  }
   bool SetUpUserDataDirectory() override {
     const bool result = InProcessBrowserTest::SetUpUserDataDirectory();
     if (!result) {
@@ -3551,9 +3545,10 @@ class SessionRestoreWithIncompleteFileTest : public InProcessBrowserTest {
 
 IN_PROC_BROWSER_TEST_F(SessionRestoreWithIncompleteFileTest,
                        PRE_LogsReadError) {
-  // Does nothing as kRestoreLastSession is only used if the profile is not a
-  // new (just created) profile. At this point the profile is new, but after the
-  // restart and LogsReadError() runs it will no longer be new.
+  Profile* profile = browser()->GetProfile();
+  SessionStartupPref::SetStartupPref(
+      profile, SessionStartupPref(SessionStartupPref::LAST));
+  profile->GetPrefs()->CommitPendingWrite();
 }
 
 IN_PROC_BROWSER_TEST_F(SessionRestoreWithIncompleteFileTest, LogsReadError) {
