//! Logging setup using `tracing-subscriber`.
//!
//! Writes `info` and above for this crate (and `warn` for dependencies) to a
//! size-rotated log file in the app log directory. Debug builds also echo to
//! stdout; release builds omit stdout because `windows_subsystem = "windows"`
//! has no attached console.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use tracing_subscriber::filter::{LevelFilter, Targets};
use tracing_subscriber::fmt::MakeWriter;
use tracing_subscriber::layer::SubscriberExt;
use tracing_subscriber::util::SubscriberInitExt;

const LOG_FILE_NAME: &str = "mirai-stream.log";
const MAX_LOG_BYTES: u64 = 2 * 1024 * 1024;
const MAX_ROTATED_FILES: usize = 4;

struct RotatingFile {
    path: PathBuf,
    file: File,
    len: u64,
}

impl RotatingFile {
    fn open(log_dir: &Path) -> io::Result<Self> {
        fs::create_dir_all(log_dir)?;
        let path = log_dir.join(LOG_FILE_NAME);
        let file = OpenOptions::new().create(true).append(true).open(&path)?;
        let len = file.metadata().map(|m| m.len()).unwrap_or(0);
        Ok(Self { path, file, len })
    }

    fn rotated_path(base: &Path, index: usize) -> PathBuf {
        let stem = base
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("mirai-stream");
        let ext = base.extension().and_then(|s| s.to_str()).unwrap_or("log");
        base.with_file_name(format!("{stem}.{index}.{ext}"))
    }

    fn rotate(&mut self) -> io::Result<()> {
        let _ = self.file.flush();
        for idx in (1..MAX_ROTATED_FILES).rev() {
            let src = Self::rotated_path(&self.path, idx);
            let dst = Self::rotated_path(&self.path, idx + 1);
            if src.exists() {
                let _ = fs::rename(&src, &dst);
            }
        }
        let first = Self::rotated_path(&self.path, 1);
        if self.path.exists() {
            fs::rename(&self.path, &first)?;
        }
        self.file = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(true)
            .open(&self.path)?;
        self.len = 0;
        Ok(())
    }
}

impl Write for RotatingFile {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if self.len > 0 && self.len.saturating_add(buf.len() as u64) > MAX_LOG_BYTES {
            let _ = self.rotate();
        }
        let written = self.file.write(buf)?;
        self.len = self.len.saturating_add(written as u64);
        Ok(written)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.file.flush()
    }
}

#[derive(Clone)]
struct RotatingFileMakeWriter {
    inner: Arc<Mutex<RotatingFile>>,
}

struct LockedWriter<'a> {
    guard: std::sync::MutexGuard<'a, RotatingFile>,
}

impl Write for LockedWriter<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.guard.write(buf)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.guard.flush()
    }
}

impl<'a> MakeWriter<'a> for RotatingFileMakeWriter {
    type Writer = LockedWriter<'a>;

    fn make_writer(&'a self) -> Self::Writer {
        LockedWriter {
            guard: self.inner.lock().unwrap_or_else(|e| e.into_inner()),
        }
    }
}

/// Initialize the global tracing subscriber with rotating file output (and
/// stdout in debug builds). Safe to call only once; ignores repeated calls.
pub fn init(log_dir: &Path) {
    let filter = Targets::new()
        .with_default(LevelFilter::WARN)
        .with_target("teledrive_lib", LevelFilter::INFO)
        .with_target("mirai_stream", LevelFilter::INFO);

    let file_layer = RotatingFile::open(log_dir).ok().map(|writer| {
        let make_writer = RotatingFileMakeWriter {
            inner: Arc::new(Mutex::new(writer)),
        };
        tracing_subscriber::fmt::layer()
            .with_ansi(false)
            .with_target(true)
            .with_writer(make_writer)
    });

    let registry = tracing_subscriber::registry()
        .with(filter)
        .with(file_layer);

    #[cfg(debug_assertions)]
    let _ = registry
        .with(tracing_subscriber::fmt::layer().with_target(true))
        .try_init();
    #[cfg(not(debug_assertions))]
    let _ = registry.try_init();
}
