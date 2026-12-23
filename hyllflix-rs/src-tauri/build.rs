fn main() {
    // dev/release.ps1 builds the release notes in (the "What's new" card)
    println!("cargo:rerun-if-env-changed=HYLLFLIX_RELEASE_NOTES");
    tauri_build::build()
}
