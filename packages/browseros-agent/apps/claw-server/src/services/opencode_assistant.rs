//! Client and normalization layer between BrowserOS neo and the OpenCode v2 HTTP API.
//!
//! Everything here was verified against a live `opencode serve` (v2.4.5):
//! - HTTP Basic auth: username `opencode`, password = server password.
//! - No `/api/v1` prefix.
//! - Sessions are addressed as `/api/session/{id}`; prompts are queued with
//!   `POST /api/session/{id}/prompt` and streamed through `GET /api/event`.
//! - Permission prompts are answered with
//!   `POST /api/session/{id}/permission/{requestID}/reply`.
//!
//! The types in this module are the product-facing, normalized shapes. OpenCode
//! wire shapes stay private so the API can evolve without leaking into the app
//! surface.

use crate::error::{AppError, AppResult};
use base64::Engine;
use reqwest::header::{ACCEPT, AUTHORIZATION, CONTENT_TYPE, HeaderMap, HeaderValue};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::mpsc;
use tracing::{debug, warn};

#[derive(Clone, Debug)]
pub struct OpenCodeAssistantClient {
    http: reqwest::Client,
    base_url: String,
    password: String,
}

impl OpenCodeAssistantClient {
    pub fn new(
        http: reqwest::Client,
        base_url: impl Into<String>,
        password: impl Into<String>,
    ) -> Self {
        Self {
            http,
            base_url: base_url.into().trim_end_matches('/').to_string(),
            password: password.into(),
        }
    }

    pub fn base_url(&self) -> &str {
        &self.base_url
    }

    fn auth_header(&self) -> AppResult<HeaderValue> {
        let raw = format!("opencode:{}", self.password);
        let encoded = base64::engine::general_purpose::STANDARD.encode(raw.as_bytes());
        HeaderValue::from_str(&format!("Basic {encoded}"))
            .map_err(|e| AppError::Internal(format!("invalid opencode auth header: {e}")))
    }

    fn headers(&self) -> AppResult<HeaderMap> {
        let mut headers = HeaderMap::new();
        headers.insert(AUTHORIZATION, self.auth_header()?);
        Ok(headers)
    }

    fn json_headers(&self) -> AppResult<HeaderMap> {
        let mut headers = self.headers()?;
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        headers.insert(ACCEPT, HeaderValue::from_static("application/json"));
        Ok(headers)
    }

    fn url(&self, path: &str) -> String {
        format!("{}{}", self.base_url, path)
    }

    async fn parse_json<T: for<'de> Deserialize<'de>>(
        &self,
        resp: reqwest::Response,
        context: &str,
    ) -> AppResult<T> {
        let status = resp.status();
        let body = resp
            .bytes()
            .await
            .map_err(|e| AppError::Internal(format!("{context}: read response body: {e}")))?;
        if !status.is_success() {
            let text = String::from_utf8_lossy(&body);
            return Err(AppError::Internal(format!(
                "{context}: opencode returned {status}: {text}"
            )));
        }
        serde_json::from_slice(&body)
            .map_err(|e| AppError::Internal(format!("{context}: parse json: {e}")))
    }

    async fn post_json(&self, path: &str, body: &Value, context: &str) -> AppResult<()> {
        let resp = self
            .http
            .post(self.url(path))
            .headers(self.json_headers()?)
            .json(body)
            .send()
            .await
            .map_err(|e| AppError::Internal(format!("{context}: request failed: {e}")))?;
        let status = resp.status();
        if !status.is_success() {
            let text = resp.text().await.unwrap_or_default();
            return Err(AppError::Internal(format!(
                "{context}: opencode returned {status}: {text}"
            )));
        }
        Ok(())
    }

    // ---------------------------------------------------------------------
    // Sessions
    // ---------------------------------------------------------------------

    pub async fn create_session(
        &self,
        req: CreateAssistantSessionRequest,
    ) -> AppResult<AssistantSession> {
        let body = req.to_opencode_body();
        let resp = self
            .http
            .post(self.url("/api/session"))
            .headers(self.json_headers()?)
            .json(&body)
            .send()
            .await
            .map_err(|e| AppError::Internal(format!("create opencode session: {e}")))?;
        let envelope: OpenCodeDataEnvelope<OpenCodeSessionInfo> = self
            .parse_json(resp, "create opencode session")
            .await?;
        Ok(envelope.data.into())
    }

    pub async fn get_session(&self, session_id: &str) -> AppResult<AssistantSession> {
        let resp = self
            .http
            .get(self.url(&format!("/api/session/{session_id}")))
            .headers(self.headers()?)
            .send()
            .await
            .map_err(|e| AppError::Internal(format!("get opencode session: {e}")))?;
        let envelope: OpenCodeDataEnvelope<OpenCodeSessionInfo> = self
            .parse_json(resp, "get opencode session")
            .await?;
        Ok(envelope.data.into())
    }

