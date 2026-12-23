//! Where the bundled pandoc and typst are (task 6.21). macOS and Windows ship them as Tauri
//! `externalBin`, beside the app's executable. Linux ships them as resources in a folder of the
//! app's own (`tauri.linux.conf.json`): in `usr/bin`, the AppImage step rewrites typst into a file
//! that crashes, and the `.deb` clashes with the system's `pandoc` package (DECISIONS #075).
//! [`folder`] is the only place that knows; the export, the title probe and pandoc's `PATH` ask it.

use std::path::{Path, PathBuf};

use tauri::{AppHandle, Runtime};
use tauri_plugin_shell::{process::Command, ShellExt};

/// The resource folder's subfolder on Linux; `tauri.linux.conf.json` names it too.
const LINUX_FOLDER: &str = "tools";

/// A folder a test puts in the app's state, to stand in for the bundled one.
#[cfg(test)]
pub(crate) struct TestFolder(pub PathBuf);

/// The folder that holds `pandoc` and `typst` (`.exe` on Windows), for the running build.
pub(crate) fn folder<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    #[cfg(test)]
    if let Some(folder) = tauri::Manager::try_state::<TestFolder>(app) {
        return Ok(folder.0.clone());
    }
    let exe = tauri::utils::platform::current_exe().map_err(|e| e.to_string())?;
    let exe_dir = exe.parent().ok_or("the running executable has no parent directory")?;
    #[cfg(target_os = "linux")]
    let resources = Some(tauri::Manager::path(app).resource_dir().map_err(|e| e.to_string())?);
    #[cfg(not(target_os = "linux"))]
    let resources: Option<PathBuf> = None;
    Ok(folder_from(exe_dir, resources.as_deref()))
}

/// `resources` is Tauri's resource folder on Linux and `None` elsewhere. A `cargo test` executable is
/// in `deps`, one level below the files `tauri_build` copies; Tauri's `resource_dir` does not know
/// that layout, so it is not asked there.
fn folder_from(exe_dir: &Path, resources: Option<&Path>) -> PathBuf {
    let test_base = if exe_dir.ends_with("deps") { exe_dir.parent() } else { None };
    match resources {
        Some(resources) => test_base.unwrap_or(resources).join(LINUX_FOLDER),
        None => test_base.unwrap_or(exe_dir).to_path_buf(),
    }
}

/// The file of one tool in `folder`. typst's must have exactly this name: pandoc looks for the bare
/// `typst` on its `PATH` (`export::pandoc_args`).
pub(crate) fn program(folder: &Path, tool: &str) -> PathBuf {
    folder.join(format!("{tool}{}", std::env::consts::EXE_SUFFIX))
}

/// The bundled pandoc, by its absolute path.
pub(crate) fn pandoc<R: Runtime>(app: &AppHandle<R>) -> Result<Command, String> {
    Ok(app.shell().command(program(&folder(app)?, "pandoc")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn beside_the_executable_without_a_resource_folder() {
        for exe_dir in ["/work/target/debug", "/Applications/Essay Down.app/Contents/MacOS"] {
            assert_eq!(folder_from(Path::new(exe_dir), None), Path::new(exe_dir));
        }
        assert_eq!(folder_from(Path::new("/work/target/debug/deps"), None), Path::new("/work/target/debug"));
    }

    #[test]
    fn in_the_resource_folder_on_linux() {
        for (exe_dir, resources) in [
            ("/usr/bin", "/usr/lib/Essay Down"),
            ("/tmp/.mount_x/usr/bin", "/tmp/.mount_x/usr/lib/Essay Down"),
            ("/work/target/debug", "/work/target/debug"),
        ] {
            let found = folder_from(Path::new(exe_dir), Some(Path::new(resources)));
            assert_eq!(found, Path::new(resources).join("tools"));
        }
    }

    #[test]
    fn beside_the_deps_folder_in_a_cargo_test_on_linux() {
        // What `resource_dir` answers there is a folder no test run installs.
        let found = folder_from(Path::new("/work/target/debug/deps"), Some(Path::new("/usr/lib/Essay Down")));
        assert_eq!(found, Path::new("/work/target/debug/tools"));
    }

    #[test]
    fn the_running_build_has_both_tools_there() {
        let app = crate::configure(tauri::test::mock_builder()).build(crate::context()).unwrap();
        let folder = folder(app.handle()).unwrap();
        assert_eq!(folder.ends_with("tools"), cfg!(target_os = "linux"));
        for tool in ["pandoc", "typst"] {
            let program = program(&folder, tool);
            assert_eq!(program.file_stem().unwrap(), tool);
            assert!(program.is_file(), "{program:?}");
        }
    }
}
