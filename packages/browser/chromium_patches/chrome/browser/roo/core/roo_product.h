diff --git a/chrome/browser/roo/core/roo_product.h b/chrome/browser/roo/core/roo_product.h
new file mode 100644
index 0000000000000000000000000000000000000000..870d1890f0b74c9aeefee3e985466a590509de80
--- /dev/null
+++ b/chrome/browser/roo/core/roo_product.h
@@ -0,0 +1,22 @@
+// Copyright 2024 The Chromium Authors
+// Use of this source code is governed by a BSD-style license that can be
+// found in the LICENSE file.
+
+#ifndef CHROME_BROWSER_ROO_CORE_ROO_PRODUCT_H_
+#define CHROME_BROWSER_ROO_CORE_ROO_PRODUCT_H_
+
+namespace browseros {
+
+// Roo ships a single product. Product-keyed tables (server descriptors, the
+// extension catalog) keep their shape and select this value.
+enum class Product {
+  kRoo,
+};
+
+inline Product GetProduct() {
+  return Product::kRoo;
+}
+
+}  // namespace browseros
+
+#endif  // CHROME_BROWSER_ROO_CORE_ROO_PRODUCT_H_
