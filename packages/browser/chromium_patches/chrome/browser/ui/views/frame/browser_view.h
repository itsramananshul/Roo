diff --git a/chrome/browser/ui/views/frame/browser_view.h b/chrome/browser/ui/views/frame/browser_view.h
index d786fede5da896d28046083eeca53e429d9df975..35eba981d5fa6664eaea21f9e55404f01bcdbc19 100644
--- a/chrome/browser/ui/views/frame/browser_view.h
+++ b/chrome/browser/ui/views/frame/browser_view.h
@@ -13,6 +13,8 @@

 #include "base/callback_list.h"
 #include "base/containers/enum_set.h"
+#include "base/files/file_path.h"
+#include "base/functional/callback.h"
 #include "base/gtest_prod_util.h"
 #include "base/memory/raw_ptr.h"
 #include "base/scoped_observation.h"
@@ -52,6 +54,7 @@
 #include "content/public/browser/web_contents.h"
 #include "content/public/browser/web_contents_observer.h"
 #include "third_party/blink/public/common/permissions/permission_utils.h"
+#include "third_party/skia/include/core/SkColor.h"
 #include "ui/base/accelerators/accelerator.h"
 #include "ui/base/identifier/typed_identifier.h"
 #include "ui/base/metadata/metadata_header_macros.h"
@@ -607,6 +610,12 @@ class BrowserView : public BrowserWindow,
       override;
   web_modal::WebContentsModalDialogHost* GetWebContentsModalDialogHostFor(
       content::WebContents* web_contents) override;
+  bool SwitchRooProfile(int direction);
+  void SwitchRooProfileTo(
+      const base::FilePath& path,
+      base::OnceCallback<void(BrowserWindowInterface*)> callback = {});
+  SkColor GetRooProfileChromeColor(bool toolbar, SkColor target) const;
+
   void ShowAvatarBubbleFromAvatarButton(bool is_source_accelerator) override;
   void MaybeShowProfileSwitchIPH() override;
   void MaybeShowSupervisedUserProfileSignInIPH() override;
@@ -1299,5 +1308,9 @@ class BrowserView : public BrowserWindow,
   // jankiness.
   bool in_process_fullscreen_ = false;

+  class RooProfileColorTransition;
+  std::unique_ptr<RooProfileColorTransition> roo_profile_color_transition_;
+  void ScheduleRooProfileChromePaint();
+
   // The runner used for displaying tab-loading animations.
   std::unique_ptr<gfx::AnimationRunner> loading_animation_;
