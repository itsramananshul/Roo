diff --git a/chrome/browser/resources/side_panel/customize_chrome/appearance.html.ts b/chrome/browser/resources/side_panel/customize_chrome/appearance.html.ts
index cb227c17cb7bd76f4a0b8f1a1c763bed5350f532..d8cbdda510867fa37fe48b9a85aec4c74fc03677 100644
--- a/chrome/browser/resources/side_panel/customize_chrome/appearance.html.ts
+++ b/chrome/browser/resources/side_panel/customize_chrome/appearance.html.ts
@@ -66,7 +66,8 @@ ${this.showManagedButton_ ? html`
 </cr-theme-color-picker>
 <hr class="sp-hr" ?hidden="${!this.showBottomDivider_}">
 <div id="followThemeToggle" class="sp-card-content"
-    ?hidden="${!this.showDeviceThemeToggle_}">
+    ?hidden="${!this.showDeviceThemeToggle_}"
+    @click="${this.onFollowThemeToggleClick_}">
   <div id="followThemeToggleTitle">$i18n{followThemeToggle}</div>
   <cr-toggle id="followThemeToggleControl" title="$i18n{followThemeToggle}"
       ?checked="${!!this.theme_ && this.theme_.followDeviceTheme}"
