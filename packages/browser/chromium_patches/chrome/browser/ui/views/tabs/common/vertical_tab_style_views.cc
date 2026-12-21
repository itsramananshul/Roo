diff --git a/chrome/browser/ui/views/tabs/common/vertical_tab_style_views.cc b/chrome/browser/ui/views/tabs/common/vertical_tab_style_views.cc
index dd7a0a899fae671287402c2672ffd7931b773636..3604850bf99a41073b8c5306ea25d8c054b987ee 100644
--- a/chrome/browser/ui/views/tabs/common/vertical_tab_style_views.cc
+++ b/chrome/browser/ui/views/tabs/common/vertical_tab_style_views.cc
@@ -5,8 +5,15 @@
 #include "chrome/browser/ui/views/tabs/common/vertical_tab_style_views.h"

+#include <algorithm>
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
@@ -21,4 +28,5 @@
 #include "ui/base/theme_provider.h"
 #include "ui/gfx/canvas.h"
+#include "ui/gfx/color_utils.h"
 #include "ui/gfx/geometry/skia_conversions.h"
 #include "ui/gfx/scoped_canvas.h"
@@ -77,4 +85,6 @@ std::optional<SkPath> VerticalTabStyleViews::GetChildClipPath(

 void VerticalTabStyleViews::PaintTab(gfx::Canvas* canvas) const {
+  const auto* browser = delegate_->GetBrowserWindowInterface();
+  const auto* prefs = browser ? browser->GetProfile()->GetPrefs() : nullptr;
   std::optional<int> active_tab_fill_id;
   const ui::ThemeProvider* const theme_provider =
@@ -89,4 +99,37 @@ void VerticalTabStyleViews::PaintTab(gfx::Canvas* canvas) const {
                          : std::nullopt;

+  const auto* colors = delegate_->GetView()->GetColorProvider();
+  const auto selection = GetSelectionState();
+  const bool pinned_tile =
+      delegate_->IsPinned() && browseros::UsesNewLook(prefs) &&
+      prefs->GetBoolean(browseros::prefs::kAppearancePinnedTiles);
+  if (!active_tab_fill_id && !inactive_tab_fill_id && colors &&
+      browseros::UsesNewLook(prefs) && !delegate_->IsSplit() &&
+      (!delegate_->IsPinned() || pinned_tile)) {
+    const bool dark = color_utils::IsDark(colors->GetColor(kColorRooGroupCard));
+    const SkColor selected = dark ? SkColorSetRGB(0x36, 0x37, 0x3B)
+                                  : SkColorSetRGB(0xE1, 0xE3, 0xEC);
+    const SkColor hover = dark ? SkColorSetRGB(0x2D, 0x2E, 0x32)
+                               : SkColorSetRGB(0xE9, 0xE9, 0xEE);
+    SkColor fill = pinned_tile ? colors->GetColor(kColorRooPinnedTile)
+                              : SK_ColorTRANSPARENT;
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
@@ -220,4 +263,12 @@ TabStyle::TabSelectionState VerticalTabStyleViews::GetSelectionState() const {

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
@@ -226,4 +277,10 @@ SkScalar VerticalTabStyleViews::GetCornerRadius() const {

 gfx::Insets VerticalTabStyleViews::GetContentsInsets() const {
+  const auto* browser = delegate_->GetBrowserWindowInterface();
+  if (!delegate_->IsPinned() && !delegate_->IsSplit() && browser &&
+      browseros::UsesNewLook(browser->GetProfile()->GetPrefs())) {
+    return gfx::Insets::VH(
+        GetLayoutConstant(LayoutConstant::kTabVerticalPadding), 7);
+  }
   return gfx::Insets::VH(
       GetLayoutConstant(LayoutConstant::kTabVerticalPadding),
