diff --git a/third_party/blink/renderer/core/scroll/scrollbar_theme_overlay.h b/third_party/blink/renderer/core/scroll/scrollbar_theme_overlay.h
index 5f226bb9f28bc25e76f2b58c5a77356f3943856f..1fbccde2725a370feb7c1bfa61bad655b0fd6fc2 100644
--- a/third_party/blink/renderer/core/scroll/scrollbar_theme_overlay.h
+++ b/third_party/blink/renderer/core/scroll/scrollbar_theme_overlay.h
@@ -39,4 +39,5 @@ class CORE_EXPORT ScrollbarThemeOverlay : public ScrollbarTheme {
  public:
   static ScrollbarThemeOverlay& GetInstance();
+  static ScrollbarThemeOverlay& GetThinInstance();

   ~ScrollbarThemeOverlay() override = default;
