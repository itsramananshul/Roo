diff --git a/chrome/browser/ui/views/side_panel/third_party_llm/third_party_llm_panel_coordinator.cc b/chrome/browser/ui/views/side_panel/third_party_llm/third_party_llm_panel_coordinator.cc
new file mode 100644
index 0000000000000000000000000000000000000000..ffa92390e4a867a36fddb20e35b15c4cedb37369
--- /dev/null
+++ b/chrome/browser/ui/views/side_panel/third_party_llm/third_party_llm_panel_coordinator.cc
@@ -0,0 +1,1689 @@
+// Copyright 2024 The Chromium Authors
+// Use of this source code is governed by a BSD-style license that can be
+// found in the LICENSE file.
+
+#include "chrome/browser/ui/views/side_panel/third_party_llm/third_party_llm_panel_coordinator.h"
+
+#include <algorithm>
+#include <memory>
+#include <utility>
+#include <vector>
+
+#include "base/check.h"
+#include "base/check_deref.h"
+#include "base/functional/bind.h"
+#include "base/functional/callback.h"
+#include "base/strings/string_split.h"
+#include "base/strings/string_util.h"
+#include "base/strings/utf_string_conversions.h"
+#include "base/task/sequenced_task_runner.h"
+#include "base/timer/timer.h"
+#include "build/build_config.h"
+#include "chrome/app/chrome_command_ids.h"
+#include "chrome/app/vector_icons/vector_icons.h"
+#include "chrome/browser/favicon/favicon_service_factory.h"
+#include "chrome/browser/favicon/favicon_utils.h"
+#include "chrome/browser/file_select_helper.h"
+#include "chrome/browser/image_fetcher/image_fetcher_service_factory.h"
+#include "chrome/browser/media/webrtc/media_capture_devices_dispatcher.h"
+#include "chrome/browser/profiles/profile.h"
+#include "chrome/browser/profiles/profile_key.h"
+#include "chrome/browser/roo/core/roo_prefs.h"
+#include "chrome/browser/ui/accelerator_table.h"
+#include "chrome/browser/ui/browser.h"
+#include "chrome/browser/ui/browser_commands.h"
+#include "chrome/browser/ui/browser_tabstrip.h"
+#include "chrome/browser/ui/browser_window.h"
+#include "chrome/browser/ui/browser_window/public/browser_window_features.h"
+#include "chrome/browser/ui/browser_window/public/browser_window_interface.h"
+#include "chrome/browser/ui/browser_window/public/browser_window_interface_iterator.h"
+#include "chrome/browser/ui/browser_window/public/profile_browser_collection.h"
+#include "chrome/browser/ui/chrome_pages.h"
+#include "chrome/browser/ui/color/chrome_color_id.h"
+#include "chrome/browser/ui/navigator/browser_navigator.h"
+#include "chrome/browser/ui/navigator/browser_navigator_params.h"
+#include "chrome/browser/ui/side_panel/side_panel_entry.h"
+#include "chrome/browser/ui/side_panel/side_panel_entry_id.h"
+#include "chrome/browser/ui/side_panel/side_panel_registry.h"
+#include "chrome/browser/ui/side_panel/side_panel_ui.h"
+#include "chrome/browser/ui/tabs/tab_strip_model.h"
+#include "chrome/browser/ui/views/chrome_layout_provider.h"
+#include "chrome/browser/ui/views/side_panel/third_party_llm/third_party_llm_view.h"
+#include "chrome/grit/generated_resources.h"
+#include "components/favicon/core/favicon_service.h"
+#include "components/favicon_base/favicon_types.h"
+#include "components/image_fetcher/core/image_fetcher.h"
+#include "components/image_fetcher/core/image_fetcher_service.h"
+#include "components/image_fetcher/core/request_metadata.h"
+#include "components/input/native_web_keyboard_event.h"
+#include "components/pref_registry/pref_registry_syncable.h"
+#include "components/prefs/pref_service.h"
+#include "components/user_prefs/user_prefs.h"
+#include "components/vector_icons/vector_icons.h"
+#include "components/viz/common/frame_sinks/copy_output_result.h"
+#include "content/public/browser/browser_accessibility_state.h"
+#include "content/public/browser/file_select_listener.h"
+#include "content/public/browser/navigation_controller.h"
+#include "content/public/browser/navigation_entry.h"
+#include "content/public/browser/navigation_handle.h"
+#include "content/public/browser/page_navigator.h"
+#include "content/public/browser/render_frame_host.h"
+#include "content/public/browser/render_widget_host_view.h"
+#include "content/public/browser/storage_partition.h"
+#include "content/public/browser/web_contents.h"
+#include "net/traffic_annotation/network_traffic_annotation.h"
+#include "services/network/public/cpp/resource_request.h"
+#include "services/network/public/cpp/shared_url_loader_factory.h"
+#include "services/network/public/cpp/simple_url_loader.h"
+#include "third_party/blink/public/common/mediastream/media_stream_request.h"
+#include "third_party/re2/src/re2/re2.h"
+#include "third_party/skia/include/core/SkBitmap.h"
+#include "ui/accessibility/ax_enums.mojom.h"
+#include "ui/accessibility/ax_node.h"
+#include "ui/accessibility/ax_node_data.h"
+#include "ui/accessibility/ax_tree_update.h"
+#include "ui/base/accelerators/accelerator.h"
+#include "ui/base/clipboard/clipboard.h"
+#include "ui/base/clipboard/scoped_clipboard_writer.h"
+#include "ui/base/l10n/l10n_util.h"
+#include "ui/base/metadata/metadata_impl_macros.h"
+#include "ui/base/mojom/menu_source_type.mojom.h"
+#include "ui/color/color_provider.h"
+#include "ui/gfx/canvas.h"
+#include "ui/gfx/codec/png_codec.h"
+#include "ui/gfx/favicon_size.h"
+#include "ui/gfx/geometry/rounded_corners_f.h"
+#include "ui/gfx/image/image.h"
+#include "ui/gfx/image/image_skia_operations.h"
+#include "ui/gfx/paint_vector_icon.h"
+#include "ui/views/accessibility/view_accessibility.h"
+#include "ui/views/background.h"
+#include "ui/views/border.h"
+#include "ui/views/controls/button/image_button.h"
+#include "ui/views/controls/button/image_button_factory.h"
+#include "ui/views/controls/button/label_button.h"
+#include "ui/views/controls/highlight_path_generator.h"
+#include "ui/views/controls/label.h"
+#include "ui/views/controls/menu/menu_runner.h"
+#include "ui/views/controls/native/native_view_host.h"
+#include "ui/views/controls/webview/webview.h"
+#include "ui/views/layout/box_layout.h"
+#include "ui/views/layout/flex_layout.h"
+#include "ui/views/vector_icons.h"
+#include "ui/views/view_class_properties.h"
+#include "url/origin.h"
+
+#if BUILDFLAG(IS_MAC)
+#include "chrome/browser/permissions/system/system_media_capture_permissions_mac.h"
+#endif
+
+namespace {
+
+// Preference names
+const char kThirdPartyLlmProvidersPref[] = "roo.third_party_llm.providers";
+const char kThirdPartyLlmSelectedProviderPref[] =
+    "roo.third_party_llm.selected_provider";
+
+constexpr int kPanelPadding = 10;
+constexpr int kPillRadius = 18;
+constexpr int kCardRadius = 18;
+constexpr int kBorderWidth = 1;
+constexpr int kActionButtonSize = 32;
+constexpr int kActionIconSize = 16;
+constexpr int kChevronSize = 14;
+
+void SetPillAppearance(views::View* view, int radius) {
+  view->SetBackground(
+      views::CreatePillBackground(kColorRooAiChatPillBackground, kBorderWidth));
+  view->SetBorder(views::CreateRoundedRectBorder(kBorderWidth, radius,
+                                                 kColorRooAiChatPillBorder));
+}
+
+std::unique_ptr<views::ImageButton> CreateChatButton(
+    base::RepeatingClosure callback,
+    const gfx::VectorIcon& icon,
+    std::u16string accessible_name,
+    std::u16string tooltip) {
+  auto button = views::CreateVectorImageButtonWithNativeTheme(
+      std::move(callback), icon, kActionIconSize, ui::kColorIcon,
+      ui::kColorIconDisabled, kColorRooAiChatIcon);
+  button->SetPreferredSize(gfx::Size(kActionButtonSize, kActionButtonSize));
+  button->SetTooltipText(std::move(tooltip));
+  button->GetViewAccessibility().SetName(std::move(accessible_name));
+  views::InstallCircleHighlightPathGenerator(button.get());
+  return button;
+}
+
+std::unique_ptr<views::Label> CreateShortcutLabel(std::u16string text) {
+  auto label = std::make_unique<views::Label>(std::move(text));
+  label->SetEnabledColor(ui::kColorLabelForegroundSecondary);
+  label->SetFontList(label->font_list().DeriveWithSizeDelta(-1));
+  label->SetSubpixelRenderingEnabled(false);
+  return label;
+}
+
+bool IsRestorableProviderUrl(const GURL& url) {
+  return url.is_valid() && url.SchemeIsHTTPOrHTTPS();
+}
+
+// Returns the first <link rel="icon"> in `html` that the image decoder can
+// read (so not SVG), resolved against `base_url`. Empty if there is none.
+GURL FindPageIconUrl(std::string_view html, const GURL& base_url) {
+  static const LazyRE2 kLinkTag = {R"((?i)(<link\b[^>]*>))"};
+  static const LazyRE2 kAttribute = {
+      R"re((?i)([a-z-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))re"};
+  std::string_view input = html;
+  std::string_view tag;
+  while (RE2::FindAndConsume(&input, *kLinkTag, &tag)) {
+    std::string rel, href, type;
+    std::string_view attributes = tag;
+    std::string name, double_quoted, single_quoted, unquoted;
+    while (RE2::FindAndConsume(&attributes, *kAttribute, &name, &double_quoted,
+                               &single_quoted, &unquoted)) {
+      std::string value = !double_quoted.empty()   ? double_quoted
+                          : !single_quoted.empty() ? single_quoted
+                                                   : unquoted;
+      name = base::ToLowerASCII(name);
+      if (name == "rel") {
+        rel = base::ToLowerASCII(value);
+      } else if (name == "href") {
+        href = value;
+      } else if (name == "type") {
+        type = base::ToLowerASCII(value);
+      }
+    }
+    const std::vector<std::string_view> rel_tokens = base::SplitStringPiece(
+        rel, " \t\n", base::TRIM_WHITESPACE, base::SPLIT_WANT_NONEMPTY);
+    if (href.empty() || !std::ranges::contains(rel_tokens, "icon") ||
+        type.find("svg") != std::string::npos) {
+      continue;
+    }
+    base::ReplaceSubstringsAfterOffset(&href, 0, "&amp;", "&");
+    const GURL url = base_url.Resolve(href);
+    if (url.is_valid() && url.SchemeIsHTTPOrHTTPS() &&
+        !base::EndsWith(url.path(), ".svg",
+                        base::CompareCase::INSENSITIVE_ASCII)) {
+      return url;
+    }
+  }
+  return GURL();
+}
+
+// Menu command IDs for the AI list start here: one per provider, by index.
+constexpr int kProviderCommandBase = 1000;
+constexpr int kPinAiChatCommand = 999;
+
+// The Chat panel's AI picker: a pill with the current AI's logo, its name and
+// a chevron. Clicking it opens the list of AIs (see ShowProviderMenu()).
+class LlmProviderPill : public views::LabelButton {
+  METADATA_HEADER(LlmProviderPill, views::LabelButton)
+
+ public:
+  LlmProviderPill(PressedCallback callback, bool compact)
+      : LabelButton(std::move(callback)),
+        radius_(compact ? 13 : kPillRadius),
+        chevron_size_(compact ? 11 : kChevronSize),
+        trailing_pad_(compact ? 7 : 12) {
+    SetImageLabelSpacing(compact ? 6 : 8);
+    if (compact) {
+      label()->SetFontList(label()->font_list().DeriveWithSizeDelta(-2));
+    }
+    SetBackground(views::CreatePillBackground(kColorRooAiChatPillBackground,
+                                              kBorderWidth));
+    SetBorder(views::CreatePaddedBorder(
+        views::CreateRoundedRectBorder(kBorderWidth, radius_,
+                                       kColorRooAiChatPillBorder),
+        gfx::Insets::TLBR(0, compact ? 7 : 10, 0,
+                          chevron_size_ + trailing_pad_ + 3)));
+    views::InstallRoundRectHighlightPathGenerator(this, gfx::Insets(),
+                                                  radius_);
+  }
+
+  gfx::Size CalculatePreferredSize(
+      const views::SizeBounds& available_size) const override {
+    gfx::Size size = LabelButton::CalculatePreferredSize(available_size);
+    size.set_height(std::max(size.height(), 2 * radius_));
+    return size;
+  }
+
+  void PaintButtonContents(gfx::Canvas* canvas) override {
+    LabelButton::PaintButtonContents(canvas);
+    const gfx::ImageSkia chevron = gfx::CreateVectorIcon(
+        vector_icons::kExpandMoreOldIcon, chevron_size_,
+        GetColorProvider()->GetColor(ui::kColorIcon));
+    const int x = width() - chevron_size_ - trailing_pad_;
+    canvas->DrawImageInt(chevron, GetMirroredXWithWidthInView(x, chevron_size_),
+                         (height() - chevron_size_) / 2);
+  }
+
+ private:
+  const int radius_;
+  const int chevron_size_;
+  const int trailing_pad_;
+};
+
+BEGIN_METADATA(LlmProviderPill)
+END_METADATA
+
+}  // namespace
+
+ThirdPartyLlmPanelCoordinator::ThirdPartyLlmPanelCoordinator(
+    Profile* profile,
+    TabStripModel* tab_strip_model)
+    : profile_(CHECK_DEREF(profile)),
+      tab_strip_model_(CHECK_DEREF(tab_strip_model)),
+      feedback_timer_(std::make_unique<base::OneShotTimer>()) {
+  // Register for early cleanup notifications
+  browser_collection_observation_.Observe(
+      ProfileBrowserCollection::GetForProfile(profile));
+  profile_observation_.Observe(&profile_.get());
+
+  // Load providers from preferences
+  LoadProvidersFromPrefs();
+}
+
+ThirdPartyLlmPanelCoordinator::~ThirdPartyLlmPanelCoordinator() {
+  // Destructor should be minimal - cleanup already done in observer methods
+  // The ScopedObservation objects will automatically unregister
+}
+
+void ThirdPartyLlmPanelCoordinator::CreateAndRegisterEntry(
+    SidePanelRegistry* global_registry) {
+  auto entry = std::make_unique<SidePanelEntry>(
+      SidePanelEntry::Key(SidePanelEntry::Id::kThirdPartyLlm),
+      base::BindRepeating(
+          &ThirdPartyLlmPanelCoordinator::CreateThirdPartyLlmWebView,
+          base::Unretained(this)),
+      base::RepeatingCallback<int()>());
+
+  global_registry->Register(std::move(entry));
+}
+
+std::unique_ptr<views::View>
+ThirdPartyLlmPanelCoordinator::CreateThirdPartyLlmWebView(
+    SidePanelEntryScope& scope) {
+  // Save current state before reloading preferences
+  size_t previous_size = providers_.size();
+  if (owned_web_contents_) {
+    GURL current_url = owned_web_contents_->GetURL();
+    if (current_url.is_valid()) {
+      if (IsRestorableProviderUrl(current_url)) {
+        last_urls_[current_provider_index_] = current_url;
+      }
+    }
+  }
+
+  // Reload providers from preferences.
+  favicon_tasks_.TryCancelAll();
+  LoadProvidersFromPrefs();
+
+  // If provider list size changed, reset to first provider for safety
+  // This handles providers being added/removed while panel was closed
+  if (providers_.size() != previous_size) {
+    LOG(INFO) << "[roo] Provider list size changed from " << previous_size
+              << " to " << providers_.size() << ", resetting to first provider";
+    current_provider_index_ = 0;
+    if (PrefService* prefs = GetProfile()->GetPrefs()) {
+      prefs->SetInteger(kThirdPartyLlmSelectedProviderPref, 0);
+    }
+  }
+
+  // Cancel any pending timer callbacks before resetting UI pointers
+  if (feedback_timer_ && feedback_timer_->IsRunning()) {
+    feedback_timer_->Stop();
+  }
+
+  // Reset UI pointers when creating new view
+  web_view_ = nullptr;
+  provider_selector_ = nullptr;
+  copy_feedback_label_ = nullptr;
+  menu_button_ = nullptr;
+
+  // Stop observing any previous views to prevent dangling observations.
+  view_observation_.RemoveAllObservations();
+
+  const bool compact = browseros::UsesNewLook(GetProfile()->GetPrefs());
+  const int card_radius = compact ? 8 : kCardRadius;
+  auto container = std::make_unique<ThirdPartyLlmView>();
+  container->SetBackground(
+      views::CreateSolidBackground(compact ? kColorRooNewAiPanel
+                                           : kColorRooAiChatBackground));
+  container->SetLayoutManager(std::make_unique<views::FlexLayout>())
+      ->SetOrientation(views::LayoutOrientation::kVertical)
+      .SetCrossAxisAlignment(views::LayoutAlignment::kStretch);
+
+  auto* header_container =
+      container->AddChildView(std::make_unique<views::View>());
+  header_container->SetLayoutManager(std::make_unique<views::BoxLayout>(
+      views::BoxLayout::Orientation::kVertical,
+      gfx::Insets::TLBR(compact ? 9 : 3, kPanelPadding,
+                        compact ? 7 : 10, kPanelPadding), 4));
+
+  auto* header =
+      header_container->AddChildView(std::make_unique<views::View>());
+  header->SetLayoutManager(std::make_unique<views::FlexLayout>())
+      ->SetCrossAxisAlignment(views::LayoutAlignment::kCenter)
+      .SetDefault(views::kMarginsKey, gfx::Insets().set_right(6))
+      .SetIgnoreDefaultMainAxisMargins(true);
+
+  provider_icons_.assign(providers_.size(), ui::ImageModel());
+  provider_selector_ = header->AddChildView(std::make_unique<LlmProviderPill>(
+      base::BindRepeating(&ThirdPartyLlmPanelCoordinator::ShowProviderMenu,
+                          weak_factory_.GetWeakPtr()),
+      compact));
+  UpdateProviderPill();
+  provider_selector_->SetTooltipText(u"Choose AI");
+  provider_selector_->GetViewAccessibility().SetName(u"Choose AI");
+  provider_selector_->SetProperty(
+      views::kFlexBehaviorKey,
+      views::FlexSpecification(views::MinimumFlexSizeRule::kScaleToZero,
+                               views::MaximumFlexSizeRule::kPreferred));
+  view_observation_.AddObservation(provider_selector_);
+
+  if (auto* favicon_service = FaviconServiceFactory::GetForProfile(
+          GetProfile(), ServiceAccessType::IMPLICIT_ACCESS)) {
+    for (size_t i = 0; i < providers_.size(); ++i) {
+      favicon_service->GetFaviconImageForPageURL(
+          providers_[i].url,
+          base::BindOnce(
+              &ThirdPartyLlmPanelCoordinator::OnCachedProviderFavicon,
+              weak_factory_.GetWeakPtr(), i),
+          &favicon_tasks_);
+    }
+  }
+
+  // Flex only horizontally: the two-argument FlexSpecification is unbounded
+  // in both axes, which made this spacer as tall as the panel and left the
+  // provider WebView below it with no height.
+  auto* spacer = header->AddChildView(std::make_unique<views::View>());
+  spacer->SetProperty(
+      views::kFlexBehaviorKey,
+      views::FlexSpecification(views::LayoutOrientation::kHorizontal,
+                               views::MinimumFlexSizeRule::kScaleToZero,
+                               views::MaximumFlexSizeRule::kUnbounded)
+          .WithOrder(2));
+  spacer->SetProperty(views::kMarginsKey, gfx::Insets());
+
+  if (!compact) {
+    auto* actions = header->AddChildView(std::make_unique<views::View>());
+    SetPillAppearance(actions, kPillRadius);
+    actions->SetLayoutManager(std::make_unique<views::BoxLayout>(
+        views::BoxLayout::Orientation::kHorizontal, gfx::Insets(1)));
+    actions->AddChildView(CreateChatButton(
+        base::BindRepeating(&ThirdPartyLlmPanelCoordinator::OnCopyContent,
+                            weak_factory_.GetWeakPtr()),
+        vector_icons::kContentCopyIcon, u"Copy page content",
+        u"Copy main page content to clipboard"));
+    actions->AddChildView(CreateChatButton(
+        base::BindRepeating(&ThirdPartyLlmPanelCoordinator::OnScreenshotContent,
+                            weak_factory_.GetWeakPtr()),
+        kPhotoCameraIcon, u"Take screenshot",
+        u"Capture visible page screenshot to clipboard"));
+    actions->AddChildView(CreateChatButton(
+        base::BindRepeating(&ThirdPartyLlmPanelCoordinator::OnRefreshContent,
+                            weak_factory_.GetWeakPtr()),
+        vector_icons::kReloadCustomIcon, u"Refresh",
+        u"Reload default page for current provider"));
+    actions->AddChildView(CreateChatButton(
+        base::BindRepeating(&ThirdPartyLlmPanelCoordinator::OnOpenInNewTab,
+                            weak_factory_.GetWeakPtr()),
+        kOpenInNewIcon, u"Open in new tab", u"Open in new tab"));
+  }
+
+  menu_button_ = header->AddChildView(CreateChatButton(
+      base::BindRepeating(&ThirdPartyLlmPanelCoordinator::ShowOptionsMenu,
+                          weak_factory_.GetWeakPtr()),
+      views::kMoreHorizIcon, u"More options", u"More options"));
+  if (compact) {
+    menu_button_->SetPreferredSize(gfx::Size(26, 26));
+  } else {
+    SetPillAppearance(menu_button_, kActionButtonSize / 2);
+  }
+  view_observation_.AddObservation(menu_button_);
+
+  copy_feedback_label_ =
+      header_container->AddChildView(CreateShortcutLabel(u""));
+  copy_feedback_label_->SetVisible(false);
+  view_observation_.AddObservation(copy_feedback_label_);
+
+  web_view_ =
+      container->AddChildView(std::make_unique<views::WebView>(GetProfile()));
+  // The page runs to the bottom of the panel, with the same inset as the sides.
+  web_view_->SetProperty(views::kMarginsKey,
+                         gfx::Insets::TLBR(0, kPanelPadding, kPanelPadding,
+                                           kPanelPadding));
+  web_view_->SetBackground(views::CreateRoundedRectBackground(
+      compact ? kColorRooNewAiPaper : kColorRooAiChatCardBackground,
+      card_radius, kBorderWidth));
+  web_view_->SetBorder(views::CreateRoundedRectBorder(
+      kBorderWidth, card_radius, compact ? kColorRooNewAiBorder
+                                          : kColorRooAiChatCardBorder));
+  web_view_->SetProperty(
+      views::kFlexBehaviorKey,
+      views::FlexSpecification(views::MinimumFlexSizeRule::kScaleToZero,
+                               views::MaximumFlexSizeRule::kUnbounded));
+  web_contents_attached_subscription_ =
+      web_view_->AddWebContentsAttachedCallback(
+          base::BindRepeating([](int radius, views::WebView* web_view) {
+            web_view->holder()->SetNativeViewCornerRadii(
+                gfx::RoundedCornersF(radius - kBorderWidth));
+          }, card_radius));
+
+  // Observe UI elements so we can reset pointers when they are destroyed.
+  view_observation_.AddObservation(web_view_);
+
+  // Create WebContents if we don't have one yet
+  if (!owned_web_contents_) {
+    content::WebContents::CreateParams params(GetProfile());
+    owned_web_contents_ = content::WebContents::Create(params);
+
+    // Set this as the delegate to handle keyboard events
+    owned_web_contents_->SetDelegate(this);
+    favicon::CreateContentFaviconDriverForWebContents(owned_web_contents_.get());
+    favicon_observation_.Observe(
+        favicon::ContentFaviconDriver::FromWebContents(owned_web_contents_.get()));
+  }
+
+  // Navigate to initial provider (use last URL if available)
+  GURL provider_url;
+  if (current_provider_index_ < providers_.size()) {
+    auto it = last_urls_.find(current_provider_index_);
+    if (it != last_urls_.end()) {
+      if (IsRestorableProviderUrl(it->second)) {
+        provider_url = it->second;
+      }
+    } else {
+      provider_url = providers_[current_provider_index_].url;
+    }
+  }
+
+  if (provider_url.is_valid()) {
+    owned_web_contents_->GetController().LoadURL(
+        provider_url, content::Referrer(), ui::PAGE_TRANSITION_AUTO_TOPLEVEL,
+        std::string());
+  }
+
+  // Set the WebContents in the WebView (WebView does NOT take ownership)
+  // We pass the raw pointer but retain ownership via owned_web_contents_
+  web_view_->SetWebContents(owned_web_contents_.get());
+  web_view_->SetVisible(true);
+
+  // Tell our custom container about the WebView for proper cleanup
+  container->SetWebView(web_view_);
+
+  // Observe the WebContents
+  Observe(owned_web_contents_.get());
+
+  // Enable focus for the WebView to handle keyboard events properly
+  web_view_->SetFocusBehavior(views::View::FocusBehavior::ALWAYS);
+
+  // Allow accelerators (keyboard shortcuts) to be processed
+  web_view_->set_allow_accelerators(true);
+
+  return container;
+}
+
+void ThirdPartyLlmPanelCoordinator::OnCachedProviderFavicon(
+    size_t index,
+    const favicon_base::FaviconImageResult& result) {
+  if (!provider_selector_ || index >= provider_icons_.size()) {
+    return;
+  }
+  if (result.image.IsEmpty()) {
+    // Not visited yet, so history has no logo. Fetch the site's own icon so
+    // the AI list shows real logos from the start.
+    FetchProviderFavicon(index);
+    return;
+  }
+  // A live update may have arrived while the history lookup was running.
+  if (provider_icons_[index].IsEmpty()) {
+    provider_icons_[index] = ui::ImageModel::FromImage(result.image);
+    UpdateProviderPill();
+  }
+}
+
+void ThirdPartyLlmPanelCoordinator::OnFaviconUpdated(
+    favicon::FaviconDriver* driver,
+    favicon::FaviconDriverObserver::NotificationIconType icon_type,
+    const GURL& icon_url,
+    bool icon_url_changed,
+    const gfx::Image& image) {
+  if (!provider_selector_ || current_provider_index_ >= providers_.size() ||
+      icon_type != favicon::FaviconDriverObserver::NON_TOUCH_16_DIP ||
+      image.IsEmpty()) {
+    return;
+  }
+  // During navigation the favicon driver can still report the previous page.
+  // Accept the provider's own pages and redirects from its configured URL.
+  const GURL& provider_url = providers_[current_provider_index_].url;
+  auto& navigation = owned_web_contents_->GetController();
+  const auto* entry = navigation.GetLastCommittedEntry();
+  if (!entry || navigation.GetPendingEntry() ||
+      (!url::Origin::Create(provider_url).IsSameOriginWith(entry->GetURL()) &&
+       entry->GetOriginalRequestURL() != provider_url)) {
+    return;
+  }
+  if (current_provider_index_ >= provider_icons_.size()) {
+    return;
+  }
+  provider_icons_[current_provider_index_] = ui::ImageModel::FromImage(image);
+  UpdateProviderPill();
+}
+
+std::vector<LlmProviderInfo> ThirdPartyLlmPanelCoordinator::GetDefaultProviders() const {
+  std::vector<LlmProviderInfo> defaults;
+  defaults.push_back({u"ChatGPT", GURL("https://chatgpt.com")});
+  defaults.push_back({u"Claude", GURL("https://claude.ai")});
+  defaults.push_back({u"Grok", GURL("https://grok.com")});
+  defaults.push_back({u"Gemini", GURL("https://gemini.google.com")});
+  defaults.push_back({u"Perplexity", GURL("https://www.perplexity.ai")});
+  return defaults;
+}
+
+void ThirdPartyLlmPanelCoordinator::LoadProvidersFromPrefs() {
+  PrefService* prefs = GetProfile()->GetPrefs();
+  if (!prefs) {
+    LOG(ERROR) << "[roo] Failed to get PrefService";
+    providers_ = GetDefaultProviders();
+    return;
+  }
+
+  const base::ListValue& providers_list = prefs->GetList(kThirdPartyLlmProvidersPref);
+
+  providers_.clear();
+
+  if (!providers_list.empty()) {
+    for (const base::Value& item : providers_list) {
+      if (!item.is_dict()) {
+        LOG(WARNING) << "[roo] Invalid provider entry (not a dict), skipping";
+        continue;
+      }
+
+      const std::string* name = item.GetDict().FindString("name");
+      const std::string* url = item.GetDict().FindString("url");
+
+      if (!name || name->empty()) {
+        LOG(WARNING) << "[roo] Provider missing name, skipping";
+        continue;
+      }
+
+      if (!url || url->empty()) {
+        LOG(WARNING) << "[roo] Provider missing URL, skipping";
+        continue;
+      }
+
+      GURL provider_url(*url);
+      if (!provider_url.is_valid()) {
+        LOG(WARNING) << "[roo] Invalid provider URL: " << *url;
+        continue;
+      }
+
+      providers_.push_back({base::UTF8ToUTF16(*name), provider_url});
+    }
+  }
+
+  // If no valid providers loaded, use defaults
+  if (providers_.empty()) {
+    LOG(INFO) << "[roo] No providers in prefs, using defaults";
+    providers_ = GetDefaultProviders();
+    SaveProvidersToPrefs();
+  }
+
+  // Load selected provider index
+  int selected_index = prefs->GetInteger(kThirdPartyLlmSelectedProviderPref);
+  if (selected_index < 0 || static_cast<size_t>(selected_index) >= providers_.size()) {
+    LOG(WARNING) << "[roo] Invalid selected provider index: " << selected_index
+                 << ", resetting to 0";
+    current_provider_index_ = 0;
+    prefs->SetInteger(kThirdPartyLlmSelectedProviderPref, 0);
+  } else {
+    current_provider_index_ = static_cast<size_t>(selected_index);
+  }
+}
+
+void ThirdPartyLlmPanelCoordinator::SaveProvidersToPrefs() {
+  PrefService* prefs = GetProfile()->GetPrefs();
+  if (!prefs) {
+    LOG(ERROR) << "[roo] Failed to get PrefService for saving";
+    return;
+  }
+
+  base::ListValue providers_list;
+
+  for (const auto& provider : providers_) {
+    base::DictValue provider_dict;
+    provider_dict.Set("name", base::UTF16ToUTF8(provider.name));
+    provider_dict.Set("url", provider.url.spec());
+    providers_list.Append(std::move(provider_dict));
+  }
+
+  prefs->SetList(kThirdPartyLlmProvidersPref, std::move(providers_list));
+}
+
+void ThirdPartyLlmPanelCoordinator::DoProviderChange(size_t new_provider_index) {
+  // Prevent re-entrancy and overlapping updates.
+  if (provider_change_in_progress_ || new_provider_index == current_provider_index_)
+    return;
+
+  if (new_provider_index >= providers_.size()) {
+    LOG(ERROR) << "[roo] Invalid provider index: " << new_provider_index;
+    return;
+  }
+
+  provider_change_in_progress_ = true;
+
+
+  if (owned_web_contents_) {
+    GURL current_url = owned_web_contents_->GetURL();
+    if (current_url.is_valid()) {
+      if (IsRestorableProviderUrl(current_url)) {
+        last_urls_[current_provider_index_] = current_url;
+      }
+    }
+  }
+
+  current_provider_index_ = new_provider_index;
+  UpdateProviderPill();
+
+  // Persist preference.
+  if (PrefService* prefs = GetProfile()->GetPrefs()) {
+    prefs->SetInteger(kThirdPartyLlmSelectedProviderPref, static_cast<int>(current_provider_index_));
+  }
+
+  // Determine URL to load.
+  GURL provider_url;
+  auto it = last_urls_.find(current_provider_index_);
+  if (it != last_urls_.end()) {
+    if (IsRestorableProviderUrl(it->second)) {
+      provider_url = it->second;
+    }
+  }
+  if (!provider_url.is_valid()) {
+    provider_url = providers_[current_provider_index_].url;
+  }
+
+  if (owned_web_contents_) {
+    owned_web_contents_->GetController().LoadURL(
+        provider_url, content::Referrer(), ui::PAGE_TRANSITION_AUTO_TOPLEVEL, std::string());
+  }
+
+  provider_change_in_progress_ = false;
+}
+
+void ThirdPartyLlmPanelCoordinator::OnRefreshContent() {
+  if (!owned_web_contents_ || current_provider_index_ >= providers_.size()) {
+    return;
+  }
+
+  // Get the default URL for the current provider
+  GURL provider_url = providers_[current_provider_index_].url;
+
+  // Navigate to the default URL
+  owned_web_contents_->GetController().LoadURL(
+      provider_url,
+      content::Referrer(),
+      ui::PAGE_TRANSITION_AUTO_TOPLEVEL,
+      std::string());
+
+  // Clear the saved URL for this provider so it uses the default next time
+  last_urls_.erase(current_provider_index_);
+}
+
+void ThirdPartyLlmPanelCoordinator::OnOpenInNewTab() {
+  if (!owned_web_contents_) {
+    return;
+  }
+
+  GURL current_url = owned_web_contents_->GetURL();
+  if (!current_url.is_valid()) {
+    return;
+  }
+
+  // Create new WebContents and navigate to the URL
+  content::WebContents::CreateParams params(GetProfile());
+  std::unique_ptr<content::WebContents> new_contents =
+      content::WebContents::Create(params);
+  new_contents->GetController().LoadURL(
+      current_url, content::Referrer(), ui::PAGE_TRANSITION_LINK, std::string());
+
+  // Add to tab strip
+  GetTabStripModel()->AddWebContents(
+      std::move(new_contents), -1,
+      ui::PAGE_TRANSITION_LINK, AddTabTypes::ADD_ACTIVE);
+}
+
+void ThirdPartyLlmPanelCoordinator::OnCopyContent() {
+  // Get the active tab's web contents
+  TabStripModel* tab_strip_model = GetTabStripModel();
+  if (!tab_strip_model) {
+    return;
+  }
+
+  content::WebContents* active_contents = tab_strip_model->GetActiveWebContents();
+  if (!active_contents) {
+    return;
+  }
+  
+  // Store the title and URL for later use
+  page_title_ = active_contents->GetTitle();
+  page_url_ = active_contents->GetVisibleURL();
+  
+  // Request accessibility tree snapshot
+  active_contents->RequestAXTreeSnapshot(
+      base::BindOnce(&ThirdPartyLlmPanelCoordinator::OnAccessibilityTreeReceived,
+                     weak_factory_.GetWeakPtr()),
+      ui::AXMode::kWebContents,  // Request web contents mode
+      0,  // max_nodes (0 = no limit)
+      base::Seconds(5),  // timeout
+      content::WebContents::AXTreeSnapshotPolicy::kSameOriginDirectDescendants);
+}
+
+void ThirdPartyLlmPanelCoordinator::OnScreenshotContent() {
+  // Get the active tab's web contents
+  TabStripModel* tab_strip_model = GetTabStripModel();
+  if (!tab_strip_model) {
+    return;
+  }
+
+  content::WebContents* active_contents = tab_strip_model->GetActiveWebContents();
+  if (!active_contents) {
+    return;
+  }
+
+  // Get the render widget host
+  content::RenderWidgetHostView* view = active_contents->GetRenderWidgetHostView();
+  if (!view) {
+    return;
+  }
+
+  // For now, just capture the visible viewport
+  // Full page screenshot would require DevTools protocol or RenderFrameHostImpl access
+  view->CopyFromSurface(
+      gfx::Rect(),  // Empty rect = full visible surface
+      gfx::Size(),  // Empty size = original size
+      base::TimeDelta(),  // No timeout
+      base::BindOnce([](base::WeakPtr<ThirdPartyLlmPanelCoordinator> coordinator,
+                        const content::CopyFromSurfaceResult& result) {
+        if (!coordinator) {
+          return;
+        }
+        gfx::Image image;
+        if (result.has_value() && !result->bitmap.drawsNothing()) {
+          image = gfx::Image::CreateFrom1xBitmap(result->bitmap);
+        }
+        coordinator->OnScreenshotCaptured(image);
+      }, weak_factory_.GetWeakPtr()));
+}
+
+
+void ThirdPartyLlmPanelCoordinator::OnScreenshotCaptured(
+    const gfx::Image& image) {
+  if (image.IsEmpty()) {
+    if (copy_feedback_label_) {
+      copy_feedback_label_->SetText(u"Failed to capture screenshot");
+      copy_feedback_label_->SetVisible(true);
+
+      // Start timer to hide message
+      if (feedback_timer_->IsRunning()) {
+        feedback_timer_->Stop();
+      }
+      feedback_timer_->Start(FROM_HERE, base::Seconds(2.5),
+          base::BindOnce(&ThirdPartyLlmPanelCoordinator::HideFeedbackLabel,
+                         weak_factory_.GetWeakPtr()));
+    }
+    return;
+  }
+
+  // Copy image to clipboard
+  ui::ScopedClipboardWriter clipboard_writer(ui::ClipboardBuffer::kCopyPaste);
+  clipboard_writer.WriteImage(image.AsBitmap());
+  
+
+  // Show success feedback
+  if (copy_feedback_label_) {
+    copy_feedback_label_->SetText(u"Screenshot copied to clipboard");
+    copy_feedback_label_->SetVisible(true);
+
+    // Start timer to hide message
+    if (feedback_timer_->IsRunning()) {
+      feedback_timer_->Stop();
+    }
+    feedback_timer_->Start(FROM_HERE, base::Seconds(2.5),
+        base::BindOnce(&ThirdPartyLlmPanelCoordinator::HideFeedbackLabel,
+                       weak_factory_.GetWeakPtr()));
+  }
+}
+
+void ThirdPartyLlmPanelCoordinator::OnAccessibilityTreeReceived(
+    ui::AXTreeUpdate& update) {
+  // Build a map of node IDs to node data for easy lookup
+  std::map<ui::AXNodeID, const ui::AXNodeData*> node_map;
+  for (const auto& node_data : update.nodes) {
+    node_map[node_data.id] = &node_data;
+  }
+  
+  // Find the root node
+  ui::AXNodeID root_id = update.root_id;
+  if (node_map.find(root_id) == node_map.end()) {
+    LOG(ERROR) << "Root node not found in tree update";
+    return;
+  }
+  
+  // Extract text from the accessibility tree recursively
+  std::u16string extracted_text;
+  ExtractTextFromNodeData(node_map[root_id], node_map, &extracted_text);
+  
+  // Clean up text - remove excessive whitespace
+  if (!extracted_text.empty()) {
+    // Simple cleanup of multiple spaces
+    size_t pos = 0;
+    while ((pos = extracted_text.find(u"  ", pos)) != std::u16string::npos) {
+      extracted_text.replace(pos, 2, u" ");
+    }
+    
+    // Format the final output
+    std::u16string formatted_output = u"----------- WEB PAGE -----------\n\n";
+    formatted_output += u"TITLE: " + page_title_ + u"\n\n";
+    formatted_output += u"URL: " + base::UTF8ToUTF16(page_url_.spec()) + u"\n\n";
+    formatted_output += u"CONTENT:\n\n" + extracted_text;
+    formatted_output += u" ------------------------------------\n\n";
+    formatted_output += u"USER PROMPT:\n\n";
+    
+    // Copy to clipboard
+    ui::ScopedClipboardWriter clipboard_writer(ui::ClipboardBuffer::kCopyPaste);
+    clipboard_writer.WriteText(formatted_output);
+    
+    
+    // Show feedback message
+    if (copy_feedback_label_) {
+      copy_feedback_label_->SetText(u"Content copied to clipboard");
+      copy_feedback_label_->SetVisible(true);
+
+      // Cancel any existing timer
+      if (feedback_timer_->IsRunning()) {
+        feedback_timer_->Stop();
+      }
+
+      // Start timer to hide message after 2.5 seconds
+      feedback_timer_->Start(FROM_HERE, base::Seconds(2.5),
+          base::BindOnce(&ThirdPartyLlmPanelCoordinator::HideFeedbackLabel,
+                         weak_factory_.GetWeakPtr()));
+    }
+  }
+}
+
+void ThirdPartyLlmPanelCoordinator::HideFeedbackLabel() {
+  // The timer may fire after the UI element has been destroyed (e.g. the side
+  // panel was closed). Guard against use-after-free by checking that the raw
+  // pointer is still valid (we clear it in OnViewIsDeleting).
+  if (!copy_feedback_label_)
+    return;
+
+  if (copy_feedback_label_->GetWidget()) {
+    copy_feedback_label_->SetVisible(false);
+  }
+}
+
+void ThirdPartyLlmPanelCoordinator::OnViewIsDeleting(views::View* observed_view) {
+  // Stop any pending timer that could reference destroyed elements.
+  if (observed_view == copy_feedback_label_) {
+    if (feedback_timer_ && feedback_timer_->IsRunning()) {
+      feedback_timer_->Stop();
+    }
+    copy_feedback_label_ = nullptr;
+  }
+
+  if (observed_view == provider_selector_) {
+    favicon_tasks_.TryCancelAll();
+    provider_selector_ = nullptr;
+  }
+
+  if (observed_view == web_view_) {
+    // Just clear our pointer. DO NOT call methods on the view being destroyed!
+    web_contents_attached_subscription_ = {};
+    web_view_ = nullptr;
+    // Remember where the conversation was so reopening the panel restores it.
+    if (owned_web_contents_) {
+      GURL current_url = owned_web_contents_->GetURL();
+      if (IsRestorableProviderUrl(current_url)) {
+        last_urls_[current_provider_index_] = current_url;
+      }
+    }
+    // The side panel WebView is being destroyed; tear down the owned
+    // WebContents without touching the view.
+    CleanupWebContents();
+  }
+
+  if (observed_view == menu_button_) {
+    menu_button_ = nullptr;
+  }
+
+  // Remove observation for this view.
+  view_observation_.RemoveObservation(observed_view);
+}
+
+
+void ThirdPartyLlmPanelCoordinator::ExtractTextFromNodeData(
+    const ui::AXNodeData* node,
+    const std::map<ui::AXNodeID, const ui::AXNodeData*>& node_map,
+    std::u16string* output) {
+  if (!node || !output) {
+    return;
+  }
+  
+  // Skip UI elements and navigation
+  if (node->role == ax::mojom::Role::kButton ||
+      node->role == ax::mojom::Role::kNavigation ||
+      node->role == ax::mojom::Role::kBanner ||
+      node->role == ax::mojom::Role::kComplementary ||
+      node->role == ax::mojom::Role::kContentInfo ||
+      node->role == ax::mojom::Role::kForm ||
+      node->role == ax::mojom::Role::kSearch ||
+      node->role == ax::mojom::Role::kMenu ||
+      node->role == ax::mojom::Role::kMenuBar ||
+      node->role == ax::mojom::Role::kMenuItem ||
+      node->role == ax::mojom::Role::kToolbar) {
+    // For these elements, still traverse children but don't extract their text
+    for (ui::AXNodeID child_id : node->child_ids) {
+      auto it = node_map.find(child_id);
+      if (it != node_map.end()) {
+        ExtractTextFromNodeData(it->second, node_map, output);
+      }
+    }
+    return;
+  }
+  
+  // Check if this is a text-containing element
+  bool is_text_element = (node->role == ax::mojom::Role::kStaticText ||
+                         node->role == ax::mojom::Role::kInlineTextBox);
+  
+  // Extract text if this is a text element
+  if (is_text_element) {
+    std::u16string text;
+    if (node->HasStringAttribute(ax::mojom::StringAttribute::kName)) {
+      text = node->GetString16Attribute(ax::mojom::StringAttribute::kName);
+    }
+    
+    if (text.empty() && node->HasStringAttribute(ax::mojom::StringAttribute::kValue)) {
+      text = node->GetString16Attribute(ax::mojom::StringAttribute::kValue);
+    }
+    
+    if (!text.empty()) {
+      // Add appropriate spacing
+      if (!output->empty() && output->back() != ' ' && output->back() != '\n') {
+        *output += u" ";
+      }
+      *output += text;
+    }
+  }
+  
+  // Handle line breaks
+  if (node->role == ax::mojom::Role::kLineBreak) {
+    *output += u"\n";
+  }
+  
+  // Add paragraph breaks for block-level elements
+  bool needs_paragraph_break = (node->role == ax::mojom::Role::kParagraph ||
+                               node->role == ax::mojom::Role::kHeading ||
+                               node->role == ax::mojom::Role::kListItem ||
+                               node->role == ax::mojom::Role::kBlockquote ||
+                               node->role == ax::mojom::Role::kArticle ||
+                               node->role == ax::mojom::Role::kSection);
+  
+  if (needs_paragraph_break && !output->empty() && output->back() != '\n') {
+    *output += u"\n\n";
+  }
+  
+  // Recursively process children for all elements
+  for (ui::AXNodeID child_id : node->child_ids) {
+    auto it = node_map.find(child_id);
+    if (it != node_map.end()) {
+      ExtractTextFromNodeData(it->second, node_map, output);
+    }
+  }
+  
+  // Add paragraph break after block-level elements if they had content
+  if (needs_paragraph_break && !output->empty() && output->back() != '\n') {
+    *output += u"\n\n";
+  }
+}
+
+bool ThirdPartyLlmPanelCoordinator::HandleKeyboardEvent(
+    content::WebContents* source,
+    const input::NativeWebKeyboardEvent& event) {
+  // Get the focused view - should be our WebView
+  if (!web_view_ || !web_view_->GetWidget())
+    return false;
+    
+  // Use the unhandled keyboard event handler to process the event
+  return unhandled_keyboard_event_handler_.HandleKeyboardEvent(
+      event, web_view_->GetFocusManager());
+}
+
+content::WebContents* ThirdPartyLlmPanelCoordinator::AddNewContents(
+    content::WebContents* source,
+    std::unique_ptr<content::WebContents> new_contents,
+    const GURL& target_url,
+    WindowOpenDisposition disposition,
+    const blink::mojom::WindowFeatures& window_features,
+    bool user_gesture,
+    bool* was_blocked) {
+  // Only allow popups triggered by user gesture
+  if (!user_gesture) {
+    if (was_blocked) {
+      *was_blocked = true;
+    }
+    return nullptr;
+  }
+
+  // For popup windows and new tabs, add to the tab strip
+  if (disposition == WindowOpenDisposition::NEW_POPUP ||
+      disposition == WindowOpenDisposition::NEW_FOREGROUND_TAB ||
+      disposition == WindowOpenDisposition::NEW_BACKGROUND_TAB ||
+      disposition == WindowOpenDisposition::NEW_WINDOW) {
+    int add_types = (disposition == WindowOpenDisposition::NEW_FOREGROUND_TAB)
+                        ? AddTabTypes::ADD_ACTIVE
+                        : AddTabTypes::ADD_NONE;
+    GetTabStripModel()->AddWebContents(
+        std::move(new_contents), -1, ui::PAGE_TRANSITION_LINK, add_types);
+  }
+
+  return nullptr;
+}
+
+content::WebContents* ThirdPartyLlmPanelCoordinator::OpenURLFromTab(
+    content::WebContents* source,
+    const content::OpenURLParams& params,
+    base::OnceCallback<void(content::NavigationHandle&)>
+        navigation_handle_callback) {
+  switch (params.disposition) {
+    case WindowOpenDisposition::NEW_FOREGROUND_TAB:
+    case WindowOpenDisposition::NEW_BACKGROUND_TAB:
+    case WindowOpenDisposition::NEW_WINDOW: {
+      // Open in the browser's tab strip, as OnOpenInNewTab() does.
+      content::WebContents::CreateParams create_params(GetProfile());
+      std::unique_ptr<content::WebContents> new_contents =
+          content::WebContents::Create(create_params);
+      content::WebContents* new_contents_ptr = new_contents.get();
+      new_contents->GetController().LoadURL(params.url, params.referrer,
+                                            ui::PAGE_TRANSITION_LINK,
+                                            std::string());
+      GetTabStripModel()->AddWebContents(
+          std::move(new_contents), -1, ui::PAGE_TRANSITION_LINK,
+          params.disposition == WindowOpenDisposition::NEW_BACKGROUND_TAB
+              ? AddTabTypes::ADD_NONE
+              : AddTabTypes::ADD_ACTIVE);
+      return new_contents_ptr;
+    }
+    case WindowOpenDisposition::CURRENT_TAB: {
+      if (!source || source != owned_web_contents_.get()) {
+        return nullptr;
+      }
+      base::WeakPtr<content::NavigationHandle> handle =
+          source->GetController().LoadURLWithParams(
+              content::NavigationController::LoadURLParams(params));
+      if (handle && navigation_handle_callback) {
+        std::move(navigation_handle_callback).Run(*handle);
+      }
+      return source;
+    }
+    default:
+      return nullptr;
+  }
+}
+
+void ThirdPartyLlmPanelCoordinator::RunFileChooser(
+    content::RenderFrameHost* render_frame_host,
+    scoped_refptr<content::FileSelectListener> listener,
+    const blink::mojom::FileChooserParams& params) {
+  // Use FileSelectHelper to handle file selection, same as regular browser tabs
+  FileSelectHelper::RunFileChooser(render_frame_host, std::move(listener), params);
+}
+
+void ThirdPartyLlmPanelCoordinator::RequestMediaAccessPermission(
+    content::WebContents* web_contents,
+    const content::MediaStreamRequest& request,
+    content::MediaResponseCallback callback) {
+  LOG(INFO) << "[roo] Media access requested for origin: "
+            << request.url_origin.Serialize()
+            << " audio: " << (request.audio_type !=
+                blink::mojom::MediaStreamType::NO_SERVICE)
+            << " video: " << (request.video_type !=
+                blink::mojom::MediaStreamType::NO_SERVICE);
+
+  // Check if this is one of our known LLM providers by comparing against all providers
+  const GURL origin_url = request.url_origin.GetURL();
+  bool is_known_llm = false;
+
+  // Check all LLM providers
+  for (const auto& provider : providers_) {
+    if (origin_url.host() == provider.url.host()) {
+      is_known_llm = true;
+      break;
+    }
+  }
+
+  if (is_known_llm) {
+    // Auto-grant permission for known LLM sites in the side panel
+    // This is safe because:
+    // 1. These are reputable sites
+    // 2. User explicitly opened them in the LLM panel
+    // 3. Voice input is expected functionality
+
+    LOG(INFO) << "[roo] Auto-granting media permission for trusted LLM: "
+              << origin_url.host();
+
+    const bool wants_audio =
+        request.audio_type ==
+        blink::mojom::MediaStreamType::DEVICE_AUDIO_CAPTURE;
+
+#if BUILDFLAG(IS_MAC)
+    // The browser also needs the macOS microphone permission.
+    if (wants_audio) {
+      using system_permission_settings::SystemPermission;
+      const SystemPermission system_audio_permission =
+          system_permission_settings::CheckSystemAudioCapturePermission();
+      if (system_audio_permission == SystemPermission::kNotDetermined) {
+        system_permission_settings::RequestSystemAudioCapturePermission(
+            base::BindOnce(&ThirdPartyLlmPanelCoordinator::
+                               OnSystemAudioCapturePermissionRequested,
+                           weak_factory_.GetWeakPtr(),
+                           web_contents->GetWeakPtr(), request,
+                           std::move(callback)));
+        return;
+      }
+      if (system_audio_permission == SystemPermission::kDenied ||
+          system_audio_permission == SystemPermission::kRestricted) {
+        std::move(callback).Run(
+            blink::mojom::StreamDevicesSet(),
+            blink::mojom::MediaStreamRequestResult::PERMISSION_DENIED_BY_SYSTEM,
+            std::unique_ptr<content::MediaStreamUI>());
+        return;
+      }
+    }
+#endif  // BUILDFLAG(IS_MAC)
+
+    // Get available audio devices
+    const blink::MediaStreamDevices& audio_devices =
+        MediaCaptureDevicesDispatcher::GetInstance()->GetAudioCaptureDevices();
+
+    // Create response with the default audio device
+    blink::mojom::StreamDevicesSetPtr stream_devices_set =
+        blink::mojom::StreamDevicesSet::New();
+
+    if (wants_audio && !audio_devices.empty()) {
+      blink::mojom::StreamDevicesPtr devices = blink::mojom::StreamDevices::New();
+      devices->audio_device = audio_devices.front();
+      stream_devices_set->stream_devices.push_back(std::move(devices));
+    }
+
+    if (stream_devices_set->stream_devices.empty()) {
+      // Only the microphone is granted here.
+      std::move(callback).Run(
+          blink::mojom::StreamDevicesSet(),
+          wants_audio ? blink::mojom::MediaStreamRequestResult::NO_HARDWARE
+                      : blink::mojom::MediaStreamRequestResult::
+                            PERMISSION_DENIED,
+          std::unique_ptr<content::MediaStreamUI>());
+      return;
+    }
+
+    // Return success with granted devices
+    std::move(callback).Run(
+        *stream_devices_set,
+        blink::mojom::MediaStreamRequestResult::OK,
+        std::unique_ptr<content::MediaStreamUI>());
+  } else {
+    // For non-LLM sites, try the normal permission flow
+    // (though it may not show UI in side panel context)
+    MediaCaptureDevicesDispatcher::GetInstance()->ProcessMediaAccessRequest(
+        web_contents, request, std::move(callback), /*extension=*/nullptr);
+  }
+}
+
+#if BUILDFLAG(IS_MAC)
+void ThirdPartyLlmPanelCoordinator::OnSystemAudioCapturePermissionRequested(
+    base::WeakPtr<content::WebContents> web_contents,
+    const content::MediaStreamRequest& request,
+    content::MediaResponseCallback callback) {
+  if (!web_contents) {
+    std::move(callback).Run(
+        blink::mojom::StreamDevicesSet(),
+        blink::mojom::MediaStreamRequestResult::FAILED_DUE_TO_SHUTDOWN_OTHER,
+        std::unique_ptr<content::MediaStreamUI>());
+    return;
+  }
+  RequestMediaAccessPermission(web_contents.get(), request,
+                               std::move(callback));
+}
+#endif  // BUILDFLAG(IS_MAC)
+
+bool ThirdPartyLlmPanelCoordinator::CheckMediaAccessPermission(
+    content::RenderFrameHost* render_frame_host,
+    const url::Origin& security_origin,
+    blink::mojom::MediaStreamType type) {
+  // Check if this is a trusted LLM site using our existing provider list
+  const GURL origin_url = security_origin.GetURL();
+
+  // Check all LLM providers
+  for (const auto& provider : providers_) {
+    if (origin_url.host() == provider.url.host()) {
+      // Auto-grant permission check for trusted LLM sites
+      VLOG(2) << "[roo] Media permission check for trusted LLM origin: "
+              << security_origin.Serialize()
+              << " type: " << static_cast<int>(type)
+              << " result: true (auto-granted)";
+      return true;
+    }
+  }
+
+  // For non-LLM sites, check Chrome's stored permissions
+  bool has_permission = MediaCaptureDevicesDispatcher::GetInstance()
+      ->CheckMediaAccessPermission(render_frame_host, security_origin,
+                                   type, /*extension=*/nullptr);
+
+  VLOG(2) << "[roo] Media permission check for origin: "
+          << security_origin.Serialize()
+          << " type: " << static_cast<int>(type)
+          << " result: " << has_permission;
+
+  return has_permission;
+}
+
+void ThirdPartyLlmPanelCoordinator::CycleProvider() {
+  // If a provider change is already in flight, ignore additional toggle
+  // requests to prevent state races that could desynchronize the AI picker and
+  // WebView.
+  if (provider_change_in_progress_)
+    return;
+
+  // Only cycle if the panel is showing (provider_selector_ exists when panel is open)
+  if (!provider_selector_) {
+    return;
+  }
+
+  if (providers_.empty()) {
+    return;
+  }
+
+  // Calculate next provider (cycle through all providers)
+  size_t next_provider_index = (current_provider_index_ + 1) % providers_.size();
+
+  DoProviderChange(next_provider_index);
+  
+  // Removed provider change notification to prevent crash
+}
+
+void ThirdPartyLlmPanelCoordinator::DidFinishLoad(
+    content::RenderFrameHost* render_frame_host,
+    const GURL& validated_url) {
+  // Nothing to do on page load
+}
+
+void ThirdPartyLlmPanelCoordinator::CleanupWebContents() {
+  // Cancel any pending timer callbacks first
+  if (feedback_timer_ && feedback_timer_->IsRunning()) {
+    feedback_timer_->Stop();
+  }
+
+  // Clear the WebView's association with WebContents
+  if (web_view_ && web_view_->web_contents()) {
+    web_view_->SetWebContents(nullptr);
+  }
+
+  // Destroy the WebContents we own.
+  favicon_observation_.Reset();
+  owned_web_contents_.reset();
+
+  // Stop observing
+  Observe(nullptr);
+}
+
+void ThirdPartyLlmPanelCoordinator::OnBrowserClosed(
+    BrowserWindowInterface* browser) {
+  // Only clean up when the *owning* browser window is removed. Other windows
+  // on the same profile should not blank out this panel's WebContents.
+  if (!browser) {
+    return;
+  }
+
+  if (browser->GetTabStripModel() != &tab_strip_model_.get()) {
+    return;
+  }
+
+  CleanupWebContents();
+}
+
+void ThirdPartyLlmPanelCoordinator::OnProfileWillBeDestroyed(Profile* profile) {
+  if (profile == GetProfile()) {
+    // Profile is being destroyed - clean up WebContents if not already done
+    CleanupWebContents();
+  }
+}
+
+void ThirdPartyLlmPanelCoordinator::ShowOptionsMenu() {
+  if (!menu_button_) {
+    return;
+  }
+  
+  // Create menu model
+  menu_model_ = std::make_unique<ui::SimpleMenuModel>(this);
+  menu_model_->AddItemWithIcon(
+      IDC_COPY_CONTENT, 
+      u"Copy webpage to clipboard",
+      ui::ImageModel::FromVectorIcon(vector_icons::kContentCopyIcon));
+  menu_model_->AddItemWithIcon(
+      IDC_SCREENSHOT,
+      u"Screenshot webpage and copy",
+      ui::ImageModel::FromVectorIcon(kPhotoCameraIcon));
+  menu_model_->AddItemWithIcon(
+      IDC_REFRESH,
+      u"Reset LLM chat",
+      ui::ImageModel::FromVectorIcon(vector_icons::kReloadCustomIcon));
+  menu_model_->AddItemWithIcon(
+      IDC_OPEN_IN_NEW_TAB,
+      u"Open in new tab",
+      ui::ImageModel::FromVectorIcon(kOpenInNewIcon));
+  // The keyboard shortcuts used to sit in a row under the page; the menu shows
+  // them next to these items instead, so the page gets the full height.
+  menu_model_->AddSeparator(ui::NORMAL_SEPARATOR);
+  menu_model_->AddItem(IDC_CYCLE_THIRD_PARTY_LLM_PROVIDER, u"Next AI");
+  if (GetProfile()->IsRegularProfile()) {
+    menu_model_->AddItem(kPinAiChatCommand,
+                         browseros::ShouldShowLLMChat(GetProfile()->GetPrefs())
+                             ? u"Unpin Chat from toolbar"
+                             : u"Pin Chat to toolbar");
+  }
+  menu_model_->AddItem(IDC_SHOW_THIRD_PARTY_LLM_SIDE_PANEL, u"Close Chat");
+
+  // Create and run menu
+  menu_runner_ = std::make_unique<views::MenuRunner>(
+      menu_model_.get(), views::MenuRunner::HAS_MNEMONICS);
+  menu_runner_->RunMenuAt(
+      menu_button_->GetWidget(),
+      nullptr,  // button controller
+      menu_button_->GetAnchorBoundsInScreen(),
+      views::MenuAnchorPosition::kTopRight,
+      ui::mojom::MenuSourceType::kNone);
+}
+
+void ThirdPartyLlmPanelCoordinator::FetchProviderFavicon(size_t index) {
+  if (index >= providers_.size() || !providers_[index].url.is_valid() ||
+      !providers_[index].url.SchemeIsHTTPOrHTTPS()) {
+    return;
+  }
+  // Most sites serve /favicon.ico; for the rest the page names its icon.
+  const GURL& page_url = providers_[index].url;
+  FetchProviderIconImage(
+      index, page_url,
+      url::Origin::Create(page_url).GetURL().Resolve("/favicon.ico"),
+      /*last_try=*/false);
+}
+
+void ThirdPartyLlmPanelCoordinator::FetchProviderIconImage(
+    size_t index,
+    const GURL& page_url,
+    const GURL& icon_url,
+    bool last_try) {
+  auto* image_fetcher_service =
+      ImageFetcherServiceFactory::GetForKey(GetProfile()->GetProfileKey());
+  if (!image_fetcher_service) {
+    return;
+  }
+
+  constexpr net::NetworkTrafficAnnotationTag kTrafficAnnotation =
+      net::DefineNetworkTrafficAnnotation("roo_chat_provider_favicon", R"(
+        semantics {
+          sender: "Roo Chat side panel"
+          description:
+            "Fetches the favicon of an AI site listed in the Chat side panel "
+            "that the user has not visited yet, so the AI list can show its "
+            "logo."
+          trigger: "The user opens the Chat side panel."
+          data: "None. The request goes only to the AI site itself."
+          destination: WEBSITE
+        }
+        policy {
+          cookies_allowed: NO
+          setting: "Remove the AI from the Chat panel's list."
+          policy_exception_justification: "Not implemented."
+        })");
+  image_fetcher::ImageFetcherParams params(kTrafficAnnotation,
+                                           "RooChatProviderFavicon");
+  params.set_max_download_size(1024 * 1024);
+  params.set_frame_size(gfx::Size(32, 32));
+  image_fetcher_service
+      ->GetImageFetcher(image_fetcher::ImageFetcherConfig::kNetworkOnly)
+      ->FetchImage(
+          icon_url,
+          base::BindOnce(
+              &ThirdPartyLlmPanelCoordinator::OnProviderFaviconFetched,
+              weak_factory_.GetWeakPtr(), index, page_url, icon_url, last_try),
+          std::move(params));
+}
+
+void ThirdPartyLlmPanelCoordinator::OnProviderFaviconFetched(
+    size_t index,
+    const GURL& page_url,
+    const GURL& icon_url,
+    bool last_try,
+    const gfx::Image& image,
+    const image_fetcher::RequestMetadata& metadata) {
+  // The provider list may have been reloaded while the fetch was running.
+  if (index >= providers_.size() || providers_[index].url != page_url) {
+    return;
+  }
+  if (image.IsEmpty()) {
+    if (!last_try) {
+      FetchProviderPageIcon(index);
+    }
+    return;
+  }
+  const gfx::Image icon(gfx::ImageSkiaOperations::CreateResizedImage(
+      image.AsImageSkia(), skia::ImageOperations::RESIZE_BEST,
+      gfx::Size(gfx::kFaviconSize, gfx::kFaviconSize)));
+
+  // Keep it for next time. On-demand favicons give way to the real one as
+  // soon as the site is visited.
+  if (auto* favicon_service = FaviconServiceFactory::GetForProfile(
+          GetProfile(), ServiceAccessType::IMPLICIT_ACCESS)) {
+    favicon_service->SetOnDemandFavicons(page_url, icon_url,
+                                         favicon_base::IconType::kFavicon,
+                                         icon, base::DoNothing());
+  }
+
+  if (provider_selector_ && index < provider_icons_.size() &&
+      provider_icons_[index].IsEmpty()) {
+    provider_icons_[index] = ui::ImageModel::FromImage(icon);
+    UpdateProviderPill();
+  }
+}
+
+void ThirdPartyLlmPanelCoordinator::FetchProviderPageIcon(size_t index) {
+  if (index >= providers_.size() || provider_page_loaders_.contains(index)) {
+    return;
+  }
+  constexpr net::NetworkTrafficAnnotationTag kTrafficAnnotation =
+      net::DefineNetworkTrafficAnnotation("roo_chat_provider_page_icon", R"(
+        semantics {
+          sender: "Roo Chat side panel"
+          description:
+            "Loads the start page of an AI site listed in the Chat side panel "
+            "to find its icon, when the site has no /favicon.ico and the user "
+            "has not visited it yet."
+          trigger: "The user opens the Chat side panel."
+          data: "None. The request goes only to the AI site itself."
+          destination: WEBSITE
+        }
+        policy {
+          cookies_allowed: NO
+          setting: "Remove the AI from the Chat panel's list."
+          policy_exception_justification: "Not implemented."
+        })");
+  auto request = std::make_unique<network::ResourceRequest>();
+  request->url = providers_[index].url;
+  request->credentials_mode = network::mojom::CredentialsMode::kOmit;
+  auto loader = network::SimpleURLLoader::Create(std::move(request),
+                                                 kTrafficAnnotation);
+  network::SimpleURLLoader* loader_ptr = loader.get();
+  provider_page_loaders_[index] = std::move(loader);
+  loader_ptr->DownloadToString(
+      GetProfile()
+          ->GetDefaultStoragePartition()
+          ->GetURLLoaderFactoryForBrowserProcess()
+          .get(),
+      base::BindOnce(&ThirdPartyLlmPanelCoordinator::OnProviderPageFetched,
+                     weak_factory_.GetWeakPtr(), index,
+                     providers_[index].url),
+      4 * 1024 * 1024);
+}
+
+void ThirdPartyLlmPanelCoordinator::OnProviderPageFetched(
+    size_t index,
+    const GURL& page_url,
+    std::optional<std::string> body) {
+  auto it = provider_page_loaders_.find(index);
+  if (it == provider_page_loaders_.end()) {
+    return;
+  }
+  const std::unique_ptr<network::SimpleURLLoader> loader =
+      std::move(it->second);
+  provider_page_loaders_.erase(it);
+  if (!body || index >= providers_.size() ||
+      providers_[index].url != page_url) {
+    return;
+  }
+  const GURL base_url =
+      loader->GetFinalURL().is_valid() ? loader->GetFinalURL() : page_url;
+  const GURL icon_url = FindPageIconUrl(*body, base_url);
+  if (icon_url.is_valid()) {
+    FetchProviderIconImage(index, page_url, icon_url, /*last_try=*/true);
+  }
+}
+
+ui::ImageModel ThirdPartyLlmPanelCoordinator::GetProviderIcon(
+    size_t index) const {
+  if (index < provider_icons_.size() && !provider_icons_[index].IsEmpty()) {
+    return provider_icons_[index];
+  }
+  return ui::ImageModel::FromVectorIcon(vector_icons::kGlobeIcon,
+                                        ui::kColorIcon, gfx::kFaviconSize);
+}
+
+void ThirdPartyLlmPanelCoordinator::UpdateProviderPill() {
+  if (!provider_selector_ || current_provider_index_ >= providers_.size()) {
+    return;
+  }
+  provider_selector_->SetText(providers_[current_provider_index_].name);
+  provider_selector_->SetImageModel(views::Button::STATE_NORMAL,
+                                    GetProviderIcon(current_provider_index_));
+}
+
+void ThirdPartyLlmPanelCoordinator::ShowProviderMenu() {
+  if (!provider_selector_ || providers_.empty()) {
+    return;
+  }
+
+  // A plain list: each AI's own logo and name, with a check on the right of
+  // the one in use.
+  provider_menu_model_ = std::make_unique<ui::SimpleMenuModel>(this);
+  for (size_t i = 0; i < providers_.size(); ++i) {
+    provider_menu_model_->AddItemWithIcon(
+        kProviderCommandBase + static_cast<int>(i), providers_[i].name,
+        GetProviderIcon(i));
+    if (i == current_provider_index_) {
+      provider_menu_model_->SetMinorIcon(
+          i, ui::ImageModel::FromVectorIcon(views::kCheckIcon,
+                                            ui::kColorMenuIcon, 16));
+    }
+  }
+
+  provider_menu_runner_ = std::make_unique<views::MenuRunner>(
+      provider_menu_model_.get(), views::MenuRunner::NO_FLAGS);
+  provider_menu_runner_->RunMenuAt(
+      provider_selector_->GetWidget(),
+      nullptr,  // button controller
+      provider_selector_->GetAnchorBoundsInScreen(),
+      views::MenuAnchorPosition::kTopLeft, ui::mojom::MenuSourceType::kNone);
+}
+
+void ThirdPartyLlmPanelCoordinator::ExecuteCommand(int command_id,
+                                                   int event_flags) {
+  if (command_id >= kProviderCommandBase &&
+      static_cast<size_t>(command_id - kProviderCommandBase) <
+          providers_.size()) {
+    DoProviderChange(static_cast<size_t>(command_id - kProviderCommandBase));
+    return;
+  }
+
+  if (command_id == kPinAiChatCommand) {
+    auto* prefs = GetProfile()->GetPrefs();
+    prefs->SetBoolean(browseros::prefs::kShowLLMChat,
+                      !browseros::ShouldShowLLMChat(prefs));
+    return;
+  }
+  std::string event_name;
+  switch (command_id) {
+    case IDC_COPY_CONTENT:
+      event_name = "llmchat.menu.content.copied";
+      break;
+    case IDC_SCREENSHOT:
+      event_name = "llmchat.menu.screenshot.captured";
+      break;
+    case IDC_REFRESH:
+      event_name = "llmchat.menu.refresh";
+      break;
+    case IDC_OPEN_IN_NEW_TAB:
+      event_name = "llmchat.menu.newtab";
+      break;
+  }
+  if (!event_name.empty()) {
+  }
+  
+  switch (command_id) {
+    case IDC_COPY_CONTENT:
+      OnCopyContent();
+      break;
+    case IDC_SCREENSHOT:
+      OnScreenshotContent();
+      break;
+    case IDC_REFRESH:
+      OnRefreshContent();
+      break;
+    case IDC_OPEN_IN_NEW_TAB:
+      OnOpenInNewTab();
+      break;
+    case IDC_CYCLE_THIRD_PARTY_LLM_PROVIDER:
+      CycleProvider();
+      break;
+    case IDC_SHOW_THIRD_PARTY_LLM_SIDE_PANEL:
+      // Same as the shortcut: toggles (here, closes) the panel in this window.
+      ProfileBrowserCollection::GetForProfile(GetProfile())
+          ->ForEach([this](BrowserWindowInterface* browser) {
+            if (browser->GetTabStripModel() != &tab_strip_model_.get()) {
+              return true;
+            }
+            chrome::ExecuteCommand(browser,
+                                   IDC_SHOW_THIRD_PARTY_LLM_SIDE_PANEL);
+            return false;
+          });
+      break;
+  }
+}
+
+bool ThirdPartyLlmPanelCoordinator::GetAcceleratorForCommandId(
+    int command_id,
+    ui::Accelerator* accelerator) const {
+  if (command_id != IDC_CYCLE_THIRD_PARTY_LLM_PROVIDER &&
+      command_id != IDC_SHOW_THIRD_PARTY_LLM_SIDE_PANEL) {
+    return false;
+  }
+  return ::GetAcceleratorForCommandId(command_id, accelerator);
+}
+
+// static
+void ThirdPartyLlmPanelCoordinator::RegisterProfilePrefs(
+    user_prefs::PrefRegistrySyncable* registry) {
+  registry->RegisterListPref(kThirdPartyLlmProvidersPref);
+  registry->RegisterIntegerPref(kThirdPartyLlmSelectedProviderPref, 0);
+}
