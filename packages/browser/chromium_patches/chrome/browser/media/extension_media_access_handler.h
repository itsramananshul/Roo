diff --git a/chrome/browser/media/extension_media_access_handler.h b/chrome/browser/media/extension_media_access_handler.h
index 138dc5a79c46b2a8c8086efc6016b3a576e77903..0b33c62ecf4d0ec3749278b9c2c8b0c48a066285 100644
--- a/chrome/browser/media/extension_media_access_handler.h
+++ b/chrome/browser/media/extension_media_access_handler.h
@@ -5,6 +5,7 @@
 #ifndef CHROME_BROWSER_MEDIA_EXTENSION_MEDIA_ACCESS_HANDLER_H_
 #define CHROME_BROWSER_MEDIA_EXTENSION_MEDIA_ACCESS_HANDLER_H_
 
+#include "base/memory/weak_ptr.h"
 #include "chrome/browser/media/media_access_handler.h"
 
 // MediaAccessHandler for extension capturing requests.
@@ -26,6 +27,9 @@ class ExtensionMediaAccessHandler : public MediaAccessHandler {
                      const content::MediaStreamRequest& request,
                      content::MediaResponseCallback callback,
                      const extensions::Extension* extension) override;
+
+ private:
+  base::WeakPtrFactory<ExtensionMediaAccessHandler> weak_factory_{this};
 };
 
 #endif  // CHROME_BROWSER_MEDIA_EXTENSION_MEDIA_ACCESS_HANDLER_H_
