diff --git a/chrome/browser/media/extension_media_access_handler.cc b/chrome/browser/media/extension_media_access_handler.cc
index c3b79e679637fd8b4a7ffa6caabe18a31afdc12b..c1d0d9a13106b8161e33eda888146f01627fe7fc 100644
--- a/chrome/browser/media/extension_media_access_handler.cc
+++ b/chrome/browser/media/extension_media_access_handler.cc
@@ -6,19 +6,55 @@
 
 #include <utility>
 
+#include "base/functional/bind.h"
+#include "base/memory/scoped_refptr.h"
+#include "build/build_config.h"
 #include "chrome/browser/media/webrtc/media_stream_device_permissions.h"
 #include "chrome/browser/profiles/profile.h"
 #include "chrome/common/extensions/extension_constants.h"
 #include "chrome/common/pref_names.h"
 #include "content/public/browser/web_contents.h"
+#include "extensions/common/constants.h"
 #include "extensions/common/extension.h"
 #include "extensions/common/permissions/permissions_data.h"
 #include "extensions/common/utils/extension_utils.h"
+#include "third_party/blink/public/mojom/mediastream/media_stream.mojom.h"
+
+#if BUILDFLAG(IS_MAC)
+#include "chrome/browser/permissions/system/system_media_capture_permissions_mac.h"
+#endif
 
 using extensions::mojom::APIPermissionID;
 
 namespace {
 
+// Roo Assistant is built into the browser as a component extension.
+bool IsRooAssistant(const extensions::Extension* extension) {
+  return extension->id() == extensions::kRooAssistantExtensionId &&
+         extension->location() ==
+             extensions::mojom::ManifestLocation::kComponent;
+}
+
+#if BUILDFLAG(IS_MAC)
+// Runs the request again once macOS has answered the microphone prompt.
+void HandleRequestAfterSystemAudioPermission(
+    base::WeakPtr<ExtensionMediaAccessHandler> handler,
+    base::WeakPtr<content::WebContents> web_contents,
+    const content::MediaStreamRequest& request,
+    content::MediaResponseCallback callback,
+    scoped_refptr<const extensions::Extension> extension) {
+  if (!handler || !web_contents) {
+    std::move(callback).Run(
+        blink::mojom::StreamDevicesSet(),
+        blink::mojom::MediaStreamRequestResult::FAILED_DUE_TO_SHUTDOWN_OTHER,
+        nullptr);
+    return;
+  }
+  handler->HandleRequest(web_contents.get(), request, std::move(callback),
+                         extension.get());
+}
+#endif  // BUILDFLAG(IS_MAC)
+
 // This is a short-term solution to grant camera and/or microphone access to
 // extensions:
 // 1. Virtual keyboard extension.
@@ -30,6 +66,7 @@ namespace {
 // 7. M17n/T13n/CJK input method component extension.
 // 8. Accessibility Common extension (used for Dictation)
 // 9. Dictation Connector component extension.
+// 10. Roo Assistant component extension.
 // Once http://crbug.com/40333126 is fixed, remove this allowlist.
 // Note that if an extension is included here, then the permission request is
 // evaluated based on whether the extension has audioCapture or videoCapture
@@ -53,7 +90,8 @@ bool IsMediaRequestHandledByManifestForExtension(
          extension->id() == "jkghodnilhceideoidjikpgommlajknk" ||
          extension->id() == "gjaehgfemfahhmlgpdfknkhdnemmolop" ||
          extension->id() == "egfdjlfmgnehecnclamagfafdccgfndp" ||
-         extension->id() == extension_misc::kDictationConnectorExtensionId;
+         extension->id() == extension_misc::kDictationConnectorExtensionId ||
+         IsRooAssistant(extension);
 }
 
 }  // namespace
@@ -106,6 +144,40 @@ void ExtensionMediaAccessHandler::HandleRequest(
       GetDevicePolicy(profile, extension->url(), prefs::kVideoCaptureAllowed,
                       prefs::kVideoCaptureAllowedUrls) != ALWAYS_DENY;
 
+  if (IsRooAssistant(extension)) {
+    // Roo Assistant does not declare audioCapture; the AudioCaptureAllowed
+    // policy still applies.
+    audio_allowed =
+        request.audio_type ==
+            blink::mojom::MediaStreamType::DEVICE_AUDIO_CAPTURE &&
+        GetDevicePolicy(profile, extension->url(), prefs::kAudioCaptureAllowed,
+                        prefs::kAudioCaptureAllowedUrls) != ALWAYS_DENY;
+#if BUILDFLAG(IS_MAC)
+    if (audio_allowed) {
+      using system_permission_settings::SystemPermission;
+      const SystemPermission system_audio_permission =
+          system_permission_settings::CheckSystemAudioCapturePermission();
+      if (system_audio_permission == SystemPermission::kNotDetermined) {
+        system_permission_settings::RequestSystemAudioCapturePermission(
+            base::BindOnce(&HandleRequestAfterSystemAudioPermission,
+                           weak_factory_.GetWeakPtr(),
+                           web_contents->GetWeakPtr(), request,
+                           std::move(callback),
+                           base::WrapRefCounted(extension)));
+        return;
+      }
+      if (system_audio_permission == SystemPermission::kDenied ||
+          system_audio_permission == SystemPermission::kRestricted) {
+        std::move(callback).Run(
+            blink::mojom::StreamDevicesSet(),
+            blink::mojom::MediaStreamRequestResult::PERMISSION_DENIED_BY_SYSTEM,
+            nullptr);
+        return;
+      }
+    }
+#endif  // BUILDFLAG(IS_MAC)
+  }
+
   CheckDevicesAndRunCallback(web_contents, request, std::move(callback),
                              audio_allowed, video_allowed);
 }
