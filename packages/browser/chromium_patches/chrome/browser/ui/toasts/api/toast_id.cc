diff --git a/chrome/browser/ui/toasts/api/toast_id.cc b/chrome/browser/ui/toasts/api/toast_id.cc
index 06603d62ef855e8c3bf003fb0674b5bcc31653fd..e42fe45a2e40eb48b119f4721e2036fae8f52638 100644
--- a/chrome/browser/ui/toasts/api/toast_id.cc
+++ b/chrome/browser/ui/toasts/api/toast_id.cc
@@ -123,6 +123,8 @@ std::string_view GetToastName(ToastId toast_id) {
       return "EmailVerificationLoading";
     case ToastId::kScheduledRestartOnIdle:
       return "ScheduledRestartOnIdle";
+    case ToastId::kRooToast:
+      return "RooToast";
   }
 
   NOTREACHED();
