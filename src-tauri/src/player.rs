//! External player launching and playback-position monitoring.
//!
//! Launches mpv with `--input-ipc-server` (named pipe on Windows, Unix socket
//! elsewhere) or VLC with its localhost HTTP interface on an ephemeral port and
//! random password, then polls every ~5s and records exact playback time into
//! [`ResumeStore`].

use crate::progress::ResumeStore;
use base64::Engine;
use rand::RngCore;
use std::process::{Child, Command, Stdio};
use std::time::Duration;
use tracing::{info, warn};

const POLL_INTERVAL: Duration = Duration::from_secs(5);
const INITIAL_DELAY: Duration = Duration::from_secs(2);

const MPV_TIME_REQ_ID: u64 = 1;
const MPV_DURATION_REQ_ID: u64 = 2;

fn random_hex(num_bytes: usize) -> String {
    let mut bytes = vec![0_u8; num_bytes];
    rand::thread_rng().fill_bytes(&mut bytes);
    bytes.iter().map(|b| format!("{:02x}", b)).collect()
}

pub fn launch_and_track(
    player: &str,
    url: &str,
    start_seconds: Option<i64>,
    source_id: String,
    message_id: i32,
    resume: ResumeStore,
) -> Result<(), String> {
    match player {
        "vlc" => launch_vlc(url, start_seconds, source_id, message_id, resume),
        "mpv" => launch_mpv(url, start_seconds, source_id, message_id, resume),
        _ => Err("Unknown player".to_string()),
    }
}

fn vlc_candidates() -> &'static [&'static str] {
    &[
        #[cfg(target_os = "macos")]
        "open",
        #[cfg(target_os = "windows")]
        "vlc",
        #[cfg(target_os = "windows")]
        r"C:\Program Files\VideoLAN\VLC\vlc.exe",
        #[cfg(target_os = "windows")]
        r"C:\Program Files (x86)\VideoLAN\VLC\vlc.exe",
        #[cfg(target_os = "linux")]
        "vlc",
    ]
}

fn mpv_candidates() -> &'static [&'static str] {
    &["mpv"]
}

fn pick_ephemeral_port() -> std::io::Result<u16> {
    let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
    Ok(listener.local_addr()?.port())
}

fn spawn_first_candidate(candidates: &[&str], args: &[String]) -> std::io::Result<(Child, bool)> {
    let mut last_error = None;
    for candidate in candidates {
        let mut command = Command::new(candidate);
        #[cfg(target_os = "macos")]
        let is_open = *candidate == "open";
        #[cfg(not(target_os = "macos"))]
        let is_open = false;

        if is_open {
            if let Some(url) = args.last() {
                command.args(["-a", "VLC", url]);
            }
        } else {
            command.args(args);
        }

        // Players write decoder diagnostics to their parent's console. They
        // make `tauri dev` look frozen and can block on a full inherited pipe.
        command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());

        match command.spawn() {
            Ok(child) => return Ok((child, is_open)),
            Err(e) => last_error = Some(e),
        }
    }

    Err(last_error.unwrap_or_else(|| {
        std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "No player candidates configured",
        )
    }))
}

fn launch_vlc(
    url: &str,
    start_seconds: Option<i64>,
    source_id: String,
    message_id: i32,
    resume: ResumeStore,
) -> Result<(), String> {
    let port = pick_ephemeral_port().map_err(|e| format!("Failed to pick VLC control port: {e}"))?;
    let password = random_hex(16);

    let mut args = vec![
        "--network-caching=5000".to_string(),
        "--http-reconnect".to_string(),
        "--no-video-title-show".to_string(),
        "--extraintf=http".to_string(),
        "--http-host=127.0.0.1".to_string(),
        format!("--http-port={port}"),
        format!("--http-password={password}"),
    ];
    if let Some(secs) = start_seconds.filter(|&s| s > 0) {
        args.push(format!("--start-time={secs}"));
    }
    args.push(url.to_string());

    let (child, used_open) = spawn_first_candidate(vlc_candidates(), &args)
        .map_err(|e| format!("Failed to open player: {e}"))?;

    if !used_open {
        tokio::spawn(track_vlc(child, port, password, source_id, message_id, resume));
    }

    Ok(())
}

