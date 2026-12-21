diff --git a/chrome/browser/ui/views/toolbar/toolbar_view.h b/chrome/browser/ui/views/toolbar/toolbar_view.h
index 0520c2901223d569f0266421d2e6c6f7dbaff718..19aac427edd4929a01cc68483fda1eff27575992 100644
--- a/chrome/browser/ui/views/toolbar/toolbar_view.h
+++ b/chrome/browser/ui/views/toolbar/toolbar_view.h
@@ -469,6 +469,8 @@ class ToolbarView : public views::AccessiblePaneView,

   std::unique_ptr<ExtensionsToolbarCoordinator> extensions_toolbar_coordinator_;

+  StringPrefMember roo_browser_look_;
+  BooleanPrefMember show_roo_profile_grip_;
   BooleanPrefMember show_forward_button_;

   // Controls whether or not a home button should be shown on the toolbar.
