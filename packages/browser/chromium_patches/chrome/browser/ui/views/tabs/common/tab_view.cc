diff --git a/chrome/browser/ui/views/tabs/common/tab_view.cc b/chrome/browser/ui/views/tabs/common/tab_view.cc
index cc16ff231e9376213c81a219a2e9e790b8c26f23..7cdc4a74c77eaaec8b397e6a55c9f2315c1db4f8 100644
--- a/chrome/browser/ui/views/tabs/common/tab_view.cc
+++ b/chrome/browser/ui/views/tabs/common/tab_view.cc
@@ -16,6 +16,8 @@
 #include "chrome/browser/glic/browser_ui/tab_underline_controller.h"
 #include "chrome/browser/glic/browser_ui/tab_underline_view.h"
 #include "chrome/browser/glic/public/glic_enabling.h"
+#include "chrome/browser/profiles/profile.h"
+#include "chrome/browser/roo/core/roo_prefs.h"
 #include "chrome/browser/themes/theme_properties.h"
 #include "chrome/browser/ui/browser_element_identifiers.h"
 #include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
@@ -62,6 +64,7 @@
 #include "components/tab_groups/tab_group_id.h"
 #include "components/tabs/public/tab_alert.h"
 #include "components/tabs/public/tab_collection_types.h"
+#include "components/prefs/pref_service.h"
 #include "components/tabs/public/tab_interface.h"
 #include "content/public/browser/navigation_controller.h"
 #include "third_party/skia/include/core/SkPath.h"
@@ -77,6 +80,7 @@
 #include "ui/compositor/layer.h"
 #include "ui/events/keycodes/keyboard_codes.h"
 #include "ui/events/types/event_type.h"
+#include "ui/gfx/color_utils.h"
 #include "ui/gfx/geometry/insets.h"
 #include "ui/gfx/geometry/rect.h"
 #include "ui/gfx/geometry/rounded_corners_f.h"
@@ -1043,6 +1047,7 @@ void TabView::OnAXNameChanged(ax::mojom::StringAttribute attribute,
 void TabView::OnCollapseStateChanged(
     tabs::VerticalTabStripCollapseState state) {
   collapsed_ = state == tabs::VerticalTabStripCollapseState::kCollapsed;
+  UpdatePinnedTileIcon();
 }
 
 void TabView::OnTabStateChanged() {
@@ -1131,6 +1136,7 @@ void TabView::UpdateTabData(const tabs::TabData& data) {
   }
 
   icon_->SetData(tab_data_);
+  UpdatePinnedTileIcon();
   icon_->SetActiveState(tab->IsActivated());
   icon_->SetAttention(TabIcon::AttentionType::kBlockedWebContents,
                       !tab->IsActivated() && tab->IsBlocked());
@@ -1164,23 +1170,26 @@ void TabView::UpdateBorder() {
   }
 
   if (pinned_) {
-    if (split_) {
-      // Insets for border handled by the `SplitTabView`.
-      SetBorder(views::CreateEmptyBorder(gfx::Insets(GetLayoutConstant(
-          LayoutConstant::kVerticalTabPinnedBorderThickness))));
-    } else {
-      SetBorder(views::CreateRoundedRectBorder(
-          GetLayoutConstant(LayoutConstant::kVerticalTabPinnedBorderThickness),
-          GetLayoutConstant(LayoutConstant::kVerticalTabCornerRadius),
-          IsFrameActive() ? kColorVerticalTabPinnedOutline
-                          : kColorTabDividerFrameInactive));
-    }
+    // Preserve the icon's inset and the split container's geometry.
+    SetBorder(views::CreateEmptyBorder(gfx::Insets(GetLayoutConstant(
+        LayoutConstant::kVerticalTabPinnedBorderThickness))));
   } else if (GetBorder()) {
     SetBorder(nullptr);
   }
 }
 
+void TabView::UpdatePinnedTileIcon() {
+  const auto* tab = GetTabInterface();
+  const auto* browser = tab ? tab->GetBrowserWindowInterface() : nullptr;
+  const auto* prefs = browser ? browser->GetProfile()->GetPrefs() : nullptr;
+  const bool use_tile = orientation_ == TabStripOrientation::kVertical &&
+                        pinned_ && !collapsed_ && !split_ && prefs &&
+                        prefs->GetBoolean(browseros::prefs::kAppearancePinnedTiles);
+  icon_->SetPinnedTileContents(use_tile ? tab->GetContents() : nullptr);
+}
+
 void TabView::UpdateColors() {
+  UpdatePinnedTileIcon();
   UpdateContrastRatioValues();
   if (auto* theme_provider = GetThemeProvider()) {
     should_fill_background_tab_color_ = theme_provider->GetDisplayProperty(
@@ -1188,6 +1197,15 @@ void TabView::UpdateColors() {
   }
   TabStyle::TabColors colors = tab_styling()->CalculateTargetColors();
   title_->SetEnabledColor(colors.foreground_color);
+  if (const auto* provider = GetColorProvider()) {
+    const auto frame = provider->GetColor(IsFrameActive()
+                                              ? ui::kColorFrameActive
+                                              : ui::kColorFrameInactive);
+    const auto fill = GetBackgroundColor();
+    const auto surface =
+        fill ? color_utils::GetResultingPaintColor(*fill, frame) : frame;
+    icon_->SetFaviconColors(colors.foreground_color, surface);
+  }
   close_button_->SetColors(colors);
   alert_indicator_->OnParentTabButtonColorChanged();
 
