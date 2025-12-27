//! TDLib module
//! Provides TDLib client wrapper and authentication handling

pub mod auth;
pub mod client;

pub use auth::AuthState;
pub use client::{TdClient, TdConfig, TdState};