fn launch_mpv(
    url: &str,
    start_seconds: Option<i64>,
    source_id: String,
    message_id: i32,
    resume: ResumeStore,
) -> Result<(), String> {
    let ipc_path = mpv_ipc_path();
    let mut args = vec![format!("--input-ipc-server={ipc_path}")];
    if let Some(secs) = start_seconds.filter(|&s| s > 0) {
        args.push(format!("--start={secs}"));
    }
    args.push(url.to_string());

    let (child, _) = spawn_first_candidate(mpv_candidates(), &args)
        .map_err(|e| format!("Failed to open player: {e}"))?;

    tokio::spawn(track_mpv(child, ipc_path, source_id, message_id, resume));
    Ok(())
}

#[cfg(windows)]
fn mpv_ipc_path() -> String {
    format!(r"\\.\pipe\mirai-mpv-{}", random_hex(16))
}

#[cfg(not(windows))]
fn mpv_ipc_path() -> String {
    std::env::temp_dir()
        .join(format!("mirai-mpv-{}.sock", random_hex(16)))
        .to_string_lossy()
        .into_owned()
}

fn child_exited(child: &mut Child) -> bool {
    matches!(child.try_wait(), Ok(Some(_)) | Err(_))
}

/// Parse VLC `/requests/status.json` into `(position_secs, duration_secs)`.
/// Returns `None` while stopped with no progress so startup/idle states do not
/// clobber an existing resume entry.
fn parse_vlc_status(status: &serde_json::Value) -> Option<(i64, Option<i32>)> {
    let state = status.get("state").and_then(|v| v.as_str()).unwrap_or("");
    let time = status.get("time").and_then(|v| v.as_f64())?;
    if !time.is_finite() || time < 0.0 {
        return None;
    }

    let length = status
        .get("length")
        .and_then(|v| v.as_f64())
        .filter(|&len| len.is_finite() && len > 0.0)
        .map(|len| len.round() as i32);

    let pos = time.floor() as i64;
    if state == "stopped" && pos == 0 {
        return None;
    }
    if state != "playing" && state != "paused" && pos == 0 {
        return None;
    }

    Some((pos, length))
}

/// Parse one JSON response line from mpv IPC into `(request_id, value)`.
fn parse_mpv_response(line: &str) -> Option<(u64, f64)> {
    let value: serde_json::Value = serde_json::from_str(line).ok()?;
    let request_id = value.get("request_id")?.as_u64()?;
    let error = value.get("error").and_then(|v| v.as_str());
    if error != Some("success") {
        return None;
    }
    let data = value.get("data")?.as_f64()?;
    if !data.is_finite() || data < 0.0 {
        return None;
    }
    Some((request_id, data))
}

async fn track_vlc(
    mut child: Child,
    port: u16,
    password: String,
    source_id: String,
    message_id: i32,
    resume: ResumeStore,
) {
    let Ok(client) = reqwest::Client::builder()
        .timeout(Duration::from_secs(3))
        .build()
    else {
        warn!("Failed to build HTTP client for VLC position tracking");
        return;
    };

    let auth = format!(
        "Basic {}",
        base64::engine::general_purpose::STANDARD.encode(format!(":{password}"))
    );
    let url = format!("http://127.0.0.1:{port}/requests/status.json");

    info!(
        "Tracking VLC playback for {}:{} via 127.0.0.1:{}",
        source_id, message_id, port
    );

    tokio::time::sleep(INITIAL_DELAY).await;
    let mut ticker = tokio::time::interval(POLL_INTERVAL);

    loop {
        ticker.tick().await;
        if child_exited(&mut child) {
            break;
        }

        let response = client.get(&url).header("Authorization", &auth).send().await;
        let Ok(resp) = response else {
            continue;
        };
        if !resp.status().is_success() {
            continue;
        }
        let Ok(status) = resp.json::<serde_json::Value>().await else {
            continue;
        };

        if let Some((pos, len)) = parse_vlc_status(&status) {
            resume.record_seconds(&source_id, message_id, pos, len).await;
        }
    }

    resume.flush().await;
    info!("Stopped tracking VLC playback for {}:{}", source_id, message_id);
}

