diff --git a/chrome/browser/ui/views/tabs/common/tab_group_header_view.cc b/chrome/browser/ui/views/tabs/common/tab_group_header_view.cc
index c7c218422c02361443a66e01f0d4d8850d9c9347..24eb009dff8bd459fb487fc34007d7d4ec2d3152 100644
--- a/chrome/browser/ui/views/tabs/common/tab_group_header_view.cc
+++ b/chrome/browser/ui/views/tabs/common/tab_group_header_view.cc
@@ -533,15 +533,20 @@ void TabGroupHeaderView::OnDataChanged(

     // Update label.
     group_header_label_->SetEnabledColor(foreground_color);
+    group_header_label_->SetTextStyle(uses_roo_card_ ? views::style::STYLE_EMPHASIZED
+                                                      : views::style::STYLE_PRIMARY);

     // Update save tab group related items, the sync icon and attention
     // indicator.
-    sync_icon_->SetVisible(is_shared_);
-    if (is_shared_) {
+    sync_icon_->SetVisible(is_shared_ || uses_roo_card_);
+    if (is_shared_ || uses_roo_card_) {
+      const gfx::VectorIcon& icon =
+          uses_roo_card_ && !is_shared_
+              ? kGridViewIcon
+              : features::IsRoundedIconsEnabled() ? kGroupCustomIcon
+                                                 : kPeopleGroupOldIcon;
       sync_icon_->SetImage(ui::ImageModel::FromVectorIcon(
-          features::IsRoundedIconsEnabled() ? kGroupCustomIcon
-                                            : kPeopleGroupOldIcon,
-          foreground_color, kIconSize));
+          icon, foreground_color, kIconSize));
     }
     if (tab_group_visual_data_.is_collapsed() && needs_attention_) {
       attention_indicator_->SetVisible(true);
@@ -573,8 +578,9 @@ void TabGroupHeaderView::OnDataChanged(
     }

     // Update background.
-    SetBackground(views::CreateRoundedRectBackground(background_color,
-                                                     GetCornerRadius()));
+    SetBackground(uses_roo_card_ ? nullptr
+                                 : views::CreateRoundedRectBackground(
+                                       background_color, GetCornerRadius()));
     UpdateAttentionState(
         data_sharing::features::IsDataSharingFunctionalityEnabled() &&
         tab_group_data.needs_attention);
@@ -676,6 +682,9 @@ void TabGroupHeaderView::UpdateAccessibleName() {

 SkColor TabGroupHeaderView::GetForegroundColor() const {
   if (GetColorProvider()) {
+    if (uses_roo_card_) {
+      return GetColorProvider()->GetColor(kColorTabForegroundInactiveFrameActive);
+    }
     SkColor background_color = GetColorProvider()->GetColor(
         GetTabGroupTabStripColorId(tab_group_visual_data_.color(),
                                    GetWidget()->ShouldPaintAsActive()));
