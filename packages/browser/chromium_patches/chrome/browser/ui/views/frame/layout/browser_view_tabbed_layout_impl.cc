diff --git a/chrome/browser/ui/views/frame/layout/browser_view_tabbed_layout_impl.cc b/chrome/browser/ui/views/frame/layout/browser_view_tabbed_layout_impl.cc
index 29dfbde914c55ad1453a1c70998c9299b49c1132..a440625bf0cc914d74e8edf37e9023172c951fb1 100644
--- a/chrome/browser/ui/views/frame/layout/browser_view_tabbed_layout_impl.cc
+++ b/chrome/browser/ui/views/frame/layout/browser_view_tabbed_layout_impl.cc
@@ -15,6 +15,9 @@
 #include "base/trace_event/common/trace_event_common.h"
 #include "base/trace_event/trace_event.h"
 #include "build/build_config.h"
+#include "chrome/browser/profiles/profile.h"
+#include "chrome/browser/roo/core/roo_prefs.h"
+#include "chrome/browser/ui/views/frame/browser_view.h"
 #include "chrome/browser/ui/animation/browser_animation_controller.h"
 #include "chrome/browser/ui/animation/browser_animation_types.h"
 #include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
@@ -62,7 +65,7 @@
 namespace {

 // Minimum area next to caption buttons to use as a grab handle.
-constexpr int kVerticalTabsGrabHandleSize = 40;
+constexpr int kVerticalTabsGrabHandleSize = 5;

 // Maximum portion of the window a "size-restricted" contents-height side panel
 // can take up. This is not the only limit on side panel size.
@@ -1214,8 +1217,26 @@ BrowserViewTabbedLayoutImpl::CalculateProposedLayout(
     }
   }

-  // If the window goes out of glass mode, these changes won't hurt anything.
-  if (in_glass_mode()) {
+  // Use the shared content frame below the toolbar, including when the
+  // provider WebView is alongside the main contents.
+  const auto* browser_view = views::AsViewClass<BrowserView>(
+      views().browser_view.get());
+  const bool use_rounded_content = browser_view &&
+      browseros::UsesNewLook(browser_view->GetProfile()->GetPrefs()) &&
+      !is_fullscreen(layout_data_->window_state);
+  if (use_rounded_content) {
+    gfx::RoundedCornersF corners(9);
+    if (views().side_panel && views().side_panel->GetVisible()) {
+      if (views().side_panel->IsRightAligned()) {
+        corners.set_upper_right(0);
+        corners.set_lower_right(0);
+      } else {
+        corners.set_upper_left(0);
+        corners.set_lower_left(0);
+      }
+    }
+    views().multi_contents_view->SetBackgroundRadii(corners);
+  } else if (in_glass_mode()) {
     gfx::RoundedCornersF content_corners;
     if (layout_data_->tab_strip_type == TabStripType::kVertical &&
         !is_fullscreen(layout_data_->window_state)) {
@@ -1231,6 +1252,8 @@ BrowserViewTabbedLayoutImpl::CalculateProposedLayout(
       }
     }
     views().multi_contents_view->SetBackgroundRadii(content_corners);
+  } else {
+    views().multi_contents_view->SetBackgroundRadii(gfx::RoundedCornersF());
   }

   // Make final visual adjustments required for child views to paint.
