diff --git a/chrome/browser/ui/views/tabs/common/vertical_tab_style_views.cc b/chrome/browser/ui/views/tabs/common/vertical_tab_style_views.cc
index dd7a0a899fae671287402c2672ffd7931b773636..4004a7b17c45e1345693f3f50cb6ce98cc50f16e 100644
--- a/chrome/browser/ui/views/tabs/common/vertical_tab_style_views.cc
+++ b/chrome/browser/ui/views/tabs/common/vertical_tab_style_views.cc
@@ -7,7 +7,13 @@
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
@@ -20,6 +26,7 @@
 #include "third_party/skia/include/core/SkRRect.h"
 #include "ui/base/theme_provider.h"
 #include "ui/gfx/canvas.h"
+#include "ui/gfx/color_utils.h"
 #include "ui/gfx/geometry/skia_conversions.h"
 #include "ui/gfx/scoped_canvas.h"
 #include "ui/views/view_utils.h"
@@ -76,6 +83,36 @@ std::optional<SkPath> VerticalTabStyleViews::GetChildClipPath(
 }

 void VerticalTabStyleViews::PaintTab(gfx::Canvas* canvas) const {
+  // Keep theme images and the standard hover affordance. Only an idle
+  // pinned tab in the New rail needs a visible neutral tile at rest.
+  const auto* browser = delegate_->GetBrowserWindowInterface();
+  const auto* prefs = browser ? browser->GetProfile()->GetPrefs() : nullptr;
+  if (!delegate_->IsSplit() && browseros::UsesNewLook(prefs) &&
+      GetSelectionState() == TabStyle::TabSelectionState::kActive &&
+      delegate_->GetView()->GetColorProvider() &&
+      (!delegate_->GetView()->GetThemeProvider() ||
+       !delegate_->GetView()->GetThemeProvider()->HasCustomImage(IDR_THEME_TOOLBAR))) {
+    const auto group_color = delegate_->GetView()->GetColorProvider()->GetColor(kColorRooGroupCard);
+    const bool dark = color_utils::IsDark(group_color);
+    cc::PaintFlags flags;
+    flags.setAntiAlias(true);
+    flags.setColor(dark ? SkColorSetRGB(0x36, 0x37, 0x3B)
+                        : SkColorSetRGB(0xE1, 0xE3, 0xEC));
+    canvas->DrawPath(GetPath(TabStyle::PathType::kHighlight, 1.0f, {}), flags);
+    return;
+  }
+  if (delegate_->IsPinned() && !delegate_->IsSplit() &&
+      GetSelectionState() == TabStyle::TabSelectionState::kInactive &&
+      !delegate_->IsHoverAnimationActive() && browseros::UsesNewLook(prefs) &&
+      prefs->GetBoolean(browseros::prefs::kAppearancePinnedTiles) &&
+      delegate_->GetView()->GetColorProvider()) {
+    cc::PaintFlags flags;
+    flags.setAntiAlias(true);
+    flags.setColor(delegate_->GetView()->GetColorProvider()->GetColor(
+        kColorRooPinnedTile));
+    canvas->DrawPath(GetPath(TabStyle::PathType::kHighlight, 1.0f, {}), flags);
+    return;
+  }
   std::optional<int> active_tab_fill_id;
   const ui::ThemeProvider* const theme_provider =
       delegate_->GetView()->GetThemeProvider();
@@ -219,6 +256,14 @@ TabStyle::TabSelectionState VerticalTabStyleViews::GetSelectionState() const {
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
