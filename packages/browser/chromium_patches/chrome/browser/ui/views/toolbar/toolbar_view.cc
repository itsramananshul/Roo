diff --git a/chrome/browser/ui/views/toolbar/toolbar_view.cc b/chrome/browser/ui/views/toolbar/toolbar_view.cc
index bfc981b7ee720c039cd927c5cfc717ed72fa1bd5..bc9c16f96a39a7fa00e1b40844a138560dccefab 100644
--- a/chrome/browser/ui/views/toolbar/toolbar_view.cc
+++ b/chrome/browser/ui/views/toolbar/toolbar_view.cc
@@ -5,6 +5,7 @@
 #include "chrome/browser/ui/views/toolbar/toolbar_view.h"

 #include <algorithm>
+#include <cstdlib>
 #include <memory>
 #include <utility>

@@ -21,10 +22,12 @@
 #include "base/strings/utf_string_conversions.h"
 #include "base/trace_event/trace_event.h"
 #include "build/build_config.h"
+#include "cc/paint/paint_flags.h"
 #include "chrome/app/chrome_command_ids.h"
 #include "chrome/browser/actor/ui/actor_ui_metrics.h"
 #include "chrome/browser/actor/ui/task_list_bubble/actor_task_list_bubble.h"
 #include "chrome/browser/actor/ui/task_list_bubble/actor_task_list_bubble_controller.h"
+#include "chrome/browser/roo/customization/customization_pref_names.h"
 #include "chrome/browser/command_updater.h"
 #include "chrome/browser/glic/browser_ui/glic_actor_nudge_controller.h"
 #include "chrome/browser/glic/browser_ui/glic_actor_task_icon_manager_factory.h"
@@ -39,6 +42,10 @@
 #include "chrome/browser/media/router/media_router_feature.h"
 #include "chrome/browser/performance_manager/public/user_tuning/user_tuning_utils.h"
 #include "chrome/browser/profiles/profile.h"
+#include "chrome/browser/roo/core/roo_appearance_metrics.h"
+#include "chrome/browser/roo/core/roo_prefs.h"
+#include "ui/events/event.h"
+#include "ui/views/accessibility/view_accessibility.h"
 #include "chrome/browser/profiles/profiles_state.h"
 #include "chrome/browser/themes/theme_properties.h"
 #include "chrome/browser/ui/actions/chrome_action_id.h"
@@ -158,6 +165,8 @@
 #include "ui/views/actions/action_view_controller.h"
 #include "ui/views/background.h"
 #include "ui/views/cascading_property.h"
+#include "ui/views/controls/button/image_button.h"
+#include "ui/views/controls/button/image_button_factory.h"
 #include "ui/views/controls/button/label_button.h"
 #include "ui/views/controls/separator.h"
 #include "ui/views/layout/fill_layout.h"
@@ -166,6 +175,7 @@
 #include "ui/views/layout/proposed_layout.h"
 #include "ui/views/mouse_watcher.h"
 #include "ui/views/mouse_watcher_view_host.h"
+#include "ui/views/vector_icons.h"
 #include "ui/views/view.h"
 #include "ui/views/view_class_properties.h"
 #include "ui/views/view_utils.h"
