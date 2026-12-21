diff --git a/third_party/blink/public/common/web_preferences/web_preferences.h b/third_party/blink/public/common/web_preferences/web_preferences.h
index eaba96dcf96be89343c7921b068c71103bdd86cb..f0e54cb4ddf3b5b315bfb37188bcfada87d56b6b 100644
--- a/third_party/blink/public/common/web_preferences/web_preferences.h
+++ b/third_party/blink/public/common/web_preferences/web_preferences.h
@@ -317,6 +317,9 @@ struct BLINK_COMMON_EXPORT WebPreferences {

   // Enable forcibly modifying content rendering to result in a light on dark
   // color scheme.
+  // A per-page overlay theme. Platforms can opt in without changing the
+  // renderer's native scrollbar preference for other pages.
+  bool prefer_thin_overlay_scrollbars = false;
   bool force_dark_mode_enabled = false;

   // Default (used if the page or UA doesn't override these) values for page
