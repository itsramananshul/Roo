//! Proves that two agents connected over separate MCP sessions have separate
//! tab groups and cannot see each other's tabs.
//!
//! Requires a running BrowserOS neo server with a connected browser:
//!   BROWSEROS_MCP_URL=http://127.0.0.1:9212/mcp cargo test \
//!     -p claw-server --test agent_isolation_smoke -- --ignored --nocapture

use reqwest::header::{ACCEPT, CONTENT_TYPE, HeaderMap, HeaderValue};
use serde_json::{Value, json};

struct McpSession {
    client: reqwest::Client,
    url: String,
    session_id: String,
    next_id: u64,
}

impl McpSession {
    async fn connect(url: &str, name: &str) -> anyhow::Result<Self> {
        let client = reqwest::Client::new();
        let mut headers = HeaderMap::new();
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        headers.insert(
            ACCEPT,
            HeaderValue::from_static("application/json, text/event-stream"),
        );
        let init = json!({
            "jsonrpc": "2.0",
            "id": 1,
            "method": "initialize",
            "params": {
                "protocolVersion": "2025-11-25",
                "capabilities": {},
                "clientInfo": { "name": name, "version": "0.0.1" }
            }
        });
        let response = client
            .post(url)
            .headers(headers.clone())
            .json(&init)
            .send()
            .await?;
        let session_id = response
            .headers()
            .get("mcp-session-id")
            .and_then(|value| value.to_str().ok())
            .ok_or_else(|| anyhow::anyhow!("server did not return an MCP session id"))?
            .to_string();
        let session = Self {
            client,
            url: url.to_string(),
            session_id,
            next_id: 2,
        };
        let _ = response.text().await?;
        session.notify_initialized().await?;
        Ok(session)
    }

    fn headers(&self) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
        headers.insert(
            ACCEPT,
            HeaderValue::from_static("application/json, text/event-stream"),
        );
        headers.insert(
            "mcp-session-id",
            HeaderValue::from_str(&self.session_id).expect("session id header"),
        );
        headers
    }

    async fn notify_initialized(&self) -> anyhow::Result<()> {
        self.client
            .post(&self.url)
            .headers(self.headers())
            .json(&json!({
                "jsonrpc": "2.0",
                "method": "notifications/initialized"
            }))
            .send()
            .await?;
        Ok(())
    }

    /// Calls a tool and returns the concatenated text content.
    async fn call(&mut self, name: &str, arguments: Value) -> anyhow::Result<String> {
        let id = self.next_id;
        self.next_id += 1;
        let response = self
            .client
            .post(&self.url)
            .headers(self.headers())
            .json(&json!({
                "jsonrpc": "2.0",
                "id": id,
                "method": "tools/call",
                "params": { "name": name, "arguments": arguments }
            }))
            .send()
            .await?;
        let text = response.text().await?;
        let mut result: Option<Value> = None;
        for line in text.lines() {
            let Some(data) = line.strip_prefix("data:") else {
                continue;
            };
            if let Ok(value) = serde_json::from_str::<Value>(data.trim()) {
                if value.get("id") == Some(&json!(id)) {
                    result = Some(value);
                }
            }
        }
        let value = result.ok_or_else(|| anyhow::anyhow!("no tool result for {name}"))?;
        if let Some(error) = value.get("error") {
            anyhow::bail!("tool {name} failed: {error}");
        }
        let content = value
            .get("result")
            .and_then(|r| r.get("content"))
            .and_then(|c| c.as_array())
            .cloned()
            .unwrap_or_default();
        let text = content
            .iter()
            .filter_map(|block| block.get("text").and_then(|t| t.as_str()))
            .collect::<Vec<_>>()
            .join("\n");
        if value
            .get("result")
            .and_then(|r| r.get("isError"))
            .and_then(|v| v.as_bool())
            .unwrap_or(false)
        {
            anyhow::bail!("tool {name} returned an error: {text}");
        }
        Ok(text)
    }
}

