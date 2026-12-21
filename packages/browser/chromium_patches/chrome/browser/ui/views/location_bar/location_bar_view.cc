diff --git a/chrome/browser/ui/views/location_bar/location_bar_view.cc b/chrome/browser/ui/views/location_bar/location_bar_view.cc
index 9251f8590b1ad0ee0db49d3e013d946162ca02a8..0c56925178915cd90b0d5cf4a897a5f0507e2f35 100644
--- a/chrome/browser/ui/views/location_bar/location_bar_view.cc
+++ b/chrome/browser/ui/views/location_bar/location_bar_view.cc
@@ -14,6 +14,7 @@
 #include "base/functional/bind.h"
 #include "base/functional/callback_helpers.h"
 #include "base/metrics/field_trial_params.h"
+#include "base/strings/utf_string_conversions.h"
 #include "base/trace_event/trace_event.h"
 #include "build/build_config.h"
 #include "chrome/app/vector_icons/vector_icons.h"
@@ -24,6 +25,8 @@
 #include "chrome/browser/command_updater.h"
 #include "chrome/browser/page_info/merchant_trust_service_factory.h"
 #include "chrome/browser/profiles/profile.h"
+#include "chrome/browser/roo/core/roo_appearance_metrics.h"
+#include "chrome/browser/roo/core/roo_prefs.h"
 #include "chrome/browser/search_engines/template_url_service_factory.h"
 #include "chrome/browser/themes/theme_service.h"
 #include "chrome/browser/themes/theme_service_factory.h"
@@ -41,7 +44,9 @@
 #include "chrome/browser/ui/lens/lens_overlay_entry_point_controller.h"
 #include "chrome/browser/ui/omnibox/ai_mode_page_action_controller.h"
 #include "chrome/browser/ui/omnibox/chrome_omnibox_client.h"
+#include "chrome/browser/ui/browser_commands.h"
 #include "chrome/browser/ui/omnibox/clipboard_utils.h"
+#include "ui/views/accessibility/view_accessibility.h"
 #include "chrome/browser/ui/omnibox/omnibox_controller.h"
 #include "chrome/browser/ui/omnibox/omnibox_edit_model.h"
 #include "chrome/browser/ui/omnibox/omnibox_next_features.h"
@@ -115,6 +120,7 @@
 #include "components/search_engines/template_url_service.h"
 #include "components/security_state/core/security_state.h"
 #include "components/startup_metric_utils/common/startup_metric_utils.h"
+#include "components/vector_icons/vector_icons.h"
 #include "content/public/browser/navigation_controller.h"
 #include "content/public/browser/navigation_entry.h"
 #include "content/public/browser/render_widget_host_view.h"
@@ -161,6 +167,7 @@
 #include "ui/views/style/typography.h"
 #include "ui/views/style/typography_provider.h"
 #include "ui/views/view.h"
+#include "ui/views/vector_icons.h"
 #include "ui/views/view_class_properties.h"
 #include "ui/views/view_utils.h"
 #include "ui/views/widget/widget.h"