    pub async fn list_sessions(
        &self,
        search: Option<&str>,
        limit: Option<u32>,
        directory: Option<&str>,
    ) -> AppResult<Vec<AssistantSession>> {
        let mut query: Vec<String> = Vec::new();
        if let Some(limit) = limit {
            query.push(format!("limit={limit}"));
        }
        query.push("order=desc".to_string());
        if let Some(search) = search.map(str::trim).filter(|s| !s.is_empty()) {
            query.push(format!("search={}", urlencoding::encode(search)));
        }
        if let Some(directory) = directory.map(str::trim).filter(|s| !s.is_empty()) {
            // Keep the assistant's conversations separate from the user's
            // ordinary OpenCode coding sessions.
            query.push(format!("directory={}", urlencoding::encode(directory)));
        }
        let path = if query.is_empty() {
            "/api/session".to_string()
        } else {
            format!("/api/session?{}", query.join("&"))
        };
        let resp = self
            .http
            .get(self.url(&path))
            .headers(self.headers()?)
            .send()
            .await
            .map_err(|e| AppError::Internal(format!("list opencode sessions: {e}")))?;
        let envelope: OpenCodeDataEnvelope<Vec<OpenCodeSessionInfo>> = self
            .parse_json(resp, "list opencode sessions")
            .await?;
        Ok(envelope.data.into_iter().map(Into::into).collect())
    }

    pub async fn rename_session(&self, session_id: &str, title: &str) -> AppResult<()> {
        let body = serde_json::json!({ "title": title });
        let resp = self
            .http
            .patch(self.url(&format!("/api/session/{session_id}")))
            .headers(self.json_headers()?)
            .json(&body)
            .send()
            .await
            .map_err(|e| AppError::Internal(format!("rename opencode session: {e}")))?;
        let status = resp.status();
        if !status.is_success() {
            let text = resp.text().await.unwrap_or_default();
            return Err(AppError::Internal(format!(
                "rename opencode session: opencode returned {status}: {text}"
            )));
        }
        Ok(())
    }

    pub async fn delete_session(&self, session_id: &str) -> AppResult<()> {
        let resp = self
            .http
            .delete(self.url(&format!("/api/session/{session_id}")))
            .headers(self.headers()?)
            .send()
            .await
            .map_err(|e| AppError::Internal(format!("delete opencode session: {e}")))?;
        let status = resp.status();
        if !status.is_success() {
            let text = resp.text().await.unwrap_or_default();
            return Err(AppError::Internal(format!(
                "delete opencode session: opencode returned {status}: {text}"
            )));
        }
        Ok(())
    }

    /// Normalized conversation history for a session, oldest first.
    pub async fn messages(&self, session_id: &str) -> AppResult<Vec<AssistantMessage>> {
        let path = format!("/api/session/{session_id}/message?order=asc&limit=200");
        let resp = self
            .http
            .get(self.url(&path))
            .headers(self.headers()?)
            .send()
            .await
            .map_err(|e| AppError::Internal(format!("list opencode messages: {e}")))?;
        let envelope: OpenCodeDataEnvelope<Vec<OpenCodeMessage>> = self
            .parse_json(resp, "list opencode messages")
            .await?;
        Ok(envelope
            .data
            .into_iter()
            .filter_map(OpenCodeMessage::normalize)
            .collect())
    }

    /// Queue a prompt. Streaming is delivered through [`Self::subscribe_events`];
    /// subscribe before calling so no deltas are missed.
    pub async fn send_prompt(
        &self,
        session_id: &str,
        req: SendMessageRequest,
    ) -> AppResult<SendMessageResult> {
        let body = serde_json::json!({
            "text": req.text,
            "files": req.files.unwrap_or_default(),
            "agents": req.agents.unwrap_or_default(),
            "skills": req.skills.unwrap_or_default(),
        });
        let resp = self
            .http
            .post(self.url(&format!("/api/session/{session_id}/prompt")))
            .headers(self.json_headers()?)
            .json(&body)
            .send()
            .await
            .map_err(|e| AppError::Internal(format!("send opencode prompt: {e}")))?;
        let envelope: OpenCodeDataEnvelope<Value> = self
            .parse_json(resp, "send opencode prompt")
            .await?;
        Ok(SendMessageResult {
            session_id: session_id.to_string(),
            queued: true,
            queued_message: envelope.data,
        })
    }

    pub async fn interrupt(&self, session_id: &str) -> AppResult<bool> {
        let resp = self
            .http
            .post(self.url(&format!("/api/session/{session_id}/interrupt")))
            .headers(self.json_headers()?)
            .send()
            .await
            .map_err(|e| AppError::Internal(format!("interrupt opencode session: {e}")))?;
        let envelope: OpenCodeDataEnvelope<OpenCodeInterruptedData> = self
            .parse_json(resp, "interrupt opencode session")
            .await?;
        Ok(envelope.data.interrupted)
    }

    pub async fn set_agent(&self, session_id: &str, agent: &str) -> AppResult<()> {
        self.post_json(
            &format!("/api/session/{session_id}/agent"),
            &serde_json::json!({ "agent": agent }),
            "set opencode agent",
        )
        .await
    }

    pub async fn set_model(
        &self,
        session_id: &str,
        model: &OpenCodeModelRef,
    ) -> AppResult<()> {
        self.post_json(
            &format!("/api/session/{session_id}/model"),
            &serde_json::json!({ "model": model }),
            "set opencode model",
        )
        .await
    }

    // ---------------------------------------------------------------------
    // Permissions
    // ---------------------------------------------------------------------

    pub async fn pending_permissions(&self) -> AppResult<Vec<PermissionRequest>> {
        let resp = self
            .http
            .get(self.url("/api/permission/request"))
            .headers(self.headers()?)
            .send()
            .await
            .map_err(|e| AppError::Internal(format!("list opencode permissions: {e}")))?;
        let envelope: OpenCodeDataEnvelope<Vec<PermissionRequest>> = self
            .parse_json(resp, "list opencode permissions")
            .await?;
        Ok(envelope.data)
    }

