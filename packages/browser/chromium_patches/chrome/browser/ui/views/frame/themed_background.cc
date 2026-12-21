diff --git a/chrome/browser/ui/views/frame/themed_background.cc b/chrome/browser/ui/views/frame/themed_background.cc
index 169aee34fb3855b3e85fc99725013a2259290e08..f123889ce0ec4a8e443e060f6d65146c226f3b6c 100644
--- a/chrome/browser/ui/views/frame/themed_background.cc
+++ b/chrome/browser/ui/views/frame/themed_background.cc
@@ -110,7 +110,12 @@ void ThemedBackground::PaintBackground(gfx::Canvas* canvas,
   bool painted =
       PaintThemeCustomImage(canvas, view, browser_view, theme_choice);
   if (!painted) {
-    canvas->DrawColor(view->GetColorProvider()->GetColor(
-        GetThemeChoiceInfo(theme_choice, view).second));
+    const SkColor target = view->GetColorProvider()->GetColor(
+        GetThemeChoiceInfo(theme_choice, view).second);
+    canvas->DrawColor(browser_view
+                          ? browser_view->GetRooProfileChromeColor(
+                                theme_choice == ThemeChoice::kToolbarTheme,
+                                target)
+                          : target);
   }
 }