#[cfg(windows)]
async fn connect_mpv_ipc(
    ipc_path: &str,
    child: &mut Child,
) -> Option<tokio::net::windows::named_pipe::NamedPipeClient> {
    use tokio::net::windows::named_pipe::ClientOptions;

    const ERROR_PIPE_BUSY: i32 = 231;

    for _ in 0..20 {
        if child_exited(child) {
            return None;
        }
        match ClientOptions::new().open(ipc_path) {
            Ok(client) => return Some(client),
            Err(e) if e.raw_os_error() == Some(ERROR_PIPE_BUSY) => {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            Err(_) => {
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
        }
    }
    None
}

#[cfg(unix)]
async fn connect_mpv_ipc(
    ipc_path: &str,
    child: &mut Child,
) -> Option<tokio::net::UnixStream> {
    for _ in 0..20 {
        if child_exited(child) {
            return None;
        }
        match tokio::net::UnixStream::connect(ipc_path).await {
            Ok(stream) => return Some(stream),
            Err(_) => {
                tokio::time::sleep(Duration::from_millis(500)).await;
            }
        }
    }
    None
}

async fn track_mpv(
    mut child: Child,
    ipc_path: String,
    source_id: String,
    message_id: i32,
    resume: ResumeStore,
) {
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

    info!("Tracking mpv playback for {}:{} via {}", source_id, message_id, ipc_path);

    let Some(stream) = connect_mpv_ipc(&ipc_path, &mut child).await else {
        warn!("Could not connect to mpv IPC for {}:{}", source_id, message_id);
        #[cfg(unix)]
        let _ = std::fs::remove_file(&ipc_path);
        return;
    };

    let (read_half, mut write_half) = tokio::io::split(stream);
    let mut reader = BufReader::new(read_half);
    let mut line = String::new();
    let mut ticker = tokio::time::interval(POLL_INTERVAL);

    tokio::time::sleep(INITIAL_DELAY).await;

    loop {
        ticker.tick().await;
        if child_exited(&mut child) {
            break;
        }

        let cmd = format!(
            "{{\"command\":[\"get_property\",\"time-pos\"],\"request_id\":{MPV_TIME_REQ_ID}}}\n\
             {{\"command\":[\"get_property\",\"duration\"],\"request_id\":{MPV_DURATION_REQ_ID}}}\n"
        );
        if write_half.write_all(cmd.as_bytes()).await.is_err() {
            break;
        }
        if write_half.flush().await.is_err() {
            break;
        }

        let mut time_pos: Option<f64> = None;
        let mut duration: Option<f64> = None;
        let mut got_time = false;
        let mut got_duration = false;

        let read_res = tokio::time::timeout(Duration::from_secs(3), async {
            while !(got_time && got_duration) {
                line.clear();
                let n = reader.read_line(&mut line).await?;
                if n == 0 {
                    return Ok::<bool, std::io::Error>(false);
                }
                if let Ok(val) = serde_json::from_str::<serde_json::Value>(&line) {
                    if let Some(req_id) = val.get("request_id").and_then(|v| v.as_u64()) {
                        if req_id == MPV_TIME_REQ_ID {
                            got_time = true;
                            time_pos = parse_mpv_response(&line).map(|(_, d)| d);
                        } else if req_id == MPV_DURATION_REQ_ID {
                            got_duration = true;
                            duration = parse_mpv_response(&line).map(|(_, d)| d);
                        }
                    }
                }
            }
            Ok(true)
        })
        .await;

        match read_res {
            Ok(Ok(true)) => {}
            Ok(Ok(false)) => break,
            Ok(Err(_)) => break,
            Err(_) => continue,
        }

        if let Some(pos) = time_pos {
            let dur = duration.filter(|&d| d > 0.0).map(|d| d.round() as i32);
            resume
                .record_seconds(&source_id, message_id, pos.floor() as i64, dur)
                .await;
        }
    }

    resume.flush().await;
    #[cfg(unix)]
    let _ = std::fs::remove_file(&ipc_path);
    info!("Stopped tracking mpv playback for {}:{}", source_id, message_id);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_vlc_status_extracts_time_and_length() {
        let playing = serde_json::json!({
            "state": "playing",
            "time": 125.7,
            "length": 3600
        });
        assert_eq!(parse_vlc_status(&playing), Some((125, Some(3600))));

        let paused = serde_json::json!({
            "state": "paused",
            "time": 42,
            "length": 0
        });
        assert_eq!(parse_vlc_status(&paused), Some((42, None)));
    }

    #[test]
    fn parse_vlc_status_ignores_stopped_zero() {
        let stopped = serde_json::json!({
            "state": "stopped",
            "time": 0,
            "length": 3600
        });
        assert_eq!(parse_vlc_status(&stopped), None);
    }

    #[test]
    fn parse_mpv_response_handles_success_and_errors() {
        let ok = r#"{"data":312.45,"request_id":1,"error":"success"}"#;
        assert_eq!(parse_mpv_response(ok), Some((1, 312.45)));

        let err = r#"{"request_id":1,"error":"property unavailable"}"#;
        assert_eq!(parse_mpv_response(err), None);

        let event = r#"{"event":"seek"}"#;
        assert_eq!(parse_mpv_response(event), None);
    }
}
