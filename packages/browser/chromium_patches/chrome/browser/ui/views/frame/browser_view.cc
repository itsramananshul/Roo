diff --git a/chrome/browser/ui/views/frame/browser_view.cc b/chrome/browser/ui/views/frame/browser_view.cc
index ea25c0c141ee6ee464049f39af1b349c0dd3a014..03f325db0a754223f03c3e1e36c8e85508295729 100644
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
@@ -482,6 +484,47 @@ void CheckFocusListForCycles(views::View* const start_view) {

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
+bool CycleRooProfile(Profile* current, int direction) {
+  if (!current->IsRegularProfile() || !profiles::HasProfileSwitchTargets(current)) {
+    return false;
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
+    return false;
+  }
+  const size_t index = current_it - paths.begin();
+  const size_t next =
+      (index + (direction > 0 ? 1 : paths.size() - 1)) % paths.size();
+  profiles::SwitchToProfile(paths[next], /*always_create=*/false);
+  return true;
+}
+
 bool GetGestureCommand(ui::GestureEvent* event, int* command) {
   DCHECK(command);
   *command = 0;
@@ -1057,6 +1100,53 @@ BrowserView::BrowserView(BrowserWindowInterface* browser)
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
+            const bool dark = ThemeServiceFactory::GetForProfile(view->GetProfile())
+                                  ->GetBrowserColorScheme() ==
+                              ThemeService::BrowserColorScheme::kDark;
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
@@ -5231,6 +5321,15 @@ bool BrowserView::AcceleratorPressed(const ui::Accelerator& accelerator) {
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
@@ -5658,6 +5757,16 @@ void BrowserView::LoadAccelerators() {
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
@@ -5810,6 +5919,10 @@ void BrowserView::UpdateAcceleratorMetrics(const ui::Accelerator& accelerator,
 #endif
 }

+bool BrowserView::SwitchRooProfile(int direction) {
+  return CycleRooProfile(GetProfile(), direction);
+}
+
 void BrowserView::ShowAvatarBubbleFromAvatarButton(bool is_source_accelerator) {
   // TODO(b/323362927): rename the function and equivalent shortcut ID name to
   // be more precise -- about being the same as button being pressed instead of
