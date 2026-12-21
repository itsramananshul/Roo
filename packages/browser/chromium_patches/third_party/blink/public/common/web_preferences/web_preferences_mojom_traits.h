diff --git a/third_party/blink/public/common/web_preferences/web_preferences_mojom_traits.h b/third_party/blink/public/common/web_preferences/web_preferences_mojom_traits.h
index 724596e7f5c9d95a8d2a82ddf982c55d5139113e..c06da7b2beaf09e78da75c551b2bf3fa05c1cf41 100644
--- a/third_party/blink/public/common/web_preferences/web_preferences_mojom_traits.h
+++ b/third_party/blink/public/common/web_preferences/web_preferences_mojom_traits.h
@@ -694,6 +694,10 @@ struct BLINK_COMMON_EXPORT StructTraits<blink::mojom::WebPreferencesDataView,
   }
 #endif  // BUILDFLAG(IS_ANDROID) || BUILDFLAG(IS_FUCHSIA)

+  static bool prefer_thin_overlay_scrollbars(
+      const blink::web_pref::WebPreferences& r) {
+    return r.prefer_thin_overlay_scrollbars;
+  }
   static bool force_dark_mode_enabled(
       const blink::web_pref::WebPreferences& r) {
     return r.force_dark_mode_enabled;