@@ -185,6 +195,63 @@ DEFINE_UI_CLASS_PROPERTY_KEY(bool, kActionItemUnderlineIndicatorKey, false)

 namespace {

+class RooProfileGrip final : public views::View {
+  METADATA_HEADER(RooProfileGrip, views::View)
+
+ public:
+  explicit RooProfileGrip(BrowserView* browser_view)
+      : browser_view_(browser_view) {
+    SetPreferredSize(gfx::Size(browseros::appearance::kToolbarGripWidth,
+                               browseros::appearance::kToolbarHeight));
+    SetFocusBehavior(FocusBehavior::NEVER);
+  }
+
+  void OnPaint(gfx::Canvas* canvas) override {
+    View::OnPaint(canvas);
+    if (browseros::UsesNewLook(browser_view_->GetProfile()->GetPrefs())) {
+      return;
+    }
+    cc::PaintFlags flags;
+    flags.setAntiAlias(true);
+    flags.setColor(GetColorProvider()->GetColor(kColorToolbarButtonIcon));
+    canvas->DrawRoundRect(
+        gfx::RectF((width() - 18) / 2.0f, (height() - 2) / 2.0f, 18, 2),
+        1, flags);
+  }
+
+  bool OnMousePressed(const ui::MouseEvent& event) override {
+    start_x_ = event.root_location().x();
+    return event.IsOnlyLeftMouseButton();
+  }
+
+  bool OnMouseDragged(const ui::MouseEvent& event) override { return true; }
+
+  void OnMouseReleased(const ui::MouseEvent& event) override {
+    const int delta = event.root_location().x() - start_x_;
+    if (std::abs(delta) >= 56) {
+      browser_view_->SwitchRooProfile(delta < 0 ? 1 : -1);
+    }
+  }
+
+  void OnGestureEvent(ui::GestureEvent* event) override {
+    if (event->type() != ui::EventType::kGestureSwipe) {
+      return;
+    }
+    const auto& details = event->details();
+    if (details.swipe_left() || details.swipe_right()) {
+      browser_view_->SwitchRooProfile(details.swipe_left() ? 1 : -1);
+      event->SetHandled();
+    }
+  }
+
+ private:
+  const raw_ptr<BrowserView> browser_view_;
+  int start_x_ = 0;
+};
+
+BEGIN_METADATA(RooProfileGrip)
+END_METADATA
+
 // Gets the display mode for a given browser.
 ToolbarView::DisplayMode GetDisplayMode(BrowserWindowInterface* browser) {
   // Checked in this order because even tabbed PWAs use the CUSTOM_TAB
@@ -409,7 +476,14 @@ void ToolbarView::Init() {
   // profile (only regular and incognito profiles host extensions).
   if (!browser_->GetProfile()->IsGuestSession() &&
       !features::IsWebUIExtensionsContainerEnabled()) {
-    extensions_container = std::make_unique<ExtensionsToolbarDesktop>(browser_);
+    // BrowserOS: with browseros.show_extensions_toolbar off, e.g. forced by
+    // --disable-browseros-features=ExtensionsToolbar, use the auto-hide mode of
+    // web-app windows. The area then appears only while an extension popup or
+    // the extensions menu needs it, so popups keep their anchor.
+    extensions_container = std::make_unique<ExtensionsToolbarDesktop>(
+        browser_, prefs->GetBoolean(browseros::prefs::kShowExtensionsToolbar)
+                      ? ExtensionsToolbarDesktop::DisplayMode::kNormal
+                      : ExtensionsToolbarDesktop::DisplayMode::kAutoHide);

     toolbar_divider = std::make_unique<ToolbarDivider>();
   }
@@ -424,6 +498,29 @@ void ToolbarView::Init() {
 #endif

   // Always add children in order from left to right, for accessibility.
+  if (tabs::VerticalTabStripStateController::From(browser_view_->browser())) {
+    auto sidebar_button = views::CreateVectorImageButtonWithNativeTheme(
+        base::BindRepeating(callback, browser_, IDC_TOGGLE_VERTICAL_TABS_COLLAPSE),
+        views::kMenuCloseCustomIcon, 16, kColorToolbarButtonIcon,
+        kColorToolbarButtonIconInactive, kColorToolbarButtonIcon);
+    sidebar_button->SetTooltipText(u"Toggle sidebar");
+    sidebar_button->GetViewAccessibility().SetName(u"Toggle sidebar");
+    sidebar_button->SetPreferredSize(gfx::Size(
+        browseros::appearance::kNavButtonSize, browseros::appearance::kNavButtonSize));
+    auto* added = AddChildView(std::move(sidebar_button));
+    added->SetVisible(browseros::UsesNewLook(prefs));
+    roo_browser_look_.Init(
+        browseros::prefs::kAppearanceLook, prefs,
+        base::BindRepeating(
+            [](ToolbarView* toolbar, views::View* button,
+               const PrefService* prefs) {
+              button->SetVisible(browseros::UsesNewLook(prefs));
+              toolbar->UpdateRooToolbarMetrics();
+            },
+            base::Unretained(this), base::Unretained(added),
+            base::Unretained(prefs)));
+  }
+
   if (!features::IsWebUIBackForwardButtonEnabled()) {
     back_ = AddChildView(std::make_unique<BackForwardButton>(
         BackForwardButton::Direction::kBack,
@@ -478,6 +575,19 @@ void ToolbarView::Init() {
     contextual_tasks_button_ = AddChildViewAt(std::move(button), 0);
   }

+  if (browser_->GetProfile()->IsRegularProfile()) {
+    auto* grip = AddChildView(std::make_unique<RooProfileGrip>(browser_view_));
+    grip->SetVisible(prefs->GetBoolean(browseros::prefs::kAppearanceProfileSwipe));
+    show_roo_profile_grip_.Init(
+        browseros::prefs::kAppearanceProfileSwipe, prefs,
+        base::BindRepeating(
+            [](views::View* grip, const PrefService* prefs) {
+              grip->SetVisible(
+                  prefs->GetBoolean(browseros::prefs::kAppearanceProfileSwipe));
+            },
+            base::Unretained(grip), base::Unretained(prefs)));
+  }
+
   if (location_bar_view) {
     location_bar_view_ = AddChildView(std::move(location_bar_view));
     location_bar_ = location_bar_view_;
@@ -598,7 +708,15 @@ void ToolbarView::Init() {
     avatar_ = AddChildView(std::make_unique<AvatarToolbarButton>(browser_));
     bool show_avatar_toolbar_button =
         AvatarToolbarButtonInterface::CanShowForProfile(browser_->GetProfile());
-    avatar_->SetVisible(show_avatar_toolbar_button);
+    // BrowserOS: browseros.show_avatar_button can hide it, e.g. forced off by
+    // --disable-browseros-features=AvatarButton. Nothing changes the avatar's
+    // visibility after this, so reading the pref once per window is enough.
+    if (!prefs->GetBoolean(browseros::prefs::kShowAvatarButton)) {
+      show_avatar_toolbar_button = false;
+    }
+    avatar_->SetVisible(show_avatar_toolbar_button &&
+                        !(UsesRooDesktopToolbarMetrics() &&
+                          browser_->GetProfile()->IsRegularProfile()));
   }

   // Only manage the overflow button when there are at least some views
@@ -664,9 +782,7 @@ void ToolbarView::Init() {
       base::BindRepeating(&ToolbarView::OnShowHomeButtonChanged,
                           base::Unretained(this)));

-  if (home_) {
-    home_->SetVisible(show_home_button_.GetValue());
-  }
+  OnShowHomeButtonChanged();

   auto* vertical_tab_strip_state_controller =
       tabs::VerticalTabStripStateController::From(browser_view_->browser());
@@ -1391,6 +1507,9 @@ gfx::Size ToolbarView::CalculatePreferredSize(
         size.SetToMin({size.width(), max_height});
       }
   }
+  if (UsesRooDesktopToolbarMetrics()) {
+    size.set_height(browseros::appearance::kToolbarHeight);
+  }
   size.set_height(size.height() * size_animation_.GetCurrentValue());
   return size;
 }
@@ -1429,6 +1548,9 @@ gfx::Size ToolbarView::GetMinimumSize() const {
             default_margin + overflow_button_->GetMinimumSize().width(), 0);
       }
   }
+  if (UsesRooDesktopToolbarMetrics()) {
+    size.set_height(browseros::appearance::kToolbarHeight);
+  }
   size.set_height(size.height() * size_animation_.GetCurrentValue());
   return size;
 }
@@ -1666,9 +1788,69 @@ void ToolbarView::InitLayout() {
     }
   }

+  if (UsesRooDesktopToolbarMetrics()) {
+    UpdateRooToolbarMetrics();
+  }
   LayoutCommon();
 }

+bool ToolbarView::UsesRooDesktopToolbarMetrics() const {
+  return display_mode_ == DisplayMode::kNormal &&
+         GetLayoutConstant(LayoutConstant::kToolbarButtonHeight) <
+             browseros::appearance::kToolbarHeight &&
+         browseros::UsesNewLook(browser_->GetProfile()->GetPrefs());
+}
+
+void ToolbarView::UpdateRooToolbarMetrics() {
+  if (!layout_manager_) {
+    return;
+  }
+  const bool compact = UsesRooDesktopToolbarMetrics();
+  OnShowHomeButtonChanged();
+  if (split_tabs_) {
+    split_tabs_->UpdateButtonVisibility();
+  }
+  if (avatar_) {
+    const auto* prefs = browser_->GetProfile()->GetPrefs();
+    const bool new_regular_window = compact && browser_->GetProfile()->IsRegularProfile();
+    avatar_->SetVisible(!new_regular_window &&
+                        prefs->GetBoolean(browseros::prefs::kShowAvatarButton) &&
+                        AvatarToolbarButtonInterface::CanShowForProfile(
+                            browser_->GetProfile()));
+  }
+  if (!compact && !roo_toolbar_metrics_applied_) {
+    return;
+  }
+  roo_toolbar_metrics_applied_ = compact;
+  const int nav_size = browseros::appearance::kNavButtonSize;
+  const auto preferred = compact ? std::make_optional(gfx::Size(nav_size, nav_size))
+                                 : std::nullopt;
+  layout_manager_->SetDefault(
+      views::kMarginsKey,
+      gfx::Insets::VH(0, compact ? browseros::appearance::kToolbarGap
+                                 : GetLayoutConstant(LayoutConstant::kToolbarIconDefaultMargin)));
+  for (views::View* nav : {static_cast<views::View*>(back_.get()),
+                           static_cast<views::View*>(forward_.get()),
+                           static_cast<views::View*>(reload_.get())}) {
+    if (nav) {
+      nav->SetPreferredSize(preferred);
+      if (compact) {
+        nav->SetProperty(views::kMarginsKey,
+                         gfx::Insets::VH(0, browseros::appearance::kNavButtonGap));
+      } else {
+        nav->ClearProperty(views::kMarginsKey);
+      }
+    }
+  }
+  if (location_bar_view_) {
+    location_bar_view_->SetProperty(
+        views::kMarginsKey,
+        gfx::Insets::VH(0, compact ? browseros::appearance::kToolbarGap
+                                   : GetLayoutConstant(LayoutConstant::kLocationBarMargin)));
+  }
+  PreferredSizeChanged();
+}
+
 void ToolbarView::LayoutCommon() {
   DCHECK(display_mode_ == DisplayMode::kNormal);

@@ -1742,6 +1924,11 @@ void ToolbarView::LayoutCommon() {
       interior_margin.set_right(0);
     }
   }
+  if (UsesRooDesktopToolbarMetrics()) {
+    interior_margin.set_left(browseros::appearance::kToolbarLeadingPadding);
+    interior_margin.set_top(0);
+    interior_margin.set_bottom(0);
+  }
   layout_manager_->SetInteriorMargin(interior_margin);

   // Extend buttons to the window edge if we're either in a maximized or
@@ -2086,7 +2273,8 @@ void ToolbarView::OnShowForwardButtonChanged() {

 void ToolbarView::OnShowHomeButtonChanged() {
   if (home_) {
-    home_->SetVisible(show_home_button_.GetValue());
+    home_->SetVisible(!UsesRooDesktopToolbarMetrics() &&
+                      show_home_button_.GetValue());
   }
 }

@@ -2106,6 +2294,7 @@ void ToolbarView::OnTouchUiChanged() {
                                       gfx::Insets::VH(0, location_bar_margin));
     }

+    UpdateRooToolbarMetrics();
     LoadImages();
     PreferredSizeChanged();
   }
