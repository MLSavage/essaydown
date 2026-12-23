//! Where the bundled pandoc and typst are (tasks 6.21 and 6.25). macOS and Windows ship them as Tauri
//! `externalBin`, beside the app's executable. The Linux installers put them in a folder of the app's
//! own, `usr/libexec/essay-down` (`tauri.linux.conf.json`): in `usr/bin` the `.deb` clashes with the
//! system's `pandoc` package (DECISIONS #075), and in `usr/bin` and `usr/lib` the AppImage step
//! rewrites typst into a file that crashes (DECISIONS #076). [`folder`] is the only place that knows;
//! the export, the title probe and pandoc's `PATH` ask it.

use std::path::{Path, PathBuf};

use tauri::{AppHandle, Runtime};
use tauri_plugin_shell::{process::Command, ShellExt};

/// Beside the installed program's `bin` folder on Linux; `tauri.linux.conf.json` names it too.
const LINUX_INSTALLED: &str = "libexec/essay-down";

/// Beside the built program on Linux, where `build.rs` copies the two.
const LINUX_BUILT: &str = "tools";

/// A folder a test puts in the app's state, to stand in for the bundled one.
#[cfg(test)]
pub(crate) struct TestFolder(pub PathBuf);

/// The folder that holds `pandoc` and `typst` (`.exe` on Windows), for the running build. Only a test
/// asks `app`.
#[cfg_attr(not(test), allow(unused_variables))]
pub(crate) fn folder<R: Runtime>(app: &AppHandle<R>) -> Result<PathBuf, String> {
    #[cfg(test)]
    if let Some(folder) = tauri::Manager::try_state::<TestFolder>(app) {
        return Ok(folder.0.clone());
    }
    let exe = tauri::utils::platform::current_exe().map_err(|e| e.to_string())?;
    let exe_dir = exe.parent().ok_or("the running executable has no parent directory")?;
    Ok(folder_from(exe_dir, cfg!(target_os = "linux")))
}

/// A Linux program in a folder named `bin` is an installed one: the `.deb`'s, or the mounted
/// AppImage's. A `cargo test` executable is in `deps`, one level below the files the build copies.
fn folder_from(exe_dir: &Path, linux: bool) -> PathBuf {
    if linux && exe_dir.ends_with("bin") {
        return exe_dir.parent().unwrap_or(exe_dir).join(LINUX_INSTALLED);
    }
    let built = if exe_dir.ends_with("deps") { exe_dir.parent().unwrap_or(exe_dir) } else { exe_dir };
    if linux { built.join(LINUX_BUILT) } else { built.to_path_buf() }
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
    fn beside_the_executable_on_macos_and_windows() {
        for exe_dir in ["/work/target/debug", "/Applications/Essay Down.app/Contents/MacOS", "/x/bin"] {
            assert_eq!(folder_from(Path::new(exe_dir), false), Path::new(exe_dir));
        }
        assert_eq!(folder_from(Path::new("/work/target/debug/deps"), false), Path::new("/work/target/debug"));
    }

    #[test]
    fn in_libexec_beside_bin_when_installed_on_linux() {
        for (exe_dir, folder) in [
            ("/usr/bin", "/usr/libexec/essay-down"),
            ("/tmp/.mount_x/usr/bin", "/tmp/.mount_x/usr/libexec/essay-down"),
        ] {
            assert_eq!(folder_from(Path::new(exe_dir), true), Path::new(folder));
        }
    }

    #[test]
    fn in_tools_beside_the_built_program_on_linux() {
        for (exe_dir, folder) in [
            ("/work/target/debug", "/work/target/debug/tools"),
            ("/work/target/release", "/work/target/release/tools"),
            ("/work/target/debug/deps", "/work/target/debug/tools"),
        ] {
            assert_eq!(folder_from(Path::new(exe_dir), true), Path::new(folder));
        }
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
            #[cfg(target_os = "linux")]
            {
                // `build.rs` copied the present files, not an earlier pair.
                let source = Path::new(env!("CARGO_MANIFEST_DIR")).join("tools").join(tool);
                assert!(std::fs::read(&program).unwrap() == std::fs::read(source).unwrap(), "{program:?}");
            }
        }
    }
}
