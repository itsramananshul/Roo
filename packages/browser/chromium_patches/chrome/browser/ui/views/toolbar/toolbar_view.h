diff --git a/chrome/browser/ui/views/toolbar/toolbar_view.h b/chrome/browser/ui/views/toolbar/toolbar_view.h
index 0520c2901223d569f0266421d2e6c6f7dbaff718..4ff6bd84db03cd2bb815f4f31343daffd21d73dc 100644
--- a/chrome/browser/ui/views/toolbar/toolbar_view.h
+++ b/chrome/browser/ui/views/toolbar/toolbar_view.h
@@ -469,6 +469,7 @@ class ToolbarView : public views::AccessiblePaneView,
 
   std::unique_ptr<ExtensionsToolbarCoordinator> extensions_toolbar_coordinator_;
 
+  BooleanPrefMember show_roo_profile_grip_;
   BooleanPrefMember show_forward_button_;
 
   // Controls whether or not a home button should be shown on the toolbar.
