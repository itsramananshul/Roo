diff --git a/chrome/browser/ui/views/tabs/common/tab_view.cc b/chrome/browser/ui/views/tabs/common/tab_view.cc
index cc16ff231e9376213c81a219a2e9e790b8c26f23..8c65a21bddb832e73c2ce6faa16becbddd9f7e28 100644
--- a/chrome/browser/ui/views/tabs/common/tab_view.cc
+++ b/chrome/browser/ui/views/tabs/common/tab_view.cc
@@ -17,4 +17,6 @@
 #include "chrome/browser/glic/browser_ui/tab_underline_view.h"
 #include "chrome/browser/glic/public/glic_enabling.h"
+#include "chrome/browser/profiles/profile.h"
+#include "chrome/browser/roo/core/roo_prefs.h"
 #include "chrome/browser/themes/theme_properties.h"
 #include "chrome/browser/ui/browser_element_identifiers.h"
@@ -63,4 +65,5 @@
 #include "components/tabs/public/tab_alert.h"
 #include "components/tabs/public/tab_collection_types.h"
+#include "components/prefs/pref_service.h"
 #include "components/tabs/public/tab_interface.h"
 #include "content/public/browser/navigation_controller.h"
@@ -93,4 +96,5 @@
 #include "ui/views/layout/layout_types.h"
 #include "ui/views/layout/proposed_layout.h"
+#include "ui/views/style/typography_provider.h"
 #include "ui/views/view.h"
 #include "ui/views/view_class_properties.h"
@@ -1044,4 +1048,5 @@ void TabView::OnCollapseStateChanged(
     tabs::VerticalTabStripCollapseState state) {
   collapsed_ = state == tabs::VerticalTabStripCollapseState::kCollapsed;
+  UpdatePinnedTileIcon();
 }

@@ -1132,4 +1137,5 @@ void TabView::UpdateTabData(const tabs::TabData& data) {

   icon_->SetData(tab_data_);
+  UpdatePinnedTileIcon();
   icon_->SetActiveState(tab->IsActivated());
   icon_->SetAttention(TabIcon::AttentionType::kBlockedWebContents,
@@ -1165,6 +1171,11 @@ void TabView::UpdateBorder() {

   if (pinned_) {
-    if (split_) {
-      // Insets for border handled by the `SplitTabView`.
+    const auto* tab = GetTabInterface();
+    const auto* browser = tab ? tab->GetBrowserWindowInterface() : nullptr;
+    const auto* prefs = browser ? browser->GetProfile()->GetPrefs() : nullptr;
+    const bool roo_tile = browseros::UsesNewLook(prefs) &&
+                          prefs->GetBoolean(browseros::prefs::kAppearancePinnedTiles);
+    if (split_ || roo_tile) {
+      // Split tabs outline their container. Roo tiles use a neutral fill.
       SetBorder(views::CreateEmptyBorder(gfx::Insets(GetLayoutConstant(
           LayoutConstant::kVerticalTabPinnedBorderThickness))));
@@ -1181,5 +1192,17 @@ void TabView::UpdateBorder() {
 }

+void TabView::UpdatePinnedTileIcon() {
+  const auto* tab = GetTabInterface();
+  const auto* browser = tab ? tab->GetBrowserWindowInterface() : nullptr;
+  const auto* prefs = browser ? browser->GetProfile()->GetPrefs() : nullptr;
+  const bool use_tile = orientation_ == TabStripOrientation::kVertical &&
+                        pinned_ && !collapsed_ && !split_ &&
+                        browseros::UsesNewLook(prefs) &&
+                        prefs->GetBoolean(browseros::prefs::kAppearancePinnedTiles);
+  icon_->SetPinnedTileContents(use_tile ? tab->GetContents() : nullptr);
+}
+
 void TabView::UpdateColors() {
+  UpdatePinnedTileIcon();
   UpdateContrastRatioValues();
   if (auto* theme_provider = GetThemeProvider()) {
@@ -1189,4 +1212,19 @@ void TabView::UpdateColors() {
   TabStyle::TabColors colors = tab_styling()->CalculateTargetColors();
   title_->SetEnabledColor(colors.foreground_color);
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
