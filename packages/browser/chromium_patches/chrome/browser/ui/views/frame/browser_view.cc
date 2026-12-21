diff --git a/chrome/browser/ui/views/frame/browser_view.cc b/chrome/browser/ui/views/frame/browser_view.cc
index ea25c0c141ee6ee464049f39af1b349c0dd3a014..5ad610e2cfaa762387d4ecd8551229c1fef71345 100644
--- a/chrome/browser/ui/views/frame/browser_view.cc
+++ b/chrome/browser/ui/views/frame/browser_view.cc
@@ -59,6 +59,8 @@
 #include "chrome/browser/platform_util.h"
 #include "chrome/browser/profiles/profile.h"
 #include "chrome/browser/profiles/profile_attributes_entry.h"
+#include "chrome/browser/profiles/profile_attributes_storage.h"
+#include "chrome/browser/roo/core/roo_prefs.h"
 #include "chrome/browser/profiles/profile_avatar_icon_util.h"
 #include "chrome/browser/profiles/profile_manager.h"
 #include "chrome/browser/profiles/profile_window.h"
@@ -330,6 +332,7 @@
 #include "ui/base/window_open_disposition.h"
 #include "ui/base/window_open_disposition_utils.h"
 #include "ui/color/color_id.h"
+#include "ui/color/color_provider.h"
 #include "ui/compositor/debug_utils.h"
 #include "ui/compositor/layer.h"
 #include "ui/compositor/paint_recorder.h"
@@ -339,6 +342,9 @@
 #include "ui/events/event_utils.h"
 #include "ui/gfx/animation/animation_runner.h"
 #include "ui/gfx/canvas.h"
+#include "ui/gfx/animation/animation_delegate.h"
+#include "ui/gfx/animation/slide_animation.h"
+#include "ui/gfx/animation/tween.h"
 #include "ui/gfx/color_utils.h"
 #include "ui/gfx/geometry/outsets.h"
 #include "ui/gfx/geometry/point.h"
@@ -347,6 +353,7 @@
 #include "ui/gfx/geometry/size.h"
 #include "ui/gfx/scoped_canvas.h"
 #include "ui/gfx/scrollbar_size.h"
+#include "ui/native_theme/native_theme.h"
 #include "ui/views/accessibility/view_accessibility.h"
 #include "ui/views/accessibility/view_accessibility_utils.h"
 #include "ui/views/animation/compositor_animation_runner.h"
