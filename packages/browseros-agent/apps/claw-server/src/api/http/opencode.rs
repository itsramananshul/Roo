use super::internal;
use crate::{AppState, error::{CanonicalError, RequestId}};
use axum::{Extension, Json, extract::State};

pub(super) async fn status(State(state): State<AppState>) -> Json<serde_json::Value> {
    Json(serde_json::json!({ "status": state.opencode.status().await }))
}

pub(super) async fn start(
    Extension(request_id): Extension<RequestId>,
    State(state): State<AppState>,
) -> Result<Json<serde_json::Value>, CanonicalError> {
    let status = state.opencode.ensure_running(&state.config).await.map_err(|e| internal(&request_id, e))?;
    Ok(Json(serde_json::json!({ "status": status })))
}

pub(super) async fn stop(
    Extension(request_id): Extension<RequestId>,
    State(state): State<AppState>,
) -> Result<Json<serde_json::Value>, CanonicalError> {
    let status = state.opencode.stop().await.map_err(|e| internal(&request_id, e))?;
    Ok(Json(serde_json::json!({ "status": status })))
}

pub(super) async fn models(
    Extension(request_id): Extension<RequestId>,
    State(state): State<AppState>,
) -> Result<Json<serde_json::Value>, CanonicalError> {
    state.opencode.ensure_running(&state.config).await.map_err(|e| internal(&request_id, e))?;
    let models = state.opencode.list_models().await.map_err(|e| internal(&request_id, e))?;
    Ok(Json(serde_json::json!({ "data": models })))
}

pub(super) async fn providers(
    Extension(request_id): Extension<RequestId>,
    State(state): State<AppState>,
) -> Result<Json<serde_json::Value>, CanonicalError> {
    state.opencode.ensure_running(&state.config).await.map_err(|e| internal(&request_id, e))?;
    let providers = state.opencode.list_providers().await.map_err(|e| internal(&request_id, e))?;
    Ok(Json(providers))
}
