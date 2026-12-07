use std::{sync::Arc, time::Duration};

use claw_server::{
    config::Config,
    services::{
        opencode::OpenCodeService,
        opencode_assistant::{
            AssistantMode, CreateAssistantSessionRequest, OpenCodeAssistantClient,
        },
    },
};

fn test_config(dir: &std::path::Path) -> Arc<Config> {
    Arc::new(Config {
        server_port: 0,
        cdp_port: 0,
        proxy_port: None,
        resources_dir: dir.join("resources"),
        browserclaw_dir: dir.join("browserclaw"),
        session_idle: Duration::from_secs(300),
        session_complete_idle: Duration::from_secs(300),
        mcp_transport_idle: Duration::from_secs(300),
        session_retention: Duration::from_secs(7_200),
        session_sweep_interval: Duration::from_secs(60),
        replay_retention_days: 7,
        dev_mode: true,
        native: Default::default(),
        mode: Default::default(),
        behavior: Default::default(),
        behavior_ignored: Vec::new(),
        opencode_enabled: true,
        opencode_binary: None,
    })
}

#[tokio::test]
#[ignore = "requires local OpenCode install; starts a real managed opencode serve process"]
async fn managed_opencode_runtime_starts_and_lists_models() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let config = test_config(dir.path());
    let svc = OpenCodeService::new();

    let status = svc.ensure_running(&config).await.map_err(|e| anyhow::anyhow!(e.to_string()))?;
    eprintln!("status={:?}", status);
    assert!(status.healthy);
    assert!(status.running);
    assert!(status.managed);
    assert!(status.port.is_some());
    assert!(status.base_url.as_deref().unwrap_or("").starts_with("http://127.0.0.1:"));

    let models = svc.list_models().await.map_err(|e| anyhow::anyhow!(e.to_string()))?;
    eprintln!("models={}", models.len());
    // Models may be empty depending on local OpenCode config; endpoint must still respond.
    let providers = svc.list_providers().await.map_err(|e| anyhow::anyhow!(e.to_string()))?;
    let provider_count = providers.get("data").and_then(|v| v.as_array()).map(|a| a.len()).unwrap_or(0);
    eprintln!("providers={provider_count}");
    assert!(providers.get("data").is_some(), "providers response should include data");

    let stopped = svc.stop().await.map_err(|e| anyhow::anyhow!(e.to_string()))?;
    eprintln!("stopped={:?}", stopped);
    assert!(!stopped.running);

    Ok(())
}

/// Runs against a real managed runtime and exercises the product-facing
/// assistant client: create -> list -> rename -> history -> delete, plus model
/// discovery. No model call is made, so this costs nothing.
#[tokio::test]
#[ignore = "requires local OpenCode install; starts a real managed opencode serve process"]
async fn assistant_client_round_trips_sessions_and_models() -> anyhow::Result<()> {
    let dir = tempfile::tempdir()?;
    let config = test_config(dir.path());
    let svc = OpenCodeService::new();
    svc.ensure_running(&config)
        .await
        .map_err(|e| anyhow::anyhow!(e.to_string()))?;
    let (base_url, password) = svc
        .connection_info(&config)
        .await
        .map_err(|e| anyhow::anyhow!(e.to_string()))?;
    let client = OpenCodeAssistantClient::new(
        reqwest::Client::builder().timeout(Duration::from_secs(30)).build()?,
        base_url,
        password,
    );

    // Models are discovered dynamically. The catalog can be empty right after
    // startup while providers warm up, so retry briefly.
    let mut models = client
        .list_models()
        .await
        .map_err(|e| anyhow::anyhow!(e.to_string()))?;
    for _ in 0..20 {
        if !models.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
        models = client
            .list_models()
            .await
            .map_err(|e| anyhow::anyhow!(e.to_string()))?;
    }
    eprintln!("models={} first={:?}", models.len(), models.first());

    let session = client
        .create_session(CreateAssistantSessionRequest {
            title: Some("BrowserOS smoke".to_string()),
            mode: Some(AssistantMode::Ask),
            ..Default::default()
        })
        .await
        .map_err(|e| anyhow::anyhow!(e.to_string()))?;
    assert_eq!(session.title.as_deref(), Some("BrowserOS smoke"));
    assert_eq!(session.agent.as_deref(), Some("browser-ask"));

    let listed = client
        .list_sessions(Some("BrowserOS smoke"), Some(10), None)
        .await
        .map_err(|e| anyhow::anyhow!(e.to_string()))?;
    assert!(listed.iter().any(|s| s.id == session.id));

    client
        .rename_session(&session.id, "BrowserOS smoke renamed")
        .await
        .map_err(|e| anyhow::anyhow!(e.to_string()))?;
    let renamed = client
        .get_session(&session.id)
        .await
        .map_err(|e| anyhow::anyhow!(e.to_string()))?;
    assert_eq!(renamed.title.as_deref(), Some("BrowserOS smoke renamed"));

    let messages = client
        .messages(&session.id)
        .await
        .map_err(|e| anyhow::anyhow!(e.to_string()))?;
    assert!(messages.is_empty(), "fresh session has no messages");

    client
        .delete_session(&session.id)
        .await
        .map_err(|e| anyhow::anyhow!(e.to_string()))?;
    let after = client
        .list_sessions(Some("BrowserOS smoke"), Some(10), None)
        .await
        .map_err(|e| anyhow::anyhow!(e.to_string()))?;
    assert!(!after.iter().any(|s| s.id == session.id));

    svc.stop().await.map_err(|e| anyhow::anyhow!(e.to_string()))?;
    Ok(())
}
