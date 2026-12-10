diff --git a/chrome/browser/browser_features.h b/chrome/browser/browser_features.h
index f6ba98b4b5902f4d3e297a31a6f1b8ea4ecc46a6..6aea6fbbaa440414804c75420b3a4f0ba3f8cce7 100644
--- a/chrome/browser/browser_features.h
+++ b/chrome/browser/browser_features.h
@@ -34,6 +34,8 @@ BASE_DECLARE_FEATURE(kAllowUnmutedAutoplayForTWA);
 #endif  // BUILDFLAG(IS_ANDROID)
 BASE_DECLARE_FEATURE(kAutocompleteActionPredictorConfidenceCutoff);
 BASE_DECLARE_FEATURE(kBookmarkTriggerForPrerender2KillSwitch);
+BASE_DECLARE_FEATURE(kRooAlphaFeatures);
+BASE_DECLARE_FEATURE(kRooKeyboardShortcuts);
 BASE_DECLARE_FEATURE(kBookmarkTriggerForPreconnect);
 BASE_DECLARE_FEATURE(kBookmarkTriggerForPrefetch);
 BASE_DECLARE_FEATURE(kCertificateTransparencyAskBeforeEnabling);
