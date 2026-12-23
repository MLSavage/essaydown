//! The export check (task 6.21): `release-candidate.yml` starts each installed build with
//! `--export-check <folder>`, and the app exports `<folder>/essay.md` to `<folder>/essay.pdf` with
//! the command the export dialog calls. `<folder>/export-check.txt` then holds `ok` or the error's
//! text. Without the option nothing is done, and no file already there is written over.

use std::ffi::OsString;
use std::io;
use std::path::{Path, PathBuf};

use tauri::{AppHandle, Manager, Runtime};

use crate::commands::{self, WorkspaceState};
use crate::launch_marker;
use crate::workspace::read_doc_at;

const FLAG: &str = "--export-check";
const ESSAY: &str = "essay.md";
const OUTPUT: &str = "essay.pdf";
const REPORT: &str = "export-check.txt";

/// Starts the check when `args` ask for one. `None` means they do not, and nothing was started.
pub(crate) fn start<R: Runtime>(
    app: &AppHandle<R>,
    args: impl IntoIterator<Item = OsString>,
) -> Option<tauri::async_runtime::JoinHandle<()>> {
    let folder: PathBuf = launch_marker::path_after(FLAG, args)?;
    let app = app.clone();
    Some(tauri::async_runtime::spawn(async move {
        if let Err(error) = run(&app, &folder).await {
            eprintln!("essaydown: export check not reported: {error}");
        }
    }))
}

async fn run<R: Runtime>(app: &AppHandle<R>, folder: &Path) -> io::Result<()> {
    let report = folder.join(REPORT);
    if is_taken(&report) {
        return Err(io::Error::new(io::ErrorKind::AlreadyExists, format!("{REPORT} already exists")));
    }
    let text = if is_taken(&folder.join(OUTPUT)) {
        format!("refused: {OUTPUT} already exists")
    } else {
        export(app, folder).await.err().unwrap_or_else(|| "ok".to_string())
    };
    launch_marker::write(&report, &text)
}

/// Anything at `path`, a link to nowhere included.
fn is_taken(path: &Path) -> bool {
    path.symlink_metadata().is_ok()
}

/// Makes `folder` the open workspace, then calls the export command itself.
async fn export<R: Runtime>(app: &AppHandle<R>, folder: &Path) -> Result<(), String> {
    let root = folder.canonicalize().map_err(|e| e.to_string())?;
    let contents = read_doc_at(&root, ESSAY).map_err(|e| format!("{ESSAY}: {e:?}"))?;
    let state = app.state::<WorkspaceState>();
    *state.0.lock().unwrap() = Some(root);
    let (path, out_path, format) = (ESSAY.to_string(), OUTPUT.to_string(), "pdf".to_string());
    match commands::export(app.clone(), state, path, out_path, format, contents, None).await {
        Ok(outcome) => {
            // The app shows this beside a finished export; the PDF's reader decides what it means.
            if let Some(warning) = outcome.warning {
                eprintln!("essaydown: export check warning: {warning}");
            }
            Ok(())
        }
        Err(error) => Err(serde_json::to_value(&error)
            .ok()
            .and_then(|value| value.as_str().map(str::to_string))
            .unwrap_or_else(|| format!("{error:?}"))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tools::TestFolder;

    struct Case {
        app: tauri::App<tauri::test::MockRuntime>,
        folder: PathBuf,
    }

    impl Case {
        fn new(name: &str) -> Case {
            let folder = std::env::temp_dir().join(format!("essaydown-export-check-{}-{name}", std::process::id()));
            std::fs::create_dir_all(&folder).unwrap();
            std::fs::write(folder.join(ESSAY), "---\ntitle: \u{c9}t\u{e9}\n---\n\nBody.\n").unwrap();
            let app = crate::configure(tauri::test::mock_builder()).build(crate::context()).unwrap();
            Case { app, folder }
        }

        /// Runs the check to its end; `false` when it was not started.
        fn start(&self, args: &[&str]) -> bool {
            let args = args.iter().map(OsString::from).chain([self.folder.clone().into_os_string()]);
            match start(self.app.handle(), args.collect::<Vec<_>>()) {
                Some(check) => {
                    tauri::async_runtime::block_on(check).unwrap();
                    true
                }
                None => false,
            }
        }

        fn files(&self) -> Vec<String> {
            let entries = std::fs::read_dir(&self.folder).unwrap();
            let mut names: Vec<_> = entries.map(|e| e.unwrap().file_name().into_string().unwrap()).collect();
            names.sort();
            names
        }

        fn read(&self, name: &str) -> String {
            std::fs::read_to_string(self.folder.join(name)).unwrap()
        }
    }

    impl Drop for Case {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.folder);
        }
    }

    #[test]
    fn without_the_option_nothing_is_started_or_written() {
        let case = Case::new("without");
        for args in [&["desktop"][..], &["desktop", "--launch-marker"], &["desktop", "--export-checks"]] {
            assert!(!case.start(args));
        }
        assert_eq!(case.files(), [ESSAY]);
        assert_eq!(*case.app.state::<WorkspaceState>().0.lock().unwrap(), None);
    }

    #[test]
    fn the_essay_becomes_a_pdf_and_the_report_says_ok() {
        let case = Case::new("ok");
        assert!(case.start(&["desktop", FLAG]));
        assert_eq!(case.read(REPORT), "ok");
        assert_eq!(case.files(), [ESSAY, OUTPUT, REPORT]);
        assert!(std::fs::read(case.folder.join(OUTPUT)).unwrap().starts_with(b"%PDF-"));
    }

    #[test]
    fn an_empty_tools_folder_fails_the_check() {
        let case = Case::new("empty");
        let tools = case.folder.join("tools");
        std::fs::create_dir(&tools).unwrap();
        case.app.manage(TestFolder(tools));
        assert!(case.start(&["desktop", FLAG]));
        assert!(case.read(REPORT).starts_with("Spawn:"), "{}", case.read(REPORT));
        assert_eq!(case.files(), [ESSAY, REPORT, "tools"]);
    }

    #[test]
    fn a_pdf_already_there_is_kept_and_the_report_says_so() {
        let case = Case::new("pdf");
        std::fs::write(case.folder.join(OUTPUT), "mine").unwrap();
        assert!(case.start(&["desktop", FLAG]));
        assert_eq!(case.read(OUTPUT), "mine");
        assert_eq!(case.read(REPORT), "refused: essay.pdf already exists");
    }

    #[test]
    fn a_report_already_there_is_kept_and_nothing_is_exported() {
        let case = Case::new("report");
        std::fs::write(case.folder.join(REPORT), "mine").unwrap();
        assert!(case.start(&["desktop", FLAG]));
        assert_eq!(case.read(REPORT), "mine");
        assert_eq!(case.files(), [ESSAY, REPORT]);
    }
}
