diff --git a/chrome/browser/resources/side_panel/customize_chrome/appearance.ts b/chrome/browser/resources/side_panel/customize_chrome/appearance.ts
index 9d39cccde6a0f2acabc154136afbb743200f7ec9..0102cd10442c9a465c31219750852796ae3c52fa 100644
--- a/chrome/browser/resources/side_panel/customize_chrome/appearance.ts
+++ b/chrome/browser/resources/side_panel/customize_chrome/appearance.ts
@@ -337,6 +337,15 @@ export class AppearanceElement extends AppearanceElementBase {
     this.apiProxy_.handler.setFollowDeviceTheme(e.detail);
   }
 
+  protected onFollowThemeToggleClick_(e: Event) {
+    // The toggle handles clicks on itself; clicking the row toggles it too,
+    // matching the other Customize Chrome toggle rows.
+    if (e.target instanceof Element && e.target.closest('cr-toggle')) {
+      return;
+    }
+    this.$.followThemeToggleControl.click();
+  }
+
   protected onManagedDialogClose_() {
     this.showManagedDialog_ = false;
   }
