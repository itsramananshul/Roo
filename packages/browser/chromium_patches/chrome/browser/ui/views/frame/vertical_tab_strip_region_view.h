diff --git a/chrome/browser/ui/views/frame/vertical_tab_strip_region_view.h b/chrome/browser/ui/views/frame/vertical_tab_strip_region_view.h
index 76f8e997d61b2d606024eb72e6bcaf538265d290..07000452a4cec093ce2cb0431c4e4794f29eb77e 100644
--- a/chrome/browser/ui/views/frame/vertical_tab_strip_region_view.h
+++ b/chrome/browser/ui/views/frame/vertical_tab_strip_region_view.h
@@ -268,6 +268,7 @@ class VerticalTabStripRegionView final
   // when the animation ends.
   tabs::VerticalTabStripState target_collapse_state_;

+  base::CallbackListSubscription profile_collapse_subscription_;
   base::CallbackListSubscription collapsed_state_changed_subscription_;
   base::RepeatingCallback<void(bool)>
       update_state_controller_collapsed_callback_;
