//! Desktop-side controls for the remote phone gateway.

use super::{error, internal};
use crate::{
    AppState,
    error::{CanonicalError, RequestId},
};
use axum::{
    Extension, Json,
    extract::{Path, State},
    http::StatusCode,
};

pub(super) async fn status(State(state): State<AppState>) -> Json<serde_json::Value> {
    let status = state.remote.status().await;
    Json(serde_json::json!({ "data": status }))
}

pub(super) async fn new_pairing_code(
    Extension(request_id): Extension<RequestId>,
    State(state): State<AppState>,
) -> Result<Json<serde_json::Value>, CanonicalError> {
    if !state.remote.is_enabled().await {
        return Err(error(
            &request_id,
            StatusCode::CONFLICT,
            "remote_disabled",
            "enable remote access in assistant settings and restart the app first",
        ));
    }
    let (code, expires_at) = state.remote.generate_pairing_code().await;
    Ok(Json(serde_json::json!({
        "data": { "code": code, "expiresAt": expires_at }
    })))
}

pub(super) async fn revoke_device(
    Extension(request_id): Extension<RequestId>,
    State(state): State<AppState>,
    Path(device_id): Path<String>,
) -> Result<StatusCode, CanonicalError> {
    if state.remote.revoke(&device_id).await {
        Ok(StatusCode::NO_CONTENT)
    } else {
        Err(error(
            &request_id,
            StatusCode::NOT_FOUND,
            "device_not_found",
            "no such paired device",
        ))
    }
}
