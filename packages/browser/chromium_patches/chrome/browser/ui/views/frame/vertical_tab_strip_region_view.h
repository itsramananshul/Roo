diff --git a/chrome/browser/ui/views/frame/vertical_tab_strip_region_view.h b/chrome/browser/ui/views/frame/vertical_tab_strip_region_view.h
index 76f8e997d61b2d606024eb72e6bcaf538265d290..b604fdb769fdf01e55b5756458d378b12e4aaae0 100644
--- a/chrome/browser/ui/views/frame/vertical_tab_strip_region_view.h
+++ b/chrome/browser/ui/views/frame/vertical_tab_strip_region_view.h
@@ -96,6 +96,8 @@ class VerticalTabStripRegionView final
   // rectangle defined by `(caption_button_width, toolbar_height)` that is
   // aligned to the leading, top corner.
   void SetToolbarHeightForLayout(int toolbar_height);
+  DECLARE_CLASS_ELEMENT_IDENTIFIER_VALUE(kRooProfileMenuAnchor);
+
   void SetCaptionButtonWidthForLayout(int caption_button_width);
   void SetIsExitingExpandOnHoverForLayout(bool is_exiting_expand_on_hover);
   void SetTransitionButtonOpacity(float opacity);
@@ -204,6 +206,7 @@ class VerticalTabStripRegionView final
       tabs::VerticalTabStripCollapseState collapse_state);
 
   void UpdateColors();
+  void UpdateRooRail();
 
   void OnAnimationProgressed(const BrowserAnimationController* controller,
                              BrowserAnimationUpdate status);
@@ -240,6 +243,7 @@ class VerticalTabStripRegionView final
 
   raw_ptr<VerticalTabStripTopContainer> top_button_container_ = nullptr;
   raw_ptr<views::Separator> top_button_separator_ = nullptr;
+  raw_ptr<views::View> roo_profile_row_ = nullptr;
   raw_ptr<VerticalTabStripBottomContainer> bottom_button_container_ = nullptr;
   raw_ptr<views::View> gemini_button_ = nullptr;
   raw_ptr<views::ResizeArea> resize_area_ = nullptr;
@@ -268,6 +272,7 @@ class VerticalTabStripRegionView final
   // when the animation ends.
   tabs::VerticalTabStripState target_collapse_state_;
 
+  base::CallbackListSubscription profile_collapse_subscription_;
   base::CallbackListSubscription collapsed_state_changed_subscription_;
   base::RepeatingCallback<void(bool)>
       update_state_controller_collapsed_callback_;
