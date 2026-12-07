//! Multi-agent browser tasks.
//!
//! The primary assistant plans, then each agent runs on its own managed
//! OpenCode runtime. Separate runtimes mean separate MCP connections, which is
//! what gives every agent its own BrowserOS browser session and tab group.

use super::{error, internal};
use crate::{
    AppState,
    error::{CanonicalError, RequestId},
    services::{
        opencode::OpenCodeService,
        opencode_assistant::{
            AssistantMode, CreateAssistantSessionRequest, OpenCodeAssistantClient,
            OpenCodeModelRef, SendMessageRequest,
        },
        orchestrator::{
            new_id, now, AgentRecord, AgentRegistry, AgentStatus, TaskRecord, TaskStatus,
        },
    },
};
use axum::{
    Extension, Json,
    extract::{Path, State},
    http::StatusCode,
};
use serde::{Deserialize, Serialize};
use std::{sync::Arc, time::Duration};

const AGENT_TIMEOUT: Duration = Duration::from_secs(300);
const PLANNER_TIMEOUT: Duration = Duration::from_secs(120);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SpawnAgentBody {
    pub name: Option<String>,
    pub task: String,
    pub model: Option<OpenCodeModelRef>,
    pub parent_task_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct StartTaskBody {
    pub prompt: String,
    pub max_agents: Option<u32>,
    pub model: Option<OpenCodeModelRef>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct PlanAgent {
    name: String,
    task: String,
}

#[derive(Debug, Deserialize)]
struct PlanDocument {
    agents: Vec<PlanAgentIn>,
}

#[derive(Debug, Deserialize)]
struct PlanAgentIn {
    name: Option<String>,
    task: String,
}

async fn default_model(
    state: &AppState,
    requested: Option<OpenCodeModelRef>,
) -> Result<Option<OpenCodeModelRef>, String> {
    let settings = state.assistant_settings.get().await;
    if let Some(requested) = requested {
        if !settings.free_only {
            return Ok(Some(requested));
        }
        let client = state
            .opencode
            .assistant_client(&state.config)
            .await
            .map_err(|e| e.to_string())?;
        let models = client.list_models().await.map_err(|e| e.to_string())?;
        let found = models
            .iter()
            .find(|m| m.id == requested.id && m.provider_id == requested.provider_id);
        return match found {
            Some(model) if model.free || model.local => Ok(Some(requested)),
            _ => Err("that model is not free and free-only mode is on".to_string()),
        };
    }
    if settings.default_model.is_some() {
        return Ok(settings.default_model.clone());
    }
    // With no configured default, leaving the model unset makes OpenCode use
    // its own global default, which can point at a retired model. Pick a
    // discovered free, tool-capable model instead so a spawned agent can run
    // without silently spending money.
    let client = state
        .opencode
        .assistant_client(&state.config)
        .await
        .map_err(|e| e.to_string())?;
    // The catalog can be empty for a few seconds while providers warm up, and a
    // concurrent spawn would otherwise fall through to OpenCode's own default.
    let mut models = Vec::new();
    for _ in 0..20 {
        models = client.list_models().await.map_err(|e| e.to_string())?;
        if !models.is_empty() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    Ok(models
        .into_iter()
        .find(|m| m.enabled && m.tools && (m.free || m.local))
        .map(|m| OpenCodeModelRef {
            id: m.id,
            provider_id: m.provider_id,
            variant: None,
        }))
}

async fn spawn_agent(
    state: &AppState,
    name: String,
    task: String,
    parent_task_id: Option<String>,
    model: Option<OpenCodeModelRef>,
) -> AgentRecord {
    let id = new_id("agt");
    let timestamp = now();
    let record = AgentRecord {
        id: id.clone(),
        name,
        task,
        status: AgentStatus::Queued,
        parent_task_id,
        session_id: None,
        model_id: model.as_ref().map(|m| m.id.clone()),
        provider_id: model.as_ref().map(|m| m.provider_id.clone()),
        result: None,
        error: None,
        activity: Vec::new(),
        created: timestamp,
        updated: timestamp,
    };
    state.agents.insert_agent(record.clone()).await;
    let state_for_run = state.clone();
    let record_for_run = record.clone();
    tokio::spawn(async move {
        run_agent(state_for_run, record_for_run, model).await;
    });
    record
}

async fn prompt_and_wait(
    client: &OpenCodeAssistantClient,
    session_id: &str,
    text: &str,
    timeout: Duration,
    on_event: impl Fn(&crate::services::opencode_assistant::AssistantEvent) + Send + Sync,
) -> Result<String, String> {
    let mut rx = client
        .subscribe_session_events(session_id.to_string())
        .await
        .map_err(|e| e.to_string())?;
    // Give the upstream subscription a moment to attach before queueing.
    tokio::time::sleep(Duration::from_millis(250)).await;
    client
        .send_prompt(
            session_id,
            SendMessageRequest {
                text: text.to_string(),
                ..Default::default()
            },
        )
        .await
        .map_err(|e| e.to_string())?;

    let deadline = tokio::time::Instant::now() + timeout;
    loop {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        if remaining.is_zero() {
            return Err("the agent did not finish in time".to_string());
        }
        let item = tokio::time::timeout(remaining, rx.recv())
            .await
            .map_err(|_| "the agent did not finish in time".to_string())?;
        let Some(item) = item else {
            return Err("the agent stream ended unexpectedly".to_string());
        };
        let event = item.map_err(|e| e.to_string())?;
        on_event(&event);
        match event {
            crate::services::opencode_assistant::AssistantEvent::Completed { .. } => {
                let messages = client
                    .messages(session_id)
                    .await
                    .map_err(|e| e.to_string())?;
                return Ok(messages
                    .into_iter()
                    .rev()
                    .find(|m| m.role == "assistant")
                    .map(|m| m.text)
                    .unwrap_or_default());
            }
            crate::services::opencode_assistant::AssistantEvent::Failed { error, .. } => {
                return Err(error)
            }
            crate::services::opencode_assistant::AssistantEvent::Interrupted { .. } => {
                return Err("the agent was interrupted".to_string())
            }
            _ => {}
        }
    }
}

async fn run_agent(state: AppState, record: AgentRecord, model: Option<OpenCodeModelRef>) {
    let registry = state.agents.clone();
    let id = record.id.clone();
    let service = Arc::new(OpenCodeService::new());
    registry.attach_service(&id, service.clone()).await;
    registry
        .update_agent_if_live(&id, |agent| agent.status = AgentStatus::Running)
        .await;

    let outcome = run_agent_inner(&state, &service, &id, &record, model).await;
    match outcome {
        Ok(text) => {
            registry
                .update_agent_if_live(&id, |agent| {
                    agent.status = AgentStatus::Completed;
                    agent.result = Some(text);
                    agent.updated = now();
                })
                .await;
        }
        Err(err) => {
            registry
                .update_agent_if_live(&id, |agent| {
                    if agent.status != AgentStatus::Cancelled {
                        agent.status = AgentStatus::Failed;
                        agent.error = Some(err.clone());
                    }
                })
                .await;
        }
    }
    let _ = service.stop().await;
}

async fn run_agent_inner(
    state: &AppState,
    service: &OpenCodeService,
    id: &str,
    record: &AgentRecord,
    model: Option<OpenCodeModelRef>,
) -> Result<String, String> {
    if !state.config.opencode_enabled {
        return Err("the managed OpenCode runtime is disabled".to_string());
    }
    service
        .ensure_running(&state.config)
        .await
        .map_err(|e| e.to_string())?;
    let client = service
        .assistant_client(&state.config)
        .await
        .map_err(|e| e.to_string())?;
    // OpenCode connects to the BrowserOS MCP server asynchronously after serve
    // starts. Creating the session before its tool catalog is ready leaves the
    // model without browser tools, so wait for the connection first.
    for _ in 0..40 {
        match client.mcp_status().await {
            Ok(list) => {
                if let Some((_, status)) =
                    list.iter().find(|(name, _)| name == "browseros")
                {
                    if status == "connected" {
                        break;
                    }
                }
            }
            Err(_) => {}
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    let settings = state.assistant_settings.get().await;
    let model = match default_model(state, model).await {
        Ok(model) => model,
        Err(err) => return Err(err),
    };
    if settings.free_only && model.is_none() {
        return Err("free-only mode is on and no free model is available".to_string());
    }

    let session = client
        .create_session(CreateAssistantSessionRequest {
            title: Some(format!("Agent: {}", record.name)),
            agent: Some(AssistantMode::Agent.default_agent().to_string()),
            model_ref: model,
            directory: Some(state.config.browserclaw_dir.to_string_lossy().to_string()),
            mode: Some(AssistantMode::Agent),
        })
        .await
        .map_err(|e| e.to_string())?;
    state
        .agents
        .update_agent_if_live(id, |agent| {
            agent.session_id = Some(session.id.clone());
            agent.model_id = session.model.as_ref().map(|m| m.id.clone());
            agent.provider_id = session.model.as_ref().map(|m| m.provider_id.clone());
        })
        .await;

    let prompt = format!(
        "You are one of several independent browser agents. Stay inside your own tabs. \
         Complete this task and finish with a concise, source-linked result. \
         Only cite pages you actually opened and read in this session; if you cannot open a page, say so plainly and do not invent a source.\n\nTask: {}",
        record.task
    );
    let registry = state.agents.clone();
    let activity_registry = registry.clone();
    let activity_id = id.to_string();
    let text = prompt_and_wait(&client, &session.id, &prompt, AGENT_TIMEOUT, |event| {
        use crate::services::opencode_assistant::AssistantEvent;
        let activity = match event {
            AssistantEvent::ToolCalled { tool_name, .. } => Some((
                "tool",
                format!("calling {}", tool_name.as_deref().unwrap_or("a browser tool")),
            )),
            AssistantEvent::PermissionAsked { tool_name, .. } => Some((
                "permission",
                format!(
                    "needs approval for {}",
                    tool_name.as_deref().unwrap_or("an action")
                ),
            )),
            _ => None,
        };
        if let Some((kind, detail)) = activity {
            let registry = activity_registry.clone();
            let id = activity_id.clone();
            tokio::spawn(async move {
                registry.push_activity(&id, kind, &detail).await;
            });
        }
    })
    .await?;
    Ok(text)
}

fn parse_plan(text: &str) -> Option<Vec<PlanAgent>> {
    let start = text.find('{')?;
    let end = text.rfind('}')?;
    let doc: PlanDocument = serde_json::from_str(&text[start..=end]).ok()?;
    let agents: Vec<PlanAgent> = doc
        .agents
        .into_iter()
        .filter(|agent| !agent.task.trim().is_empty())
        .map(|agent| PlanAgent {
            name: agent
                .name
                .filter(|name| !name.trim().is_empty())
                .unwrap_or_else(|| "Agent".to_string()),
            task: agent.task,
        })
        .collect();
    (!agents.is_empty()).then_some(agents)
}

async fn plan_task(state: &AppState, prompt: &str, max_agents: u32) -> Result<Vec<PlanAgent>, String> {
    let client = state
        .opencode
        .assistant_client(&state.config)
        .await
        .map_err(|e| e.to_string())?;
    let session = client
        .create_session(CreateAssistantSessionRequest {
            title: Some("Plan".to_string()),
            agent: Some(AssistantMode::Ask.default_agent().to_string()),
            model_ref: None,
            directory: Some(state.config.browserclaw_dir.to_string_lossy().to_string()),
            mode: Some(AssistantMode::Ask),
        })
        .await
        .map_err(|e| e.to_string())?;
    let prompt = format!(
        "Break the user's request into at most {max_agents} independent research subtasks that can run in parallel in separate browser tab groups. \
         Reply with JSON only, no prose and no code fences: {{\"agents\":[{{\"name\":\"short name\",\"task\":\"specific instruction\"}}]}}.\n\nRequest: {prompt}"
    );
    let text = prompt_and_wait(&client, &session.id, &prompt, PLANNER_TIMEOUT, |_| {}).await?;
    parse_plan(&text)
        .ok_or_else(|| format!("the planner did not return a usable plan: {text}"))
}

async fn synthesize(state: &AppState, prompt: &str, results: &[(String, String)]) -> Result<String, String> {
    let client = state
        .opencode
        .assistant_client(&state.config)
        .await
        .map_err(|e| e.to_string())?;
    let session = client
        .create_session(CreateAssistantSessionRequest {
            title: Some("Synthesis".to_string()),
            agent: Some(AssistantMode::Ask.default_agent().to_string()),
            model_ref: None,
            directory: Some(state.config.browserclaw_dir.to_string_lossy().to_string()),
            mode: Some(AssistantMode::Ask),
        })
        .await
        .map_err(|e| e.to_string())?;
    let mut body = String::new();
    for (name, result) in results {
        body.push_str(&format!("\n## {name}\n{result}\n"));
    }
    let text = format!(
        "Combine these independent browser-agent findings into one answer for the user. \
         Resolve contradictions, keep source URLs, and say what is uncertain. Do not invent facts.\n\n\
         User request: {prompt}\n\nFindings:{body}"
    );
    prompt_and_wait(&client, &session.id, &text, PLANNER_TIMEOUT, |_| {}).await
}

async fn run_task(
    state: AppState,
    task_id: String,
    prompt: String,
    max_agents: u32,
    model: Option<OpenCodeModelRef>,
) {
    let registry = state.agents.clone();
    let planned = plan_task(&state, &prompt, max_agents).await;
    let plan = match planned {
        Ok(plan) => plan,
        Err(err) => {
            registry
                .update_task(&task_id, |task| {
                    task.status = TaskStatus::Failed;
                    task.error = Some(err);
                })
                .await;
            return;
        }
    };
    registry
        .update_task(&task_id, |task| task.status = TaskStatus::Running)
        .await;

    let mut ids = Vec::new();
    let settings = state.assistant_settings.get().await;
    for planned_agent in plan {
        // Global gate: never exceed the configured concurrency even when more
        // than one task is active.
        loop {
            let active = registry
                .agents()
                .await
                .into_iter()
                .filter(|agent| !agent.status.is_terminal())
                .count() as u32;
            if active < settings.max_concurrent_agents {
                break;
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
        let record = spawn_agent(
            &state,
            planned_agent.name,
            planned_agent.task,
            Some(task_id.clone()),
            model.clone(),
        )
        .await;
        ids.push(record.id);
    }
    registry
        .update_task(&task_id, |task| task.agent_ids = ids.clone())
        .await;

    // Wait for every agent, with a hard ceiling so a stuck agent cannot hang
    // the task forever.
    let deadline = tokio::time::Instant::now() + AGENT_TIMEOUT + Duration::from_secs(30);
    loop {
        let mut all_done = true;
        for id in &ids {
            match registry.agent(id).await {
                Some(agent) if agent.status.is_terminal() => {}
                _ => all_done = false,
            }
        }
        if all_done {
            break;
        }
        if tokio::time::Instant::now() >= deadline {
            for id in &ids {
                let _ = registry.cancel(id).await;
            }
            registry
                .update_task(&task_id, |task| {
                    task.status = TaskStatus::Failed;
                    task.error = Some("agents did not finish in time".to_string());
                })
                .await;
            return;
        }
        tokio::time::sleep(Duration::from_millis(750)).await;
    }

    let mut results = Vec::new();
    for id in &ids {
        if let Some(agent) = registry.agent(id).await {
            let text = agent
                .result
                .clone()
                .or_else(|| agent.error.clone())
                .unwrap_or_else(|| "no result".to_string());
            results.push((agent.name, text));
        }
    }
    registry
        .update_task(&task_id, |task| task.status = TaskStatus::Synthesizing)
        .await;
    match synthesize(&state, &prompt, &results).await {
        Ok(answer) => {
            registry
                .update_task(&task_id, |task| {
                    task.status = TaskStatus::Completed;
                    task.result = Some(answer);
                })
                .await;
        }
        Err(err) => {
            registry
                .update_task(&task_id, |task| {
                    task.status = TaskStatus::Failed;
                    task.error = Some(err);
                })
                .await;
        }
    }
}

pub(super) async fn spawn(
    Extension(request_id): Extension<RequestId>,
    State(state): State<AppState>,
    payload: Result<Json<SpawnAgentBody>, axum::extract::rejection::JsonRejection>,
) -> Result<(StatusCode, Json<serde_json::Value>), CanonicalError> {
    let Json(body) = payload.map_err(|_| {
        error(
            &request_id,
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "a task is required",
        )
    })?;
    if body.task.trim().is_empty() {
        return Err(error(
            &request_id,
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "task must not be empty",
        ));
    }
    let settings = state.assistant_settings.get().await;
    let active = state
        .agents
        .agents()
        .await
        .into_iter()
        .filter(|agent| !agent.status.is_terminal())
        .count();
    if active as u32 >= settings.max_concurrent_agents {
        return Err(error(
            &request_id,
            StatusCode::CONFLICT,
            "concurrency_limit",
            "the maximum number of concurrent agents is already running",
        ));
    }
    let record = spawn_agent(
        &state,
        body.name.unwrap_or_else(|| "Agent".to_string()),
        body.task,
        body.parent_task_id,
        body.model,
    )
    .await;
    Ok((StatusCode::CREATED, Json(serde_json::json!({ "data": record }))))
}

pub(super) async fn list(
    State(state): State<AppState>,
) -> Json<serde_json::Value> {
    Json(serde_json::json!({ "data": state.agents.agents().await }))
}

pub(super) async fn get(
    Extension(request_id): Extension<RequestId>,
    State(state): State<AppState>,
    Path(agent_id): Path<String>,
) -> Result<Json<serde_json::Value>, CanonicalError> {
    match state.agents.agent(&agent_id).await {
        Some(agent) => Ok(Json(serde_json::json!({ "data": agent }))),
        None => Err(error(
            &request_id,
            StatusCode::NOT_FOUND,
            "agent_not_found",
            "no such agent",
        )),
    }
}

pub(super) async fn cancel(
    Extension(request_id): Extension<RequestId>,
    State(state): State<AppState>,
    Path(agent_id): Path<String>,
) -> Result<Json<serde_json::Value>, CanonicalError> {
    if state.agents.cancel(&agent_id).await {
        Ok(Json(serde_json::json!({ "data": { "cancelled": true } })))
    } else {
        Err(error(
            &request_id,
            StatusCode::CONFLICT,
            "agent_not_running",
            "that agent is not running",
        ))
    }
}

pub(super) async fn start_task(
    Extension(request_id): Extension<RequestId>,
    State(state): State<AppState>,
    payload: Result<Json<StartTaskBody>, axum::extract::rejection::JsonRejection>,
) -> Result<(StatusCode, Json<serde_json::Value>), CanonicalError> {
    let Json(body) = payload.map_err(|_| {
        error(
            &request_id,
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "a prompt is required",
        )
    })?;
    if body.prompt.trim().is_empty() {
        return Err(error(
            &request_id,
            StatusCode::BAD_REQUEST,
            "invalid_request",
            "prompt must not be empty",
        ));
    }
    let settings = state.assistant_settings.get().await;
    if settings.free_only && body.model.is_some() {
        let model = body.model.as_ref().expect("checked");
        if let Err(message) = default_model(&state, Some(model.clone())).await {
            return Err(error(
                &request_id,
                StatusCode::CONFLICT,
                "model_not_allowed",
                &message,
            ));
        }
    }
    let requested = body.max_agents.unwrap_or(settings.max_concurrent_agents);
    let max_agents = requested
        .min(settings.max_agents_per_task)
        .min(settings.max_concurrent_agents)
        .max(1);
    let id = new_id("task");
    let timestamp = now();
    let task = TaskRecord {
        id: id.clone(),
        prompt: body.prompt.clone(),
        status: TaskStatus::Planning,
        agent_ids: Vec::new(),
        result: None,
        error: None,
        created: timestamp,
        updated: timestamp,
    };
    state.agents.insert_task(task.clone()).await;
    let state_for_run = state.clone();
    let task_id = id.clone();
    let model = body.model.clone();
    tokio::spawn(async move {
        run_task(state_for_run, task_id, body.prompt, max_agents, model).await;
    });
    Ok((StatusCode::ACCEPTED, Json(serde_json::json!({ "data": task }))))
}

pub(super) async fn list_tasks(State(state): State<AppState>) -> Json<serde_json::Value> {
    Json(serde_json::json!({ "data": state.agents.tasks().await }))
}

pub(super) async fn get_task(
    Extension(request_id): Extension<RequestId>,
    State(state): State<AppState>,
    Path(task_id): Path<String>,
) -> Result<Json<serde_json::Value>, CanonicalError> {
    match state.agents.task(&task_id).await {
        Some(task) => Ok(Json(serde_json::json!({ "data": task }))),
        None => Err(error(
            &request_id,
            StatusCode::NOT_FOUND,
            "task_not_found",
            "no such task",
        )),
    }
}

pub(super) async fn task_agents(
    Extension(request_id): Extension<RequestId>,
    State(state): State<AppState>,
    Path(task_id): Path<String>,
) -> Result<Json<serde_json::Value>, CanonicalError> {
    let Some(task) = state.agents.task(&task_id).await else {
        return Err(error(
            &request_id,
            StatusCode::NOT_FOUND,
            "task_not_found",
            "no such task",
        ));
    };
    let mut agents = Vec::new();
    for id in &task.agent_ids {
        if let Some(agent) = state.agents.agent(id).await {
            agents.push(agent);
        }
    }
    Ok(Json(serde_json::json!({ "data": agents })))
}
