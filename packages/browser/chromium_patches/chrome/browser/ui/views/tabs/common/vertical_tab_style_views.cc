diff --git a/chrome/browser/ui/views/tabs/common/vertical_tab_style_views.cc b/chrome/browser/ui/views/tabs/common/vertical_tab_style_views.cc
index dd7a0a899fae671287402c2672ffd7931b773636..2f80ad797b7e746049d44492ecd8fa988245e52d 100644
--- a/chrome/browser/ui/views/tabs/common/vertical_tab_style_views.cc
+++ b/chrome/browser/ui/views/tabs/common/vertical_tab_style_views.cc
@@ -4,6 +4,8 @@
 
 #include "chrome/browser/ui/views/tabs/common/vertical_tab_style_views.h"
 
+#include <algorithm>
+#include <cstdint>
 #include <optional>
 #include <string>
 
@@ -76,6 +78,25 @@ std::optional<SkPath> VerticalTabStyleViews::GetChildClipPath(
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
   std::optional<int> active_tab_fill_id;
   const ui::ThemeProvider* const theme_provider =
       delegate_->GetView()->GetThemeProvider();
