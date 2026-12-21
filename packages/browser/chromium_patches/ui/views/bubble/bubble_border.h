diff --git a/ui/views/bubble/bubble_border.h b/ui/views/bubble/bubble_border.h
index e53fe6e3028307a3497dc499fb0108966393412d..c1ac08384d14eb7912d1d727666032121bf717f7 100644
--- a/ui/views/bubble/bubble_border.h
+++ b/ui/views/bubble/bubble_border.h
@@ -79,6 +79,11 @@ class VIEWS_EXPORT BubbleBorder : public Border {
     // NO_SHADOW don't draw a stroke or a shadow. This is used for platforms
     // that provide their own shadows or UIs that doesn't need shadows.
     NO_SHADOW,
+#if BUILDFLAG(IS_WIN)
+    // Windows dialog bubbles match macOS: they draw the bubble shadow without
+    // the 1 px border stroke that macOS never draws for DIALOG_SHADOW.
+    DIALOG_SHADOW,
+#endif
     SHADOW_COUNT,
 
 #if BUILDFLAG(IS_MAC)
@@ -87,7 +92,7 @@ class VIEWS_EXPORT BubbleBorder : public Border {
     DIALOG_SHADOW = NO_SHADOW,
 #elif BUILDFLAG(IS_CHROMEOS)
     DIALOG_SHADOW = CHROMEOS_SYSTEM_UI_SHADOW,
-#else
+#elif !BUILDFLAG(IS_WIN)
     DIALOG_SHADOW = STANDARD_SHADOW,
 #endif
   };
