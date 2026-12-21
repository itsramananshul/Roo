diff --git a/chrome/browser/ui/views/tabs/common/tab_view.cc b/chrome/browser/ui/views/tabs/common/tab_view.cc
index cc16ff231e9376213c81a219a2e9e790b8c26f23..1af06475e77f721e7aaed645600faa3f4684cf3f 100644
--- a/chrome/browser/ui/views/tabs/common/tab_view.cc
+++ b/chrome/browser/ui/views/tabs/common/tab_view.cc
@@ -15,8 +15,10 @@
 #include "chrome/browser/dictation/dictation_keyed_service.h"
 #include "chrome/browser/glic/browser_ui/tab_underline_controller.h"
 #include "chrome/browser/glic/browser_ui/tab_underline_view.h"
 #include "chrome/browser/glic/public/glic_enabling.h"
+#include "chrome/browser/profiles/profile.h"
+#include "chrome/browser/roo/core/roo_prefs.h"
 #include "chrome/browser/themes/theme_properties.h"
 #include "chrome/browser/ui/browser_element_identifiers.h"
 #include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
 #include "chrome/browser/ui/layout_constants.h"
@@ -61,8 +63,9 @@
 #include "components/contextual_tasks/public/features.h"
 #include "components/tab_groups/tab_group_id.h"
 #include "components/tabs/public/tab_alert.h"
 #include "components/tabs/public/tab_collection_types.h"
+#include "components/prefs/pref_service.h"
 #include "components/tabs/public/tab_interface.h"
 #include "content/public/browser/navigation_controller.h"
 #include "third_party/skia/include/core/SkPath.h"
 #include "third_party/skia/include/core/SkPathBuilder.h"
@@ -76,8 +79,9 @@
 #include "ui/compositor/clip_recorder.h"
 #include "ui/compositor/layer.h"
 #include "ui/events/keycodes/keyboard_codes.h"
 #include "ui/events/types/event_type.h"
+#include "ui/gfx/color_utils.h"
 #include "ui/gfx/geometry/insets.h"
 #include "ui/gfx/geometry/rect.h"
 #include "ui/gfx/geometry/rounded_corners_f.h"
 #include "ui/gfx/geometry/size.h"
@@ -91,8 +95,9 @@
 #include "ui/views/controls/label.h"
 #include "ui/views/layout/delegating_layout_manager.h"
 #include "ui/views/layout/layout_types.h"
 #include "ui/views/layout/proposed_layout.h"
+#include "ui/views/style/typography_provider.h"
 #include "ui/views/view.h"
 #include "ui/views/view_class_properties.h"
 #include "ui/views/view_utils.h"

@@ -1042,8 +1047,9 @@ void TabView::OnAXNameChanged(ax::mojom::StringAttribute attribute,

 void TabView::OnCollapseStateChanged(
     tabs::VerticalTabStripCollapseState state) {
   collapsed_ = state == tabs::VerticalTabStripCollapseState::kCollapsed;
+  UpdatePinnedTileIcon();
 }

 void TabView::OnTabStateChanged() {
   CHECK(collection_node_);
@@ -1130,8 +1136,9 @@ void TabView::UpdateTabData(const tabs::TabData& data) {
     UpdateAccessibleName();
   }

   icon_->SetData(tab_data_);
+  UpdatePinnedTileIcon();
   icon_->SetActiveState(tab->IsActivated());
   icon_->SetAttention(TabIcon::AttentionType::kBlockedWebContents,
                       !tab->IsActivated() && tab->IsBlocked());
   icon_->SetAttention(TabIcon::AttentionType::kTabWantsAttentionStatus,
@@ -1163,32 +1170,59 @@ void TabView::UpdateBorder() {
     return;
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
         ThemeProperties::SHOULD_FILL_BACKGROUND_TAB_COLOR);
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
+  const auto* tab = GetTabInterface();
+  const auto* browser = tab ? tab->GetBrowserWindowInterface() : nullptr;
+  const bool roo_row = orientation_ == TabStripOrientation::kVertical &&
+                       browser && browseros::UsesNewLook(browser->GetProfile()->GetPrefs());
+  const auto& base_font = views::TypographyProvider::Get().GetFont(
+      title_->GetTextContext(), title_->GetTextStyle());
+  const gfx::FontList font =
+      roo_row ? base_font.Derive(14 - base_font.GetFontSize(), gfx::Font::NORMAL,
+                                 active_ ? gfx::Font::Weight::SEMIBOLD
+                                         : gfx::Font::Weight::NORMAL)
+              : base_font;
+  if (title_->font_list().GetFontSize() != font.GetFontSize() ||
+      title_->font_list().GetFontWeight() != font.GetFontWeight()) {
+    title_->SetFontList(font);
+  }
   close_button_->SetColors(colors);
   alert_indicator_->OnParentTabButtonColorChanged();

   UpdateBorder();
