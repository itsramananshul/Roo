diff --git a/components/os_crypt/common/keychain_password_mac_unittest.mm b/components/os_crypt/common/keychain_password_mac_unittest.mm
index 8c5817204161d732226a35a85a189327d0a4a061..198b1a4209761242956bf99c2e5e34d454d01d8b 100644
--- a/components/os_crypt/common/keychain_password_mac_unittest.mm
+++ b/components/os_crypt/common/keychain_password_mac_unittest.mm
@@ -5,6 +5,7 @@
 #include "components/os_crypt/common/keychain_password_mac.h"
 
 #include "build/build_config.h"
+#include "build/branding_buildflags.h"
 #include "crypto/apple/fake_keychain_v2.h"
 #include "crypto/apple/scoped_fake_keychain_v2.h"
 #include "testing/gtest/include/gtest/gtest.h"
@@ -96,4 +97,14 @@ TEST(KeychainPasswordTest, PasswordsDiffer) {
   EXPECT_NE(password1, password2);
 }
 
+TEST(KeychainPasswordTest, DefaultKeychainNamesMatchBuildProduct) {
+#if BUILDFLAG(GOOGLE_CHROME_BRANDING)
+  EXPECT_EQ("Chrome Safe Storage", KeychainPassword::GetServiceName());
+  EXPECT_EQ("Chrome", KeychainPassword::GetAccountName());
+#else
+  EXPECT_EQ("Roo Browser Safe Storage", KeychainPassword::GetServiceName());
+  EXPECT_EQ("Roo Browser", KeychainPassword::GetAccountName());
+#endif
+}
+
 }  // namespace
