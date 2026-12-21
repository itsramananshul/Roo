diff --git a/chrome/browser/ui/views/side_panel/third_party_llm/third_party_llm_panel_coordinator.h b/chrome/browser/ui/views/side_panel/third_party_llm/third_party_llm_panel_coordinator.h
new file mode 100644
index 0000000000000000000000000000000000000000..f259a17d400ad70fbdea993777fba3572aea7f2b
--- /dev/null
+++ b/chrome/browser/ui/views/side_panel/third_party_llm/third_party_llm_panel_coordinator.h
@@ -0,0 +1,318 @@
+// Copyright 2026 The Chromium Authors
+// Use of this source code is governed by a BSD-style license that can be
+// found in the LICENSE file.
+
+#ifndef CHROME_BROWSER_UI_VIEWS_SIDE_PANEL_THIRD_PARTY_LLM_THIRD_PARTY_LLM_PANEL_COORDINATOR_H_
+#define CHROME_BROWSER_UI_VIEWS_SIDE_PANEL_THIRD_PARTY_LLM_THIRD_PARTY_LLM_PANEL_COORDINATOR_H_
+
+#include <map>
+#include <optional>
+#include <string>
+
+#include "base/callback_list.h"
+#include "base/memory/raw_ptr.h"
+#include "base/memory/raw_ref.h"
+#include "base/memory/weak_ptr.h"
+#include "base/scoped_multi_source_observation.h"
+#include "base/scoped_observation.h"
+#include "base/task/cancelable_task_tracker.h"
+#include "base/timer/timer.h"
+#include "build/build_config.h"
+#include "chrome/browser/profiles/profile_observer.h"
+#include "chrome/browser/ui/browser_window/public/browser_collection_observer.h"
+#include "components/favicon/core/favicon_driver.h"
+#include "components/prefs/pref_change_registrar.h"
+#include "content/public/browser/media_stream_request.h"
+#include "content/public/browser/web_contents_delegate.h"
+#include "content/public/browser/web_contents_observer.h"
+#include "third_party/blink/public/mojom/choosers/file_chooser.mojom.h"
+#include "third_party/blink/public/mojom/mediastream/media_stream.mojom.h"
+#include "third_party/blink/public/mojom/window_features/window_features.mojom.h"
+#include "ui/accessibility/ax_node_id_forward.h"
+#include "ui/base/models/image_model.h"
+#include "ui/base/window_open_disposition.h"
+#include "ui/menus/simple_menu_model.h"
+#include "ui/views/controls/webview/unhandled_keyboard_event_handler.h"
+#include "ui/views/view_observer.h"
+#include "url/gurl.h"
+
+namespace favicon_base {
+struct FaviconImageResult;
+}  // namespace favicon_base
+
+namespace gfx {
+class Image;
+}  // namespace gfx
+
+class Profile;
+class ProfileBrowserCollection;
+class SidePanelEntryScope;
+class SidePanelRegistry;
+class TabStripModel;
+
+namespace input {
+struct NativeWebKeyboardEvent;
+}  // namespace input
+
+namespace user_prefs {
+class PrefRegistrySyncable;
+}  // namespace user_prefs
+
+namespace content {
+class FileSelectListener;
+class NavigationHandle;
+class RenderFrameHost;
+class WebContents;
+struct OpenURLParams;
+}  // namespace content
+
+namespace ui {
+struct AXNodeData;
+struct AXTreeUpdate;
+}  // namespace ui
+
+namespace image_fetcher {
+struct RequestMetadata;
+}  // namespace image_fetcher
+
+namespace network {
+class SimpleURLLoader;
+}  // namespace network
+
+namespace views {
+class ImageButton;
+class Label;
+class LabelButton;
+class MenuRunner;
+class View;
+class WebView;
+}  // namespace views
+
+// Information about an LLM provider
+struct LlmProviderInfo {
+  std::u16string name;  // Display name (e.g., "ChatGPT")
+  GURL url;            // Provider URL
+};
+
+// ThirdPartyLlmPanelCoordinator handles the creation and registration of the
+// third-party LLM SidePanelEntry.
+class ThirdPartyLlmPanelCoordinator
+    : public BrowserCollectionObserver,
+      public ProfileObserver,
+      public content::WebContentsDelegate,
+      public content::WebContentsObserver,
+      public views::ViewObserver,
+      public favicon::FaviconDriverObserver,
+      public ui::SimpleMenuModel::Delegate {
+ public:
+  ThirdPartyLlmPanelCoordinator(Profile* profile, TabStripModel* tab_strip_model);
+  ThirdPartyLlmPanelCoordinator(const ThirdPartyLlmPanelCoordinator&) = delete;
+  ThirdPartyLlmPanelCoordinator& operator=(const ThirdPartyLlmPanelCoordinator&) = delete;
+  ~ThirdPartyLlmPanelCoordinator() override;
+
+  void CreateAndRegisterEntry(SidePanelRegistry* global_registry);
+
+  // Registers user preferences
+  static void RegisterProfilePrefs(user_prefs::PrefRegistrySyncable* registry);
+
+  // Cycles to the next LLM provider
+  void CycleProvider();
+
+  Profile* GetProfile() const { return &profile_.get(); }
+  TabStripModel* GetTabStripModel() const { return &tab_strip_model_.get(); }
+  
+  // content::WebContentsDelegate:
+  bool HandleKeyboardEvent(content::WebContents* source,
+                          const input::NativeWebKeyboardEvent& event) override;
+  content::WebContents* AddNewContents(
+      content::WebContents* source,
+      std::unique_ptr<content::WebContents> new_contents,
+      const GURL& target_url,
+      WindowOpenDisposition disposition,
+      const blink::mojom::WindowFeatures& window_features,
+      bool user_gesture,
+      bool* was_blocked) override;
+  content::WebContents* OpenURLFromTab(
+      content::WebContents* source,
+      const content::OpenURLParams& params,
+      base::OnceCallback<void(content::NavigationHandle&)>
+          navigation_handle_callback) override;
+  void RunFileChooser(content::RenderFrameHost* render_frame_host,
+                      scoped_refptr<content::FileSelectListener> listener,
+                      const blink::mojom::FileChooserParams& params) override;
+  void RequestMediaAccessPermission(
+      content::WebContents* web_contents,
+      const content::MediaStreamRequest& request,
+      content::MediaResponseCallback callback) override;
+  bool CheckMediaAccessPermission(content::RenderFrameHost* render_frame_host,
+                                  const url::Origin& security_origin,
+                                  blink::mojom::MediaStreamType type) override;
+
+  // content::WebContentsObserver:
+  void DidFinishLoad(content::RenderFrameHost* render_frame_host,
+                     const GURL& validated_url) override;
+
+  void RefreshPanelScrollbars();
+
+  // views::ViewObserver:
+  void OnViewIsDeleting(views::View* observed_view) override;
+
+  // BrowserCollectionObserver:
+  void OnBrowserClosed(BrowserWindowInterface* browser) override;
+
+  // ProfileObserver:
+  void OnProfileWillBeDestroyed(Profile* profile) override;
+
+  // ui::SimpleMenuModel::Delegate:
+  void ExecuteCommand(int command_id, int event_flags) override;
+  bool GetAcceleratorForCommandId(int command_id,
+                                  ui::Accelerator* accelerator) const override;
+
+ private:
+  // Menu command IDs
+  enum MenuCommands {
+    IDC_COPY_CONTENT = 1,
+    IDC_SCREENSHOT,
+    IDC_REFRESH,
+    IDC_OPEN_IN_NEW_TAB,
+  };
+
+  std::unique_ptr<views::View> CreateThirdPartyLlmWebView(
+      SidePanelEntryScope& scope);
+
+  // The AI picker: the pill shows the current AI; ShowProviderMenu() opens the
+  // list of AIs under it.
+  ui::ImageModel GetProviderIcon(size_t index) const;
+  void UpdateProviderPill();
+  void ShowProviderMenu();
+  // Fetches the logo of a provider that history has none for (never visited).
+  // Tries /favicon.ico first, then the icon named by the site's start page.
+  void FetchProviderFavicon(size_t index);
+  void FetchProviderIconImage(size_t index,
+                              const GURL& page_url,
+                              const GURL& icon_url,
+                              bool last_try);
+  void OnProviderFaviconFetched(size_t index,
+                                const GURL& page_url,
+                                const GURL& icon_url,
+                                bool last_try,
+                                const gfx::Image& image,
+                                const image_fetcher::RequestMetadata& metadata);
+  void FetchProviderPageIcon(size_t index);
+  void OnProviderPageFetched(size_t index,
+                             const GURL& page_url,
+                             std::optional<std::string> body);
+  void OnCachedProviderFavicon(
+      size_t index,
+      const favicon_base::FaviconImageResult& result);
+
+  // favicon::FaviconDriverObserver:
+  void OnFaviconUpdated(favicon::FaviconDriver* driver,
+                        NotificationIconType icon_type,
+                        const GURL& icon_url,
+                        bool icon_url_changed,
+                        const gfx::Image& image) override;
+  void OnRefreshContent();
+  void OnOpenInNewTab();
+  void OnCopyContent();
+  void OnScreenshotContent();
+  void OnAccessibilityTreeReceived(ui::AXTreeUpdate& update);
+  void OnScreenshotCaptured(const gfx::Image& image);
+  void ExtractTextFromNodeData(
+      const ui::AXNodeData* node,
+      const std::map<ui::AXNodeID, const ui::AXNodeData*>& node_map,
+      std::u16string* output);
+  void HideFeedbackLabel();
+  void ShowOptionsMenu();
+
+  // Provider management
+  std::vector<LlmProviderInfo> GetDefaultProviders() const;
+  void LoadProvidersFromPrefs();
+  void SaveProvidersToPrefs();
+
+  // Executes the actual provider switch after all sanity checks. Should only
+  // be called on the UI thread.  Uses |provider_change_in_progress_| to avoid
+  // reentrancy.
+  void DoProviderChange(size_t new_provider_index);
+
+  // Clean up WebContents early to avoid shutdown crashes.
+  void CleanupWebContents();
+
+#if BUILDFLAG(IS_MAC)
+  // Re-runs a media request once macOS has answered the microphone prompt.
+  void OnSystemAudioCapturePermissionRequested(
+      base::WeakPtr<content::WebContents> web_contents,
+      const content::MediaStreamRequest& request,
+      content::MediaResponseCallback callback);
+#endif
+
+  const raw_ref<Profile> profile_;
+  const raw_ref<TabStripModel> tab_strip_model_;
+
+  // Provider list and current selection
+  std::vector<LlmProviderInfo> providers_;
+  size_t current_provider_index_ = 0;
+
+  // UI elements
+  raw_ptr<views::WebView> web_view_ = nullptr;
+  raw_ptr<views::LabelButton> provider_selector_ = nullptr;
+  // Each provider's logo (favicon), by index; empty until it is loaded.
+  std::vector<ui::ImageModel> provider_icons_;
+  // Start-page loads looking for a provider's icon, by provider index.
+  std::map<size_t, std::unique_ptr<network::SimpleURLLoader>>
+      provider_page_loaders_;
+  raw_ptr<views::Label> copy_feedback_label_ = nullptr;
+  raw_ptr<views::ImageButton> menu_button_ = nullptr;
+
+  // We need to own the WebContents because WebView doesn't take ownership
+  // when we call SetWebContents with externally created WebContents
+  std::unique_ptr<content::WebContents> owned_web_contents_;
+
+  base::CancelableTaskTracker favicon_tasks_;
+  base::ScopedObservation<favicon::FaviconDriver, favicon::FaviconDriverObserver>
+      favicon_observation_{this};
+  base::CallbackListSubscription web_contents_attached_subscription_;
+
+  // Store the last URL for each provider to restore state
+  std::map<size_t, GURL> last_urls_;
+  
+  // Timer for auto-hiding feedback messages
+  std::unique_ptr<base::OneShotTimer> feedback_timer_;
+  
+  // Temporary storage for page info during copy
+  std::u16string page_title_;
+  GURL page_url_;
+  
+  // Handler for unhandled keyboard events
+  views::UnhandledKeyboardEventHandler unhandled_keyboard_event_handler_;
+  
+  // Reentrancy guard to prevent nested/overlapping provider changes that can
+  // leave the AI picker and WebView out of sync.
+  bool provider_change_in_progress_ = false;
+  
+  // Observe lifetime of UI views we hold raw pointers to so that we can
+  // null-check safely after they are destroyed (e.g. when the side panel is
+  // closed). This prevents dangling pointer dereference from delayed tasks.
+  base::ScopedMultiSourceObservation<views::View, views::ViewObserver>
+      view_observation_{this};
+
+  // Observer registrations for early cleanup notifications
+  base::ScopedObservation<ProfileBrowserCollection, BrowserCollectionObserver>
+      browser_collection_observation_{this};
+  base::ScopedObservation<Profile, ProfileObserver>
+      profile_observation_{this};
+  PrefChangeRegistrar appearance_pref_registrar_;
+
+  // Menu model and runner for options menu
+  std::unique_ptr<ui::SimpleMenuModel> menu_model_;
+  std::unique_ptr<views::MenuRunner> menu_runner_;
+
+  // Menu model and runner for the AI list.
+  std::unique_ptr<ui::SimpleMenuModel> provider_menu_model_;
+  std::unique_ptr<views::MenuRunner> provider_menu_runner_;
+  
+  // Weak pointer factory for callbacks
+  base::WeakPtrFactory<ThirdPartyLlmPanelCoordinator> weak_factory_{this};
+};
+
+#endif  // CHROME_BROWSER_UI_VIEWS_SIDE_PANEL_THIRD_PARTY_LLM_THIRD_PARTY_LLM_PANEL_COORDINATOR_H_
