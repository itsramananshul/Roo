diff --git a/chrome/install_static/chromium_install_modes.h b/chrome/install_static/chromium_install_modes.h
index a6d969df56d13d94eaa968934f909d6fd23b5f2f..d73a92997e79816544b8ea8e7a3af78d0cf9f48a 100644
--- a/chrome/install_static/chromium_install_modes.h
+++ b/chrome/install_static/chromium_install_modes.h
@@ -19,9 +19,53 @@ namespace install_static {
 // and user data directory paths. May be empty if no such dir is to be used.
 inline constexpr wchar_t kCompanyPathName[] = L"";
 
+// Roo's Windows registrations. COM interface IDs below still follow the
+// shared Chromium ABI; the CLSIDs and GUIDs are the ones Roo has shipped with.
+struct ProductInstallIdentity {
+  const wchar_t* base_app_name;
+  const wchar_t* base_app_id;
+  const wchar_t* browser_prog_id_prefix;
+  const wchar_t* browser_prog_id_description;
+  const char* direct_launch_url_scheme;
+  const wchar_t* pdf_prog_id_prefix;
+  const wchar_t* pdf_prog_id_description;
+  const wchar_t* active_setup_guid;
+  CLSID toast_activator_clsid;
+  CLSID elevator_clsid;
+  CLSID tracing_service_clsid;
+  const wchar_t* sandbox_sid_prefix;
+};
+
 // The brand-specific product name to be included as a component of the install
-// and user data directory paths.
-inline constexpr wchar_t kProductPathName[] = L"Chromium";
+// and user data directory paths: %LOCALAPPDATA%\Roo\User Data and the registry
+// key HKCU\Software\Roo.
+inline constexpr wchar_t kProductPathName[] = L"Roo";
+inline constexpr ProductInstallIdentity kProductInstallIdentity = {
+    .base_app_name = L"Roo",
+    .base_app_id = L"Roo-Browser",
+    .browser_prog_id_prefix = L"RooBrHTML",
+    .browser_prog_id_description = L"Roo HTML Document",
+    .direct_launch_url_scheme = "roo-browser",
+    .pdf_prog_id_prefix = L"RooBrPDF",
+    .pdf_prog_id_description = L"Roo PDF Document",
+    .active_setup_guid = L"{E9E65674-914E-4A29-83A9-A98D407446EC}",
+    .toast_activator_clsid = {0xD0A19C03,
+                              0xEE25,
+                              0x463B,
+                              {0xB3, 0x8F, 0x08, 0x51, 0x6D, 0x2B, 0x1A, 0x79}},
+    .elevator_clsid = {0x0AC4EA74,
+                       0xA61A,
+                       0x4807,
+                       {0xAF, 0xE5, 0x03, 0x70, 0x1D, 0x2B, 0x97, 0xDD}},
+    .tracing_service_clsid = {0x9F3CA910,
+                              0x142B,
+                              0x4C2C,
+                              {0xA6, 0x1E, 0xB2, 0x33, 0x5E, 0x2E, 0x67, 0xFD}},
+    .sandbox_sid_prefix =
+        L"S-1-15-2-3251537155-1984446955-2931258699-841473695-"
+        L"1938553385-"
+        L"924012147-",
+};
 
 // The brand-specific safe browsing client name.
 inline constexpr char kSafeBrowsingName[] = "chromium";
@@ -52,42 +96,29 @@ inline constexpr auto kInstallModes = std::to_array<InstallConstants>({
         .install_suffix =
             L"",  // Empty install_suffix for the primary install mode.
         .logo_suffix = L"",  // No logo suffix for the primary install mode.
-        .app_guid =
-            L"",  // Empty app_guid since no integration with Google Update.
-        .base_app_name = L"Chromium",              // A distinct base_app_name.
-        .base_app_id = L"Chromium",                // A distinct base_app_id.
-        .browser_prog_id_prefix = L"ChromiumHTM",  // Browser ProgID prefix.
+        .app_guid = L"",
+        .base_app_name = kProductInstallIdentity.base_app_name,
+        .base_app_id = kProductInstallIdentity.base_app_id,
+        .browser_prog_id_prefix =
+            kProductInstallIdentity.browser_prog_id_prefix,
         .browser_prog_id_description =
-            L"Chromium HTML Document",  // Browser ProgID description.
-        .direct_launch_url_scheme = "chromium",
-        .pdf_prog_id_prefix = L"ChromiumPDF",  // PDF ProgID prefix.
+            kProductInstallIdentity.browser_prog_id_description,
+        .direct_launch_url_scheme =
+            kProductInstallIdentity.direct_launch_url_scheme,
+        .pdf_prog_id_prefix = kProductInstallIdentity.pdf_prog_id_prefix,
         .pdf_prog_id_description =
-            L"Chromium PDF Document",  // PDF ProgID description.
-        .active_setup_guid =
-            L"{7D2B3E1D-D096-4594-9D8F-A6667F12E0AC}",  // Active Setup
-                                                        // GUID.
-        .toast_activator_clsid = {0x635EFA6F,
-                                  0x08D6,
-                                  0x4EC9,
-                                  {0xBD, 0x14, 0x8A, 0x0F, 0xDE, 0x97, 0x51,
-                                   0x59}},  // Toast Activator CLSID.
-        .elevator_clsid = {0xD133B120,
-                           0x6DB4,
-                           0x4D6B,
-                           {0x8B, 0xFE, 0x83, 0xBF, 0x8C, 0xA1, 0xB1,
-                            0xB0}},  // Elevator CLSID.
-        .elevator_iid = {0xbb19a0e5,
-                         0xc6,
+            kProductInstallIdentity.pdf_prog_id_description,
+        .active_setup_guid = kProductInstallIdentity.active_setup_guid,
+        .toast_activator_clsid = kProductInstallIdentity.toast_activator_clsid,
+        .elevator_clsid = kProductInstallIdentity.elevator_clsid,
+        .elevator_iid = {0xBB19A0E5,
+                         0x00C6,
                          0x4966,
                          {0x94, 0xb2, 0x5a, 0xfe, 0xc6, 0xfe, 0xd9,
                           0x3a}},  // IElevator IID and TypeLib
         // {BB19A0E5-00C6-4966-94B2-5AFEC6FED93A}.
         .old_elevator_iids = {},
-        .tracing_service_clsid = {0x83f69367,
-                                  0x442d,
-                                  0x447f,
-                                  {0x8b, 0xcc, 0x0e, 0x3f, 0x97, 0xbe, 0x9c,
-                                   0xf2}},  // SystemTraceSession CLSID.
+        .tracing_service_clsid = kProductInstallIdentity.tracing_service_clsid,
         .tracing_service_iid = {0xe0b03e2d,
                                 0x7682,
                                 0x4d83,
@@ -108,10 +139,7 @@ inline constexpr auto kInstallModes = std::to_array<InstallConstants>({
             icon_resources::kHtmlDocIndex,  // HTML doc icon resource index.
         .pdf_doc_icon_resource_index =
             icon_resources::kPDFDocIndex,  // PDF doc icon resource index.
-        .sandbox_sid_prefix =
-            L"S-1-15-2-3251537155-1984446955-2931258699-841473695-"
-            L"1938553385-"
-            L"924012148-",  // App container sid prefix for sandbox.
+        .sandbox_sid_prefix = kProductInstallIdentity.sandbox_sid_prefix,
     },
 });
 
