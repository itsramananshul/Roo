diff --git a/chrome/browser/ui/views/extensions/extension_view_views.cc b/chrome/browser/ui/views/extensions/extension_view_views.cc
index 3c515b480a110ad657fcf3819c13f962e21f7f7e..05d2eb79b7566a83124bc6ffc738ce11d0d059a0 100644
--- a/chrome/browser/ui/views/extensions/extension_view_views.cc
+++ b/chrome/browser/ui/views/extensions/extension_view_views.cc
@@ -12,6 +12,8 @@
 #include "content/public/browser/render_frame_host.h"
 #include "content/public/browser/render_widget_host_view.h"
 #include "content/public/browser/web_contents.h"
+#include "extensions/common/constants.h"
+#include "extensions/common/extension.h"
 #include "extensions/common/mojom/view_type.mojom.h"
 #include "ui/base/cursor/cursor.h"
 #include "ui/base/metadata/metadata_impl_macros.h"
@@ -136,6 +138,18 @@ void ExtensionViewViews::OnLoaded() {
 
   SetVisible(true);
   ResizeDueToAutoResize(web_contents(), pending_preferred_size_);
+
+  // Roo: Auto-focus the Roo Assistant side panel after loading.
+  // RequestFocus() in PopulateSidePanel() fires before the RWHV exists, so
+  // re-request here.
+  const extensions::Extension* extension = host_->extension();
+  if (host_->extension_host_type() ==
+          extensions::mojom::ViewType::kExtensionSidePanel &&
+      extension && extension->id() == extensions::kRooAssistantExtensionId &&
+      extension->location() ==
+          extensions::mojom::ManifestLocation::kComponent) {
+    RequestFocus();
+  }
 }
 
 ui::Cursor ExtensionViewViews::GetCursor(const ui::MouseEvent& event) {
