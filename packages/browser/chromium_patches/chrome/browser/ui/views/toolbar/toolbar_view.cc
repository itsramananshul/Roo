diff --git a/chrome/browser/ui/views/toolbar/toolbar_view.cc b/chrome/browser/ui/views/toolbar/toolbar_view.cc
index bfc981b7ee720c039cd927c5cfc717ed72fa1bd5..489fd60173d8c1590554b97a49b95cbb16515667 100644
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
@@ -185,6 +195,60 @@ DEFINE_UI_CLASS_PROPERTY_KEY(bool, kActionItemUnderlineIndicatorKey, false)
 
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
@@ -409,7 +473,14 @@ void ToolbarView::Init() {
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
@@ -478,6 +549,19 @@ void ToolbarView::Init() {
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
@@ -598,6 +682,12 @@ void ToolbarView::Init() {
     avatar_ = AddChildView(std::make_unique<AvatarToolbarButton>(browser_));
     bool show_avatar_toolbar_button =
         AvatarToolbarButtonInterface::CanShowForProfile(browser_->GetProfile());
+    // BrowserOS: browseros.show_avatar_button can hide it, e.g. forced off by
+    // --disable-browseros-features=AvatarButton. Nothing changes the avatar's
+    // visibility after this, so reading the pref once per window is enough.
+    if (!prefs->GetBoolean(browseros::prefs::kShowAvatarButton)) {
+      show_avatar_toolbar_button = false;
+    }
     avatar_->SetVisible(show_avatar_toolbar_button);
   }
 
@@ -664,9 +754,7 @@ void ToolbarView::Init() {
       base::BindRepeating(&ToolbarView::OnShowHomeButtonChanged,
                           base::Unretained(this)));
 
-  if (home_) {
-    home_->SetVisible(show_home_button_.GetValue());
-  }
+  OnShowHomeButtonChanged();
 
   auto* vertical_tab_strip_state_controller =
       tabs::VerticalTabStripStateController::From(browser_view_->browser());
