diff --git a/chrome/browser/ui/views/frame/vertical_tab_strip_region_view.h b/chrome/browser/ui/views/frame/vertical_tab_strip_region_view.h
index 76f8e997d61b2d606024eb72e6bcaf538265d290..36d24f40bdc68f2ce3cc2b0299ed72d597e5fbaa 100644
--- a/chrome/browser/ui/views/frame/vertical_tab_strip_region_view.h
+++ b/chrome/browser/ui/views/frame/vertical_tab_strip_region_view.h
@@ -8,6 +8,7 @@
 #include <optional>

 #include "base/callback_list.h"
+#include "components/prefs/pref_change_registrar.h"
 #include "base/containers/flat_set.h"
 #include "base/memory/raw_ptr.h"
 #include "base/time/time.h"
@@ -96,6 +97,8 @@ class VerticalTabStripRegionView final
   // rectangle defined by `(caption_button_width, toolbar_height)` that is
   // aligned to the leading, top corner.
   void SetToolbarHeightForLayout(int toolbar_height);
+  DECLARE_CLASS_ELEMENT_IDENTIFIER_VALUE(kRooProfileMenuAnchor);
+
   void SetCaptionButtonWidthForLayout(int caption_button_width);
   void SetIsExitingExpandOnHoverForLayout(bool is_exiting_expand_on_hover);
   void SetTransitionButtonOpacity(float opacity);
@@ -140,6 +143,7 @@ class VerticalTabStripRegionView final

   bool is_expanded_on_hover() const { return is_expanded_on_hover_; }
   ShadowFrameView* shadow_frame() { return shadow_frame_; }
+  int GetDefaultUncollapsedWidth() const;
   int uncollapsed_width() const {
     return target_collapse_state_.uncollapsed_width;
   }
@@ -204,6 +208,7 @@ class VerticalTabStripRegionView final
       tabs::VerticalTabStripCollapseState collapse_state);

   void UpdateColors();
+  void UpdateRooRail();

   void OnAnimationProgressed(const BrowserAnimationController* controller,
                              BrowserAnimationUpdate status);
@@ -240,6 +245,9 @@ class VerticalTabStripRegionView final

   raw_ptr<VerticalTabStripTopContainer> top_button_container_ = nullptr;
   raw_ptr<views::Separator> top_button_separator_ = nullptr;
+  PrefChangeRegistrar roo_rail_prefs_;
+  raw_ptr<views::View> roo_profile_row_ = nullptr;
+  int roo_caption_width_ = 0;
   raw_ptr<VerticalTabStripBottomContainer> bottom_button_container_ = nullptr;
   raw_ptr<views::View> gemini_button_ = nullptr;
   raw_ptr<views::ResizeArea> resize_area_ = nullptr;
@@ -268,6 +276,8 @@ class VerticalTabStripRegionView final
   // when the animation ends.
   tabs::VerticalTabStripState target_collapse_state_;

+  base::CallbackListSubscription new_tab_row_pressed_subscription_;
+  base::CallbackListSubscription profile_collapse_subscription_;
   base::CallbackListSubscription collapsed_state_changed_subscription_;
   base::RepeatingCallback<void(bool)>
       update_state_controller_collapsed_callback_;
