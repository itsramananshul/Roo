diff --git a/chrome/browser/ui/views/frame/browser_widget.cc b/chrome/browser/ui/views/frame/browser_widget.cc
index a335e2d5ccd0e9d54b0335d58642f4440b22b992..ce77b801e96bb077f8a41652ed582809a3cb6e97 100644
--- a/chrome/browser/ui/views/frame/browser_widget.cc
+++ b/chrome/browser/ui/views/frame/browser_widget.cc
@@ -14,4 +14,5 @@
 #include "chrome/browser/app_mode/app_mode_utils.h"
 #include "chrome/browser/profiles/profile.h"
+#include "chrome/browser/roo/core/roo_prefs.h"
 #include "chrome/browser/themes/custom_theme_supplier.h"
 #include "chrome/browser/themes/theme_service.h"
@@ -522,5 +523,8 @@ ui::ColorProviderKey BrowserWidget::GetColorProviderKey() const {
                                     : ui::ColorProviderKey::FrameType::kNative;
 #if BUILDFLAG(IS_WIN)
-  if (theme_service->UsingDeviceTheme() && use_custom_frame) {
+  // DWM can add an accent tint to the system frame palette. New uses the
+  // same Roo palette as other desktops, while Classic keeps the system color.
+  if (theme_service->UsingDeviceTheme() && use_custom_frame &&
+      !browseros::UsesNewLook(profile->GetPrefs())) {
     key.frame_style = ui::ColorProviderKey::FrameStyle::kSystem;
   }
