//! Persisted assistant settings (model policy, defaults, budgets).
//!
//! Stored as JSON in the app-owned `.browserclaw` directory so it survives
//! restarts and never touches the user's OpenCode coding config.

use crate::{
    error::{AppError, AppResult},
    services::opencode_assistant::{AssistantMode, OpenCodeModelRef},
};
use serde::{Deserialize, Serialize};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
};
use tokio::sync::RwLock;

pub const ASSISTANT_SETTINGS_FILE: &str = "assistant-settings.json";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AssistantSettings {
    /// When true, only models with verified zero inference cost (or local
    /// providers) may be used, including the OpenCode default model.
    pub free_only: bool,
    pub default_mode: AssistantMode,
    pub default_model: Option<OpenCodeModelRef>,
    /// Conservative default; the orchestrator reads this before spawning agents.
    pub max_concurrent_agents: u32,
    pub max_agents_per_task: u32,
    /// Soft budget in USD for a single task. 0 disables the check.
    pub task_budget_usd: f64,
    /// Memory is opt-in per conversation in the UI; this disables it globally.
    pub memory_enabled: bool,
    /// Phone access over the LAN. Off by default; requires pairing.
    pub remote_enabled: bool,
    pub remote_port: u16,
}

impl Default for AssistantSettings {
    fn default() -> Self {
        Self {
            free_only: false,
            default_mode: AssistantMode::Ask,
            default_model: None,
            max_concurrent_agents: 4,
            max_agents_per_task: 8,
            task_budget_usd: 0.0,
            memory_enabled: true,
            remote_enabled: false,
            remote_port: 9410,
        }
    }
}

impl AssistantSettings {
    fn validate(&self) -> AppResult<()> {
        if self.max_concurrent_agents == 0 || self.max_concurrent_agents > 16 {
            return Err(AppError::Internal(
                "maxConcurrentAgents must be between 1 and 16".to_string(),
            ));
        }
        if self.max_agents_per_task == 0 || self.max_agents_per_task > 32 {
            return Err(AppError::Internal(
                "maxAgentsPerTask must be between 1 and 32".to_string(),
            ));
        }
        if !self.task_budget_usd.is_finite() || self.task_budget_usd < 0.0 {
            return Err(AppError::Internal(
                "taskBudgetUsd must be zero or positive".to_string(),
            ));
        }
        Ok(())
    }
}

#[derive(Clone)]
pub struct AssistantSettingsStore {
    path: PathBuf,
    value: Arc<RwLock<AssistantSettings>>,
}

impl AssistantSettingsStore {
    pub fn load(dir: &Path) -> Self {
        let path = dir.join(ASSISTANT_SETTINGS_FILE);
        let value = std::fs::read(&path)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<AssistantSettings>(&bytes).ok())
            .unwrap_or_default();
        Self {
            path,
            value: Arc::new(RwLock::new(value)),
        }
    }

    pub async fn get(&self) -> AssistantSettings {
        self.value.read().await.clone()
    }

    pub async fn update(&self, next: AssistantSettings) -> AppResult<AssistantSettings> {
        next.validate()?;
        {
            let mut value = self.value.write().await;
            *value = next.clone();
        }
        if let Some(parent) = self.path.parent() {
            tokio::fs::create_dir_all(parent)
                .await
                .map_err(|e| AppError::Internal(format!("create settings dir: {e}")))?;
        }
        let encoded = serde_json::to_vec_pretty(&next)
            .map_err(|e| AppError::Internal(format!("encode assistant settings: {e}")))?;
        // Write-then-rename keeps a crash from leaving a truncated file.
        let tmp = self.path.with_extension("tmp");
        tokio::fs::write(&tmp, encoded)
            .await
            .map_err(|e| AppError::Internal(format!("write assistant settings: {e}")))?;
        tokio::fs::rename(&tmp, &self.path)
            .await
            .map_err(|e| AppError::Internal(format!("replace assistant settings: {e}")))?;
        Ok(next)
    }

    pub fn path(&self) -> &Path {
        &self.path
    }
}

/// Reads the policy file without an AppState, for the OpenCode config writer.
pub fn load_from_dir(dir: &Path) -> AssistantSettings {
    std::fs::read(dir.join(ASSISTANT_SETTINGS_FILE))
        .ok()
        .and_then(|bytes| serde_json::from_slice::<AssistantSettings>(&bytes).ok())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_leave_free_only_as_an_opt_in_with_conservative_agent_limits() {
        let settings = AssistantSettings::default();
        assert!(!settings.free_only);
        assert_eq!(settings.max_concurrent_agents, 4);
        assert_eq!(settings.max_agents_per_task, 8);
        assert!(settings.memory_enabled);
    }

    #[tokio::test]
    async fn round_trips_settings_to_disk() {
        let dir = tempfile::tempdir().unwrap();
        let store = AssistantSettingsStore::load(dir.path());
        let mut next = store.get().await;
        next.free_only = false;
        next.max_concurrent_agents = 2;
        store.update(next).await.unwrap();

        let reloaded = AssistantSettingsStore::load(dir.path());
        let settings = reloaded.get().await;
        assert!(!settings.free_only);
        assert_eq!(settings.max_concurrent_agents, 2);
    }

    #[tokio::test]
    async fn rejects_out_of_range_agent_limits() {
        let dir = tempfile::tempdir().unwrap();
        let store = AssistantSettingsStore::load(dir.path());
        let mut next = store.get().await;
        next.max_concurrent_agents = 0;
        assert!(store.update(next).await.is_err());
    }
}
