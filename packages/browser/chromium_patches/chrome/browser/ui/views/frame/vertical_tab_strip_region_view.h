diff --git a/chrome/browser/ui/views/frame/vertical_tab_strip_region_view.h b/chrome/browser/ui/views/frame/vertical_tab_strip_region_view.h
index 76f8e997d61b2d606024eb72e6bcaf538265d290..f68899b16c1af1e0490ae0da518b61939dfe8f12 100644
--- a/chrome/browser/ui/views/frame/vertical_tab_strip_region_view.h
+++ b/chrome/browser/ui/views/frame/vertical_tab_strip_region_view.h
@@ -9,4 +9,5 @@
 
 #include "base/callback_list.h"
+#include "components/prefs/pref_change_registrar.h"
 #include "base/containers/flat_set.h"
 #include "base/memory/raw_ptr.h"
@@ -97,4 +98,6 @@ class VerticalTabStripRegionView final
   // aligned to the leading, top corner.
   void SetToolbarHeightForLayout(int toolbar_height);
+  DECLARE_CLASS_ELEMENT_IDENTIFIER_VALUE(kRooProfileMenuAnchor);
+
   void SetCaptionButtonWidthForLayout(int caption_button_width);
   void SetIsExitingExpandOnHoverForLayout(bool is_exiting_expand_on_hover);
@@ -141,4 +144,5 @@ class VerticalTabStripRegionView final
   bool is_expanded_on_hover() const { return is_expanded_on_hover_; }
   ShadowFrameView* shadow_frame() { return shadow_frame_; }
+  int GetDefaultUncollapsedWidth() const;
   int uncollapsed_width() const {
     return target_collapse_state_.uncollapsed_width;
@@ -205,4 +209,5 @@ class VerticalTabStripRegionView final
 
   void UpdateColors();
+  void UpdateRooRail();
 
   void OnAnimationProgressed(const BrowserAnimationController* controller,
@@ -241,4 +246,6 @@ class VerticalTabStripRegionView final
   raw_ptr<VerticalTabStripTopContainer> top_button_container_ = nullptr;
   raw_ptr<views::Separator> top_button_separator_ = nullptr;
+  PrefChangeRegistrar roo_rail_prefs_;
+  raw_ptr<views::View> roo_profile_row_ = nullptr;
   raw_ptr<VerticalTabStripBottomContainer> bottom_button_container_ = nullptr;
   raw_ptr<views::View> gemini_button_ = nullptr;
@@ -269,4 +276,6 @@ class VerticalTabStripRegionView final
   tabs::VerticalTabStripState target_collapse_state_;
 
+  base::CallbackListSubscription new_tab_row_pressed_subscription_;
+  base::CallbackListSubscription profile_collapse_subscription_;
   base::CallbackListSubscription collapsed_state_changed_subscription_;
   base::RepeatingCallback<void(bool)>