    /// Reply to a permission prompt. `decision` is `once`, `always` or `reject`.
    /// V1 never sends `always` automatically: only an explicit user choice does.
    pub async fn reply_permission(
        &self,
        session_id: &str,
        request_id: &str,
        decision: PermissionDecision,
        message: Option<String>,
    ) -> AppResult<()> {
        let body = serde_json::json!({
            "decision": decision.as_str(),
            "message": message,
        });
        self.post_json(
            &format!("/api/session/{session_id}/permission/{request_id}/reply"),
            &body,
            "reply to opencode permission",
        )
        .await
    }

    // ---------------------------------------------------------------------
    // Discovery
    // ---------------------------------------------------------------------

    pub async fn list_models(&self) -> AppResult<Vec<AssistantModel>> {
        let resp = self
            .http
            .get(self.url("/api/model?types=chat"))
            .headers(self.headers()?)
            .send()
            .await
            .map_err(|e| AppError::Internal(format!("list opencode models: {e}")))?;
        let envelope: OpenCodeDataEnvelope<Vec<OpenCodeModelInfo>> = self
            .parse_json(resp, "list opencode models")
            .await?;
        // Providers describe where inference runs. A loopback base URL is a
        // local model (Ollama, LM Studio, custom): zero cloud cost by
        // construction and eligible under free-only mode.
        let local_providers = self.local_provider_ids().await.unwrap_or_default();
        Ok(envelope
            .data
            .into_iter()
            .map(|model| {
                let mut model = AssistantModel::from(model);
                model.local = local_providers.contains(&model.provider_id);
                model
            })
            .collect())
    }

    async fn local_provider_ids(&self) -> AppResult<Vec<String>> {
        let providers = self.list_providers().await?;
        let items = providers
            .get("data")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        let mut out = Vec::new();
        for provider in items {
            let id = provider
                .get("id")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string();
            let base_url = provider
                .get("settings")
                .and_then(|s| s.get("baseURL"))
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_ascii_lowercase();
            let local = base_url.contains("127.0.0.1")
                || base_url.contains("localhost")
                || base_url.contains("0.0.0.0")
                || base_url.contains("[::1]")
                || id.contains("ollama")
                || id.contains("lmstudio")
                || id.contains("llama.cpp");
            if local && !id.is_empty() {
                out.push(id);
            }
        }
        Ok(out)
    }

    pub async fn list_providers(&self) -> AppResult<Value> {
        let resp = self
            .http
            .get(self.url("/api/provider"))
            .headers(self.headers()?)
            .send()
            .await
            .map_err(|e| AppError::Internal(format!("list opencode providers: {e}")))?;
        self.parse_json(resp, "list opencode providers").await
    }

    /// MCP server names paired with their connection status.
    pub async fn mcp_status(&self) -> AppResult<Vec<(String, String)>> {
        let resp = self
            .http
            .get(self.url("/api/mcp"))
            .headers(self.headers()?)
            .send()
            .await
            .map_err(|e| AppError::Internal(format!("list opencode mcp servers: {e}")))?;
        let value: Value = self.parse_json(resp, "list opencode mcp servers").await?;
        let items = value
            .get("data")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        Ok(items
            .into_iter()
            .filter_map(|item| {
                let name = item.get("name")?.as_str()?.to_string();
                let status = item
                    .get("status")
                    .and_then(|s| s.get("status"))
                    .and_then(|s| s.as_str())
                    .unwrap_or("unknown")
                    .to_string();
                Some((name, status))
            })
            .collect())
    }

    // ---------------------------------------------------------------------
    // Event streaming
    // ---------------------------------------------------------------------

    /// Subscribe to OpenCode SSE events and forward normalized assistant events.
    /// The task ends when the stream ends, a terminal event arrives, an error
    /// occurs, or the receiver is dropped.
    pub async fn subscribe_session_events(
        &self,
        session_id: String,
    ) -> AppResult<mpsc::UnboundedReceiver<AppResult<AssistantEvent>>> {
        let (tx, rx) = mpsc::unbounded_channel();
        let client = self.clone();
        tokio::spawn(async move {
            if let Err(err) = client.run_event_loop(&session_id, tx.clone()).await {
                // The managed runtime dying mid-turn is a failed turn, not a
                // transport-level error: report it as a terminal Failed event so
                // the UI marks the message failed and can retry. A plain error
                // event left the turn looking merely disconnected.
                let _ = tx.send(Ok(AssistantEvent::Failed {
                    session_id: session_id.clone(),
                    error: err.to_string(),
                    raw: Value::Null,
                }));
            }
        });
        Ok(rx)
    }

