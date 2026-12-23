diff --git a/chrome/browser/ui/views/profiles/profile_menu_coordinator.cc b/chrome/browser/ui/views/profiles/profile_menu_coordinator.cc
index 07f42e96ab8e83b9251bb8167c518a39a576608b..8a24c1559e3f91e5a1df51f484e7dbd49ee1454e 100644
--- a/chrome/browser/ui/views/profiles/profile_menu_coordinator.cc
+++ b/chrome/browser/ui/views/profiles/profile_menu_coordinator.cc
@@ -4,6 +4,9 @@
 
 #include "chrome/browser/ui/views/profiles/profile_menu_coordinator.h"
 
+#include "chrome/browser/ui/views/frame/vertical_tab_strip_region_view.h"
+#include "ui/views/interaction/element_tracker_views.h"
+
 #include "base/check_deref.h"
 #include "chrome/browser/profiles/profile.h"
 #include "chrome/browser/signin/identity_manager_factory.h"
@@ -97,23 +100,32 @@ void ProfileMenuCoordinator::ShowWithPromoResults(
 #endif
 
   auto avatar_toolbar_button = GetAvatarToolbarButton();
+  auto* sidebar_anchor =
+      views::ElementTrackerViews::GetInstance()->GetFirstMatchingView(
+          VerticalTabStripRegionView::kRooProfileMenuAnchor,
+          BrowserElements::From(GetBrowser())->GetContext(),
+          /*require_visible=*/true);
+  const views::BubbleAnchor anchor =
+      sidebar_anchor ? views::BubbleAnchor(sidebar_anchor)
+                     : avatar_toolbar_button;
   std::unique_ptr<ProfileMenuViewBase> bubble;
   const bool is_incognito = GetProfile()->IsIncognitoProfile();
   if (is_incognito) {
-    bubble = std::make_unique<IncognitoMenuView>(avatar_toolbar_button,
-                                                 &browser_.get());
+    bubble = std::make_unique<IncognitoMenuView>(anchor, &browser_.get());
   } else if (GetProfile()->IsEnterpriseIsolatedModeProfile()) {
-    bubble = std::make_unique<IsolatedModeMenuView>(avatar_toolbar_button,
-                                                    &browser_.get());
+    bubble = std::make_unique<IsolatedModeMenuView>(anchor, &browser_.get());
   } else {
 #if BUILDFLAG(IS_CHROMEOS)
     // Note: on Ash, only incognito windows have a profile menu.
     NOTREACHED() << "The profile menu is not implemented on Ash.";
 #else
     bubble = std::make_unique<ProfileMenuView>(
-        avatar_toolbar_button, &browser_.get(), promo_info, from_avatar_promo);
+        anchor, &browser_.get(), promo_info, from_avatar_promo);
 #endif  // BUILDFLAG(IS_CHROMEOS)
   }
+  if (sidebar_anchor) {
+    bubble->SetArrowWithoutResizing(views::BubbleBorder::TOP_LEFT);
+  }
   bubble->SetProperty(views::kElementIdentifierKey,
                       kToolbarAvatarBubbleElementId);
 