@@ -482,6 +489,47 @@ void CheckFocusListForCycles(views::View* const start_view) {

 #endif  // DCHECK_IS_ON()

+constexpr int kProfileShortcutModifiers = ui::EF_CONTROL_DOWN | ui::EF_SHIFT_DOWN;
+
+int ProfileShortcutDirection(const ui::Accelerator& accelerator) {
+  if (accelerator.modifiers() != kProfileShortcutModifiers ||
+      accelerator.key_state() != ui::Accelerator::KeyState::PRESSED) {
+    return 0;
+  }
+  switch (accelerator.key_code()) {
+    case ui::VKEY_OEM_4:
+      return -1;
+    case ui::VKEY_OEM_6:
+      return 1;
+    default:
+      return 0;
+  }
+}
+
+std::optional<base::FilePath> GetAdjacentRooProfile(Profile* current,
+                                                    int direction) {
+  if (!current->IsRegularProfile() || !profiles::HasProfileSwitchTargets(current)) {
+    return std::nullopt;
+  }
+
+  auto& storage =
+      g_browser_process->profile_manager()->GetProfileAttributesStorage();
+  std::vector<base::FilePath> paths;
+  for (auto* entry : storage.GetAllProfilesAttributesSortedForDisplay()) {
+    if (!entry->IsOmitted() && !entry->IsSigninRequired()) {
+      paths.push_back(entry->GetPath());
+    }
+  }
+  const auto current_it = std::ranges::find(paths, current->GetPath());
+  if (paths.size() < 2 || current_it == paths.end()) {
+    return std::nullopt;
+  }
+  const size_t index = current_it - paths.begin();
+  const size_t next =
+      (index + (direction > 0 ? 1 : paths.size() - 1)) % paths.size();
+  return paths[next];
+}
+
 bool GetGestureCommand(ui::GestureEvent* event, int* command) {
   DCHECK(command);
   *command = 0;
@@ -888,6 +936,46 @@ class BrowserView::PipExclusionObserverImpl
 ///////////////////////////////////////////////////////////////////////////////
 // BrowserView, public:

+// Each receiving window owns the transition. The source contributes only two
+// paint colors, so switching never carries profile data or view state across.
+class BrowserView::RooProfileColorTransition final
+    : public gfx::AnimationDelegate {
+ public:
+  explicit RooProfileColorTransition(BrowserView& view)
+      : view_(view), animation_(this) {
+    animation_.SetSlideDuration(base::Milliseconds(275));
+    animation_.SetTweenType(gfx::Tween::FAST_OUT_SLOW_IN);
+  }
+
+  void Start(SkColor frame, SkColor toolbar) {
+    frame_start_ = frame;
+    toolbar_start_ = toolbar;
+    animation_.Reset(0.0);
+    animation_.Show();
+    view_->ScheduleRooProfileChromePaint();
+  }
+
+  SkColor Color(bool toolbar, SkColor target) const {
+    return gfx::Tween::ColorValueBetween(animation_.GetCurrentValue(),
+                                         toolbar ? toolbar_start_ : frame_start_,
+                                         target);
+  }
+
+ private:
+  void AnimationProgressed(const gfx::Animation*) override {
+    view_->ScheduleRooProfileChromePaint();
+  }
+
+  void AnimationEnded(const gfx::Animation*) override {
+    view_->ScheduleRooProfileChromePaint();
+  }
+
+  const raw_ref<BrowserView> view_;
+  gfx::SlideAnimation animation_;
+  SkColor frame_start_ = SK_ColorTRANSPARENT;
+  SkColor toolbar_start_ = SK_ColorTRANSPARENT;
+};
+
 BrowserView::BrowserView(BrowserWindowInterface* browser)
     : views::ClientView(nullptr, nullptr),
       exclusive_access_context_(
@@ -1057,6 +1145,53 @@ BrowserView::BrowserView(BrowserWindowInterface* browser)
                           base::Unretained(this), CanFullscreen()));
   UpdateFullscreenAllowedFromPolicy(CanFullscreen());

+  // Propagate a profile-scoped appearance change to the existing Views tree.
+  // Reuse Chromium's color provider so Classic and New both remain tintable.
+  auto update_appearance = base::BindRepeating(
+      [](BrowserView* view) {
+        auto* widget = view->GetWidget();
+        if (!widget) {
+          return;
+        }
+        const auto* prefs = view->GetProfile()->GetPrefs();
+        std::optional<SkColor> tint;
+        if (view->GetProfile()->IsRegularProfile() &&
+            prefs->GetBoolean(browseros::prefs::kAppearanceProfileColors)) {
+          const auto rgb = static_cast<SkColor>(prefs->GetInteger(
+              browseros::prefs::kAppearanceProfileColor));
+          const float weight = std::clamp(
+              prefs->GetInteger(browseros::prefs::kAppearanceProfileIntensity),
+              0, 60) / 100.0f;
+          if (weight > 0.0) {
+            const bool dark =
+                ThemeServiceFactory::GetForProfile(view->GetProfile())
+                    ->BrowserUsesDarkColors();
+            tint = color_utils::AlphaBlend(
+                SkColorSetA(rgb, SK_AlphaOPAQUE),
+                dark ? SkColorSetRGB(0x19, 0x1A, 0x1C) : SK_ColorWHITE,
+                weight);
+          }
+        }
+        widget->SetUserColorOverride(tint);
+        widget->ResetLastColorProviderKey();
+        widget->ScheduleThemeChanged();
+        view->InvalidateLayout();
+      },
+      base::Unretained(this));
+  for (const char* pref : {browseros::prefs::kAppearanceLook,
+                           browseros::prefs::kAppearancePinnedTiles,
+                           browseros::prefs::kAppearanceGroupCards,
+                           browseros::prefs::kAppearanceAddressHover,
+                           browseros::prefs::kAppearanceProfileColors,
+                           browseros::prefs::kAppearanceProfileColor,
+                           browseros::prefs::kAppearanceProfileIntensity,
+                           prefs::kBrowserColorScheme}) {
+    if (GetProfile()->GetPrefs()->FindPreference(pref)) {
+      registrar_.Add(pref, update_appearance);
+    }
+  }
+  update_appearance.Run();
+
   WebUIContentsPreloadManager::GetInstance()->WarmupForBrowser(browser_.get());

   browser_->GetFeatures().InitPostBrowserViewConstruction(this);
@@ -5231,6 +5366,15 @@ bool BrowserView::AcceleratorPressed(const ui::Accelerator& accelerator) {
     return true;
   }

+  if (const int direction = ProfileShortcutDirection(accelerator);
+      direction && !accelerator.IsRepeat() &&
+      browser_->GetType() == BrowserWindowInterface::Type::TYPE_NORMAL &&
+      GetProfile()->GetPrefs()->GetBoolean(
+          browseros::prefs::kAppearanceProfileShortcuts) &&
+      SwitchRooProfile(direction)) {
+    return true;
+  }
+
   int command_id;
   // Though AcceleratorManager should not send unknown |accelerator| to us, it's
   // still possible the command cannot be executed now.
@@ -5658,6 +5802,16 @@ void BrowserView::LoadAccelerators() {
         accelerator, ui::AcceleratorManager::kNormalPriority, this);
   }

