//! TeleDrive - Local Telegram Saved Messages Media Streamer
//! 
//! A lightweight desktop application that streams video/document files
//! from Telegram Saved Messages to external players like VLC or mpv.
//!
//! Features:
//! - Full TDLib authentication flow
//! - Range-based HTTP streaming (no local downloads)
//! - Zero-copy chunk streaming (minimal RAM usage)
//! - VLC/mpv integration
//! - Minimal, clean UI

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod tdlib;
mod streaming;
mod cache;
mod data;
mod state;
mod commands;

use std::sync::Arc;
use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt};

use state::AppState;
use commands::*;

/// Initialize logging
fn init_logging() {
    tracing_subscriber::registry()
        .with(tracing_subscriber::EnvFilter::new(
            std::env::var("RUST_LOG").unwrap_or_else(|_| "teledrive=debug,rust_tdlib=info".into()),
        ))
        .with(tracing_subscriber::fmt::layer())
        .init();
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Set up panic hook to capture crash info
    std::panic::set_hook(Box::new(|panic_info| {
        let backtrace = std::backtrace::Backtrace::force_capture();
        eprintln!("=== PANIC OCCURRED ===");
        eprintln!("{}", panic_info);
        eprintln!("Backtrace:\n{}", backtrace);
    }));

    init_logging();

    tracing::info!("Starting TeleDrive...");

    // Create shared application state
    let app_state = Arc::new(AppState::new());

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_shell::init())
        .manage(app_state)
        .invoke_handler(tauri::generate_handler![
            // Initialization
            init_tdlib,
            is_ready,
            get_streaming_port,
            
            // Authentication
            get_auth_state,
            submit_phone_number,
            submit_auth_code,
            submit_password,
            logout,
            
            // Media
            get_media_files,
            search_files,
            
            // Playback
            get_stream_url,
            open_in_vlc,
            open_in_mpv,
        ])
        .run(tauri::generate_context!())
        .expect("error while running TeleDrive");
}
