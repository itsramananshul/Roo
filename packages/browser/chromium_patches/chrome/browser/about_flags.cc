diff --git a/chrome/browser/about_flags.cc b/chrome/browser/about_flags.cc
index 67e956fea7fd0e4e3e3bbf3ba30d47dbf5196901..2884cbfde9e37ce6d78f5b5a02b1f1920af3ae3f 100644
--- a/chrome/browser/about_flags.cc
+++ b/chrome/browser/about_flags.cc
@@ -11435,6 +11435,17 @@ const FeatureEntry kFeatureEntries[] = {
      FEATURE_VALUE_TYPE(display::features::kFastDrmMasterDrop)},
 #endif  // BUILDFLAG(IS_CHROMEOS)
 
+#if !BUILDFLAG(IS_ANDROID)
+    {"enable-roo-alpha-features",
+     flag_descriptions::kRooAlphaFeaturesName,
+     flag_descriptions::kRooAlphaFeaturesDescription, kOsDesktop,
+     FEATURE_VALUE_TYPE(features::kRooAlphaFeatures)},
+
+    {"enable-roo-keyboard-shortcuts",
+     flag_descriptions::kRooKeyboardShortcutsName,
+     flag_descriptions::kRooKeyboardShortcutsDescription, kOsDesktop,
+     FEATURE_VALUE_TYPE(features::kRooKeyboardShortcuts)},
+#endif
 #if BUILDFLAG(IS_ANDROID)
     {"new-etc1-encoder", flag_descriptions::kNewEtc1EncoderName,
      flag_descriptions::kNewEtc1EncoderDescription, kOsAndroid,