@@ -507,7 +514,41 @@ void LocationBarView::Init() {
   // visible when the location entry has just been initialized.
   Update(nullptr);

-  hover_animation_.SetSlideDuration(base::Milliseconds(200));
+  hover_animation_.SetSlideDuration(
+      base::Milliseconds(UsesRooAddressMetrics() ? 135 : 200));
+
+  if (browser_ && !is_popup_mode_) {
+    SetNotifyEnterExitOnChild(true);
+    auto add_action = [&](int command, const gfx::VectorIcon& icon,
+                          const std::u16string& title) {
+      auto button = views::CreateVectorImageButtonWithNativeTheme(
+          base::BindRepeating(
+              [](BrowserWindowInterface* browser, int command) {
+                chrome::ExecuteCommand(browser, command);
+              },
+              base::Unretained(browser_.get()), command),
+          icon, 15, kColorOmniboxActionIcon, ui::kColorIconDisabled,
+          kColorOmniboxActionIcon);
+      button->SetPreferredSize(gfx::Size(27, 27));
+      button->SetTooltipText(title);
+      button->GetViewAccessibility().SetName(title);
+      button->SetVisible(false);
+      return AddChildView(std::move(button));
+    };
+    roo_copy_link_ =
+        add_action(IDC_COPY_URL, vector_icons::kContentCopyIcon, u"Copy link");
+    roo_more_actions_ =
+        add_action(IDC_SHOW_APP_MENU, views::kMoreHorizIcon, u"Browser menu");
+
+    // The summary is only a paint surface. The omnibox still owns focus,
+    // pointer events, accessibility, URL editing and the security indicator.
+    roo_page_label_ = AddChildView(std::make_unique<views::Label>());
+    roo_page_label_->SetHorizontalAlignment(gfx::ALIGN_LEFT);
+    roo_page_label_->SetCanProcessEventsWithinSubtree(false);
+    roo_page_label_->GetViewAccessibility().SetIsIgnored(true);
+    roo_page_label_->SetEnabledColor(kColorOmniboxText);
+    roo_page_label_->SetVisible(false);
+  }

   RegisterOmniboxActions(browser_);

@@ -518,8 +559,21 @@ bool LocationBarView::IsInitialized() const {
   return is_initialized_;
 }

+bool LocationBarView::UsesRooAddressMetrics() const {
+  return browser_ && !is_popup_mode_ &&
+         GetLayoutConstant(LayoutConstant::kToolbarButtonHeight) <
+             browseros::appearance::kToolbarHeight &&
+         browseros::UsesNewLook(browser_->GetProfile()->GetPrefs());
+}
+
+int LocationBarView::GetAddressHeight() const {
+  return UsesRooAddressMetrics() ? browseros::appearance::kAddressBarHeight
+                                : GetLayoutConstant(LayoutConstant::kLocationBarHeight);
+}
+
 int LocationBarView::GetBorderRadius() const {
-  return ComputeBorderRadius(size());
+  return UsesRooAddressMetrics() ? browseros::appearance::kAddressBarRadius
+                                : ComputeBorderRadius(size());
 }

 // static
@@ -535,8 +589,9 @@ std::unique_ptr<views::Background> LocationBarView::CreateRoundRectBackground(
     gfx::Size size,
     SkBlendMode blend_mode,
     bool antialias,
-    bool should_border_scale) {
-  const int radius = ComputeBorderRadius(size);
+    bool should_border_scale,
+    std::optional<int> radius_override) {
+  const int radius = radius_override.value_or(ComputeBorderRadius(size));
   auto painter =
       stroke_color == SK_ColorTRANSPARENT
           ? views::Painter::CreateSolidRoundRectPainter(
@@ -663,6 +718,9 @@ void LocationBarView::RemovedFromWidget() {
 }

 void LocationBarView::OnDidChangeFocus(views::View* before, views::View* now) {
+  if (roo_page_label_ && (Contains(before) || Contains(now))) {
+    InvalidateLayout();
+  }
   if (Contains(before) != Contains(now)) {
     NotifyFocusChanged();
   }
@@ -705,7 +763,7 @@ bool LocationBarView::HasFocus() const {
 }

 gfx::Size LocationBarView::GetMinimumSize() const {
-  const int height = GetLayoutConstant(LayoutConstant::kLocationBarHeight);
+  const int height = GetAddressHeight();
   if (!IsInitialized()) {
     return gfx::Size(0, height);
   }
@@ -732,7 +790,7 @@ gfx::Size LocationBarView::GetMinimumSize() const {

 gfx::Size LocationBarView::CalculatePreferredSize(
     const views::SizeBounds& available_size) const {
-  const int height = GetLayoutConstant(LayoutConstant::kLocationBarHeight);
+  const int height = GetAddressHeight();
   if (!IsInitialized()) {
     return gfx::Size(0, height);
   }
@@ -766,6 +824,36 @@ void LocationBarView::Layout(PassKey) {
     return;
   }

+  const auto* prefs = browser_ ? browser_->GetProfile()->GetPrefs() : nullptr;
+  const bool use_address_actions = roo_page_label_ &&
+      browseros::UsesNewLook(prefs) &&
+      prefs->GetBoolean(browseros::prefs::kAppearanceAddressHover) &&
+      GetNativeTheme()->preferred_contrast() !=
+          ui::NativeTheme::PreferredContrast::kMore;
+  bool show_summary = false;
+  if (roo_page_label_) {
+    const bool show_actions = use_address_actions &&
+        (IsMouseHovered() || IsFocusWithin()) && width() >= 230;
+    roo_copy_link_->SetVisible(show_actions);
+    roo_more_actions_->SetVisible(show_actions);
+    auto* contents = GetWebContents();
+    const auto& url = contents ? contents->GetVisibleURL() : GURL();
+    show_summary = use_address_actions && url.SchemeIsHTTPOrHTTPS() &&
+        !omnibox_view_->HasFocus() &&
+        !GetOmniboxController()->edit_model()->user_input_in_progress() &&
+        !IsFullWebUiOmniboxReady() && !GetOmniboxController()->IsPopupOpen();
+    if (show_summary) {
+      std::u16string summary = base::UTF8ToUTF16(url.host());
+      if (!contents->GetTitle().empty()) {
+        summary.append(u" / ").append(contents->GetTitle());
+      }
+      roo_page_label_->SetText(summary);
+      roo_page_label_->SetBackground(
+          views::CreateSolidBackground(background_color_));
+    }
+    roo_page_label_->SetVisible(show_summary);
+  }
+
   selected_keyword_view_->SetVisible(false);

   // TODO(manukh): Move constants to layout_constants.cc.
@@ -883,6 +971,13 @@ void LocationBarView::Layout(PassKey) {
     }
   };

+  if (roo_more_actions_) {
+    add_trailing_decoration(roo_more_actions_, 0,
+                            trailing_decorations_edge_padding);
+    add_trailing_decoration(roo_copy_link_, 0,
+                            trailing_decorations_edge_padding);
+  }
+
   if (features::IsPageActionsElevatedToolbarEnabled()) {
     if (page_action_container_ && page_action_container_->GetVisible()) {
       const bool is_capsule_active = page_action_container_->IsCapsuleActive();
@@ -1019,6 +1114,9 @@ void LocationBarView::Layout(PassKey) {
     position_view(omnibox_additional_text_view_, omnibox_additional_text_width);
   }

+  if (show_summary) {
+    roo_page_label_->SetBoundsRect(location_bounds);
+  }
   LayoutSuperclass<View>(this);
 }

@@ -1368,7 +1466,7 @@ int LocationBarView::GetMinimumTrailingWidth() const {
 }

 gfx::Rect LocationBarView::GetLocalBoundsWithoutEndcaps() const {
-  const int border_radius = height() / 2;
+  const int border_radius = UsesRooAddressMetrics() ? GetBorderRadius() : height() / 2;
   gfx::Rect bounds_without_endcaps(GetLocalBounds());
   bounds_without_endcaps.Inset(gfx::Insets::VH(0, border_radius));
   return bounds_without_endcaps;
@@ -1384,10 +1482,17 @@ void LocationBarView::RefreshBackground() {
                              ui::NativeTheme::PreferredContrast::kMore;

   const auto* const color_provider = GetColorProvider();
+  const auto* prefs = browser_ ? browser_->GetProfile()->GetPrefs() : nullptr;
+  const bool quiet_at_rest = !is_popup_mode_ && !high_contrast &&
+      browseros::UsesNewLook(prefs) &&
+      prefs->GetBoolean(browseros::prefs::kAppearanceAddressHover);
   SkColor normal = color_provider->GetColor(kColorLocationBarBackground);
   SkColor hovered =
       color_provider->GetColor(kColorLocationBarBackgroundHovered);

+  if (quiet_at_rest) {
+    normal = color_provider->GetColor(kColorToolbar);
+  }
   background_color_ = gfx::Tween::ColorValueBetween(opacity, normal, hovered);
   if (is_caret_visible) {
     // Match the background color to the popup if the Omnibox is visibly
@@ -1423,7 +1528,13 @@ void LocationBarView::RefreshBackground() {
     SetBackground(CreateRoundRectBackground(
         background_color_, border_color, size(),
         /*blend_mode=*/SkBlendMode::kSrcOver,
-        /*antialias=*/true, /*should_border_scale=*/true));
+        /*antialias=*/true, /*should_border_scale=*/true,
+        GetBorderRadius()));
+  }
+
+  if (roo_page_label_ && roo_page_label_->GetVisible()) {
+    roo_page_label_->SetBackground(
+        views::CreateSolidBackground(background_color_));
   }

   // Keep the views::Textfield in sync. It needs an opaque background to
@@ -2075,6 +2186,9 @@ bool LocationBarView::IsFullWebUiOmniboxReady() const {
 }

 void LocationBarView::OnOmniboxHovered(bool is_hovering) {
+  if (roo_page_label_) {
+    InvalidateLayout();
+  }
   if (is_hovering) {
     // Only show the hover animation when omnibox is in unfocused steady state.
     if (!omnibox_view_->HasFocus()) {
