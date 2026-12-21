diff --git a/chrome/browser/ui/views/tabs/common/vertical_tab_style_views.cc b/chrome/browser/ui/views/tabs/common/vertical_tab_style_views.cc
index dd7a0a899fae671287402c2672ffd7931b773636..6ff948549f3282025fc4bd126a2aa07c3a512737 100644
--- a/chrome/browser/ui/views/tabs/common/vertical_tab_style_views.cc
+++ b/chrome/browser/ui/views/tabs/common/vertical_tab_style_views.cc
@@ -3,12 +3,20 @@
 // found in the LICENSE file.

 #include "chrome/browser/ui/views/tabs/common/vertical_tab_style_views.h"

+#include <algorithm>
+#include <cstdint>
 #include <optional>
 #include <string>

+#include "chrome/browser/profiles/profile.h"
+#include "chrome/browser/roo/core/roo_appearance_metrics.h"
+#include "chrome/browser/roo/core/roo_prefs.h"
 #include "chrome/browser/themes/theme_properties.h"
+#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
+#include "chrome/browser/ui/color/chrome_color_id.h"
+#include "components/prefs/pref_service.h"
 #include "chrome/browser/ui/layout_constants.h"
 #include "chrome/browser/ui/views/frame/browser_frame_view.h"
 #include "chrome/browser/ui/views/tabs/common/tab_collection_node.h"
 #include "chrome/browser/ui/views/tabs/common/tab_strip_collection_controller.h"
@@ -19,8 +27,9 @@
 #include "third_party/skia/include/core/SkPath.h"
 #include "third_party/skia/include/core/SkRRect.h"
 #include "ui/base/theme_provider.h"
 #include "ui/gfx/canvas.h"
+#include "ui/gfx/color_utils.h"
 #include "ui/gfx/geometry/skia_conversions.h"
 #include "ui/gfx/scoped_canvas.h"
 #include "ui/views/view_utils.h"
 #include "ui/views/widget/widget.h"
@@ -75,8 +84,29 @@ std::optional<SkPath> VerticalTabStyleViews::GetChildClipPath(
   return std::nullopt;
 }

 void VerticalTabStyleViews::PaintTab(gfx::Canvas* canvas) const {
+  const auto* colors = delegate_->GetView()->GetColorProvider();
+  const auto selection = GetSelectionState();
+  if (delegate_->IsPinned() && !delegate_->IsSplit() && colors) {
+    // The site logo sits on the rail in both Looks. Tint the tile only during
+    // selection or hover, using the theme's text color for contrast.
+    const auto alpha = selection != TabStyle::TabSelectionState::kInactive
+                           ? std::uint8_t{0x26}
+                           : base::ClampRound<std::uint8_t>(
+                                 0x18 * GetHoverAnimationValue());
+    if (alpha > 0) {
+      cc::PaintFlags flags;
+      flags.setAntiAlias(true);
+      flags.setColor(SkColorSetA(
+          colors->GetColor(kColorTabForegroundInactiveFrameActive), alpha));
+      canvas->DrawPath(GetPath(TabStyle::PathType::kHighlight, 1.0f, {}), flags);
+    }
+    return;
+  }
+
+  const auto* browser = delegate_->GetBrowserWindowInterface();
+  const auto* prefs = browser ? browser->GetProfile()->GetPrefs() : nullptr;
   std::optional<int> active_tab_fill_id;
   const ui::ThemeProvider* const theme_provider =
       delegate_->GetView()->GetThemeProvider();
   if (theme_provider && theme_provider->HasCustomImage(IDR_THEME_TOOLBAR)) {
@@ -87,8 +117,34 @@ void VerticalTabStyleViews::PaintTab(gfx::Canvas* canvas) const {
       browser_frame_view ? browser_frame_view->GetCustomBackgroundId(
                                BrowserFrameActiveState::kUseCurrent)
                          : std::nullopt;

+  if (!active_tab_fill_id && !inactive_tab_fill_id && colors &&
+      browseros::UsesNewLook(prefs) && !delegate_->IsSplit()) {
+    const bool dark = color_utils::IsDark(colors->GetColor(kColorRooGroupCard));
+    const SkColor selected = dark ? SkColorSetRGB(0x36, 0x37, 0x3B)
+                                  : SkColorSetRGB(0xE1, 0xE3, 0xEC);
+    const SkColor hover = dark ? SkColorSetRGB(0x2D, 0x2E, 0x32)
+                               : SkColorSetRGB(0xE9, 0xE9, 0xEE);
+    SkColor fill = SK_ColorTRANSPARENT;
+    if (selection != TabStyle::TabSelectionState::kInactive) {
+      fill = selected;
+    } else {
+      const double progress =
+          std::clamp(GetHoverAnimationValue(), 0.0, 1.0);
+      if (progress > 0) {
+        fill = color_utils::AlphaBlend(hover, fill, static_cast<float>(progress));
+      }
+    }
+    if (SkColorGetA(fill) > 0) {
+      cc::PaintFlags flags;
+      flags.setAntiAlias(true);
+      flags.setColor(fill);
+      canvas->DrawPath(GetPath(TabStyle::PathType::kHighlight, 1.0f, {}), flags);
+    }
+    return;
+  }
+
   if (active_tab_fill_id.has_value() || inactive_tab_fill_id.has_value()) {
     PaintTabBackgroundWithImages(canvas, active_tab_fill_id,
                                  inactive_tab_fill_id);
   } else {
@@ -218,14 +274,28 @@ TabStyle::TabSelectionState VerticalTabStyleViews::GetSelectionState() const {
   return TabStyle::TabSelectionState::kInactive;
 }

 SkScalar VerticalTabStyleViews::GetCornerRadius() const {
+  const auto* browser = delegate_->GetBrowserWindowInterface();
+  const auto* prefs = browser ? browser->GetProfile()->GetPrefs() : nullptr;
+  if (!delegate_->IsSplit() && browseros::UsesNewLook(prefs)) {
+    return delegate_->IsPinned() &&
+                   prefs->GetBoolean(browseros::prefs::kAppearancePinnedTiles)
+               ? browseros::appearance::kPinnedTileRadius
+               : browseros::appearance::kTabRadius;
+  }
   return SkIntToScalar(
       GetLayoutConstant(LayoutConstant::kVerticalTabCornerRadius) +
       (delegate_->IsSplit() ? delegate_->GetView()->GetInsets().height() : 0));
 }

 gfx::Insets VerticalTabStyleViews::GetContentsInsets() const {
+  const auto* browser = delegate_->GetBrowserWindowInterface();
+  if (!delegate_->IsPinned() && !delegate_->IsSplit() && browser &&
+      browseros::UsesNewLook(browser->GetProfile()->GetPrefs())) {
+    return gfx::Insets::VH(
+        GetLayoutConstant(LayoutConstant::kTabVerticalPadding), 7);
+  }
   return gfx::Insets::VH(
       GetLayoutConstant(LayoutConstant::kTabVerticalPadding),
       GetLayoutConstant(LayoutConstant::kTabHorizontalPadding));
 }