    async fn run_event_loop(
        &self,
        session_id: &str,
        tx: mpsc::UnboundedSender<AppResult<AssistantEvent>>,
    ) -> AppResult<()> {
        // Verified against v2.4.5. `types` is repeatable and the server only
        // sends the listed events; subscribe before prompting.
        let types = [
            "session.text.started",
            "session.text.delta",
            "session.text.ended",
            "session.reasoning.started",
            "session.reasoning.delta",
            "session.reasoning.ended",
            "session.step.started",
            "session.tool.input.started",
            "session.tool.called",
            "session.tool.success",
            "session.tool.failed",
            "session.execution.started",
            "session.execution.succeeded",
            "session.execution.failed",
            "session.execution.interrupted",
            "permission.asked",
        ];
        let query = types
            .iter()
            .map(|t| format!("types={}", urlencoding::encode(t)))
            .collect::<Vec<_>>()
            .join("&");
        let url = format!("{}/api/event?{query}", self.base_url);

        let mut resp = self
            .http
            .get(&url)
            .headers(self.headers()?)
            .header(ACCEPT, HeaderValue::from_static("text/event-stream"))
            .send()
            .await
            .map_err(|e| AppError::Internal(format!("subscribe opencode events: {e}")))?;

        let status = resp.status();
        if !status.is_success() {
            let text = resp.text().await.unwrap_or_default();
            return Err(AppError::Internal(format!(
                "subscribe opencode events: opencode returned {status}: {text}"
            )));
        }

        let mut buffer = String::new();
        let mut data_lines: Vec<String> = Vec::new();

        while let Some(chunk) = resp
            .chunk()
            .await
            .map_err(|e| AppError::Internal(format!("opencode event stream read error: {e}")))?
        {
            buffer.push_str(&String::from_utf8_lossy(&chunk));
            while let Some(pos) = buffer.find('\n') {
                let mut line = buffer[..pos].to_string();
                buffer.drain(..=pos);
                if line.ends_with('\r') {
                    line.pop();
                }

                if line.is_empty() {
                    if !data_lines.is_empty() {
                        let data = data_lines.join("\n");
                        data_lines.clear();
                        if let Some(event) = parse_sse_data(&data, session_id)? {
                            let is_terminal = event.is_terminal();
                            if tx.send(Ok(event)).is_err() {
                                return Ok(());
                            }
                            if is_terminal {
                                return Ok(());
                            }
                        }
                    }
                    continue;
                }
                if line.starts_with(':') {
                    debug!("opencode sse heartbeat");
                    continue;
                }
                if let Some(value) = line.strip_prefix("data:") {
                    data_lines.push(value.trim_start().to_string());
                }
            }
        }

        if !data_lines.is_empty() {
            let data = data_lines.join("\n");
            if let Some(event) = parse_sse_data(&data, session_id)? {
                let _ = tx.send(Ok(event));
            }
        }

        // Reaching here means the upstream stream closed without a terminal
        // event. Report that as a failed turn instead of leaving the UI
        // waiting on a stream that will never speak again.
        let _ = tx.send(Ok(AssistantEvent::Failed {
            session_id: session_id.to_string(),
            error: "opencode event stream ended before the turn completed".to_string(),
            raw: Value::Null,
        }));

        Ok(())
    }
}

