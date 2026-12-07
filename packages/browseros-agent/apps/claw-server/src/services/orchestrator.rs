//! In-process registry for browser agents and multi-agent tasks.
//!
//! Each agent owns its own managed OpenCode runtime, which gives it an
//! independent MCP connection and therefore its own BrowserOS tab group. That
//! is the isolation boundary: agents cannot read or act on each other's tabs.
//!
//! Records are persisted to `.browserclaw/agents.json` so the dashboard and
//! history survive restarts. Process state is not restored: an agent that was
//! running when the app stopped is reported as `interrupted`, never as running.

use crate::services::opencode::OpenCodeService;
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
    sync::Arc,
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::sync::Mutex;
use tracing::warn;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum AgentStatus {
    Queued,
    Running,
    Completed,
    Failed,
    Cancelled,
    Interrupted,
}

impl AgentStatus {
    pub fn is_terminal(self) -> bool {
        matches!(
            self,
            AgentStatus::Completed
                | AgentStatus::Failed
                | AgentStatus::Cancelled
                | AgentStatus::Interrupted
        )
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentRecord {
    pub id: String,
    pub name: String,
    pub task: String,
    pub status: AgentStatus,
    pub parent_task_id: Option<String>,
    pub session_id: Option<String>,
    pub model_id: Option<String>,
    pub provider_id: Option<String>,
    pub result: Option<String>,
    pub error: Option<String>,
    /// Tool/step activity the dashboard shows while the agent runs.
    #[serde(default)]
    pub activity: Vec<AgentActivity>,
    pub created: u64,
    pub updated: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentActivity {
    pub at: u64,
    pub kind: String,
    pub detail: String,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum TaskStatus {
    Planning,
    Running,
    Synthesizing,
    Completed,
    Failed,
    Cancelled,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TaskRecord {
    pub id: String,
    pub prompt: String,
    pub status: TaskStatus,
    pub agent_ids: Vec<String>,
    pub result: Option<String>,
    pub error: Option<String>,
    pub created: u64,
    pub updated: u64,
}

#[derive(Default)]
struct RegistryInner {
    agents: BTreeMap<String, AgentRecord>,
    tasks: BTreeMap<String, TaskRecord>,
    services: BTreeMap<String, Arc<OpenCodeService>>,
}

#[derive(Clone)]
pub struct AgentRegistry {
    inner: Arc<Mutex<RegistryInner>>,
    path: PathBuf,
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or_default()
}

impl AgentRegistry {
    pub fn load(dir: &Path) -> Self {
        let path = dir.join("agents.json");
        let mut inner = RegistryInner::default();
        if let Ok(bytes) = std::fs::read(&path) {
            if let Ok(saved) = serde_json::from_slice::<Persisted>(&bytes) {
                for mut agent in saved.agents {
                    // A process that was running at shutdown is not running now.
                    if matches!(
                        agent.status,
                        AgentStatus::Queued | AgentStatus::Running
                    ) {
                        agent.status = AgentStatus::Interrupted;
                        agent.error =
                            Some("the app stopped before this agent finished".to_string());
                    }
                    inner.agents.insert(agent.id.clone(), agent);
                }
                for mut task in saved.tasks {
                    if matches!(
                        task.status,
                        TaskStatus::Planning
                            | TaskStatus::Running
                            | TaskStatus::Synthesizing
                    ) {
                        task.status = TaskStatus::Failed;
                        task.error =
                            Some("the app stopped before this task finished".to_string());
                    }
                    inner.tasks.insert(task.id.clone(), task);
                }
            }
        }
        Self {
            inner: Arc::new(Mutex::new(inner)),
            path,
        }
    }

    async fn persist(&self, inner: &RegistryInner) {
        let saved = Persisted {
            agents: inner.agents.values().cloned().collect(),
            tasks: inner.tasks.values().cloned().collect(),
        };
        let Ok(bytes) = serde_json::to_vec_pretty(&saved) else {
            return;
        };
        if let Some(parent) = self.path.parent() {
            let _ = tokio::fs::create_dir_all(parent).await;
        }
        let tmp = self.path.with_extension("tmp");
        if tokio::fs::write(&tmp, bytes).await.is_ok() {
            if let Err(err) = tokio::fs::rename(&tmp, &self.path).await {
                warn!(error = %err, "failed to persist agent registry");
            }
        }
    }

    pub async fn insert_agent(&self, record: AgentRecord) {
        let mut inner = self.inner.lock().await;
        inner.agents.insert(record.id.clone(), record);
        self.persist(&inner).await;
    }

    pub async fn attach_service(&self, id: &str, service: Arc<OpenCodeService>) {
        let mut inner = self.inner.lock().await;
        inner.services.insert(id.to_string(), service);
    }

    pub async fn update_agent(
        &self,
        id: &str,
        update: impl FnOnce(&mut AgentRecord),
    ) {
        let mut inner = self.inner.lock().await;
        if let Some(agent) = inner.agents.get_mut(id) {
            update(agent);
            agent.updated = now_ms();
        }
        self.persist(&inner).await;
    }

    /// Updates only when the agent is still in a non-terminal state, so a
    /// cancelled agent is never overwritten by the finishing run.
    pub async fn update_agent_if_live(
        &self,
        id: &str,
        update: impl FnOnce(&mut AgentRecord),
    ) {
        let mut inner = self.inner.lock().await;
        if let Some(agent) = inner.agents.get_mut(id) {
            if !agent.status.is_terminal() {
                update(agent);
                agent.updated = now_ms();
            }
        }
        self.persist(&inner).await;
    }

    pub async fn push_activity(&self, id: &str, kind: &str, detail: &str) {
        let mut inner = self.inner.lock().await;
        if let Some(agent) = inner.agents.get_mut(id) {
            if agent.activity.len() >= 200 {
                agent.activity.remove(0);
            }
            agent.activity.push(AgentActivity {
                at: now_ms(),
                kind: kind.to_string(),
                detail: detail.to_string(),
            });
            agent.updated = now_ms();
        }
        self.persist(&inner).await;
    }

    pub async fn agent(&self, id: &str) -> Option<AgentRecord> {
        self.inner.lock().await.agents.get(id).cloned()
    }

    pub async fn agents(&self) -> Vec<AgentRecord> {
        self.inner
            .lock()
            .await
            .agents
            .values()
            .cloned()
            .collect()
    }

    pub async fn insert_task(&self, record: TaskRecord) {
        let mut inner = self.inner.lock().await;
        inner.tasks.insert(record.id.clone(), record);
        self.persist(&inner).await;
    }

    pub async fn update_task(&self, id: &str, update: impl FnOnce(&mut TaskRecord)) {
        let mut inner = self.inner.lock().await;
        if let Some(task) = inner.tasks.get_mut(id) {
            update(task);
            task.updated = now_ms();
        }
        self.persist(&inner).await;
    }

    pub async fn task(&self, id: &str) -> Option<TaskRecord> {
        self.inner.lock().await.tasks.get(id).cloned()
    }

    pub async fn tasks(&self) -> Vec<TaskRecord> {
        self.inner
            .lock()
            .await
            .tasks
            .values()
            .cloned()
            .collect()
    }

    /// Cancels an agent: marks it cancelled, interrupts the session, and stops
    /// its dedicated runtime. Safe to call on a finished agent.
    pub async fn cancel(&self, id: &str) -> bool {
        let (service, session_id) = {
            let mut inner = self.inner.lock().await;
            let Some(agent) = inner.agents.get_mut(id) else {
                return false;
            };
            if agent.status.is_terminal() {
                return false;
            }
            agent.status = AgentStatus::Cancelled;
            agent.error = Some("cancelled by the user".to_string());
            agent.updated = now_ms();
            let session_id = agent.session_id.clone();
            (inner.services.get(id).cloned(), session_id)
        };
        if let (Some(service), Some(session_id)) = (service, session_id) {
            if let Some((base, password)) = service.connection_if_running().await {
                let client = crate::services::opencode_assistant::OpenCodeAssistantClient::new(
                    reqwest::Client::new(),
                    base,
                    password,
                );
                let _ = client.interrupt(&session_id).await;
            }
            let _ = service.stop().await;
        }
        let guard = self.inner.lock().await;
        self.persist(&guard).await;
        true
    }
}

#[derive(Serialize, Deserialize)]
struct Persisted {
    #[serde(default)]
    agents: Vec<AgentRecord>,
    #[serde(default)]
    tasks: Vec<TaskRecord>,
}

pub fn new_id(prefix: &str) -> String {
    format!("{prefix}_{}", ulid::Ulid::new())
}

pub fn now() -> u64 {
    now_ms()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn agent(id: &str, status: AgentStatus) -> AgentRecord {
        AgentRecord {
            id: id.to_string(),
            name: "Researcher".to_string(),
            task: "find laptops".to_string(),
            status,
            parent_task_id: None,
            session_id: None,
            model_id: None,
            provider_id: None,
            result: None,
            error: None,
            activity: Vec::new(),
            created: 1,
            updated: 1,
        }
    }

    #[tokio::test]
    async fn persisted_agents_interrupted_at_restart_are_reported_as_interrupted() {
        let dir = tempfile::tempdir().unwrap();
        let registry = AgentRegistry::load(dir.path());
        registry.insert_agent(agent("agt_1", AgentStatus::Running)).await;
        registry.insert_agent(agent("agt_2", AgentStatus::Completed)).await;

        let reloaded = AgentRegistry::load(dir.path());
        let running = reloaded.agent("agt_1").await.unwrap();
        assert_eq!(running.status, AgentStatus::Interrupted);
        assert!(running.error.is_some());
        assert_eq!(
            reloaded.agent("agt_2").await.unwrap().status,
            AgentStatus::Completed
        );
    }

    #[tokio::test]
    async fn cancelling_a_finished_agent_is_a_no_op() {
        let dir = tempfile::tempdir().unwrap();
        let registry = AgentRegistry::load(dir.path());
        registry.insert_agent(agent("agt_1", AgentStatus::Completed)).await;
        assert!(!registry.cancel("agt_1").await);
        assert_eq!(
            registry.agent("agt_1").await.unwrap().status,
            AgentStatus::Completed
        );
    }

    #[tokio::test]
    async fn cancelling_a_running_agent_sets_a_terminal_state() {
        let dir = tempfile::tempdir().unwrap();
        let registry = AgentRegistry::load(dir.path());
        registry.insert_agent(agent("agt_1", AgentStatus::Running)).await;
        assert!(registry.cancel("agt_1").await);
        assert_eq!(
            registry.agent("agt_1").await.unwrap().status,
            AgentStatus::Cancelled
        );
    }
}
