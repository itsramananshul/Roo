diff --git a/chrome/browser/chrome_content_browser_client.cc b/chrome/browser/chrome_content_browser_client.cc
index 19045777b3d811c15ba6e3f16cff859a05327b88..bdefdfb10fb1774b590d22a4ad0eb26f12ad9da0 100644
--- a/chrome/browser/chrome_content_browser_client.cc
+++ b/chrome/browser/chrome_content_browser_client.cc
@@ -308,6 +308,7 @@
 #include "components/policy/core/common/management/management_service.h"
 #include "components/policy/core/common/policy_pref_names.h"
 #include "components/pref_registry/pref_registry_syncable.h"
+#include "components/prefs/pref_change_registrar.h"
 #include "components/prefs/pref_registry_simple.h"
 #include "components/prefs/pref_service.h"
 #include "components/prefs/scoped_user_pref_update.h"
@@ -378,6 +379,7 @@
 #include "content/public/browser/weak_document_ptr.h"
 #include "content/public/browser/web_contents.h"
 #include "content/public/browser/web_contents_delegate.h"
+#include "content/public/browser/web_contents_user_data.h"
 #include "content/public/browser/web_contents_view_delegate.h"
 #include "content/public/browser/web_ui_url_loader_factory.h"
 #include "content/public/browser/webui_config_map.h"
@@ -665,6 +667,8 @@
 #endif

 #if BUILDFLAG(ENABLE_EXTENSIONS_CORE)
+#include "chrome/browser/roo/core/roo_constants.h"
+#include "chrome/browser/roo/core/roo_prefs.h"
 #include "chrome/browser/extensions/chrome_content_browser_client_extensions_part.h"
 #include "chrome/browser/extensions/chrome_extension_cookies.h"
 #include "chrome/browser/extensions/extension_util.h"
