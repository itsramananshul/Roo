diff --git a/chrome/browser/resources/settings/settings_ui/settings_ui.ts b/chrome/browser/resources/settings/settings_ui/settings_ui.ts
index ab4091eb0a4a49e0eef5df309e8c2558f1f5a843..166d126eee8df208433433d63b4bd9d836a5bde7 100644
--- a/chrome/browser/resources/settings/settings_ui/settings_ui.ts
+++ b/chrome/browser/resources/settings/settings_ui/settings_ui.ts
@@ -85,6 +85,8 @@ export class SettingsUiElement extends SettingsUiElementBase {
        */
       prefs: Object,

+      rooNewLook_: Boolean,
+
       toolbarSpinnerActive_: {
         type: Boolean,
         value: false,
@@ -102,7 +104,12 @@ export class SettingsUiElement extends SettingsUiElementBase {
     };
   }

+  static get observers() {
+    return ['onRooLookChanged_(prefs.roo.appearance.look.value)'];
+  }
+
   declare prefs: Record<string, unknown>;
+  declare private rooNewLook_: boolean;
   declare private toolbarSpinnerActive_: boolean;
   declare private narrow_: boolean;
   declare private lastSearchQuery_: string;
@@ -191,6 +198,11 @@ export class SettingsUiElement extends SettingsUiElementBase {
     }
   }

+  private onRooLookChanged_(look: string) {
+    this.rooNewLook_ = look === 'new';
+    document.documentElement.toggleAttribute('roo-new-look', this.rooNewLook_);
+  }
+
   override currentRouteChanged(route: Route) {
     this.$.scrollableShadow.classList.toggle(
         'force-on', route === routes.PRIVACY_GUIDE || route.depth > 1);