fn parse_sse_data(data: &str, target_session_id: &str) -> AppResult<Option<AssistantEvent>> {
    let trimmed = data.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    let value: Value = match serde_json::from_str(trimmed) {
        Ok(v) => v,
        Err(err) => {
            warn!("ignoring non-json opencode sse data: {err}");
            return Ok(None);
        }
    };

    let event_type = value
        .get("type")
        .and_then(|v| v.as_str())
        .unwrap_or_default();
    if event_type.is_empty() {
        return Ok(None);
    }
    if event_type == "server.connected" {
        return Ok(Some(AssistantEvent::Connected));
    }

    let event_session = value
        .get("data")
        .and_then(|d| d.get("sessionID"))
        .and_then(|v| v.as_str())
        .or_else(|| {
            value
                .get("location")
                .and_then(|l| l.get("sessionID"))
                .and_then(|v| v.as_str())
        });
    if let Some(sid) = event_session {
        if sid != target_session_id {
            return Ok(None);
        }
    }

    let data = value.get("data").cloned().unwrap_or(Value::Null);
    let mapped = match event_type {
        "session.text.started" => Some(AssistantEvent::TextStarted {
            session_id: target_session_id.to_string(),
            assistant_message_id: data
                .get("assistantMessageID")
                .and_then(|v| v.as_str())
                .map(str::to_string),
        }),
        "session.text.delta" => Some(AssistantEvent::TextDelta {
            session_id: target_session_id.to_string(),
            assistant_message_id: data
                .get("assistantMessageID")
                .and_then(|v| v.as_str())
                .map(str::to_string),
            ordinal: data.get("ordinal").and_then(|v| v.as_u64()),
            delta: data
                .get("delta")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string(),
        }),
        "session.text.ended" => Some(AssistantEvent::TextEnded {
            session_id: target_session_id.to_string(),
            assistant_message_id: data
                .get("assistantMessageID")
                .and_then(|v| v.as_str())
                .map(str::to_string),
            text: data
                .get("text")
                .and_then(|v| v.as_str())
                .map(str::to_string),
        }),
        "session.reasoning.delta" => Some(AssistantEvent::ReasoningDelta {
            session_id: target_session_id.to_string(),
            delta: data
                .get("delta")
                .and_then(|v| v.as_str())
                .unwrap_or_default()
                .to_string(),
        }),
        "session.reasoning.started" => Some(AssistantEvent::ReasoningStarted {
            session_id: target_session_id.to_string(),
        }),
        "session.reasoning.ended" => Some(AssistantEvent::ReasoningEnded {
            session_id: target_session_id.to_string(),
        }),
        "session.tool.input.started" | "session.tool.called" => {
            let tool_name = data
                .get("name")
                .or_else(|| data.get("tool"))
                .or_else(|| data.get("toolName"))
                .and_then(|v| v.as_str())
                .map(str::to_string);
            Some(AssistantEvent::ToolCalled {
                session_id: target_session_id.to_string(),
                tool_call_id: data
                    .get("toolCallID")
                    .or_else(|| data.get("id"))
                    .and_then(|v| v.as_str())
                    .map(str::to_string),
                tool_name,
                input: data.get("input").cloned(),
                raw: data,
            })
        }
        "session.tool.success" => Some(AssistantEvent::ToolResult {
            session_id: target_session_id.to_string(),
            tool_call_id: data
                .get("toolCallID")
                .or_else(|| data.get("id"))
                .and_then(|v| v.as_str())
                .map(str::to_string),
            tool_name: data
                .get("name")
                .or_else(|| data.get("tool"))
                .and_then(|v| v.as_str())
                .map(str::to_string),
            output: data.get("output").cloned(),
            error: None,
            raw: data,
        }),
        "session.tool.failed" => Some(AssistantEvent::ToolResult {
            session_id: target_session_id.to_string(),
            tool_call_id: data
                .get("toolCallID")
                .or_else(|| data.get("id"))
                .and_then(|v| v.as_str())
                .map(str::to_string),
            tool_name: data
                .get("name")
                .or_else(|| data.get("tool"))
                .and_then(|v| v.as_str())
                .map(str::to_string),
            output: data.get("output").cloned(),
            error: Some(extract_error_message(&data)),
            raw: data,
        }),
        "permission.asked" => Some(AssistantEvent::PermissionAsked {
            session_id: target_session_id.to_string(),
            permission_id: data
                .get("id")
                .or_else(|| data.get("permissionID"))
                .and_then(|v| v.as_str())
                .map(str::to_string),
            tool_name: data
                .get("action")
                .or_else(|| data.get("tool"))
                .and_then(|v| v.as_str())
                .map(str::to_string),
            resources: data
                .get("resources")
                .and_then(|v| v.as_array())
                .map(|a| {
                    a.iter()
                        .filter_map(|v| v.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default(),
            raw: data,
        }),
        "session.execution.succeeded" => Some(AssistantEvent::Completed {
            session_id: target_session_id.to_string(),
            raw: data,
        }),
        "session.execution.failed" => Some(AssistantEvent::Failed {
            session_id: target_session_id.to_string(),
            error: extract_error_message(&data),
            raw: data,
        }),
        "session.execution.interrupted" => Some(AssistantEvent::Interrupted {
            session_id: target_session_id.to_string(),
            raw: data,
        }),
        _ => {
            debug!("ignoring unhandled opencode event type: {event_type}");
            None
        }
    };
    Ok(mapped)
}

fn extract_error_message(data: &Value) -> String {
    if let Some(s) = data.get("error").and_then(|v| v.as_str()) {
        return s.to_string();
    }
    if let Some(s) = data.get("message").and_then(|v| v.as_str()) {
        return s.to_string();
    }
    if let Some(obj) = data.get("error") {
        if let Some(s) = obj.get("message").and_then(|v| v.as_str()) {
            return s.to_string();
        }
    }
    "opencode execution failed".to_string()
}

// -----------------------------------------------------------------------------
// Product-facing request/response types
// -----------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CreateAssistantSessionRequest {
    pub title: Option<String>,
    /// Optional explicit OpenCode agent name. If omitted it is derived from `mode`.
    pub agent: Option<String>,
    pub model_ref: Option<OpenCodeModelRef>,
    pub directory: Option<String>,
    pub mode: Option<AssistantMode>,
}

impl CreateAssistantSessionRequest {
    fn to_opencode_body(&self) -> Value {
        let agent = self
            .agent
            .clone()
            .or_else(|| self.mode.map(|m| m.default_agent().to_string()));

        let mut body = serde_json::json!({});
        if let Some(title) = &self.title {
            body["title"] = Value::String(title.clone());
        }
        if let Some(agent) = agent {
            body["agent"] = Value::String(agent);
        }
        if let Some(model) = &self.model_ref {
            body["model"] = serde_json::to_value(model).unwrap_or(Value::Null);
        }
        if let Some(directory) = &self.directory {
            body["location"] = serde_json::json!({ "directory": directory });
        }
        body
    }
}

/// Product-level assistant mode. Ask maps to the read-only `browser-ask` agent;
/// Agent maps to `browser-agent`. Permission enforcement still happens in the
/// tool bridge and in the OpenCode permission replies, never in the prompt alone.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum AssistantMode {
    Ask,
    Agent,
}

impl AssistantMode {
    pub fn default_agent(self) -> &'static str {
        match self {
            // Both agents are defined by the app-managed OpenCode config.
            // `browser-ask` can only read/observe; `browser-agent` can act.
            AssistantMode::Ask => "browser-ask",
            AssistantMode::Agent => "browser-agent",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct OpenCodeModelRef {
    pub id: String,
    #[serde(rename = "providerID")]
    pub provider_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub variant: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssistantSession {
    pub id: String,
    pub title: Option<String>,
    pub parent_id: Option<String>,
    pub agent: Option<String>,
    pub model: Option<OpenCodeModelRef>,
    pub directory: Option<String>,
    pub created: Option<f64>,
    pub updated: Option<f64>,
    pub cost_usd: f64,
    pub tokens: TokenUsage,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsage {
    pub input: f64,
    pub output: f64,
    pub reasoning: f64,
    pub cache_read: f64,
    pub cache_write: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssistantMessage {
    pub id: String,
    /// `user` or `assistant`.
    pub role: String,
    pub created: f64,
    pub text: String,
    pub reasoning: String,
    pub tools: Vec<AssistantToolCall>,
    pub model: Option<OpenCodeModelRef>,
    pub cost_usd: f64,
    pub tokens: TokenUsage,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssistantToolCall {
    pub id: String,
    pub name: String,
    pub status: String,
    pub input: Option<Value>,
    pub output: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AssistantModel {
    pub id: String,
    pub model_id: String,
    pub provider_id: String,
    pub name: String,
    pub family: Option<String>,
    pub enabled: bool,
    pub status: Option<String>,
    pub tools: bool,
    pub vision: bool,
    pub context_window: Option<u64>,
    pub output_limit: Option<u64>,
    pub cost_input: Option<f64>,
    pub cost_output: Option<f64>,
    pub free: bool,
    /// True when the provider's base URL is loopback (Ollama, LM Studio, ...).
    #[serde(default)]
    pub local: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SendMessageRequest {
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub files: Option<Vec<Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agents: Option<Vec<Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skills: Option<Vec<Value>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendMessageResult {
    pub session_id: String,
    pub queued: bool,
    pub queued_message: Value,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PermissionDecision {
    Once,
    Always,
    Reject,
}

impl PermissionDecision {
    fn as_str(self) -> &'static str {
        match self {
            PermissionDecision::Once => "once",
            PermissionDecision::Always => "always",
            PermissionDecision::Reject => "reject",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionRequest {
    pub id: String,
    #[serde(rename = "sessionID")]
    pub session_id: String,
    pub action: String,
    #[serde(default)]
    pub resources: Vec<String>,
    #[serde(default)]
    pub metadata: Value,
    #[serde(default)]
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AssistantEvent {
    Connected,
    TextStarted {
        session_id: String,
        assistant_message_id: Option<String>,
    },
    TextDelta {
        session_id: String,
        assistant_message_id: Option<String>,
        ordinal: Option<u64>,
        delta: String,
    },
    TextEnded {
        session_id: String,
        assistant_message_id: Option<String>,
        text: Option<String>,
    },
    ReasoningStarted {
        session_id: String,
    },
    ReasoningDelta {
        session_id: String,
        delta: String,
    },
    ReasoningEnded {
        session_id: String,
    },
    ToolCalled {
        session_id: String,
        tool_call_id: Option<String>,
        tool_name: Option<String>,
        input: Option<Value>,
        raw: Value,
    },
    ToolResult {
        session_id: String,
        tool_call_id: Option<String>,
        tool_name: Option<String>,
        output: Option<Value>,
        error: Option<String>,
        raw: Value,
    },
    PermissionAsked {
        session_id: String,
        permission_id: Option<String>,
        tool_name: Option<String>,
        resources: Vec<String>,
        raw: Value,
    },
    Completed {
        session_id: String,
        raw: Value,
    },
    Failed {
        session_id: String,
        error: String,
        raw: Value,
    },
    Interrupted {
        session_id: String,
        raw: Value,
    },
}

impl AssistantEvent {
    pub fn is_terminal(&self) -> bool {
        matches!(
            self,
            AssistantEvent::Completed { .. }
                | AssistantEvent::Failed { .. }
                | AssistantEvent::Interrupted { .. }
        )
    }
}

// -----------------------------------------------------------------------------
// OpenCode wire types (tolerant)
// -----------------------------------------------------------------------------

#[derive(Debug, Clone, Deserialize)]
struct OpenCodeDataEnvelope<T> {
    data: T,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenCodeSessionInfo {
    id: String,
    #[serde(default)]
    title: Option<String>,
    #[serde(default)]
    parent_id: Option<String>,
    #[serde(default)]
    agent: Option<String>,
    #[serde(default)]
    model: Option<OpenCodeModelRef>,
    #[serde(default)]
    location: Option<OpenCodeSessionLocation>,
    #[serde(default)]
    directory: Option<String>,
    #[serde(default)]
    cost: Option<f64>,
    #[serde(default)]
    tokens: Option<OpenCodeTokenUsage>,
    #[serde(default)]
    time: Option<OpenCodeSessionTime>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct OpenCodeSessionTime {
    #[serde(default)]
    created: Option<f64>,
    #[serde(default)]
    updated: Option<f64>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct OpenCodeSessionLocation {
    #[serde(default)]
    directory: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct OpenCodeTokenUsage {
    #[serde(default)]
    input: f64,
    #[serde(default)]
    output: f64,
    #[serde(default)]
    reasoning: f64,
    #[serde(default)]
    cache: OpenCodeCacheUsage,
}

#[derive(Debug, Clone, Deserialize, Default)]
struct OpenCodeCacheUsage {
    #[serde(default)]
    read: f64,
    #[serde(default)]
    write: f64,
}

impl From<OpenCodeSessionInfo> for AssistantSession {
    fn from(v: OpenCodeSessionInfo) -> Self {
        let directory = v
            .location
            .as_ref()
            .and_then(|l| l.directory.clone())
            .or_else(|| v.directory.clone());
        let time = v.time.unwrap_or_default();
        Self {
            id: v.id,
            title: v.title,
            parent_id: v.parent_id,
            agent: v.agent,
            model: v.model,
            directory,
            created: time.created,
            updated: time.updated,
            cost_usd: v.cost.unwrap_or_default(),
            tokens: v.tokens.map(Into::into).unwrap_or_default(),
        }
    }
}

impl From<OpenCodeTokenUsage> for TokenUsage {    fn from(v: OpenCodeTokenUsage) -> Self {
        Self {
            input: v.input,
            output: v.output,
            reasoning: v.reasoning,
            cache_read: v.cache.read,
            cache_write: v.cache.write,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenCodeModelInfo {
    id: String,
    #[serde(default, rename = "modelID")]
    model_id: String,
    #[serde(default, rename = "providerID")]
    provider_id: String,
    #[serde(default)]
    name: String,
    #[serde(default)]
    family: Option<String>,
    #[serde(default)]
    enabled: bool,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    capabilities: Option<OpenCodeModelCapabilities>,
    #[serde(default)]
    limit: Option<OpenCodeModelLimit>,
    #[serde(default)]
    cost: Vec<OpenCodeModelCost>,
}

#[derive(Debug, Clone, Deserialize, Default)]
struct OpenCodeModelCapabilities {
    #[serde(default)]
    tools: bool,
    #[serde(default)]
    input: Vec<String>,
}

#[derive(Debug, Clone, Deserialize, Default)]
struct OpenCodeModelLimit {
    #[serde(default)]
    context: Option<u64>,
    #[serde(default)]
    output: Option<u64>,
}

#[derive(Debug, Clone, Deserialize, Default)]
struct OpenCodeModelCost {
    #[serde(default)]
    input: Option<f64>,
    #[serde(default)]
    output: Option<f64>,
}

impl From<OpenCodeModelInfo> for AssistantModel {
    fn from(v: OpenCodeModelInfo) -> Self {
        let capabilities = v.capabilities.unwrap_or_default();
        let context_window = v.limit.as_ref().and_then(|l| l.context);
        let output_limit = v.limit.as_ref().and_then(|l| l.output);
        let cost_input = v.cost.first().and_then(|c| c.input);
        let cost_output = v.cost.first().and_then(|c| c.output);
        let free = v
            .cost
            .iter()
            .all(|c| c.input.unwrap_or(0.0) == 0.0 && c.output.unwrap_or(0.0) == 0.0)
            && !v.cost.is_empty();
        let vision = capabilities
            .input
            .iter()
            .any(|kind| kind == "image" || kind == "image_url");
        Self {
            id: v.id,
            model_id: v.model_id,
            provider_id: v.provider_id,
            name: v.name,
            family: v.family,
            enabled: v.enabled,
            status: v.status,
            tools: capabilities.tools,
            vision,
            context_window,
            output_limit,
            cost_input,
            cost_output,
            free,
            local: false,
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct OpenCodeMessage {
    id: String,
    #[serde(rename = "type")]
    kind: String,
    #[serde(default)]
    time: Option<OpenCodeMessageTime>,
    #[serde(default)]
    text: Option<String>,
    #[serde(default)]
    content: Vec<Value>,
    #[serde(default)]
    model: Option<OpenCodeModelRef>,
    #[serde(default)]
    cost: Option<f64>,
    #[serde(default)]
    tokens: Option<OpenCodeTokenUsage>,
    #[serde(default)]
    error: Option<Value>,
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct OpenCodeMessageTime {
    #[serde(default)]
    created: Option<f64>,
}

impl OpenCodeMessage {
    fn normalize(self) -> Option<AssistantMessage> {
        let created = self
            .time
            .as_ref()
            .and_then(|t| t.created)
            .unwrap_or_default();
        match self.kind.as_str() {
            "user" => Some(AssistantMessage {
                id: self.id,
                role: "user".to_string(),
                created,
                text: self.text.unwrap_or_default(),
                reasoning: String::new(),
                tools: Vec::new(),
                model: None,
                cost_usd: 0.0,
                tokens: TokenUsage::default(),
                error: None,
            }),
            "assistant" => {
                let mut text = String::new();
                let mut reasoning = String::new();
                let mut tools = Vec::new();
                for part in self.content {
                    match part.get("type").and_then(|v| v.as_str()) {
                        Some("text") => {
                            if let Some(chunk) = part.get("text").and_then(|v| v.as_str()) {
                                text.push_str(chunk);
                            }
                        }
                        Some("reasoning") => {
                            if let Some(chunk) = part.get("text").and_then(|v| v.as_str()) {
                                reasoning.push_str(chunk);
                            }
                        }
                        Some("tool") => {
                            if let Some(tool) = normalize_tool(&part) {
                                tools.push(tool);
                            }
                        }
                        _ => {}
                    }
                }
                Some(AssistantMessage {
                    id: self.id,
                    role: "assistant".to_string(),
                    created,
                    text,
                    reasoning,
                    tools,
                    model: self.model,
                    cost_usd: self.cost.unwrap_or_default(),
                    tokens: self.tokens.map(Into::into).unwrap_or_default(),
                    error: self
                        .error
                        .as_ref()
                        .and_then(|e| e.get("message").and_then(|m| m.as_str()))
                        .map(str::to_string),
                })
            }
            // Synthetic/system/skill messages are internal to OpenCode and are
            // not rendered as chat turns.
            _ => None,
        }
    }
}

fn normalize_tool(part: &Value) -> Option<AssistantToolCall> {
    let id = part.get("id").and_then(|v| v.as_str())?.to_string();
    let name = part.get("name").and_then(|v| v.as_str())?.to_string();
    let state = part.get("state");
    let status = state
        .and_then(|s| s.get("status"))
        .and_then(|v| v.as_str())
        .unwrap_or("unknown")
        .to_string();
    let input = state.and_then(|s| s.get("input")).cloned();
    let mut output = String::new();
    if let Some(content) = state.and_then(|s| s.get("content")).and_then(|c| c.as_array()) {
        for item in content {
            if let Some(text) = item.get("text").and_then(|v| v.as_str()) {
                output.push_str(text);
            }
        }
    }
    let error = state
        .and_then(|s| s.get("error"))
        .and_then(|e| e.get("message").and_then(|m| m.as_str()))
        .map(str::to_string);
    Some(AssistantToolCall {
        id,
        name,
        status,
        input,
        output: (!output.is_empty()).then_some(output),
        error,
    })
}

#[derive(Debug, Clone, Deserialize)]
struct OpenCodeInterruptedData {
    #[serde(default)]
    interrupted: bool,
}

// Minimal percent-encoding without adding a dependency.
mod urlencoding {
    pub fn encode(input: &str) -> String {
        let mut out = String::with_capacity(input.len());
        for b in input.bytes() {
            match b {
                b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                    out.push(b as char)
                }
                b' ' => out.push_str("%20"),
                _ => out.push_str(&format!("%{:02X}", b)),
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn maps_ask_mode_to_read_only_agent_by_default() {
        let req = CreateAssistantSessionRequest {
            mode: Some(AssistantMode::Ask),
            ..Default::default()
        };
        assert_eq!(
            req.to_opencode_body().get("agent").and_then(|v| v.as_str()),
            Some("browser-ask")
        );
    }

    #[test]
    fn maps_agent_mode_to_browser_agent_by_default() {
        let req = CreateAssistantSessionRequest {
            mode: Some(AssistantMode::Agent),
            ..Default::default()
        };
        assert_eq!(
            req.to_opencode_body().get("agent").and_then(|v| v.as_str()),
            Some("browser-agent")
        );
    }

    #[test]
    fn explicit_agent_overrides_mode() {
        let req = CreateAssistantSessionRequest {
            mode: Some(AssistantMode::Ask),
            agent: Some("browser-agent".to_string()),
            ..Default::default()
        };
        assert_eq!(
            req.to_opencode_body().get("agent").and_then(|v| v.as_str()),
            Some("browser-agent")
        );
    }

    #[test]
    fn parses_text_delta_event() {
        let data = r#"{"type":"session.text.delta","data":{"sessionID":"ses_1","assistantMessageID":"msg_1","ordinal":2,"delta":"hi"}}"#;
        let evt = parse_sse_data(data, "ses_1").unwrap().unwrap();
        match evt {
            AssistantEvent::TextDelta { delta, ordinal, .. } => {
                assert_eq!(delta, "hi");
                assert_eq!(ordinal, Some(2));
            }
            _ => panic!("wrong event"),
        }
    }

    #[test]
    fn ignores_other_session_events() {
        let data = r#"{"type":"session.text.delta","data":{"sessionID":"ses_other","delta":"hi"}}"#;
        assert!(parse_sse_data(data, "ses_1").unwrap().is_none());
    }

    #[test]
    fn maps_tool_input_started_with_name() {
        let data = r#"{"type":"session.tool.input.started","data":{"sessionID":"ses_1","id":"call_1","tool":"browseros_read","input":{"url":"https://example.com"}}}"#;
        match parse_sse_data(data, "ses_1").unwrap().unwrap() {
            AssistantEvent::ToolCalled { tool_name, .. } => {
                assert_eq!(tool_name.as_deref(), Some("browseros_read"));
            }
            other => panic!("wrong event: {other:?}"),
        }
    }

    #[test]
    fn maps_permission_event_fields() {
        let data = r#"{"type":"permission.asked","data":{"sessionID":"ses_1","id":"per_1","action":"bash","resources":["echo hi"]}}"#;
        match parse_sse_data(data, "ses_1").unwrap().unwrap() {
            AssistantEvent::PermissionAsked {
                permission_id,
                tool_name,
                resources,
                ..
            } => {
                assert_eq!(permission_id.as_deref(), Some("per_1"));
                assert_eq!(tool_name.as_deref(), Some("bash"));
                assert_eq!(resources, vec!["echo hi".to_string()]);
            }
            other => panic!("wrong event: {other:?}"),
        }
    }

    #[test]
    fn normalizes_model_capabilities_and_cost() {
        let raw = serde_json::json!({
            "id": "z-ai/glm-5.3",
            "modelID": "z-ai/glm-5.3",
            "providerID": "nvidia",
            "name": "GLM-5.3",
            "enabled": true,
            "status": "active",
            "capabilities": { "tools": true, "input": ["text", "image"], "output": ["text"] },
            "limit": { "context": 200000, "output": 8192 },
            "cost": [{ "input": 0.0, "output": 0.0 }]
        });
        let info: OpenCodeModelInfo = serde_json::from_value(raw).unwrap();
        let model: AssistantModel = info.into();
        assert!(model.tools);
        assert!(model.vision);
        assert!(model.free);
        assert_eq!(model.context_window, Some(200000));
    }

    #[test]
    fn flattens_assistant_message_content() {
        let raw = serde_json::json!({
            "id": "msg_1",
            "type": "assistant",
            "time": { "created": 1.0 },
            "content": [
                { "type": "reasoning", "text": "think" },
                { "type": "text", "text": "hello " },
                { "type": "text", "text": "world" },
                { "type": "tool", "id": "call_1", "name": "browser_navigate",
                  "state": { "status": "completed", "input": { "url": "https://example.com" },
                             "content": [{ "type": "text", "text": "ok" }] } }
            ],
            "model": { "id": "m", "providerID": "p" }
        });
        let msg: OpenCodeMessage = serde_json::from_value(raw).unwrap();
        let msg = msg.normalize().unwrap();
        assert_eq!(msg.text, "hello world");
        assert_eq!(msg.reasoning, "think");
        assert_eq!(msg.tools.len(), 1);
        assert_eq!(msg.tools[0].name, "browser_navigate");
        assert_eq!(msg.tools[0].status, "completed");
    }

    #[test]
    fn skips_internal_message_types() {
        let raw = serde_json::json!({ "id": "msg_1", "type": "synthetic", "time": { "created": 1.0 } });
        let msg: OpenCodeMessage = serde_json::from_value(raw).unwrap();
        assert!(msg.normalize().is_none());
    }
}
