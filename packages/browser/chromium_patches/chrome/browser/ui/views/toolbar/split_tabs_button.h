diff --git a/chrome/browser/ui/views/toolbar/split_tabs_button.h b/chrome/browser/ui/views/toolbar/split_tabs_button.h
index 18fa2791493f4eb35f5aa07faea108227b58762f..6dbd7d67a73fbcfefa1f29f210f4ce745ec32001 100644
--- a/chrome/browser/ui/views/toolbar/split_tabs_button.h
+++ b/chrome/browser/ui/views/toolbar/split_tabs_button.h
@@ -50,10 +50,11 @@ class SplitTabsToolbarButton : public ToolbarButton,

   const std::optional<ToolbarButton::VectorIcons>& GetIconsForTesting();

+  void UpdateButtonVisibility();
+
  private:
   bool IsActiveTabInSplit();
   void ButtonPressed(const ui::Event& event);
-  void UpdateButtonVisibility();
   void UpdateButtonIcon();
   void UpdateStatusIndicator(bool show_status_indicator);
   void UpdateAccessibilityRole(bool has_menu);
