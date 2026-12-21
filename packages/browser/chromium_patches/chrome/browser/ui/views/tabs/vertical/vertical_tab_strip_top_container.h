diff --git a/chrome/browser/ui/views/tabs/vertical/vertical_tab_strip_top_container.h b/chrome/browser/ui/views/tabs/vertical/vertical_tab_strip_top_container.h
index 27763751c72b75beb4f71359e336ed68f8671828..a6100d54e3e996f6fc8569df205fb8f989747e6e 100644
--- a/chrome/browser/ui/views/tabs/vertical/vertical_tab_strip_top_container.h
+++ b/chrome/browser/ui/views/tabs/vertical/vertical_tab_strip_top_container.h
@@ -84,4 +84,6 @@ class VerticalTabStripTopContainer : public views::View,
   void SetCaptionButtonWidthForLayout(int caption_button_width);
   void SetIsExitingExpandOnHoverForLayout(bool is_exiting_expand_on_hover);
+  void SetRooProfileRow(std::unique_ptr<views::View> profile_row);
+  void SetRooNewLook(bool new_look);
   bool WillWrapDueToOverflow(int available_width) const;
 
@@ -97,4 +99,8 @@ class VerticalTabStripTopContainer : public views::View,
   int GetBaselineMinHeight() const;
 
+  // Width reserved by the profile button when it shares the leading strip with
+  // the platform caption controls.
+  int RooProfileLeadingWidth() const;
+
   raw_ptr<tabs::VerticalTabStripStateController> state_controller_ = nullptr;
   raw_ptr<actions::ActionItem> root_action_item_ = nullptr;
@@ -103,4 +109,5 @@ class VerticalTabStripTopContainer : public views::View,
   raw_ptr<views::LabelButton> collapse_button_ = nullptr;
   raw_ptr<views::LabelButton> unfocus_button_ = nullptr;
+  raw_ptr<views::View> roo_profile_row_ = nullptr;
 
   std::unique_ptr<views::ActionViewController> action_view_controller_;
@@ -122,4 +129,5 @@ class VerticalTabStripTopContainer : public views::View,
   // within the wrapped state bounds when leading caption buttons are present.
   bool is_exiting_expand_on_hover_ = false;
+  bool roo_new_look_ = false;
 
   // This is updated during layout calculation and then applied during layout.
