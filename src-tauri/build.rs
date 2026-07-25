fn main() {
    // Bake API_ID/API_HASH from the repo-root .env into the binary at compile
    // time (as RELEASE_API_ID/RELEASE_API_HASH, read via option_env! in
    // telegram.rs). Without this, built .exe files shared with other people
    // have no credentials at all and every login fails silently, since
    // nothing loads .env at runtime and the OS env vars only happen to be
    // set on the machine that ran `cargo build`.
    let env_path = "../.env";
    println!("cargo:rerun-if-changed={}", env_path);

    if let Ok(contents) = std::fs::read_to_string(env_path) {
        for line in contents.lines() {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') {
                continue;
            }
            if let Some((key, value)) = line.split_once('=') {
                match key.trim() {
                    "API_ID" => println!("cargo:rustc-env=RELEASE_API_ID={}", value.trim()),
                    "API_HASH" => println!("cargo:rustc-env=RELEASE_API_HASH={}", value.trim()),
                    _ => {}
                }
            }
        }
    }

    tauri_build::build()
}
