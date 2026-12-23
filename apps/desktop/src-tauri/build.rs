// build.rs — tauri-build's Windows resource (icon, version info, app manifest) reaches bin targets
// only: tauri-winres -> embed-resource emits a bin-only rustc link-arg directive, and Cargo's
// `LinkArgTarget::Bin` applies to `target.is_bin()`, never to the lib's unit-test harness
// (`desktop_lib-*.exe`). Without the manifest the loader binds comctl32 v5 and the harness dies at
// load with STATUS_ENTRYPOINT_NOT_FOUND (rfd's and muda's `TaskDialogIndirect` are comctl32 v6
// imports; 2.verify.g1h a1, run 36300536766). On windows/msvc the manifest therefore comes from
// the linker for every linked target instead (`/MANIFEST:EMBED` + `/MANIFESTINPUT`, the route
// tauri-apps discussion #11179 gives), and tauri-build is told not to put it in the `.rc` as well,
// which would be a duplicate RT_MANIFEST resource. Other targets are unchanged: `try_build(
// Attributes::new())` is what `tauri_build::build()` calls.
//
// On Linux the installers take pandoc and typst from `bundle.linux.*.files` (tauri.linux.conf.json),
// which tauri-build does not read, so `copy_linux_tools` puts them beside the built program itself
// (task 6.25), where `tools::folder` looks in a `cargo run`, a `cargo test` and the e2e build.
use std::path::Path;

/// Copies `tools/pandoc` and `tools/typst` into the `tools` folder of the target's profile folder.
/// Cargo runs this script again when either changes.
fn copy_linux_tools() -> Result<(), String> {
    let source = Path::new(&std::env::var("CARGO_MANIFEST_DIR").unwrap()).join("tools");
    // OUT_DIR is <profile folder>/build/<package>-<hash>/out.
    let out_dir = std::env::var("OUT_DIR").unwrap();
    let folder = Path::new(&out_dir).ancestors().nth(3).unwrap().join("tools");
    std::fs::create_dir_all(&folder).map_err(|e| format!("{}: {e}", folder.display()))?;
    for tool in ["pandoc", "typst"] {
        let (from, to) = (source.join(tool), folder.join(tool));
        println!("cargo:rerun-if-changed={}", from.display());
        if !from.is_file() {
            return Err(format!(
                "{} is missing; run `pnpm fetch-sidecars && pnpm assemble-sidecars`",
                from.display()
            ));
        }
        // A copy that is running cannot be written over, but it can be replaced.
        let _ = std::fs::remove_file(&to);
        std::fs::copy(&from, &to).map_err(|e| format!("{}: {e}", to.display()))?;
    }
    Ok(())
}

fn main() {
    let target_os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    let target_env = std::env::var("CARGO_CFG_TARGET_ENV").unwrap_or_default();

    let mut attributes = tauri_build::Attributes::new();
    if target_os == "windows" && target_env == "msvc" {
        let manifest = Path::new(&std::env::var("CARGO_MANIFEST_DIR").unwrap())
            .join("windows-app-manifest.xml");
        println!("cargo:rerun-if-changed={}", manifest.display());
        println!("cargo:rustc-link-arg=/MANIFEST:EMBED");
        println!("cargo:rustc-link-arg=/MANIFESTINPUT:{}", manifest.display());
        attributes = attributes
            .windows_attributes(tauri_build::WindowsAttributes::new_without_app_manifest());
    }

    if target_os == "linux" {
        if let Err(error) = copy_linux_tools() {
            println!("cargo:warning={error}");
            eprintln!("{error}");
            std::process::exit(1);
        }
    }

    if let Err(error) = tauri_build::try_build(attributes) {
        println!("{error:#}");
        std::process::exit(1);
    }
}
