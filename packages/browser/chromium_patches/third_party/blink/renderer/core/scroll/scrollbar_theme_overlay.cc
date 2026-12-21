diff --git a/third_party/blink/renderer/core/scroll/scrollbar_theme_overlay.cc b/third_party/blink/renderer/core/scroll/scrollbar_theme_overlay.cc
index b0a3014465c9bcafbb0b832a7904ebb6389c30b8..e13b73acbd96b4107970c7c558d76f727c13a747 100644
--- a/third_party/blink/renderer/core/scroll/scrollbar_theme_overlay.cc
+++ b/third_party/blink/renderer/core/scroll/scrollbar_theme_overlay.cc
@@ -53,6 +53,13 @@ ScrollbarThemeOverlay& ScrollbarThemeOverlay::GetInstance() {
   return theme;
 }

+ScrollbarThemeOverlay& ScrollbarThemeOverlay::GetThinInstance() {
+  // Thumb and margin sizes in device-independent pixels. The native overlay
+  // animator and thumb hit-testing still handle interaction and accessibility.
+  DEFINE_STATIC_LOCAL(ScrollbarThemeOverlay, theme, (6, 1, 4, 1));
+  return theme;
+}
+
 ScrollbarThemeOverlay::ScrollbarThemeOverlay(int thumb_thickness_default_dip,
                                              int scrollbar_margin_default_dip,
                                              int thumb_thickness_thin_dip,
