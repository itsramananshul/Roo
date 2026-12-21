diff --git a/components/ui_devtools/dom_agent.cc b/components/ui_devtools/dom_agent.cc
index 06c91fb4a3fdf9adb7f93fab1e28553050a340d3..58a29a4a543c7fb3e8c5dd65d5114ab0dfc216ba 100644
--- a/components/ui_devtools/dom_agent.cc
+++ b/components/ui_devtools/dom_agent.cc
@@ -498,6 +498,19 @@ protocol::Response DOMAgent::dispatchKeyEvent(
   return Response::Success();
 }

+protocol::Response DOMAgent::captureView(int node_id,
+                                         protocol::String* data) {
+  if (!base::FeatureList::IsEnabled(
+          ui_devtools::kUIDebugToolsEnableSyntheticEvents)) {
+    return Response::ServerError("Views capture is disabled");
+  }
+  auto* element = GetElementFromNodeId(node_id);
+  if (!element || !element->CaptureView(data)) {
+    return Response::ServerError("The node has no capturable Views paint");
+  }
+  return Response::Success();
+}
+
 protocol::Response DOMAgent::getNodeBoundsInScreen(
     int node_id,
     std::unique_ptr<protocol::DOM::Rect>* bounds_in_screen) {
