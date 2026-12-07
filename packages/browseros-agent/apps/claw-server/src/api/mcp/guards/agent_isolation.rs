//! Opt-in strict agent isolation.
//!
//! Upstream BrowserOS treats page ownership as a label: agents may act on the
//! user's tabs and on other agents' tabs. The V1 product spec requires parallel
//! agents to be unable to touch each other's tabs, so this guard adds a strict
//! mode without changing upstream behaviour by default.
//!
//! Enabled only with `CLAW_STRICT_AGENT_ISOLATION=1`. When enabled, a tool call
//! targeting a page owned by another agent is refused before dispatch. The
//! user's own tabs remain usable, and `run` scripts are refused because their
//! page access is only known after execution.

use crate::api::mcp::dispatch::{ToolCall, ToolGuard, extract_page_id};
use browseros_core::PageId;
use browseros_mcp::ToolResult;
use futures_util::future::BoxFuture;

pub fn enabled() -> bool {
    matches!(
        std::env::var("CLAW_STRICT_AGENT_ISOLATION").as_deref(),
        Ok("1") | Ok("true") | Ok("TRUE")
    )
}

pub fn guard(call: &ToolCall) -> BoxFuture<'_, Option<ToolResult>> {
    Box::pin(async move {
        if !enabled() {
            return None;
        }
        // A script can reach any page; its targets are only known afterwards.
        if call.tool().name == "run" {
            return Some(ToolResult::error(
                "strict agent isolation: run scripts are disabled because their page access cannot be checked before execution"
                    .to_string(),
            ));
        }
        let page = extract_page_id(call)?;
        let identity = call.identity.as_ref()?;
        let owner = call
            .state
            .sessions
            .owner_of_page(&PageId(page))
            .await?;
        if owner == identity.ownership_key {
            return None;
        }
        Some(ToolResult::error(format!(
            "strict agent isolation: page {page} belongs to another agent; this agent may only touch its own tabs or the user's tabs"
        )))
    })
}

const _: ToolGuard = guard;