/// The lines under one section header, stopping at the next known header.
fn section<'a>(listing: &'a str, header: &str) -> String {
    let mut lines = listing.lines().skip_while(|line| !line.starts_with(header));
    lines.next();
    lines
        .take_while(|line| {
            !line.starts_with("User's tabs:")
                && !line.starts_with("Other agents' tabs:")
                && !line.starts_with("Your tabs:")
                && !line.starts_with("Tip:")
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn page_line<'a>(listing: &'a str, url: &str) -> Option<&'a str> {
    listing.lines().find(|line| line.contains(url))
}

fn group_id(line: &str) -> Option<String> {
    let start = line.find("[group ")? + "[group ".len();
    let rest = &line[start..];
    let end = rest.find(']')?;
    Some(rest[..end].to_string())
}

fn page_id(line: &str) -> Option<u32> {
    let start = line.find('[')? + 1;
    let rest = &line[start..];
    let end = rest.find(']')?;
    rest[..end].parse().ok()
}

#[tokio::test]
#[ignore = "needs a running BrowserOS neo server with a connected browser"]
async fn two_mcp_sessions_have_separate_ownership_and_tab_groups() -> anyhow::Result<()> {
    let url = std::env::var("BROWSEROS_MCP_URL")
        .unwrap_or_else(|_| "http://127.0.0.1:9212/mcp".to_string());
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)?
        .as_millis();
    let url_a = format!("https://example.com/?isolation=a-{stamp}");
    let url_b = format!("https://example.com/?isolation=b-{stamp}");

    let mut a = McpSession::connect(&url, "isolation-agent-a").await?;
    let mut b = McpSession::connect(&url, "isolation-agent-b").await?;

    a.call("tabs", json!({ "action": "new", "url": url_a }))
        .await?;
    b.call("tabs", json!({ "action": "new", "url": url_b }))
        .await?;

    let list_a = a.call("tabs", json!({ "action": "list" })).await?;
    let list_b = b.call("tabs", json!({ "action": "list" })).await?;
    eprintln!("--- A sees ---\n{list_a}\n--- B sees ---\n{list_b}");

    let own_a = section(&list_a, "Your tabs:");
    let own_b = section(&list_b, "Your tabs:");
    eprintln!("--- A own ---\n{own_a}\n--- B own ---\n{own_b}");

    let line_a = page_line(&own_a, &url_a).expect("agent A's own tab is listed as its own");
    let line_b = page_line(&own_b, &url_b).expect("agent B's own tab is listed as its own");

    assert!(
        page_line(&own_a, &url_b).is_none(),
        "agent A must not own agent B's tab"
    );
    assert!(
        page_line(&own_b, &url_a).is_none(),
        "agent B must not own agent A's tab"
    );

    let group_a = group_id(line_a);
    let group_b = group_id(line_b);
    if let (Some(group_a), Some(group_b)) = (&group_a, &group_b) {
        assert_ne!(group_a, group_b, "agents must have separate tab groups");
    }

    // The listing does show that another owned tab exists; it must be filed
    // under the other agent, never under this agent's own tabs.
    let other_a = section(&list_a, "Other agents' tabs:");
    let other_b = section(&list_b, "Other agents' tabs:");
    assert!(
        other_a.contains(&url_b) || other_b.contains(&url_a),
        "the other agent's tab should be attributed to its owner"
    );

    // Strict isolation (CLAW_STRICT_AGENT_ISOLATION=1 on the server) must
    // refuse every tool that targets another agent's page.
    if let Some(page) = page_id(line_a) {
        for tool in ["read", "snapshot"] {
            let result = b.call(tool, json!({ "page": page })).await;
            assert!(
                result.is_err(),
                "agent B must be refused on agent A's page {page} via {tool}: {result:?}"
            );
        }
    }
    if let Some(page) = page_id(line_b) {
        for tool in ["read", "snapshot"] {
            let result = a.call(tool, json!({ "page": page })).await;
            assert!(
                result.is_err(),
                "agent A must be refused on agent B's page {page} via {tool}: {result:?}"
            );
        }
    }

    if let Some(page) = page_id(line_a) {
        let _ = a.call("tabs", json!({ "action": "close", "page": page })).await;
    }
    if let Some(page) = page_id(line_b) {
        let _ = b.call("tabs", json!({ "action": "close", "page": page })).await;
    }
    Ok(())
}
