diff --git a/chrome/browser/ui/views/frame/layout/browser_view_tabbed_layout_impl.cc b/chrome/browser/ui/views/frame/layout/browser_view_tabbed_layout_impl.cc
index 29dfbde914c55ad1453a1c70998c9299b49c1132..49a78a0a213e52054638314ec1b2ced9d28bb282 100644
--- a/chrome/browser/ui/views/frame/layout/browser_view_tabbed_layout_impl.cc
+++ b/chrome/browser/ui/views/frame/layout/browser_view_tabbed_layout_impl.cc
@@ -15,6 +15,10 @@
 #include "base/trace_event/common/trace_event_common.h"
 #include "base/trace_event/trace_event.h"
 #include "build/build_config.h"
+#include "chrome/browser/profiles/profile.h"
+#include "chrome/browser/roo/core/roo_appearance_metrics.h"
+#include "chrome/browser/roo/core/roo_prefs.h"
+#include "chrome/browser/ui/views/frame/browser_view.h"
 #include "chrome/browser/ui/animation/browser_animation_controller.h"
 #include "chrome/browser/ui/animation/browser_animation_types.h"
 #include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
@@ -62,7 +66,7 @@
 namespace {
 
 // Minimum area next to caption buttons to use as a grab handle.
-constexpr int kVerticalTabsGrabHandleSize = 40;
+constexpr int kVerticalTabsGrabHandleSize = 5;
 
 // Maximum portion of the window a "size-restricted" contents-height side panel
 // can take up. This is not the only limit on side panel size.
@@ -324,16 +328,13 @@ int BrowserViewTabbedLayoutImpl::GetHorizontalTabStripLeadingMargin(
 }
 
 int BrowserViewTabbedLayoutImpl::GetVerticalTabStripContentOverlap() const {
-#if BUILDFLAG(IS_LINUX) || BUILDFLAG(IS_WIN)
-  // On fractional display scaling (e.g. 1.25x, 1.5x), overlap the content area
-  // by 1 DIP over the vertical tab strip border to prevent subpixel seams.
+  // Use the same seam overlap at fractional scale on all desktops.
   if (auto* const widget = views().browser_view->GetWidget()) {
     if (const auto display = widget->GetNearestDisplay()) {
       const float scale = display->device_scale_factor();
       return scale != std::floor(scale) ? 1 : 0;
     }
   }
-#endif
   return 0;
 }
 
@@ -1214,7 +1215,6 @@ BrowserViewTabbedLayoutImpl::CalculateProposedLayout(
     }
   }
 
-  // If the window goes out of glass mode, these changes won't hurt anything.
   if (in_glass_mode()) {
     gfx::RoundedCornersF content_corners;
     if (layout_data_->tab_strip_type == TabStripType::kVertical &&
@@ -1231,6 +1231,8 @@ BrowserViewTabbedLayoutImpl::CalculateProposedLayout(
       }
     }
     views().multi_contents_view->SetBackgroundRadii(content_corners);
+  } else {
+    views().multi_contents_view->SetBackgroundRadii(gfx::RoundedCornersF());
   }
 
   // Make final visual adjustments required for child views to paint.
