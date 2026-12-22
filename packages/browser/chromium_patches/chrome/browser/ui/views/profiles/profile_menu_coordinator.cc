diff --git a/chrome/browser/ui/views/profiles/profile_menu_coordinator.cc b/chrome/browser/ui/views/profiles/profile_menu_coordinator.cc
index 07f42e96ab8e83b9251bb8167c518a39a576608b..faeff82a5c321bacdbb356acefcade69baa9b6c8 100644
--- a/chrome/browser/ui/views/profiles/profile_menu_coordinator.cc
+++ b/chrome/browser/ui/views/profiles/profile_menu_coordinator.cc
@@ -5,4 +5,8 @@
 #include "chrome/browser/ui/views/profiles/profile_menu_coordinator.h"

+#include "chrome/browser/roo/core/roo_prefs.h"
+#include "chrome/browser/ui/views/frame/vertical_tab_strip_region_view.h"
+#include "ui/views/interaction/element_tracker_views.h"
+
 #include "base/check_deref.h"
 #include "chrome/browser/profiles/profile.h"
@@ -115,4 +119,13 @@ void ProfileMenuCoordinator::ShowWithPromoResults(
 #endif  // BUILDFLAG(IS_CHROMEOS)
   }
+  if (browseros::UsesNewLook(GetProfile()->GetPrefs())) {
+    auto* anchor = views::ElementTrackerViews::GetInstance()->GetFirstMatchingView(
+        VerticalTabStripRegionView::kRooProfileMenuAnchor,
+        BrowserElements::From(GetBrowser())->GetContext(),
+        /*require_visible=*/true);
+    if (anchor) {
+      bubble->SetAnchorView(anchor);
+    }
+  }
   bubble->SetProperty(views::kElementIdentifierKey,
                       kToolbarAvatarBubbleElementId);
