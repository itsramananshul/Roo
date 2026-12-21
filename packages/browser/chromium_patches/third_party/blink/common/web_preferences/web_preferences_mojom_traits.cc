diff --git a/third_party/blink/common/web_preferences/web_preferences_mojom_traits.cc b/third_party/blink/common/web_preferences/web_preferences_mojom_traits.cc
index 465c893fd39383876ecefc2b7836f9ad15a4d355..5488add060882e5ab573cd64cdf396decaa24294 100644
--- a/third_party/blink/common/web_preferences/web_preferences_mojom_traits.cc
+++ b/third_party/blink/common/web_preferences/web_preferences_mojom_traits.cc
@@ -210,6 +210,7 @@ bool StructTraits<blink::mojom::WebPreferencesDataView,
   out->disable_webauthn = data.disable_webauthn();
 #endif  // BUILDFLAG(IS_ANDROID) || BUILDFLAG(IS_FUCHSIA)

+  out->prefer_thin_overlay_scrollbars = data.prefer_thin_overlay_scrollbars();
   out->force_dark_mode_enabled = data.force_dark_mode_enabled();
   out->default_minimum_page_scale_factor =
       data.default_minimum_page_scale_factor();
