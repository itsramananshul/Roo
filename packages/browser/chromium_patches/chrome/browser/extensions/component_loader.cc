diff --git a/chrome/browser/extensions/component_loader.cc b/chrome/browser/extensions/component_loader.cc
index 80927be5adaa7dac216aabc1cb8644e0edd44d9d..c49f5c12a616bacd45e459274bd5547e77949e7e 100644
--- a/chrome/browser/extensions/component_loader.cc
+++ b/chrome/browser/extensions/component_loader.cc
@@ -18,6 +18,7 @@
 #include "base/logging.h"
 #include "base/metrics/histogram_macros.h"
 #include "base/path_service.h"
+#include "base/threading/thread_restrictions.h"
 #include "base/time/time.h"
 #include "base/trace_event/trace_event.h"
 #include "base/values.h"
@@ -666,6 +667,38 @@ void ComponentLoader::DisableHelpAppForTesting() {
 }
 #endif
 
+#if BUILDFLAG(IS_MAC) || BUILDFLAG(IS_WIN)
+void ComponentLoader::AddRooAssistant() {
+  base::FilePath install_dir;
+#if BUILDFLAG(IS_MAC)
+  if (!base::PathService::Get(chrome::DIR_OUTER_BUNDLE, &install_dir)) {
+    return;
+  }
+  install_dir = install_dir.Append(FILE_PATH_LITERAL("Contents"))
+                    .Append(FILE_PATH_LITERAL("Resources"));
+#else
+  if (!base::PathService::Get(base::DIR_EXE, &install_dir)) {
+    return;
+  }
+#endif
+  const base::FilePath root =
+      install_dir.AppendASCII(kRooAssistantExtensionDirectory);
+
+  // The component must be registered before InstalledLoader reads old prefs.
+  base::ScopedAllowBlocking allow_blocking;
+  if (!base::PathExists(root)) {
+    return;
+  }
+  std::string error;
+  auto manifest = file_util::LoadManifest(root, &error);
+  if (!manifest || TryGenerateId(*manifest) != kRooAssistantExtensionId) {
+    LOG(ERROR) << "Invalid Roo Assistant component manifest";
+    return;
+  }
+  Add(std::move(*manifest), root);
+}
+#endif  // BUILDFLAG(IS_MAC) || BUILDFLAG(IS_WIN)
+
 void ComponentLoader::AddDefaultComponentExtensions(
     bool skip_session_components) {
   // Do not add component extensions that have background pages here -- add them
@@ -723,6 +756,12 @@ void ComponentLoader::AddDefaultComponentExtensionsForKioskMode(
 
 void ComponentLoader::AddDefaultComponentExtensionsWithBackgroundPages(
     bool skip_session_components) {
+#if BUILDFLAG(IS_MAC) || BUILDFLAG(IS_WIN)
+  if (!skip_session_components && profile_->IsRegularProfile()) {
+    AddRooAssistant();
+  }
+#endif
+
   const base::CommandLine* command_line =
       base::CommandLine::ForCurrentProcess();
 