+  if (!is_app_mode && GetProfile()->IsRegularProfile()) {
+    for (auto key : {ui::VKEY_OEM_4, ui::VKEY_OEM_6}) {
+      ui::Accelerator shortcut(key, kProfileShortcutModifiers);
+      if (!accelerator_table_.contains(shortcut)) {
+        focus_manager->RegisterAccelerator(
+            shortcut, ui::AcceleratorManager::kNormalPriority, this);
+      }
+    }
+  }
+
   // Register the Esc accelerators (both press and release) to ensure they are
   // sent to the ExclusiveAccessManager for press-and-hold fullscreen exit.
   ui::Accelerator escape_pressed(ui::VKEY_ESCAPE, ui::EF_NONE,
@@ -5810,6 +5964,94 @@ void BrowserView::UpdateAcceleratorMetrics(const ui::Accelerator& accelerator,
 #endif
 }

+void BrowserView::ScheduleRooProfileChromePaint() {
+  for (views::View* view :
+       {static_cast<views::View*>(toolbar_.get()),
+        static_cast<views::View*>(top_container_.get()),
+        static_cast<views::View*>(horizontal_tab_strip_region_view_.get()),
+        static_cast<views::View*>(vertical_tab_strip_region_view_.get()),
+        main_background_region_.get()}) {
+    if (view) {
+      view->SchedulePaint();
+    }
+  }
+}
+
+SkColor BrowserView::GetRooProfileChromeColor(bool toolbar,
+                                             SkColor target) const {
+  const auto* prefs = GetProfile()->GetPrefs();
+  if (browseros::UsesNewLook(prefs) && GetProfile()->IsRegularProfile() &&
+      ui::NativeTheme::GetInstanceForNativeUi()->preferred_contrast() !=
+          ui::NativeTheme::PreferredContrast::kMore &&
+      !ThemeServiceFactory::GetForProfile(GetProfile())->UsingExtensionTheme()) {
+    const bool dark =
+        ThemeServiceFactory::GetForProfile(GetProfile())->BrowserUsesDarkColors();
+    if (toolbar) {
+      target = dark ? SkColorSetRGB(0x1D, 0x1E, 0x20) : SK_ColorWHITE;
+    } else {
+      target = dark ? SkColorSetRGB(0x19, 0x1A, 0x1C)
+                    : SkColorSetRGB(0xF6, 0xF6, 0xF7);
+    }
+    if (prefs->GetBoolean(browseros::prefs::kAppearanceProfileColors)) {
+      const auto tint = SkColorSetA(
+          static_cast<SkColor>(
+              prefs->GetInteger(browseros::prefs::kAppearanceProfileColor)),
+          SK_AlphaOPAQUE);
+      const float intensity = std::clamp(
+          prefs->GetInteger(browseros::prefs::kAppearanceProfileIntensity),
+          0, 60) / 100.0f;
+      target = color_utils::AlphaBlend(tint, target, intensity);
+    }
+  }
+  return roo_profile_color_transition_
+             ? roo_profile_color_transition_->Color(toolbar, target)
+             : target;
+}
+
+bool BrowserView::SwitchRooProfile(int direction) {
+  auto target = GetAdjacentRooProfile(GetProfile(), direction);
+  if (!target) {
+    return false;
+  }
+  SwitchRooProfileTo(*target);
+  return true;
+}
+
+void BrowserView::SwitchRooProfileTo(
+    const base::FilePath& path,
+    base::OnceCallback<void(BrowserWindowInterface*)> callback) {
+  if (!GetProfile()->IsRegularProfile() || path == GetProfile()->GetPath() ||
+      !GetColorProvider() || !gfx::Animation::ShouldRenderRichAnimation()) {
+    profiles::SwitchToProfile(path, /*always_create=*/false, std::move(callback));
+    return;
+  }
+
+  const SkColor frame = GetRooProfileChromeColor(
+      false, GetColorProvider()->GetColor(ui::kColorFrameActive));
+  const SkColor toolbar = GetRooProfileChromeColor(
+      true, GetColorProvider()->GetColor(kColorToolbar));
+  profiles::SwitchToProfile(
+      path, /*always_create=*/false,
+      base::BindOnce(
+          [](SkColor frame, SkColor toolbar,
+             base::OnceCallback<void(BrowserWindowInterface*)> callback,
+             BrowserWindowInterface* browser) {
+            auto* view = browser ? BrowserView::GetBrowserViewForBrowser(browser)
+                                 : nullptr;
+            if (view && view->GetProfile()->IsRegularProfile()) {
+              if (!view->roo_profile_color_transition_) {
+                view->roo_profile_color_transition_ =
+                    std::make_unique<RooProfileColorTransition>(*view);
+              }
+              view->roo_profile_color_transition_->Start(frame, toolbar);
+            }
+            if (callback) {
+              std::move(callback).Run(browser);
+            }
+          },
+          frame, toolbar, std::move(callback)));
+}
+
 void BrowserView::ShowAvatarBubbleFromAvatarButton(bool is_source_accelerator) {
   // TODO(b/323362927): rename the function and equivalent shortcut ID name to
   // be more precise -- about being the same as button being pressed instead of
