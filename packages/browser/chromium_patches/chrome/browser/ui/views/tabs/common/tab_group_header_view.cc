diff --git a/chrome/browser/ui/views/tabs/common/tab_group_header_view.cc b/chrome/browser/ui/views/tabs/common/tab_group_header_view.cc
index c7c218422c02361443a66e01f0d4d8850d9c9347..851f98a43afa8939df6f67ef5c34cdcc8d4d8c50 100644
--- a/chrome/browser/ui/views/tabs/common/tab_group_header_view.cc
+++ b/chrome/browser/ui/views/tabs/common/tab_group_header_view.cc
@@ -46,4 +46,5 @@
 #include "ui/views/interaction/element_tracker_views.h"
 #include "ui/views/layout/layout_types.h"
+#include "ui/views/style/typography_provider.h"
 #include "ui/views/view.h"
 #include "ui/views/view_class_properties.h"
@@ -534,13 +535,25 @@ void TabGroupHeaderView::OnDataChanged(
     // Update label.
     group_header_label_->SetEnabledColor(foreground_color);
+    const int style = uses_roo_card_ ? views::style::STYLE_EMPHASIZED
+                                     : views::style::STYLE_PRIMARY;
+    group_header_label_->SetTextStyle(style);
+    const auto& font = views::TypographyProvider::Get().GetFont(
+        group_header_label_->GetTextContext(), style);
+    group_header_label_->SetFontList(
+        uses_roo_card_ ? font.Derive(14 - font.GetFontSize(), gfx::Font::NORMAL,
+                                    gfx::Font::Weight::BOLD)
+                       : font);

     // Update save tab group related items, the sync icon and attention
     // indicator.
-    sync_icon_->SetVisible(is_shared_);
-    if (is_shared_) {
+    sync_icon_->SetVisible(is_shared_ || uses_roo_card_);
+    if (is_shared_ || uses_roo_card_) {
+      const gfx::VectorIcon& icon =
+          uses_roo_card_ && !is_shared_
+              ? vector_icons::kFolderFlippableIcon
+              : features::IsRoundedIconsEnabled() ? kGroupCustomIcon
+                                                 : kPeopleGroupOldIcon;
       sync_icon_->SetImage(ui::ImageModel::FromVectorIcon(
-          features::IsRoundedIconsEnabled() ? kGroupCustomIcon
-                                            : kPeopleGroupOldIcon,
-          foreground_color, kIconSize));
+          icon, foreground_color, kIconSize));
     }
     if (tab_group_visual_data_.is_collapsed() && needs_attention_) {
@@ -562,18 +575,21 @@ void TabGroupHeaderView::OnDataChanged(
     if (collapse_icon_) {
       collapse_icon_->SetVisible(!delegate_->IsGroupFocused());
-      collapse_icon_->SetImage(ui::ImageModel::FromVectorIcon(
-          tab_group_visual_data_.is_collapsed()
-              ? features::IsRoundedIconsEnabled()
-                    ? kKeyboardArrowDownIcon
-                    : kKeyboardArrowDownChromeRefreshOldIcon
-          : features::IsRoundedIconsEnabled()
-              ? vector_icons::kKeyboardArrowUpIcon
-              : kKeyboardArrowUpChromeRefreshOldIcon,
-          foreground_color, kIconSize));
+      const bool collapsed = tab_group_visual_data_.is_collapsed();
+      const bool rounded = features::IsRoundedIconsEnabled();
+      const gfx::VectorIcon& down =
+          rounded ? kKeyboardArrowDownIcon : kKeyboardArrowDownChromeRefreshOldIcon;
+      const gfx::VectorIcon& up = rounded ? vector_icons::kKeyboardArrowUpIcon
+                                         : kKeyboardArrowUpChromeRefreshOldIcon;
+      const gfx::VectorIcon& icon =
+          uses_roo_card_ ? (collapsed ? kChevronRightIcon : down)
+                         : (collapsed ? down : up);
+      collapse_icon_->SetImage(
+          ui::ImageModel::FromVectorIcon(icon, foreground_color, kIconSize));
     }

     // Update background.
-    SetBackground(views::CreateRoundedRectBackground(background_color,
-                                                     GetCornerRadius()));
+    SetBackground(uses_roo_card_ ? nullptr
+                                 : views::CreateRoundedRectBackground(
+                                       background_color, GetCornerRadius()));
     UpdateAttentionState(
         data_sharing::features::IsDataSharingFunctionalityEnabled() &&
@@ -677,4 +693,7 @@ void TabGroupHeaderView::UpdateAccessibleName() {
 SkColor TabGroupHeaderView::GetForegroundColor() const {
   if (GetColorProvider()) {
+    if (uses_roo_card_) {
+      return GetColorProvider()->GetColor(kColorTabForegroundInactiveFrameActive);
+    }
     SkColor background_color = GetColorProvider()->GetColor(
         GetTabGroupTabStripColorId(tab_group_visual_data_.color(),
