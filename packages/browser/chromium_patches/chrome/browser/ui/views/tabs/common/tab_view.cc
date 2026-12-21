diff --git a/chrome/browser/ui/views/tabs/common/tab_view.cc b/chrome/browser/ui/views/tabs/common/tab_view.cc
index cc16ff231e9376213c81a219a2e9e790b8c26f23..6345477b2c78fc261132d4646a4023ea070f6689 100644
--- a/chrome/browser/ui/views/tabs/common/tab_view.cc
+++ b/chrome/browser/ui/views/tabs/common/tab_view.cc
@@ -18,2 +18,4 @@
 #include "chrome/browser/glic/public/glic_enabling.h"
+#include "chrome/browser/profiles/profile.h"
+#include "chrome/browser/roo/core/roo_prefs.h"
 #include "chrome/browser/themes/theme_properties.h"
@@ -64,2 +66,3 @@
 #include "components/tabs/public/tab_collection_types.h"
+#include "components/prefs/pref_service.h"
 #include "components/tabs/public/tab_interface.h"
@@ -94,2 +97,3 @@
 #include "ui/views/layout/proposed_layout.h"
+#include "ui/views/style/typography_provider.h"
 #include "ui/views/view.h"
@@ -1045,2 +1049,3 @@ void TabView::OnCollapseStateChanged(
   collapsed_ = state == tabs::VerticalTabStripCollapseState::kCollapsed;
+  UpdatePinnedTileIcon();
 }
@@ -1133,2 +1138,3 @@ void TabView::UpdateTabData(const tabs::TabData& data) {
   icon_->SetData(tab_data_);
+  UpdatePinnedTileIcon();
   icon_->SetActiveState(tab->IsActivated());
@@ -1166,4 +1172,9 @@ void TabView::UpdateBorder() {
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
@@ -1182,3 +1193,14 @@ void TabView::UpdateBorder() {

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
@@ -1190,2 +1212,17 @@ void TabView::UpdateColors() {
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
