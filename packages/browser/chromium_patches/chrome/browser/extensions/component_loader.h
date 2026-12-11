diff --git a/chrome/browser/extensions/component_loader.h b/chrome/browser/extensions/component_loader.h
index 0a47e6ac8a4aa7d82ab46f52e0bd13853ee99bdc..f5cca08226cd3cf3e657088dd396d64b517dd682 100644
--- a/chrome/browser/extensions/component_loader.h
+++ b/chrome/browser/extensions/component_loader.h
@@ -243,6 +243,9 @@ class ComponentLoader : public KeyedService {
                                  const base::FilePath& root_directory,
                                  const std::string& name_string,
                                  const std::string& description_string);
+#if BUILDFLAG(IS_MAC) || BUILDFLAG(IS_WIN)
+  void AddRooAssistant();
+#endif
   void AddWebStoreApp();
 
 #if BUILDFLAG(IS_CHROMEOS)
