diff --git a/chrome/browser/ui/color/chrome_color_mixer.cc b/chrome/browser/ui/color/chrome_color_mixer.cc
index 93177a26829ed3671a55ee20634ae803a641c18b..1f29c18a2cc0bd2a0fc03397102c0042d9649f49 100644
--- a/chrome/browser/ui/color/chrome_color_mixer.cc
+++ b/chrome/browser/ui/color/chrome_color_mixer.cc
@@ -670,6 +670,33 @@ void AddChromeColorMixer(ui::ColorProvider* provider,
   mixer[kColorShareThisTabAudioToggleBackground] = {
       ui::kColorSubtleEmphasisBackground};
   mixer[kColorShareThisTabSourceViewBorder] = {ui::kColorMidground};
+  mixer[kColorRooAiChatIcon] = {dark_mode ? SkColorSetRGB(0x6F, 0x95, 0xFF)
+                                          : SkColorSetRGB(0x34, 0x66, 0xF6)};
+  mixer[kColorRooAiChatBackground] = {
+      dark_mode ? SK_ColorBLACK : SkColorSetRGB(0xF6, 0xF6, 0xFC)};
+  mixer[kColorRooAiChatPillBackground] = {
+      dark_mode ? SkColorSetA(SK_ColorWHITE, 0x12) : SK_ColorWHITE};
+  mixer[kColorRooAiChatPillBorder] = {dark_mode
+                                          ? SkColorSetA(SK_ColorWHITE, 0x1A)
+                                          : SkColorSetRGB(0xE3, 0xE5, 0xEF)};
+  mixer[kColorRooAiChatCardBackground] = {
+      dark_mode ? SkColorSetRGB(0x0F, 0x0F, 0x0F) : SK_ColorWHITE};
+  mixer[kColorRooAiChatCardBorder] = {kColorRooAiChatPillBorder};
+  mixer[kColorRooNewAiPanel] = {
+      dark_mode ? SkColorSetRGB(0x22, 0x23, 0x26)
+                : SkColorSetRGB(0xFC, 0xFC, 0xFD)};
+  mixer[kColorRooNewAiPaper] = {
+      dark_mode ? SkColorSetRGB(0x20, 0x21, 0x24) : SK_ColorWHITE};
+  mixer[kColorRooNewAiBorder] = {
+      dark_mode ? SkColorSetRGB(0x38, 0x39, 0x3E)
+                : SkColorSetRGB(0xDC, 0xDE, 0xE5)};
+  mixer[kColorRooGroupCard] = {
+      dark_mode ? SkColorSetRGB(0x22, 0x23, 0x26)
+                : SkColorSetRGB(0xED, 0xED, 0xF0)};
+  mixer[kColorRooPinnedTile] = {
+      dark_mode ? SkColorSetRGB(0x25, 0x26, 0x29)
+                : SkColorSetRGB(0xEC, 0xEC, 0xEF)};
+
   mixer[kColorSidePanelBackground] = {kColorToolbar};
   mixer[kColorSidePanelContentAreaSeparator] = {ui::kColorSeparator};
   mixer[kColorSidePanelComboboxEntryIcon] = {ui::kColorIcon};
