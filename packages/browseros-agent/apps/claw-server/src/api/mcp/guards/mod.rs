//! Guards refuse a dispatch outright.
//!
//! Page ownership is deliberately not a default guard: upstream treats it as a
//! label, not a permission. `agent_isolation` adds an env-gated strict mode for
//! the product's parallel-agent requirement and is off unless explicitly enabled.
//! See `effects::page_ownership_notice`.

pub mod agent_isolation;

pub mod browser_connected;
pub mod captcha_busy;
pub mod navigate_scheme;
pub mod person_control;
