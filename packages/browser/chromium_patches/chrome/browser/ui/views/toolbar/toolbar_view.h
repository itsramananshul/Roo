diff --git a/chrome/browser/ui/views/toolbar/toolbar_view.h b/chrome/browser/ui/views/toolbar/toolbar_view.h
index 0520c2901223d569f0266421d2e6c6f7dbaff718..a75d221f4cf9d0c6847837da66b609922422c2f5 100644
--- a/chrome/browser/ui/views/toolbar/toolbar_view.h
+++ b/chrome/browser/ui/views/toolbar/toolbar_view.h
@@ -301,6 +301,8 @@ class ToolbarView : public views::AccessiblePaneView,

   // Logic that must be done on initialization and then on layout.
   void LayoutCommon();
+  bool UsesRooDesktopToolbarMetrics() const;
+  void UpdateRooToolbarMetrics();

   // Returns whether the app menu control should apply Fitts' law edge padding
   // to extend to the window border when maximized or fullscreen.
@@ -469,6 +471,9 @@ class ToolbarView : public views::AccessiblePaneView,

   std::unique_ptr<ExtensionsToolbarCoordinator> extensions_toolbar_coordinator_;

+  bool roo_toolbar_metrics_applied_ = false;
+  StringPrefMember roo_browser_look_;
+  BooleanPrefMember show_roo_profile_grip_;
   BooleanPrefMember show_forward_button_;

   // Controls whether or not a home button should be shown on the toolbar.
