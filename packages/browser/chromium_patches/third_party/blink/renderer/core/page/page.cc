diff --git a/third_party/blink/renderer/core/page/page.cc b/third_party/blink/renderer/core/page/page.cc
index d8b7ffcdccf7c6363a17d3f9e7feeb89823d2ad0..84ed869cc69e3c009dbe1e005161abfd780851b5 100644
--- a/third_party/blink/renderer/core/page/page.cc
+++ b/third_party/blink/renderer/core/page/page.cc
@@ -90,6 +90,7 @@
 #include "third_party/blink/renderer/core/preferences/preference_overrides.h"
 #include "third_party/blink/renderer/core/probe/core_probes.h"
 #include "third_party/blink/renderer/core/scroll/scrollbar_theme.h"
+#include "third_party/blink/renderer/core/scroll/scrollbar_theme_overlay.h"
 #include "third_party/blink/renderer/core/scroll/scrollbar_theme_overlay_mobile.h"
 #include "third_party/blink/renderer/core/svg/graphics/svg_image_chrome_client.h"
 #include "third_party/blink/renderer/core/svg/svg_document_resource_tracker.h"
@@ -1415,6 +1416,8 @@ void Page::WillBeDestroyed() {
 ScrollbarTheme& Page::GetScrollbarTheme() const {
   if (settings_->GetForceAndroidOverlayScrollbar())
     return ScrollbarThemeOverlayMobile::GetInstance();
+  if (settings_->GetPreferThinOverlayScrollbars())
+    return ScrollbarThemeOverlay::GetThinInstance();

   // Ensures that renderer preferences are set.
   DCHECK(main_frame_);
