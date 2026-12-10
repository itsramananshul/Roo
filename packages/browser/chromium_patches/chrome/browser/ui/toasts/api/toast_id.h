diff --git a/chrome/browser/ui/toasts/api/toast_id.h b/chrome/browser/ui/toasts/api/toast_id.h
index 25d0875be3732e9d1b02ed73942a3e6cda3e22fd..4c3e7975431484b2f4f41f60ef0923bd2f184b2b 100644
--- a/chrome/browser/ui/toasts/api/toast_id.h
+++ b/chrome/browser/ui/toasts/api/toast_id.h
@@ -79,7 +79,8 @@ enum class ToastId {
   kDictationNoMicrophoneError = 56,
   kEmailVerificationLoading = 57,
   kScheduledRestartOnIdle = 58,
-  kMaxValue = kScheduledRestartOnIdle,
+  kRooToast = 59,
+  kMaxValue = kRooToast,
 };
 // LINT.ThenChange(/tools/metrics/histograms/metadata/toasts/enums.xml:ToastId)
 
