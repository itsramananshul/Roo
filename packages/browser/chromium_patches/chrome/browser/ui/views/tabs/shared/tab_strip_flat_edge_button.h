diff --git a/chrome/browser/ui/views/tabs/shared/tab_strip_flat_edge_button.h b/chrome/browser/ui/views/tabs/shared/tab_strip_flat_edge_button.h
index 125f2eed7c3a2b37931dccc79aba243f093580b9..d738bdcb627c0f874df875be962c321bbbd9f8db 100644
--- a/chrome/browser/ui/views/tabs/shared/tab_strip_flat_edge_button.h
+++ b/chrome/browser/ui/views/tabs/shared/tab_strip_flat_edge_button.h
@@ -45,2 +45,3 @@ class TabStripFlatEdgeButton : public views::LabelButton,
   void SetPaintTransparentForGlass(bool paint_transparent);
+  void SetUsePlainRowStyle();

@@ -99,2 +100,3 @@ class TabStripFlatEdgeButton : public views::LabelButton,
   bool paint_transparent_for_glass_ = false;
+  bool use_plain_row_style_ = false;
   base::CallbackListSubscription paint_as_active_subscription_;
