diff --git a/chrome/browser/flag_descriptions.h b/chrome/browser/flag_descriptions.h
index 37ed204c78835763406703646ef0f97a381a136f..32b6a183ea645f0f716abd30beb85fcc5d3a8372 100644
--- a/chrome/browser/flag_descriptions.h
+++ b/chrome/browser/flag_descriptions.h
@@ -325,6 +325,18 @@ inline constexpr char kBlockingFocusWithoutUserActivationDescription[] =
     "(element.focus(), window.focus(), autofocus) from iframes unless "
     "triggered by a user gesture.";
 
+// BrowserOS: feature flags
+inline constexpr char kRooAlphaFeaturesName[] =
+    "Roo Alpha Features";
+inline constexpr char kRooAlphaFeaturesDescription[] =
+    "Enables Roo alpha features.";
+
+inline constexpr char kRooKeyboardShortcutsName[] =
+    "Roo Keyboard Shortcuts";
+inline constexpr char kRooKeyboardShortcutsDescription[] =
+    "Enables Roo keyboard shortcuts (Cmd+Shift+K, Cmd+Shift+L, "
+    "Option+A). Disable if these conflict with your keyboard layout.";
+
 inline constexpr char kBrowsingHistoryActorIntegrationM3Name[] =
     "Browsing History Actor Integration M3";
 inline constexpr char kBrowsingHistoryActorIntegrationM3Description[] =
