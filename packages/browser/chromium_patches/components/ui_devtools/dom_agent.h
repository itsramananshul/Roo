diff --git a/components/ui_devtools/dom_agent.h b/components/ui_devtools/dom_agent.h
index a0147377fabda1bba1a1ca62ce24af32715a1bb2..7929208a982432eab4618db58367cbbe61e7c7f3 100644
--- a/components/ui_devtools/dom_agent.h
+++ b/components/ui_devtools/dom_agent.h
@@ -63,6 +63,7 @@ class UI_DEVTOOLS_EXPORT DOMAgent
   protocol::Response dispatchKeyEvent(
       int node_id,
       std::unique_ptr<protocol::DOM::KeyEvent> event) override;
+  protocol::Response captureView(int node_id, protocol::String* data) override;
   protocol::Response getNodeBoundsInScreen(
       int node_id,
       std::unique_ptr<protocol::DOM::Rect>* bounds_in_screen) override;
