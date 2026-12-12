diff --git a/chrome/browser/ui/color/chrome_color_mixer.cc b/chrome/browser/ui/color/chrome_color_mixer.cc
index 93177a26829ed3671a55ee20634ae803a641c18b..f6646169f5d66e12faec2863782425a401d82587 100644
--- a/chrome/browser/ui/color/chrome_color_mixer.cc
+++ b/chrome/browser/ui/color/chrome_color_mixer.cc
@@ -670,6 +670,19 @@ void AddChromeColorMixer(ui::ColorProvider* provider,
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
+
   mixer[kColorSidePanelBackground] = {kColorToolbar};
   mixer[kColorSidePanelContentAreaSeparator] = {ui::kColorSeparator};
   mixer[kColorSidePanelComboboxEntryIcon] = {ui::kColorIcon};
