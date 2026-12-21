diff --git a/chrome/browser/ui/views/tabs/shared/tab_strip_flat_edge_button.cc b/chrome/browser/ui/views/tabs/shared/tab_strip_flat_edge_button.cc
index 52dd469d6d3c72831a03e61eca7d60e0922cd170..bffef33023c457e979f9ed09272e42d2cadb94b8 100644
--- a/chrome/browser/ui/views/tabs/shared/tab_strip_flat_edge_button.cc
+++ b/chrome/browser/ui/views/tabs/shared/tab_strip_flat_edge_button.cc
@@ -175,5 +175,6 @@ void TabStripFlatEdgeButton::NotifyWillInvokeAction() {

 void TabStripFlatEdgeButton::OnPaintBackground(gfx::Canvas* canvas) {
-  if (paint_transparent_for_glass_ && features::IsGlassFrameEnabled()) {
+  if (use_plain_row_style_ ||
+      (paint_transparent_for_glass_ && features::IsGlassFrameEnabled())) {
     return;
   }
@@ -245,4 +246,13 @@ void TabStripFlatEdgeButton::SetPaintTransparentForGlass(
 }

+void TabStripFlatEdgeButton::SetUsePlainRowStyle() {
+  use_plain_row_style_ = true;
+  SetImageLabelSpacing(8);
+  const auto& font = label()->font_list();
+  label()->SetFontList(font.DeriveWithSizeDelta(14 - font.GetFontSize()));
+  ConfigureToolbarInkdropForRefresh2023(
+      this, kColorRooPinnedTile, kColorRooGroupCard);
+}
+
 void TabStripFlatEdgeButton::SetIconSize(int icon_size) {
   if (icon_size_ == icon_size) {
@@ -281,4 +291,9 @@ void TabStripFlatEdgeButton::RemovedFromWidget() {

 ui::ColorId TabStripFlatEdgeButton::GetForegroundColor() const {
+  if (use_plain_row_style_) {
+    return GetWidget() && GetWidget()->ShouldPaintAsActive()
+               ? kColorTabForegroundInactiveFrameActive
+               : kColorTabForegroundInactiveFrameInactive;
+  }
   return GetWidget() && GetWidget()->ShouldPaintAsActive()
              ? kColorTabSearchButtonCRForegroundFrameActive
@@ -338,6 +353,8 @@ void TabStripFlatEdgeButton::UpdateLabel(bool should_show) {
   if (should_show == GetText().empty()) {
     SetHorizontalAlignment(should_show ? gfx::ALIGN_LEFT : gfx::ALIGN_CENTER);
-    SetInsets(should_show ? gfx::Insets::VH(0, kButtonWithLabelPadding)
-                          : gfx::Insets());
+    SetInsets(should_show
+                  ? gfx::Insets::VH(0, use_plain_row_style_ ? 7
+                                                          : kButtonWithLabelPadding)
+                  : gfx::Insets());
   }
   auto label = should_show ? label_text_ : std::u16string();