@@ -1612,7 +1616,7 @@ void ChromeContentBrowserClient::RegisterLocalStatePrefs(
 void ChromeContentBrowserClient::RegisterProfilePrefs(
     user_prefs::PrefRegistrySyncable* registry) {
   registry->RegisterBooleanPref(prefs::kDisable3DAPIs, false);
-  registry->RegisterBooleanPref(prefs::kEnableHyperlinkAuditing, true);
+  registry->RegisterBooleanPref(prefs::kEnableHyperlinkAuditing, false);
   // Register user prefs for mapping SitePerProcess and IsolateOrigins in
   // user policy in addition to the same named ones in Local State (which are
   // used for mapping the command-line flags).
@@ -4548,6 +4552,37 @@ content::TtsPlatform* ChromeContentBrowserClient::GetTtsPlatform() {
 #endif
 }

+#if BUILDFLAG(IS_WIN)
+namespace {
+
+// Preferences are live for open tabs, extension panels and provider WebViews.
+// Keep the observer with its WebContents so it cannot outlive the surface it
+// refreshes, and do not change the process-wide native scrollbar preference.
+class RooScrollbarLookObserver
+    : public content::WebContentsUserData<RooScrollbarLookObserver> {
+ private:
+  friend class content::WebContentsUserData<RooScrollbarLookObserver>;
+
+  RooScrollbarLookObserver(content::WebContents* contents, PrefService* prefs)
+      : content::WebContentsUserData<RooScrollbarLookObserver>(*contents) {
+    registrar_.Init(prefs);
+    registrar_.Add(
+        browseros::prefs::kAppearanceLook,
+        base::BindRepeating(&RooScrollbarLookObserver::Refresh,
+                            base::Unretained(this)));
+  }
+
+  void Refresh() { GetWebContents().NotifyPreferencesChanged(); }
+
+  PrefChangeRegistrar registrar_;
+  WEB_CONTENTS_USER_DATA_KEY_DECL();
+};
+
+WEB_CONTENTS_USER_DATA_KEY_IMPL(RooScrollbarLookObserver);
+
+}  // namespace
+#endif  // BUILDFLAG(IS_WIN)
+
 void ChromeContentBrowserClient::OverrideWebPreferences(
     WebContents* web_contents,
     content::SiteInstance& main_frame_site,
@@ -4852,6 +4887,14 @@ void ChromeContentBrowserClient::OverrideWebPreferences(
   web_prefs->root_scrollbar_theme_color =
       GetRootScrollbarThemeColor(web_contents);

+#if BUILDFLAG(IS_WIN)
+  if (prefs->FindPreference(browseros::prefs::kAppearanceLook)) {
+    RooScrollbarLookObserver::CreateForWebContents(web_contents, prefs);
+    web_prefs->prefer_thin_overlay_scrollbars =
+        browseros::UsesNewLook(prefs);
+  }
+#endif
+
   web_prefs->translate_service_available = TranslateService::IsAvailable(prefs);

   std::optional<ui::CaptionStyle> style =
@@ -5030,6 +5073,44 @@ bool ChromeContentBrowserClient::
              prefs.root_scrollbar_theme_color;
 }

+// Handles chrome://browseros/* URLs by rewriting to extension URLs.
+// Forward handler: chrome://browseros/ai ->
+// chrome-extension://[id]/options.html
+static bool HandleBrowserOSURL(GURL* url,
+                               content::BrowserContext* browser_context) {
+  if (!url->SchemeIs(content::kChromeUIScheme) ||
+      url->host() != browseros::kBrowserOSHost) {
+    return false;
+  }
+
+  std::string extension_url = browseros::GetBrowserOSExtensionURL(url->path());
+  if (extension_url.empty()) {
+    return false;
+  }
+
+  *url = GURL(extension_url);
+  return true;
+}
+
+// Reverse handler: chrome-extension://[id]/options.html#ai ->
+// chrome://browseros/ai This ensures the virtual URL is shown in the address
+// bar.
+static bool ReverseBrowserOSURL(GURL* url,
+                                content::BrowserContext* browser_context) {
+  if (!url->SchemeIs(extensions::kExtensionScheme)) {
+    return false;
+  }
+
+  std::string virtual_url =
+      browseros::GetBrowserOSVirtualURL(url->host(), url->path(), url->ref());
+  if (virtual_url.empty()) {
+    return false;
+  }
+
+  *url = GURL(virtual_url);
+  return true;
+}
+
 void ChromeContentBrowserClient::BrowserURLHandlerCreated(
     BrowserURLHandler* handler) {
   // The group policy NTP URL handler must be registered before the other NTP
@@ -5046,6 +5127,13 @@ void ChromeContentBrowserClient::BrowserURLHandlerCreated(
   handler->AddHandlerPair(&HandleChromeAboutAndChromeSyncRewrite,
                           BrowserURLHandler::null_handler());

+  // Handler to rewrite chrome://browseros/* to extension URLs.
+  handler->AddHandlerPair(&HandleBrowserOSURL, &ReverseBrowserOSURL);
+  // Reverse-only handler for when extension opens its URL directly
+  // (e.g., chrome.tabs.create({url: 'options.html#ai'}))
+  handler->AddHandlerPair(BrowserURLHandler::null_handler(),
+                          &ReverseBrowserOSURL);
+
 #if BUILDFLAG(IS_ANDROID)
   // Handler to rewrite chrome://newtab on Android.
   handler->AddHandlerPair(&chrome::android::HandleAndroidNativePageURL,
@@ -8131,6 +8219,22 @@ content::ContentBrowserClient::LocalNetworkAccessRequestPolicyOverride
 ChromeContentBrowserClient::ShouldOverrideLocalNetworkAccessRequestPolicy(
     content::BrowserContext* browser_context,
     const url::Origin& origin) {
+#if BUILDFLAG(ENABLE_EXTENSIONS_CORE)
+  // Allow Roo Assistant to access private networks (e.g., localhost). This
+  // lets its service worker connect to the local Roo server.
+  if (origin.scheme() == extensions::kExtensionScheme &&
+      origin.host() == extensions::kRooAssistantExtensionId) {
+    const extensions::Extension* extension =
+        extensions::ExtensionRegistry::Get(browser_context)
+            ->enabled_extensions()
+            .GetByID(origin.host());
+    if (extension && extension->location() ==
+                         extensions::mojom::ManifestLocation::kComponent) {
+      return LocalNetworkAccessRequestPolicyOverride::kForceAllow;
+    }
+  }
+#endif
+
 #if BUILDFLAG(IS_ANDROID)
   if (base::android::device_info::is_automotive()) {
     return content::ContentBrowserClient::
