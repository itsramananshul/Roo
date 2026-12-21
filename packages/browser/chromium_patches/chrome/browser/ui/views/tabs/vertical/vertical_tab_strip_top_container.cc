diff --git a/chrome/browser/ui/views/tabs/vertical/vertical_tab_strip_top_container.cc b/chrome/browser/ui/views/tabs/vertical/vertical_tab_strip_top_container.cc
index d69e4dd30f732ec2767d5160b5fe22714e7d2e9d..daf30de2481483f6b7a71dfd08ae81cb3b67382e 100644
--- a/chrome/browser/ui/views/tabs/vertical/vertical_tab_strip_top_container.cc
+++ b/chrome/browser/ui/views/tabs/vertical/vertical_tab_strip_top_container.cc
@@ -5,4 +5,6 @@
 #include "chrome/browser/ui/views/tabs/vertical/vertical_tab_strip_top_container.h"
 
+#include <algorithm>
+
 #include "chrome/browser/ui/actions/chrome_action_id.h"
 #include "chrome/browser/ui/browser_commands.h"
@@ -89,4 +91,62 @@ views::ProposedLayout VerticalTabStripTopContainer::CalculateProposedLayout(
 
   const bool is_collapsed = state_controller_->IsCollapsed();
+  const bool show_profile = roo_profile_row_ && roo_profile_row_->GetVisible();
+  const gfx::Size profile_size =
+      show_profile
+          ? roo_profile_row_->GetPreferredSize(
+                views::SizeBounds(available_width, {}))
+          : gfx::Size();
+  const int top_row_height =
+      toolbar_height_ > 0 ? toolbar_height_ : GetBaselineMinHeight();
+
+  if (roo_new_look_) {
+    // New look uses the top row for the profile button only. Tab search and
+    // saved groups live in the app menu, and the toolbar sidebar button
+    // controls collapsed state.
+    combo_button_orientation_ = views::LayoutOrientation::kHorizontal;
+    if (unfocus_button_) {
+      layout.child_layouts.emplace_back(unfocus_button_.get(), false,
+                                        gfx::Rect());
+    }
+    if (collapse_button_) {
+      layout.child_layouts.emplace_back(collapse_button_.get(), false,
+                                        gfx::Rect());
+    }
+    if (combo_button_) {
+      layout.child_layouts.emplace_back(combo_button_.get(), false,
+                                        gfx::Rect());
+    }
+    if (show_profile) {
+      const int profile_x = std::clamp(
+          caption_button_width_, 0,
+          std::max(0, host_size.width() - profile_size.width()));
+      const int row_height =
+          is_collapsed ? profile_size.height() + 8
+                       : std::max(top_row_height, profile_size.height());
+      const int profile_y =
+          is_collapsed ? 4 : std::max(0, (row_height - profile_size.height()) / 2);
+      layout.child_layouts.emplace_back(
+          roo_profile_row_.get(), true,
+          gfx::Rect(profile_x, profile_y, profile_size.width(),
+                    profile_size.height()));
+      host_size.SetToMax(gfx::Size(host_size.width(), row_height));
+    } else {
+      layout.child_layouts.emplace_back(roo_profile_row_.get(), false, gfx::Rect());
+      host_size.SetToMax(gfx::Size(0, 0));
+    }
+    layout.host_size = host_size;
+    return layout;
+  }
+
+  const bool show_unfocus = unfocus_button_ && unfocus_button_->GetVisible();
+  const bool show_collapse = collapse_button_ && collapse_button_->GetVisible();
+  bool show_combo = false;
+  if (combo_button_) {
+    const bool start_button_visible = combo_button_->start_button() &&
+                                      combo_button_->start_button()->GetVisible();
+    const bool end_button_visible = combo_button_->end_button() &&
+                                    combo_button_->end_button()->GetVisible();
+    show_combo = start_button_visible || end_button_visible;
+  }
 
   // Once the available width is below the collapse snap width, we update the
@@ -104,7 +164,7 @@ views::ProposedLayout VerticalTabStripTopContainer::CalculateProposedLayout(
     // baseline offset.
     int first_button_height = 0;
-    if (unfocus_button_ && unfocus_button_->GetVisible()) {
+    if (show_unfocus) {
       first_button_height = unfocus_button_->GetPreferredSize().height();
-    } else if (collapse_button_ && collapse_button_->GetVisible()) {
+    } else if (show_collapse) {
       first_button_height = collapse_button_->GetPreferredSize().height();
     }
@@ -122,38 +182,41 @@ views::ProposedLayout VerticalTabStripTopContainer::CalculateProposedLayout(
     }
 
-    if (unfocus_button_ && unfocus_button_->GetVisible()) {
-      const gfx::Size pref_size = unfocus_button_->GetPreferredSize();
-      int x = is_collapsed
-                  ? 0
-                  : std::max(0, (host_size.width() - pref_size.width()) / 2);
-      gfx::Rect bounds(x, current_y, pref_size.width(), pref_size.height());
-      layout.child_layouts.emplace_back(unfocus_button_.get(),
-                                        unfocus_button_->GetVisible(), bounds);
-      host_size.SetToMax(gfx::Size(bounds.right(), 0));
-
-      current_y += pref_size.height();
+    if (unfocus_button_) {
+      if (show_unfocus) {
+        const gfx::Size pref_size = unfocus_button_->GetPreferredSize();
+        int x = is_collapsed
+                    ? 0
+                    : std::max(0, (host_size.width() - pref_size.width()) / 2);
+        gfx::Rect bounds(x, current_y, pref_size.width(), pref_size.height());
+        layout.child_layouts.emplace_back(unfocus_button_.get(), true, bounds);
+        host_size.SetToMax(gfx::Size(bounds.right(), 0));
+
+        current_y += pref_size.height();
+      } else {
+        layout.child_layouts.emplace_back(unfocus_button_.get(), false,
+                                          gfx::Rect());
+      }
     }
 
-    if (collapse_button_ && collapse_button_->GetVisible()) {
-      const gfx::Size pref_size = collapse_button_->GetPreferredSize();
-      int x = is_collapsed
-                  ? 0
-                  : std::max(0, (host_size.width() - pref_size.width()) / 2);
-      gfx::Rect bounds(x, current_y, pref_size.width(), pref_size.height());
-      layout.child_layouts.emplace_back(collapse_button_.get(),
-                                        collapse_button_->GetVisible(), bounds);
-      host_size.SetToMax(gfx::Size(bounds.right(), 0));
-
-      current_y += pref_size.height();
+    if (collapse_button_) {
+      if (show_collapse) {
+        const gfx::Size pref_size = collapse_button_->GetPreferredSize();
+        int x = is_collapsed
+                    ? 0
+                    : std::max(0, (host_size.width() - pref_size.width()) / 2);
+        gfx::Rect bounds(x, current_y, pref_size.width(), pref_size.height());
+        layout.child_layouts.emplace_back(collapse_button_.get(), true,
+                                          bounds);
+        host_size.SetToMax(gfx::Size(bounds.right(), 0));
+
+        current_y += pref_size.height();
+      } else {
+        layout.child_layouts.emplace_back(collapse_button_.get(), false,
+                                          gfx::Rect());
+      }
     }
 
     if (combo_button_) {
-      // In the case that neither of the combo button components are visible, we
-      // do not want to add any extra padding to the top container.
-      bool start_button_visible = combo_button_->start_button() &&
-                                  combo_button_->start_button()->GetVisible();
-      bool end_button_visible = combo_button_->end_button() &&
-                                combo_button_->end_button()->GetVisible();
-      if (start_button_visible || end_button_visible) {
+      if (show_combo) {
         current_y += GetLayoutConstant(
             LayoutConstant::kVerticalTabStripCollapsedVerticalPadding);
@@ -177,6 +240,5 @@ views::ProposedLayout VerticalTabStripTopContainer::CalculateProposedLayout(
                           : std::max(0, (host_size.width() - width) / 2);
         gfx::Rect bounds(padding, current_y, width, pref_size.height());
-        layout.child_layouts.emplace_back(combo_button_.get(),
-                                          combo_button_->GetVisible(), bounds);
+        layout.child_layouts.emplace_back(combo_button_.get(), true, bounds);
         host_size.SetToMax(gfx::Size(bounds.right(), 0));
 
@@ -186,6 +248,26 @@ views::ProposedLayout VerticalTabStripTopContainer::CalculateProposedLayout(
                 LayoutConstant::kVerticalTabStripCollapsedVerticalPadding);
       } else if (caption_button_width_ != 0) {
+        layout.child_layouts.emplace_back(combo_button_.get(), false,
+                                          gfx::Rect());
         current_y += GetLayoutConstant(
             LayoutConstant::kVerticalTabStripCollapsedVerticalPadding);
+      } else {
+        layout.child_layouts.emplace_back(combo_button_.get(), false,
+                                          gfx::Rect());
+      }
+    }
+
+    if (roo_profile_row_) {
+      if (show_profile) {
+        current_y += 4;
+        const int profile_x =
+            std::max(0, (host_size.width() - profile_size.width()) / 2);
+        gfx::Rect bounds(profile_x, current_y, profile_size.width(),
+                         profile_size.height());
+        layout.child_layouts.emplace_back(roo_profile_row_.get(), true, bounds);
+        host_size.SetToMax(gfx::Size(bounds.right(), 0));
+        current_y += profile_size.height();
+      } else {
+        layout.child_layouts.emplace_back(roo_profile_row_.get(), false, gfx::Rect());
       }
     }
@@ -195,9 +277,9 @@ views::ProposedLayout VerticalTabStripTopContainer::CalculateProposedLayout(
     // If the vertical tab strip is uncollapsed, then lay out the buttons
     // horizontally. The exact y-level of the buttons depends on if they can lay
-    // on one line or not.
+    // one line or not.
     combo_button_orientation_ = views::LayoutOrientation::kHorizontal;
 
     const int baseline_height = GetBaselineMinHeight();
-    host_size.SetToMax(gfx::Size(0, baseline_height));
+    host_size.SetToMax(gfx::Size(0, std::max(baseline_height, top_row_height)));
 
     // If there is not enough space for the buttons on a single line with
@@ -206,8 +288,32 @@ views::ProposedLayout VerticalTabStripTopContainer::CalculateProposedLayout(
                                          WillWrapDueToOverflow(available_width);
 
+    const int profile_leading = RooProfileLeadingWidth();
+    int profile_x = 0;
+    if (show_profile) {
+      profile_x = std::clamp(
+          caption_button_width_, 0,
+          std::max(0, host_size.width() - profile_size.width()));
+      const int profile_y =
+          std::max(0, (top_row_height - profile_size.height()) / 2);
+      layout.child_layouts.emplace_back(
+          roo_profile_row_.get(), true,
+          gfx::Rect(profile_x, profile_y, profile_size.width(),
+                    profile_size.height()));
+    } else if (roo_profile_row_) {
+      layout.child_layouts.emplace_back(roo_profile_row_.get(), false, gfx::Rect());
+    }
+    const int profile_offset =
+        show_profile
+            ? std::max(profile_leading,
+                       profile_x + profile_size.width() +
+                           GetLayoutConstant(
+                               LayoutConstant::kVerticalTabStripTopButtonPadding) -
+                               caption_button_width_)
+            : 0;
+
     const int left_alignment =
         (wrapped_due_to_overflow || is_exiting_expand_on_hover_)
             ? 0
-            : caption_button_width_;
+            : caption_button_width_ + profile_offset;
 
     int y_baseline = host_size.height() / 2;
@@ -226,28 +332,37 @@ views::ProposedLayout VerticalTabStripTopContainer::CalculateProposedLayout(
 
     int current_y = 0;
-    if (unfocus_button_ && unfocus_button_->GetVisible()) {
-      const gfx::Size pref_size = unfocus_button_->GetPreferredSize();
-      gfx::Rect bounds(left_alignment,
-                       std::max(0, y_baseline - pref_size.height() / 2),
-                       pref_size.width(), pref_size.height());
-      layout.child_layouts.emplace_back(unfocus_button_.get(),
-                                        unfocus_button_->GetVisible(), bounds);
-      current_y =
-          bounds.bottom() +
-          GetLayoutConstant(
-              LayoutConstant::kVerticalTabStripCollapsedVerticalPadding);
+    if (unfocus_button_) {
+      if (show_unfocus) {
+        const gfx::Size pref_size = unfocus_button_->GetPreferredSize();
+        gfx::Rect bounds(left_alignment,
+                         std::max(0, y_baseline - pref_size.height() / 2),
+                         pref_size.width(), pref_size.height());
+        layout.child_layouts.emplace_back(unfocus_button_.get(), true, bounds);
+        current_y =
+            bounds.bottom() +
+            GetLayoutConstant(
+                LayoutConstant::kVerticalTabStripCollapsedVerticalPadding);
+      } else {
+        layout.child_layouts.emplace_back(unfocus_button_.get(), false,
+                                          gfx::Rect());
+      }
     }
 
-    if (collapse_button_ && collapse_button_->GetVisible()) {
-      const gfx::Size pref_size = collapse_button_->GetPreferredSize();
-      gfx::Rect bounds(left_alignment,
-                       std::max(0, y_baseline - pref_size.height() / 2),
-                       pref_size.width(), pref_size.height());
-      layout.child_layouts.emplace_back(collapse_button_.get(),
-                                        collapse_button_->GetVisible(), bounds);
-      current_y =
-          bounds.bottom() +
-          GetLayoutConstant(
-              LayoutConstant::kVerticalTabStripCollapsedVerticalPadding);
+    if (collapse_button_) {
+      if (show_collapse) {
+        const gfx::Size pref_size = collapse_button_->GetPreferredSize();
+        gfx::Rect bounds(left_alignment,
+                         std::max(0, y_baseline - pref_size.height() / 2),
+                         pref_size.width(), pref_size.height());
+        layout.child_layouts.emplace_back(collapse_button_.get(), true,
+                                          bounds);
+        current_y =
+            bounds.bottom() +
+            GetLayoutConstant(
+                LayoutConstant::kVerticalTabStripCollapsedVerticalPadding);
+      } else {
+        layout.child_layouts.emplace_back(collapse_button_.get(), false,
+                                          gfx::Rect());
+      }
     }
 
@@ -258,14 +373,19 @@ views::ProposedLayout VerticalTabStripTopContainer::CalculateProposedLayout(
 
     if (combo_button_) {
-      const gfx::Size pref_size = combo_button_->GetPreferredSizeForOrientation(
-          combo_button_orientation_);
-      right_alignment -= pref_size.width();
-      gfx::Rect bounds(wrap_during_animation ? 0 : right_alignment,
-                       wrap_during_animation
-                           ? current_y
-                           : std::max(0, y_baseline - pref_size.height() / 2),
-                       pref_size.width(), pref_size.height());
-      layout.child_layouts.emplace_back(combo_button_.get(),
-                                        combo_button_->GetVisible(), bounds);
+      if (show_combo) {
+        const gfx::Size pref_size =
+            combo_button_->GetPreferredSizeForOrientation(
+                combo_button_orientation_);
+        right_alignment -= pref_size.width();
+        gfx::Rect bounds(wrap_during_animation ? 0 : right_alignment,
+                         wrap_during_animation
+                             ? current_y
+                             : std::max(0, y_baseline - pref_size.height() / 2),
+                         pref_size.width(), pref_size.height());
+        layout.child_layouts.emplace_back(combo_button_.get(), true, bounds);
+      } else {
+        layout.child_layouts.emplace_back(combo_button_.get(), false,
+                                          gfx::Rect());
+      }
     }
   }
@@ -416,8 +536,35 @@ void VerticalTabStripTopContainer::SetIsExitingExpandOnHoverForLayout(
 }
 
+void VerticalTabStripTopContainer::SetRooProfileRow(
+    std::unique_ptr<views::View> profile_row) {
+  CHECK(!roo_profile_row_);
+  roo_profile_row_ = AddChildView(std::move(profile_row));
+  InvalidateLayout();
+}
+
+void VerticalTabStripTopContainer::SetRooNewLook(bool new_look) {
+  if (roo_new_look_ == new_look) {
+    return;
+  }
+  roo_new_look_ = new_look;
+  InvalidateLayout();
+}
+
+int VerticalTabStripTopContainer::RooProfileLeadingWidth() const {
+  if (!roo_profile_row_ || !roo_profile_row_->GetVisible()) {
+    return 0;
+  }
+  return roo_profile_row_->GetPreferredSize(views::SizeBounds()).width() +
+         GetLayoutConstant(LayoutConstant::kVerticalTabStripTopButtonPadding);
+}
+
 bool VerticalTabStripTopContainer::WillWrapDueToOverflow(
     int available_width) const {
-  return caption_button_width_ > 0 &&
-         GetPreferredWidth() + caption_button_width_ >= available_width;
+  if (roo_new_look_) {
+    return false;
+  }
+  const int leading = caption_button_width_ + RooProfileLeadingWidth();
+  return leading > 0 && GetPreferredWidth() > 0 &&
+         leading + GetPreferredWidth() >= available_width;
 }
 
@@ -427,4 +574,7 @@ void VerticalTabStripTopContainer::OnCollapseButtonContextMenuClosed() {
 
 int VerticalTabStripTopContainer::GetPreferredWidth() const {
+  if (roo_new_look_) {
+    return 0;
+  }
   int total_width = 0;
   int padding =
@@ -432,8 +582,10 @@ int VerticalTabStripTopContainer::GetPreferredWidth() const {
 
   // Combo Button
-  total_width += combo_button_
-                     ->GetPreferredSizeForOrientation(
-                         views::LayoutOrientation::kHorizontal)
-                     .width();
+  if (combo_button_ && combo_button_->GetVisible()) {
+    total_width += combo_button_
+                       ->GetPreferredSizeForOrientation(
+                           views::LayoutOrientation::kHorizontal)
+                       .width();
+  }
 
   // Collapse Button
