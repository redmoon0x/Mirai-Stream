//! TeleDrive - Tauri Desktop App
//! 
//! Minimal Tauri wrapper that:
//! 1. Spawns Python backend on startup
//! 2. Opens WebView
//! 3. Shuts down Python on exit

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::path::PathBuf;
use tauri::{AppHandle, Manager};

/// Global handle to Python process
static PYTHON_PROCESS: Mutex<Option<Child>> = Mutex::new(None);

/// Get the backend directory path
fn get_backend_dir() -> PathBuf {
    // In development, backend is relative to the project root
    // Try to find it by checking various locations
    
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    
    let locations = [
        cwd.join("backend"),
        cwd.join("..").join("backend"),
        PathBuf::from("D:\\teledrive\\backend"),  // Hardcoded fallback for dev
    ];
    
    for loc in &locations {
        let main_py = loc.join("main.py");
        if main_py.exists() {
            println!("Found backend at: {:?}", loc);
            return loc.canonicalize().unwrap_or_else(|_| loc.clone());
        }
    }
    
    // Default fallback
    println!("Backend not found in any location, using default");
    cwd.join("backend")
}

/// Start the Python backend server
fn start_python_backend() -> Result<Child, String> {
    let backend_dir = get_backend_dir();
    let main_py = backend_dir.join("main.py");
    
    println!("Starting Python backend from: {:?}", main_py);
    
    if !main_py.exists() {
        return Err(format!("Backend not found at {:?}", main_py));
    }
    
    // Try different Python commands
    let python_commands = ["python", "python3", "py", "python.exe"];
    
    #[cfg(target_os = "windows")]
    use std::os::windows::process::CommandExt;

    for py_cmd in &python_commands {
        println!("Trying Python command: {}", py_cmd);
        let mut command = Command::new(py_cmd);
        
        command.arg(&main_py)
            .current_dir(&backend_dir)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());

        #[cfg(target_os = "windows")]
        command.creation_flags(0x08000000); // CREATE_NO_WINDOW

        let result = command.spawn();
        
        if let Ok(child) = result {
            println!("Python backend started with PID: {} using {}", child.id(), py_cmd);
            return Ok(child);
        }
    }
    
    Err("Failed to start Python backend. Make sure Python is installed and in PATH.".to_string())
}

/// Stop the Python backend
fn stop_python_backend() {
    let mut process = PYTHON_PROCESS.lock().unwrap();
    if let Some(ref mut child) = *process {
        println!("Stopping Python backend (PID: {})", child.id());
        let _ = child.kill();
        let _ = child.wait();
    }
    *process = None;
}

/// Check if backend is healthy
#[tauri::command]
async fn check_backend_health() -> Result<bool, String> {
    let client = reqwest::Client::new();
    match client.get("http://127.0.0.1:8765/health")
        .timeout(std::time::Duration::from_secs(5))
        .send()
        .await 
    {
        Ok(resp) => Ok(resp.status().is_success()),
        Err(_) => Ok(false),
    }
}

/// Open URL in external player
#[tauri::command]
async fn open_in_player(player: String, url: String) -> Result<(), String> {
    let result = match player.as_str() {
        "vlc" => {
            #[cfg(target_os = "windows")]
            { Command::new("cmd").args(["/C", "start", "vlc", &url]).spawn() }
            #[cfg(target_os = "macos")]
            { Command::new("open").args(["-a", "VLC", &url]).spawn() }
            #[cfg(target_os = "linux")]
            { Command::new("vlc").arg(&url).spawn() }
        }
        "mpv" => {
            Command::new("mpv").arg(&url).spawn()
        }
        _ => return Err("Unknown player".to_string()),
    };
    
    match result {
        Ok(_) => Ok(()),
        Err(e) => Err(format!("Failed to open player: {}", e)),
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Set up panic hook
    std::panic::set_hook(Box::new(|panic_info| {
        eprintln!("=== PANIC ===\n{}", panic_info);
    }));

    println!("Starting Mirai Stream...");

    // Start Python backend
    match start_python_backend() {
        Ok(child) => {
            *PYTHON_PROCESS.lock().unwrap() = Some(child);
            // Give backend time to start
            std::thread::sleep(std::time::Duration::from_millis(1500));
        }
        Err(e) => {
            eprintln!("Warning: {}", e);
            // Continue anyway - user might start backend manually
        }
    }

    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_shell::init())
        .invoke_handler(tauri::generate_handler![
            check_backend_health,
            open_in_player,
        ])
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { .. } = event {
                println!("Window closing, stopping backend...");
                stop_python_backend();
            }
        })
        .run(tauri::generate_context!())
        .expect("error while running Mirai Stream");
}
