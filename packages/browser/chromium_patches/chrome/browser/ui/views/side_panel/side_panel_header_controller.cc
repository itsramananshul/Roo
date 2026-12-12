diff --git a/chrome/browser/ui/views/side_panel/side_panel_header_controller.cc b/chrome/browser/ui/views/side_panel/side_panel_header_controller.cc
index 77426cf62502214f6d94e5e562bf5deed3d09d36..89aa57483a404b225939d8f8ee783ba764c4c4f3 100644
--- a/chrome/browser/ui/views/side_panel/side_panel_header_controller.cc
+++ b/chrome/browser/ui/views/side_panel/side_panel_header_controller.cc
@@ -103,7 +103,8 @@ std::unique_ptr<views::ImageView> SidePanelHeaderController::CreatePanelIcon() {
   std::unique_ptr<views::ImageView> icon_image_view =
       std::make_unique<views::ImageView>();
   const bool is_visible =
-      side_panel_entry_->key().id() == SidePanelEntryId::kExtension;
+      side_panel_entry_->key().id() == SidePanelEntryId::kExtension ||
+      side_panel_entry_->key().id() == SidePanelEntryId::kThirdPartyLlm;
   icon_image_view->SetVisible(is_visible);
   if (is_visible) {
     icon_image_view->SetImage(GetIconImage());
@@ -121,7 +122,10 @@ std::unique_ptr<views::Label> SidePanelHeaderController::CreatePanelTitle() {
       views::style::STYLE_HEADLINE_5);
 
   title->SetEnabledColor(kColorSidePanelEntryTitle);
-  title->SetBackgroundColor(kColorToolbar);
+  title->SetBackgroundColor(
+      side_panel_entry_->key().id() == SidePanelEntryId::kThirdPartyLlm
+          ? kColorRooAiChatBackground
+          : kColorToolbar);
   title->SetSubpixelRenderingEnabled(false);
   panel_title_ = title.get();
   return title;
@@ -260,7 +264,8 @@ void SidePanelHeaderController::UpdateSidePanelHeader() {
   CHECK(side_panel_entry_);
   panel_title_->SetText(GetTitleText());
   const bool show_icon =
-      side_panel_entry_->key().id() == SidePanelEntryId::kExtension;
+      side_panel_entry_->key().id() == SidePanelEntryId::kExtension ||
+      side_panel_entry_->key().id() == SidePanelEntryId::kThirdPartyLlm;
   panel_icon_->SetVisible(show_icon);
   if (show_icon) {
     panel_icon_->SetImage(GetIconImage());
@@ -299,9 +304,12 @@ ui::ImageModel SidePanelHeaderController::GetIconImage() {
       SidePanelHelper::GetActionItem(&*browser_, side_panel_entry_->key())
           ->GetImage();
   if (icon.IsVectorIcon()) {
-    icon = ui::ImageModel::FromVectorIcon(*icon.GetVectorIcon().vector_icon(),
-                                          kColorSidePanelEntryIcon,
-                                          icon.GetVectorIcon().icon_size());
+    const bool is_ai_chat =
+        side_panel_entry_->key().id() == SidePanelEntryId::kThirdPartyLlm;
+    icon = ui::ImageModel::FromVectorIcon(
+        *icon.GetVectorIcon().vector_icon(),
+        is_ai_chat ? kColorRooAiChatIcon : kColorSidePanelEntryIcon,
+        is_ai_chat ? 16 : icon.GetVectorIcon().icon_size());
   }
   return icon;
 }
