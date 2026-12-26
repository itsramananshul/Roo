diff --git a/chrome/browser/chrome_browser_main_win_unittest.cc b/chrome/browser/chrome_browser_main_win_unittest.cc
index 2f11c9a1f40d3fda74bbe77d22fceb98402f405a..d262bc2deae13673208ca78a0494ecce482dc5fd 100644
--- a/chrome/browser/chrome_browser_main_win_unittest.cc
+++ b/chrome/browser/chrome_browser_main_win_unittest.cc
@@ -49,6 +49,13 @@ TEST(ChromeBrowserMainWinTest, GetRestartCommand) {
       retained_switch_command_line);
   EXPECT_EQ(restart_command_line.GetCommandLineString(), kRetainedSwitchResult);
 
+  // The switch that restores the tabs once after an update is not repeated.
+  base::CommandLine restore_once_command_line(chrome_path);
+  restore_once_command_line.AppendSwitch("roo-restore-tabs-once");
+  restart_command_line = ChromeBrowserMainPartsWin::GetRestartCommandLine(
+      restore_once_command_line);
+  EXPECT_EQ(restart_command_line.GetCommandLineString(), kNoArgsResult);
+
   // Command line with flag switches.
   base::CommandLine experiments_command_line(chrome_path);
   // Add an --enable-features flag outside the flag sentinels, as if the user or
