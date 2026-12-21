diff --git a/chrome/browser/ui/views/frame/layout/browser_view_tabbed_layout_impl.cc b/chrome/browser/ui/views/frame/layout/browser_view_tabbed_layout_impl.cc
index 29dfbde914c55ad1453a1c70998c9299b49c1132..90b1e9ebee3a421621764d2649a4125359f07caf 100644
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
@@ -324,16 +328,21 @@ int BrowserViewTabbedLayoutImpl::GetHorizontalTabStripLeadingMargin(
 }

 int BrowserViewTabbedLayoutImpl::GetVerticalTabStripContentOverlap() const {
-#if BUILDFLAG(IS_LINUX) || BUILDFLAG(IS_WIN)
-  // On fractional display scaling (e.g. 1.25x, 1.5x), overlap the content area
-  // by 1 DIP over the vertical tab strip border to prevent subpixel seams.
+#if !BUILDFLAG(IS_LINUX) && !BUILDFLAG(IS_WIN)
+  const auto* browser_view =
+      views::AsViewClass<BrowserView>(views().browser_view.get());
+  if (!browser_view ||
+      !browseros::UsesNewLook(browser_view->GetProfile()->GetPrefs())) {
+    return 0;
+  }
+#endif
+  // Use the same seam overlap in New at fractional scale on all desktops.
   if (auto* const widget = views().browser_view->GetWidget()) {
     if (const auto display = widget->GetNearestDisplay()) {
       const float scale = display->device_scale_factor();
       return scale != std::floor(scale) ? 1 : 0;
     }
   }
-#endif
   return 0;
 }

@@ -378,6 +387,10 @@ BrowserViewTabbedLayoutImpl::HorizontalLayout
 BrowserViewTabbedLayoutImpl::CalculateHorizontalLayout(
     BrowserLayoutParams& params) const {
   HorizontalLayout layout;
+  const auto* browser_view = views::AsViewClass<BrowserView>(
+      views().browser_view.get());
+  const bool new_frame = browser_view &&
+      browseros::UsesNewLook(browser_view->GetProfile()->GetPrefs());
   // Start with some preliminary values.
   layout.force_top_container_to_top =
       layout_data_->tab_strip_type != TabStripType::kHorizontal;
@@ -470,7 +483,8 @@ BrowserViewTabbedLayoutImpl::CalculateHorizontalLayout(

     // Add additional padding.
     layout.side_panel_padding =
-        GetLayoutConstant(LayoutConstant::kSidePanelInset);
+        new_frame ? browseros::appearance::kWorkspaceGutter
+                  : GetLayoutConstant(LayoutConstant::kSidePanelInset);

     // See if the toolbar-height side panel can fit next to the toolbar. If not,
     // it is forced into content height.
@@ -778,7 +792,8 @@ BrowserViewTabbedLayoutImpl::CalculateProposedLayout(
       }

       const int vertical_tab_strip_hover_width =
-          std::max(0, tabs::kVerticalTabStripDefaultUncollapsedWidth -
+          std::max(0, views().vertical_tab_strip_region_view
+                              ->GetDefaultUncollapsedWidth() -
                           horizontal_layout.vertical_tab_strip_width) *
           vertical_tab_strip_animation.expand_on_hover_width;

@@ -964,6 +979,24 @@ BrowserViewTabbedLayoutImpl::CalculateProposedLayout(
     }
   }

+  // In New the page and its side panel share the same outer gutter.
+  // Keep fullscreen and split view on Chromium's own viewport geometry.
+  const auto* browser_view = views::AsViewClass<BrowserView>(
+      views().browser_view.get());
+  const bool use_rounded_content = browser_view &&
+      browseros::UsesNewLook(browser_view->GetProfile()->GetPrefs()) &&
+      !is_fullscreen(layout_data_->window_state);
+  if (use_rounded_content && !horizontal_layout.is_split_view &&
+      params.visual_client_area.width() > 2 * browseros::appearance::kWorkspaceGutter &&
+      params.visual_client_area.height() > browseros::appearance::kWorkspaceGutter) {
+    const gfx::Insets gutter = gfx::Insets::TLBR(
+        0, browseros::appearance::kWorkspaceGutter,
+        browseros::appearance::kWorkspaceGutter,
+        browseros::appearance::kWorkspaceGutter);
+    params.Inset(gutter);
+    unclipped_contents_region.Inset(gutter);
+  }
+
   // Lay out the main area background.
   ProposedLayout* main_background_layout = nullptr;
   if (IsParentedTo(views().main_background_region, views().browser_view)) {
@@ -1214,8 +1247,21 @@ BrowserViewTabbedLayoutImpl::CalculateProposedLayout(
     }
   }

-  // If the window goes out of glass mode, these changes won't hurt anything.
-  if (in_glass_mode()) {
+  // Use the shared content frame below the toolbar, including when the
+  // provider WebView is alongside the main contents.
+  if (use_rounded_content) {
+    gfx::RoundedCornersF corners(browseros::appearance::kWorkspaceRadius);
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
@@ -1231,6 +1277,8 @@ BrowserViewTabbedLayoutImpl::CalculateProposedLayout(
       }
     }
     views().multi_contents_view->SetBackgroundRadii(content_corners);
+  } else {
+    views().multi_contents_view->SetBackgroundRadii(gfx::RoundedCornersF());
   }

   // Make final visual adjustments required for child views to paint.
