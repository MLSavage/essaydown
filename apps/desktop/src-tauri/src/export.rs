//! `export` (PRD §6.4, task 4.3): spawns the bundled `pandoc` (`tools.rs`), feeding the document over stdin
//! (never a positional file argument — the frontend may hold edits the saved file does not), and
//! streams stderr to the frontend as it arrives (`export_process.rs` owns the process). `packages/export/src/index.ts` is the argument
//! builders' own home (PRD §4's package comment: "spawning is in src-tauri"); this module mirrors
//! that package's `buildPandocArgs` shape in Rust, since the two cannot share code across the
//! language boundary — fixtures/export/pandoc-argv.json holds the argv the tests of both assert.

use std::ffi::{OsStr, OsString};
use std::io::{BufReader, Write};
use std::path::Path;
use std::process::Command;
use std::time::Duration;

use tauri::{AppHandle, Emitter, Manager, Runtime};

use crate::export_process::{folder_is_writable, plain_path, remove_stale, search_path, Exports};
use crate::title_probe::{read_title, TitleRead};
use crate::tools;
use crate::workspace::WorkspaceError;

/// `fs:changed`'s sibling for export: one event per stderr line pandoc writes, in order.
pub(crate) const EXPORT_PROGRESS: &str = "export:progress";

#[derive(Clone, serde::Serialize)]
pub(crate) struct ExportProgress {
    pub chunk: String,
}

/// The command's success payload: `warning` is set exactly when pandoc exited 0 but could not
/// resolve every image (lesson [4.0]) — a warning the frontend shows beside the export, never a
/// thrown error.
#[derive(Clone, serde::Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ExportOutcome {
    pub out_path: String,
    pub warning: Option<String>,
}

/// `export`'s failure modes beyond the `WorkspaceRoot` contract: an unresolvable `format`, an
/// explicitly empty `title`, an `out_path` that would overwrite the source, pandoc could not even
/// be started, or it exited non-zero. `FrontMatter` is pandoc refusing the essay's front matter
/// (its own words inside), found before the export starts, so nothing was written (task 6.13).
/// `OutputFolder` is a folder the output cannot be saved in, workspace-relative (task 6.14).
#[derive(Debug)]
pub(crate) enum ExportError {
    Workspace(WorkspaceError),
    InvalidFormat(String),
    EmptyTitle,
    OutputOverwritesSource,
    FrontMatter(String),
    OutputFolder(String),
    Spawn(String),
    Pandoc { code: Option<i32>, stderr: String },
}

impl From<WorkspaceError> for ExportError {
    fn from(e: WorkspaceError) -> Self {
        ExportError::Workspace(e)
    }
}

impl serde::Serialize for ExportError {
    /// The IPC-facing shape (a bare string); as with `WorkspaceError`, Rust callers match on the
    /// enum variant directly and this is for the frontend only.
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let s = match self {
            ExportError::Workspace(e) => format!("Workspace:{e:?}"),
            ExportError::InvalidFormat(format) => format!("InvalidFormat:{format}"),
            ExportError::EmptyTitle => "EmptyTitle".to_string(),
            ExportError::OutputOverwritesSource => "OutputOverwritesSource".to_string(),
            ExportError::FrontMatter(detail) => format!("FrontMatter:{detail}"),
            ExportError::OutputFolder(folder) => format!("OutputFolder:{folder}"),
            ExportError::Spawn(message) => format!("Spawn:{message}"),
            ExportError::Pandoc { code, stderr } => format!("Pandoc:{code:?}:{stderr}"),
        };
        serializer.serialize_str(&s)
    }
}

/// Pandoc warns `[WARNING] Could not fetch resource …: replacing image with description` on stderr
/// for each image it cannot resolve, exiting 0 regardless (lesson [4.0]). This is the Rust side of
/// `packages/export/src/index.ts`'s `isMissingResourceWarning` — the same substring check, kept in
/// both languages because neither can call the other's function.
fn is_missing_resource_warning(stderr: &str) -> bool {
    stderr.contains("Could not fetch resource")
}

/// `relative_doc_path`'s own directory, in pandoc's `--resource-path` spelling: `"."` when the
/// document is at the workspace root. `relative_doc_path` has already been resolved through
/// `resolve_workspace_path`, so its parent is always the workspace root or a directory beneath it —
/// this never re-validates containment, it only takes the already-proven-safe string's own parent.
pub(crate) fn resource_dir_of(relative_doc_path: &str) -> String {
    match Path::new(relative_doc_path).parent() {
        Some(parent) if !parent.as_os_str().is_empty() => parent.to_string_lossy().into_owned(),
        _ => ".".to_string(),
    }
}

/// The exact grammar `capabilities/default.json`'s `-t` validator and `packages/export`'s
/// `isValidPandocFormat` both accept: one lowercase ASCII letter, then lowercase ASCII letters,
/// digits or `_` (`^[a-z][a-z0-9_]*$`), checked here in Rust terms because the capability file and
/// the TypeScript package cannot share code across either boundary. Called before any path
/// resolution or spawn (DECISIONS #review-4-r0 S3): the capability scope that used to be this
/// value's only gate never applied to `export`'s own Rust-side `Command::spawn`
/// route (`shell_scope.rs`'s module comment), so a format reaching this function unchecked would
/// reach `pandoc -t <format>` — which, for an extension pandoc reads as a custom-writer suffix
/// (`.lua`), loads and runs arbitrary Lua from the workspace.
pub(crate) fn validate_format(format: &str) -> Result<(), ExportError> {
    let mut chars = format.chars();
    let starts_lowercase_letter = chars.next().is_some_and(|c| c.is_ascii_lowercase());
    let rest_is_lowercase_alnum_or_underscore =
        chars.all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_');
    if starts_lowercase_letter && rest_is_lowercase_alnum_or_underscore {
        Ok(())
    } else {
        Err(ExportError::InvalidFormat(format.to_string()))
    }
}

/// Rejects an explicitly empty `title` (DECISIONS #review-4-r0 U1): the frontend sends `None`, not
/// `Some("")`, for "this document already has its own front-matter title" — an empty string here
/// is a caller bug, not a request for pandoc's own title-less default, so it is refused loudly
/// rather than silently producing `--metadata title=` (pandoc reads that as the empty string, not
/// as "omit the flag").
pub(crate) fn validate_title(title: &str) -> Result<(), ExportError> {
    if title.is_empty() {
        Err(ExportError::EmptyTitle)
    } else {
        Ok(())
    }
}

/// Rejects an `out_path` (already resolved through `resolve_workspace_path`, so both arguments are
/// canonical) that names the document itself or its `<stem>.essaydown.json` sidecar
/// (`workspace::sidecar_relative_for`'s own rule — recomputed here directly from the resolved path,
/// rather than calling that private helper, because `workspace.rs` is outside this task's scope):
/// pandoc's `-o` opens the target through a plain file write, so either case truncates the source
/// non-atomically before pandoc has finished reading it from stdin (DECISIONS #review-4-r0 C5).
pub(crate) fn reject_overwriting_source(out_path: &Path, doc_path: &Path) -> Result<(), ExportError> {
    if out_path == doc_path {
        return Err(ExportError::OutputOverwritesSource);
    }
    if let Some(stem) = doc_path.file_stem() {
        let sidecar = doc_path.with_file_name(format!("{}.essaydown.json", stem.to_string_lossy()));
        if out_path == sidecar {
            return Err(ExportError::OutputOverwritesSource);
        }
    }
    Ok(())
}

/// pandoc's own rule for making a PDF: the format or the output's extension says so. Such an export
/// runs `--pdf-engine`, which leaves working files in the working directory while it runs.
fn makes_pdf(format: &str, out_path: &str) -> bool {
    let extension = Path::new(out_path).extension();
    format == "pdf" || extension.is_some_and(|extension| extension.eq_ignore_ascii_case("pdf"))
}

/// `--resource-path` and `-o` for a PDF export, which does not run in the workspace (task 6.14): both
/// absolute, the document's folder first and then the root, because an essay may address an image
/// from either. `None` when they cannot be written on the command line (a folder's name holds the
/// list separator); the export then runs in the workspace root, as every PDF export did before.
fn paths_outside_the_workspace(root: &Path, path: &str, out_path: &str) -> Option<(String, String)> {
    let folder = match resource_dir_of(path).as_str() {
        "." => plain_path(root)?,
        folder => plain_path(&root.join(folder))?,
    };
    Some((search_path(&[&folder, &plain_path(root)?])?, plain_path(&root.join(out_path))?))
}

/// pandoc's words when it may not write its output, or make the folder for it.
fn is_output_refused(stderr: &str) -> bool {
    ["withBinaryFile: permission denied", "createDirectory: permission denied"].iter().any(|words| stderr.contains(words))
}

/// The fixed 9-token invocation `packages/export`'s `buildPandocArgs` also builds: no positional
/// input argument (the source is fed over stdin). The 7th token, `--pdf-engine=typst`, is load-
/// bearing as the literal bare name — never an absolute or relative path, and never any other
/// spelling of the same binary (task 4.17's own fix shape, reverted; lessons [4.17]): pandoc 3.11's
/// typst PDF builder picks its media-extraction directory by literal equality on the engine
/// argument's text (`withTempDir (program == "typst") "media"`, upstream `PDF.hs:86`), so anything
/// but the exact string `typst` extracts images to the system temp directory and writes a `.typ`
/// path typst cannot resolve, breaking every image-bearing export. `pandoc_path_env` is what makes
/// this literal immune to `PATH` shadowing instead.
///
/// When `format` is exactly `"html"`, one more token, `--embed-resources`, is pushed before any
/// title tokens (DECISIONS #review-4-r0 S4; mirrors `packages/export`'s `buildPandocArgs`): the
/// HTML writer otherwise leaves a document's relative image references exactly as written, which
/// a browser resolves against the *output file's own directory* — so an HTML export written
/// somewhere other than the source document's own directory (any path the export dialog's free-
/// text field accepts) keeps broken images, silently (pandoc exits 0, prints nothing). With
/// `--embed-resources`, pandoc inlines every resolvable image as a `data:` URI instead, which needs
/// no directory at all. No other preset carries this token.
///
/// The order and number of tokens are the same for a PDF export that runs outside the workspace
/// (task 6.14); `resource_dir` and `out_path` are then absolute (`route_of`).
///
/// `title`, when `Some`, appends two more tokens, `--metadata title=<title>`, mirroring
/// `buildPandocArgs`'s own optional `title` field (DECISIONS #review-4-r0 U1). pandoc's `-M`
/// overrides a yaml `title`, so the caller passes `None` when the document's own title stands
/// (`title_to_send`).
pub(crate) fn pandoc_args(resource_dir: &str, out_path: &str, format: &str, title: Option<&str>) -> Vec<String> {
    let mut args = vec![
        "-f".to_string(),
        "gfm".to_string(),
        "--standalone".to_string(),
        format!("--resource-path={resource_dir}"),
        "-o".to_string(),
        out_path.to_string(),
        "--pdf-engine=typst".to_string(),
        "-t".to_string(),
        format.to_string(),
    ];
    if format == "html" {
        args.push("--embed-resources".to_string());
    }
    if let Some(title) = title {
        args.push("--metadata".to_string());
        args.push(format!("title={title}"));
    }
    args
}

/// The `PATH` the spawned `pandoc` child should see: `tools`, the folder of the bundled typst
/// (`tools::folder`), first, then every entry of `inherited` in order. Pandoc spawns
/// `--pdf-engine=typst` as a plain process using *its own* environment (`getEnvironment`, upstream `PDF.hs`/`Process.hs`; GHC's
/// `process` passes that straight to `posix_spawnp`), so overriding the child's `PATH` — not the
/// argument's text — is what makes the literal bare name in `pandoc_args` resolve to the bundled
/// typst ahead of any shadowing `typst` the inherited `PATH` might otherwise have found first (lessons
/// [4.17]). `std::env::join_paths` errs when an entry contains the platform's own separator.
pub(crate) fn pandoc_path_env(
    tools: &Path,
    inherited: Option<&OsStr>,
) -> Result<OsString, std::env::JoinPathsError> {
    let mut entries = vec![tools.to_path_buf()];
    if let Some(inherited) = inherited {
        entries.extend(std::env::split_paths(inherited));
    }
    std::env::join_paths(entries)
}

/// Whether `lang`, a `LANG` value, names no language: its part before the first `.` or `@` is
/// empty, `C` or `POSIX` (task 6.22).
fn names_no_language(lang: &OsStr) -> bool {
    let language = lang.as_encoded_bytes().split(|byte| matches!(byte, b'.' | b'@')).next();
    matches!(language, None | Some(b"" | b"C" | b"POSIX"))
}

/// What both pandoc processes the app starts, the title probe and the export, get for `PATH`
/// (`pandoc_path_env`) and `LANG`; `lang` is the app's own.
pub(crate) struct ChildEnv {
    pub path: OsString,
    pub lang: Option<OsString>,
}

impl ChildEnv {
    /// pandoc 3.11's EPUB writer takes an essay's language from `LANG` up to its first `.` when the
    /// essay names none, and writes `en-US` when `LANG` is not set; `C` is a tag epubcheck refuses.
    /// So a `LANG` that names no language is taken away, never replaced, and any other is passed on.
    pub(crate) fn apply(&self, command: &mut Command) {
        command.env("PATH", &self.path);
        match self.lang.as_deref().filter(|lang| !names_no_language(lang)) {
            Some(lang) => command.env("LANG", lang),
            None => command.env_remove("LANG"),
        };
    }
}

/// The title the export sends, from what pandoc reads in the essay (task 6.13). `sent` is the
/// frontend's own guess, the rule before the probe; it is used only when the probe gave no answer.
/// An unreadable front matter is the error here, before anything is written.
pub(crate) fn title_to_send(read: TitleRead, doc_path: &str, sent: Option<&str>) -> Result<Option<String>, ExportError> {
    let title = match read {
        TitleRead::Own => return Ok(None),
        TitleRead::Unknown => return Ok(sent.map(str::to_string)),
        TitleRead::FrontMatterUnreadable(detail) => return Err(ExportError::FrontMatter(detail)),
        TitleRead::Block(text) => text,
        TitleRead::Absent => match Path::new(doc_path).file_stem() {
            Some(stem) => stem.to_string_lossy().into_owned(),
            None => return Ok(sent.map(str::to_string)),
        },
    };
    // pandoc reads these six `-M` values as a boolean, which has no text in an EPUB's contents list;
    // with a space after it, the word is text.
    let is_boolean = matches!(title.as_str(), "true" | "True" | "TRUE" | "false" | "False" | "FALSE");
    Ok(Some(if is_boolean { format!("{title} ") } else { title }))
}

/// One export, its paths already resolved and checked by the command.
pub(crate) struct ExportRequest<'a> {
    pub root: &'a Path,
    pub path: &'a str,
    pub out_path: &'a str,
    pub format: &'a str,
    pub contents: &'a str,
    pub title: Option<&'a str>,
    pub env: &'a ChildEnv,
    /// Where a PDF export makes its working folder: the system's temporary folder.
    pub temp: &'a Path,
}

/// The argv, and where the working folder goes: `Some` for a PDF export, `None` for one that runs in
/// the workspace root.
fn route_of<'a>(request: &ExportRequest<'a>, title: Option<&str>) -> (Vec<String>, Option<&'a Path>) {
    if makes_pdf(request.format, request.out_path) {
        let outside = paths_outside_the_workspace(request.root, request.path, request.out_path);
        if let Some((resource_path, output)) = outside {
            return (pandoc_args(&resource_path, &output, request.format, title), Some(request.temp));
        }
    }
    (pandoc_args(&resource_dir_of(request.path), request.out_path, request.format, title), None)
}

/// Asks pandoc for the title (`probe`, for at most `bound`), then exports. The probe's output is
/// read here and goes nowhere else: only `run_command` emits `export:progress`.
pub(crate) async fn probe_and_export<R: Runtime>(
    app: &AppHandle<R>,
    request: ExportRequest<'_>,
    probe: Option<Command>,
    bound: Duration,
) -> Result<ExportOutcome, ExportError> {
    remove_stale(request.temp);
    if !folder_is_writable(&request.root.join(request.out_path)) {
        return Err(ExportError::OutputFolder(resource_dir_of(request.out_path)));
    }
    let contents = request.contents.to_string();
    let read = match probe {
        Some(probe) => tauri::async_runtime::spawn_blocking(move || read_title(probe, contents, bound))
            .await
            .unwrap_or(TitleRead::Unknown),
        None => TitleRead::Unknown,
    };
    let title = title_to_send(read, request.path, request.title)?;
    let (args, temp) = route_of(&request, title.as_deref());
    run_pandoc(app, request.root, request.out_path, &args, request.contents, request.env, temp).await
}

/// Runs the bundled pandoc on `args`, with `env` applied. Its `PATH` is the only way the literal `--pdf-engine=typst` argument in `args` can resolve to the
/// bundled typst rather than a shadowing `typst` elsewhere on the inherited `PATH`. With `temp`, it runs in
/// a fresh folder there and every path in `args` is absolute; without, it runs at `root`, and every
/// relative argument resolves against the workspace root.
pub(crate) async fn run_pandoc<R: Runtime>(
    app: &AppHandle<R>,
    root: &Path,
    out_path: &str,
    args: &[String],
    contents: &str,
    env: &ChildEnv,
    temp: Option<&Path>,
) -> Result<ExportOutcome, ExportError> {
    let pandoc = tools::pandoc(app).map_err(ExportError::Spawn)?;
    let mut command: Command = pandoc.args(args).current_dir(root).into();
    env.apply(&mut command);
    run_command(app, command, out_path, contents, temp).await
}

/// Writes `contents` to the command's stdin and closes it, streams every stderr line to the frontend
/// as it arrives, and reads the exit code. It is a `std` command, as the title probe's is, because
/// the shell plugin's gives up the kill when it closes stdin. `started` owns the process and its
/// folder: whichever way this function is left, and also when its future is dropped, the process is
/// ended and then the folder removed.
async fn run_command<R: Runtime>(
    app: &AppHandle<R>,
    command: Command,
    out_path: &str,
    contents: &str,
    temp: Option<&Path>,
) -> Result<ExportOutcome, ExportError> {
    let exports = app.state::<Exports>();
    let mut started = exports.start(command, temp).map_err(|e| ExportError::Spawn(e.to_string()))?;
    let (stdin, stderr, waiter) = (started.stdin.take(), started.stderr.take(), started.waiter());

    // A thread of its own, so a full pipe never blocks the reading. A write that fails means pandoc
    // ended early, which its exit code reports.
    let contents = contents.to_string();
    std::thread::spawn(move || stdin.map(|mut pipe| pipe.write_all(contents.as_bytes())));

    let progress = app.clone();
    let ended = tauri::async_runtime::spawn_blocking(move || {
        let mut text = String::new();
        if let Some(pipe) = stderr {
            let mut pipe = BufReader::new(pipe);
            let mut line = Vec::new();
            while tauri::utils::io::read_line(&mut pipe, &mut line).is_ok_and(|read| read > 0) {
                let chunk = String::from_utf8_lossy(&line).into_owned();
                line.clear();
                text.push_str(&chunk);
                text.push('\n');
                let _ = progress.emit(EXPORT_PROGRESS, ExportProgress { chunk });
            }
        }
        (waiter.wait(), text)
    });
    let (status, stderr) = ended.await.map_err(|e| ExportError::Spawn(e.to_string()))?;
    let status = status.map_err(|e| ExportError::Spawn(e.to_string()))?;
    if status.success() {
        let warning = is_missing_resource_warning(&stderr).then(|| stderr.trim().to_string());
        Ok(ExportOutcome { out_path: out_path.to_string(), warning })
    } else if is_output_refused(&stderr) {
        Err(ExportError::OutputFolder(resource_dir_of(out_path)))
    } else {
        Err(ExportError::Pandoc { code: status.code(), stderr })
    }
}

/// Ends the running exports when the app closes: the process exits without dropping them.
pub(crate) fn close_plugin<R: Runtime>() -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("essaydown-exports")
        .setup(|app, _| {
            app.manage(Exports::default());
            Ok(())
        })
        .on_event(|app, event| {
            if let tauri::RunEvent::Exit = event {
                app.state::<Exports>().end_all();
            }
        })
        .build()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    #[test]
    fn resource_dir_of_root_level_document_is_dot() {
        assert_eq!(resource_dir_of("essay.md"), ".");
    }

    #[test]
    fn resource_dir_of_nested_document_is_its_own_directory() {
        assert_eq!(resource_dir_of("notes/essay.md"), "notes");
        assert_eq!(resource_dir_of("a/b/essay.md"), "a/b");
    }

    #[test]
    fn pandoc_args_has_no_positional_input_argument() {
        let args = pandoc_args(".", "essay.docx", "docx", None);
        assert_eq!(
            args,
            vec![
                "-f",
                "gfm",
                "--standalone",
                "--resource-path=.",
                "-o",
                "essay.docx",
                "--pdf-engine=typst",
                "-t",
                "docx",
            ]
        );
    }

    #[test]
    fn pandoc_args_with_no_title_is_the_fixed_9_token_shape() {
        assert_eq!(pandoc_args(".", "essay.docx", "docx", None).len(), 9);
    }

    #[test]
    fn pandoc_args_with_a_title_appends_the_metadata_tokens() {
        let args = pandoc_args(".", "essay.epub", "epub", Some("essay-fixture"));
        assert_eq!(
            args,
            vec![
                "-f",
                "gfm",
                "--standalone",
                "--resource-path=.",
                "-o",
                "essay.epub",
                "--pdf-engine=typst",
                "-t",
                "epub",
                "--metadata",
                "title=essay-fixture",
            ]
        );
    }

    /// Guard (DECISIONS #review-4-r0 S4): `--embed-resources` is carried for `html` and for no
    /// other preset this app's export dialog offers by default or forwards as "Other" — one
    /// assertion per preset, enumerated from the diff.
    #[test]
    fn pandoc_args_carries_embed_resources_for_html_and_no_other_preset() {
        assert!(pandoc_args(".", "essay.html", "html", None).contains(&"--embed-resources".to_string()));
        assert!(!pandoc_args(".", "essay.docx", "docx", None).contains(&"--embed-resources".to_string()));
        assert!(!pandoc_args(".", "essay.pdf", "pdf", None).contains(&"--embed-resources".to_string()));
        assert!(!pandoc_args(".", "essay.epub", "epub", None).contains(&"--embed-resources".to_string()));
        assert!(!pandoc_args(".", "essay.odt", "odt", None).contains(&"--embed-resources".to_string()));
    }

    #[test]
    fn pandoc_args_html_embed_resources_precedes_the_title_tokens() {
        let args = pandoc_args(".", "essay.html", "html", Some("essay-fixture"));
        assert_eq!(
            args,
            vec![
                "-f",
                "gfm",
                "--standalone",
                "--resource-path=.",
                "-o",
                "essay.html",
                "--pdf-engine=typst",
                "-t",
                "html",
                "--embed-resources",
                "--metadata",
                "title=essay-fixture",
            ]
        );
    }

    /// `--embed-resources`'s own HTML leg (task 4.25): pandoc still exits 0 and classifies a
    /// dangling image the same warning `is_missing_resource_warning` reads for every other format
    /// — confirmed empirically (`--embed-resources` adds `role="img"` to every `<img>` including
    /// the one it could not inline, but neither changes the exit code nor the stderr text).
    /// `run_pandoc` is reached directly here (no IPC layer; `commands.rs` is out of this task's
    /// scope) through the crate's own real `configure`/`context`, so the sidecar this container's
    /// `pnpm assemble-sidecars` step made for the test binary is the one that actually runs
    /// (lesson [4.23]); `typst` need not resolve at all (`--pdf-engine` is inert for a non-PDF
    /// writer, confirmed empirically), so `pandoc_path_env`'s folder here is a placeholder.
    #[test]
    fn run_pandoc_of_an_html_document_with_a_dangling_image_returns_the_warning_not_an_error() {
        let app = crate::configure(tauri::test::mock_builder())
            .build(crate::context())
            .expect("failed to build test app");
        let dir = std::env::temp_dir().join(format!(
            "essaydown-export-rs-test-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let dir = dir.canonicalize().unwrap();

        let path = pandoc_path_env(Path::new("/work/target/debug"), std::env::var_os("PATH").as_deref()).unwrap();
        let env = ChildEnv { path, lang: std::env::var_os("LANG") };
        let args = pandoc_args(".", "out.html", "html", None);
        let outcome = tauri::async_runtime::block_on(run_pandoc(
            app.handle(),
            &dir,
            "out.html",
            &args,
            "![alt](missing.png)\n",
            &env,
            None,
        ))
        .expect("a missing image must warn, not fail the export");

        assert!(
            outcome.warning.as_deref().unwrap_or("").contains("Could not fetch resource"),
            "expected a missing-resource warning, got: {:?}",
            outcome.warning
        );
        assert!(dir.join("out.html").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn validate_title_accepts_a_non_empty_string() {
        assert!(validate_title("essay-fixture").is_ok());
    }

    #[test]
    fn validate_title_rejects_an_empty_string() {
        assert!(matches!(validate_title(""), Err(ExportError::EmptyTitle)));
    }

    /// The rule of task 6.22, read off the command each pandoc is started from: `None` is `LANG`
    /// taken away, `Some` the value the child is given.
    #[test]
    fn a_lang_that_names_no_language_is_taken_away_and_any_other_is_passed_on() {
        let lang_of = |lang: Option<&str>| {
            let env = ChildEnv { path: OsString::from("tools"), lang: lang.map(OsString::from) };
            let mut command = Command::new("pandoc");
            env.apply(&mut command);
            let (_, value) = command.get_envs().find(|(name, _)| *name == "LANG").expect("LANG is left alone");
            value.map(|value| value.to_str().unwrap().to_string())
        };
        assert_eq!(lang_of(None), None);
        for lang in ["", "C", "POSIX", "C.UTF-8", "C.utf8", "POSIX.UTF-8", ".UTF-8", "C@euro", "@euro"] {
            assert_eq!(lang_of(Some(lang)), None, "{lang:?}");
        }
        for lang in ["en_GB.UTF-8", "fr_FR.UTF-8", "de_DE", "ca_ES.UTF-8", "ca_ES@valencia", "C_X.UTF-8", "CA", "POSIX_X"] {
            assert_eq!(lang_of(Some(lang)), Some(lang.to_string()), "{lang:?}");
        }
    }

    #[test]
    fn pandoc_path_env_prepends_the_tools_folder_before_every_inherited_entry() {
        let tools = Path::new("/work/target/debug/tools");
        let shadow = PathBuf::from("/tmp/shadow");
        let other = PathBuf::from("/usr/bin");
        let inherited = std::env::join_paths([&shadow, &other]).unwrap();
        let result = pandoc_path_env(tools, Some(inherited.as_os_str())).unwrap();
        let entries: Vec<PathBuf> = std::env::split_paths(&result).collect();
        assert_eq!(entries[0], tools);
        assert_eq!(&entries[1..], &[shadow, other]);
    }

    #[test]
    fn pandoc_path_env_with_no_inherited_path_has_exactly_one_entry() {
        let tools = Path::new("/work/target/debug/tools");
        let result = pandoc_path_env(tools, None).unwrap();
        let entries: Vec<PathBuf> = std::env::split_paths(&result).collect();
        assert_eq!(entries, vec![tools.to_path_buf()]);
    }

    #[test]
    #[cfg(unix)]
    fn pandoc_path_env_errs_when_the_tools_folder_contains_the_path_list_separator() {
        let tools = Path::new("/work/weird:dir");
        assert!(pandoc_path_env(tools, None).is_err());
    }

    #[test]
    #[cfg(windows)]
    fn pandoc_path_env_errs_when_the_tools_folder_contains_the_path_list_separator() {
        let tools = Path::new("/work/weird\"dir");
        assert!(pandoc_path_env(tools, None).is_err());
    }

    #[test]
    fn missing_resource_warning_is_detected_only_by_its_own_substring() {
        assert!(is_missing_resource_warning(
            "[WARNING] Could not fetch resource assets/essay/x.png: replacing image with description"
        ));
        assert!(!is_missing_resource_warning(""));
        assert!(!is_missing_resource_warning("[WARNING] Duplicate link reference"));
    }

    #[test]
    fn export_outcome_serializes_with_camel_case_keys() {
        // The IPC wire shape export-sync.ts reads (task 4.28, S5): `outcome.outPath`, never
        // `out_path` — serde's default per-field spelling, which left `reveal` called with
        // `undefined` on every export.
        let value = serde_json::to_value(ExportOutcome { out_path: "essay.docx".to_string(), warning: None }).unwrap();
        let keys: std::collections::BTreeSet<&str> = value.as_object().unwrap().keys().map(String::as_str).collect();
        assert_eq!(keys, std::collections::BTreeSet::from(["outPath", "warning"]));
        assert_eq!(value["outPath"], serde_json::Value::String("essay.docx".to_string()));
    }

    #[test]
    fn export_outcome_serializes_warning_as_present_or_absent() {
        let ok = serde_json::to_value(ExportOutcome { out_path: "essay.docx".to_string(), warning: None }).unwrap();
        assert_eq!(ok["warning"], serde_json::Value::Null);
        let warned = serde_json::to_value(ExportOutcome {
            out_path: "essay.docx".to_string(),
            warning: Some("missing".to_string()),
        })
        .unwrap();
        assert_eq!(warned["warning"], serde_json::Value::String("missing".to_string()));
    }

    #[test]
    fn export_error_serializes_each_variant_to_a_distinct_prefix() {
        let workspace = serde_json::to_value(ExportError::Workspace(WorkspaceError::NoWorkspace)).unwrap();
        assert_eq!(workspace, serde_json::Value::String("Workspace:NoWorkspace".to_string()));
        let invalid_format = serde_json::to_value(ExportError::InvalidFormat("x.lua".to_string())).unwrap();
        assert_eq!(invalid_format, serde_json::Value::String("InvalidFormat:x.lua".to_string()));
        let empty_title = serde_json::to_value(ExportError::EmptyTitle).unwrap();
        assert_eq!(empty_title, serde_json::Value::String("EmptyTitle".to_string()));
        let overwrites_source = serde_json::to_value(ExportError::OutputOverwritesSource).unwrap();
        assert_eq!(overwrites_source, serde_json::Value::String("OutputOverwritesSource".to_string()));
        let front_matter = serde_json::to_value(ExportError::FrontMatter("line 1".to_string())).unwrap();
        assert_eq!(front_matter, serde_json::Value::String("FrontMatter:line 1".to_string()));
        let output_folder = serde_json::to_value(ExportError::OutputFolder("notes".to_string())).unwrap();
        assert_eq!(output_folder, serde_json::Value::String("OutputFolder:notes".to_string()));
        let spawn = serde_json::to_value(ExportError::Spawn("boom".to_string())).unwrap();
        assert_eq!(spawn, serde_json::Value::String("Spawn:boom".to_string()));
        let pandoc = serde_json::to_value(ExportError::Pandoc { code: Some(1), stderr: "bad".to_string() }).unwrap();
        assert_eq!(pandoc, serde_json::Value::String("Pandoc:Some(1):bad".to_string()));
    }

    #[test]
    fn validate_format_accepts_the_lowercase_alnum_underscore_grammar() {
        assert!(validate_format("docx").is_ok());
        assert!(validate_format("html5").is_ok());
        assert!(validate_format("a_b9").is_ok());
    }

    #[test]
    fn validate_format_rejects_a_dot_extension() {
        assert!(matches!(validate_format("x.lua"), Err(ExportError::InvalidFormat(f)) if f == "x.lua"));
    }

    #[test]
    fn validate_format_rejects_a_traversal_segment() {
        assert!(matches!(validate_format("../x.lua"), Err(ExportError::InvalidFormat(f)) if f == "../x.lua"));
    }

    #[test]
    fn validate_format_rejects_an_absolute_path() {
        assert!(matches!(validate_format("/tmp/x.lua"), Err(ExportError::InvalidFormat(f)) if f == "/tmp/x.lua"));
    }

    #[test]
    fn validate_format_rejects_a_semicolon() {
        assert!(matches!(validate_format("html;x"), Err(ExportError::InvalidFormat(f)) if f == "html;x"));
    }

    #[test]
    fn validate_format_rejects_a_leading_uppercase_letter() {
        assert!(matches!(validate_format("Html"), Err(ExportError::InvalidFormat(f)) if f == "Html"));
    }

    #[test]
    fn validate_format_rejects_an_empty_string() {
        assert!(matches!(validate_format(""), Err(ExportError::InvalidFormat(f)) if f.is_empty()));
    }

    #[test]
    fn reject_overwriting_source_rejects_the_document_itself() {
        let doc = Path::new("/root/a.md");
        assert!(matches!(reject_overwriting_source(doc, doc), Err(ExportError::OutputOverwritesSource)));
    }

    #[test]
    fn reject_overwriting_source_rejects_the_documents_sidecar() {
        let doc = Path::new("/root/a.md");
        let sidecar = Path::new("/root/a.essaydown.json");
        assert!(matches!(reject_overwriting_source(sidecar, doc), Err(ExportError::OutputOverwritesSource)));
    }

    #[test]
    fn reject_overwriting_source_accepts_a_distinct_output_path() {
        let doc = Path::new("/root/a.md");
        let out = Path::new("/root/out/a.docx");
        assert!(reject_overwriting_source(out, doc).is_ok());
    }

    #[test]
    fn title_to_send_follows_what_pandoc_reads_and_falls_back_to_the_sent_title() {
        let send = |read, path, sent| title_to_send(read, path, sent).unwrap();
        for sent in [None, Some("sent")] {
            assert_eq!(send(TitleRead::Own, "notes/my.essay.md", sent), None);
            assert_eq!(send(TitleRead::Absent, "notes/my.essay.md", sent), Some("my.essay".to_string()));
            assert_eq!(send(TitleRead::Block("A b".to_string()), "a.md", sent), Some("A b".to_string()));
            assert_eq!(send(TitleRead::Unknown, "a.md", sent), sent.map(str::to_string));
            assert!(matches!(
                title_to_send(TitleRead::FrontMatterUnreadable("why".to_string()), "a.md", sent),
                Err(ExportError::FrontMatter(detail)) if detail == "why"
            ));
        }
    }

    #[test]
    fn title_to_send_keeps_a_title_that_spells_a_boolean_as_text() {
        for word in ["true", "True", "TRUE", "false", "False", "FALSE"] {
            let sent = title_to_send(TitleRead::Block(word.to_string()), "a.md", None).unwrap();
            assert_eq!(sent, Some(format!("{word} ")));
        }
        assert_eq!(title_to_send(TitleRead::Absent, "true.md", None).unwrap(), Some("true ".to_string()));
        assert_eq!(title_to_send(TitleRead::Block("tRue".to_string()), "a.md", None).unwrap(), Some("tRue".to_string()));
    }

    /// `lang` is not product (DECISIONS #065): the HTML export CI validates carries it, because
    /// pandoc gives an essay without one no `<html lang>`. HTML only (task 6.22): an EPUB's language
    /// is the app's own rule (`ChildEnv`). packages/export's integration test names the same tokens.
    const LANG_EXCEPTION: [&str; 2] = ["--metadata", "lang=en"];

    /// The argv `packages/export`'s `buildPandocArgs` is held to as well, so neither copy of the
    /// options changes alone (task 6.19).
    #[test]
    fn pandoc_args_and_the_lang_exception_match_the_table_shared_with_typescript() {
        let table: serde_json::Value =
            serde_json::from_str(include_str!("../../../../fixtures/export/pandoc-argv.json")).unwrap();
        assert_eq!(table["langException"], serde_json::json!(LANG_EXCEPTION));
        let mut seen = std::collections::BTreeSet::new();
        for case in table["cases"].as_array().unwrap() {
            let (format, title) = (case["format"].as_str().unwrap(), case["title"].as_str());
            let args = pandoc_args(table["resourceDir"].as_str().unwrap(), &format!("notes/essay.{format}"), format, title);
            assert_eq!(serde_json::json!(args), case["argv"], "{format}, {title:?}");
            seen.insert((format, title.is_some()));
        }
        let all = ["docx", "epub", "html", "pdf"].into_iter().flat_map(|format| [(format, false), (format, true)]);
        assert_eq!(seen, all.collect());
    }

    fn copy_folder(from: &Path, to: &Path) {
        std::fs::create_dir_all(to).unwrap();
        for entry in std::fs::read_dir(from).unwrap().map(Result::unwrap) {
            let target = to.join(entry.file_name());
            if entry.path().is_dir() {
                copy_folder(&entry.path(), &target);
            } else {
                std::fs::copy(entry.path(), target).unwrap();
            }
        }
    }

    /// ci.yml's "Export validation" step starts this test by name, then gives the four files to its
    /// external readers (task 6.19). The title, the argv and the child's environment come from the
    /// app's own functions; `LANG_EXCEPTION`, on the HTML export, is the one addition, made here.
    /// `argv.json` records what each export ran.
    #[test]
    #[ignore = "ci.yml's Export validation step runs it; needs ESSAYDOWN_EXPORT_VALIDATION_DIR"]
    fn export_validation_writes_the_four_formats_and_their_argv() {
        let folder = std::env::var_os("ESSAYDOWN_EXPORT_VALIDATION_DIR").expect("ESSAYDOWN_EXPORT_VALIDATION_DIR is not set");
        let folder = PathBuf::from(folder);
        let Injected { app, root, env } = &Injected::new("validation");
        copy_folder(&Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../fixtures/markdown"), root);
        let contents = std::fs::read_to_string(root.join("essay-fixture.md")).unwrap();

        let probe = crate::title_probe::command(app.handle(), root, env).unwrap();
        let read = read_title(probe, contents.clone(), ROOMY);
        assert_ne!(read, TitleRead::Unknown, "the title probe gave no answer");
        let title = title_to_send(read, "essay-fixture.md", None).unwrap();

        let temp = std::env::temp_dir();
        let exports = [
            ("docx", "essay-fixture.docx"),
            ("pdf", "essay-fixture.pdf"),
            ("html", "essay-fixture.html"),
            ("epub", "essay-fixture.epub"),
        ]
        .map(|(format, out_path)| {
            let request = ExportRequest {
                root,
                path: "essay-fixture.md",
                out_path,
                format,
                contents: &contents,
                title: None,
                env,
                temp: &temp,
            };
            let (mut args, working) = route_of(&request, title.as_deref());
            if format == "html" {
                args.extend(LANG_EXCEPTION.map(str::to_string));
            }
            (format, out_path, args, working)
        });
        let argv: serde_json::Map<_, _> =
            exports.iter().map(|(format, _, args, _)| (format.to_string(), serde_json::json!(args))).collect();
        std::fs::write(folder.join("argv.json"), serde_json::to_string_pretty(&argv).unwrap()).unwrap();

        for (format, out_path, args, working) in &exports {
            let run = run_pandoc(app.handle(), root, out_path, args, &contents, env, *working);
            assert_eq!(tauri::async_runtime::block_on(run).unwrap().warning, None, "{format}");
            std::fs::copy(root.join(out_path), folder.join(out_path)).unwrap();
        }
    }

    /// The injected failures of task 6.13, on the real pandoc: each export still goes ahead with the
    /// title the frontend sent, on the argv from before the probe existed, and the probe is gone.
    struct Injected {
        app: tauri::App<tauri::test::MockRuntime>,
        root: PathBuf,
        env: ChildEnv,
    }

    impl Injected {
        fn new(name: &str) -> Self {
            let app = crate::configure(tauri::test::mock_builder()).build(crate::context()).unwrap();
            let root = std::env::temp_dir().join(format!(
                "essaydown-title-probe-{name}-{}-{}",
                std::process::id(),
                std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_nanos()
            ));
            std::fs::create_dir_all(&root).unwrap();
            let root = root.canonicalize().unwrap();
            let tools = tools::folder(app.handle()).unwrap();
            let path = pandoc_path_env(&tools, std::env::var_os("PATH").as_deref()).unwrap();
            Injected { app, root, env: ChildEnv { path, lang: std::env::var_os("LANG") } }
        }

        fn pandoc(&self, args: &[&str]) -> Command {
            let pandoc = tools::pandoc(self.app.handle()).unwrap();
            pandoc.args(args).current_dir(&self.root).into()
        }

        /// Runs the injected probe through the read, the argv and the whole export, for both titles
        /// the frontend can send.
        fn still_exports(&self, contents: &str, bound: Duration, probe: impl Fn() -> Command) {
            for sent in [None, Some("sent-title")] {
                let read = read_title(probe(), contents.to_string(), bound);
                assert_eq!(read, TitleRead::Unknown);
                let title = title_to_send(read, "essay.md", sent).unwrap();
                let mut before = vec![
                    "-f", "gfm", "--standalone", "--resource-path=.", "-o", "out.html", "--pdf-engine=typst", "-t",
                    "html", "--embed-resources",
                ];
                if sent.is_some() {
                    before.extend(["--metadata", "title=sent-title"]);
                }
                assert_eq!(pandoc_args(".", "out.html", "html", title.as_deref()), before);

                let request = ExportRequest {
                    root: &self.root,
                    path: "essay.md",
                    out_path: "out.html",
                    format: "html",
                    contents,
                    title: sent,
                    env: &self.env,
                    temp: &std::env::temp_dir(),
                };
                let app = self.app.handle();
                tauri::async_runtime::block_on(probe_and_export(app, request, Some(probe()), bound))
                    .expect("a failed probe must not stop the export");
                let html = std::fs::read_to_string(self.root.join("out.html")).unwrap();
                assert_eq!(html.contains("<title>sent-title</title>"), sent.is_some());
                std::fs::remove_file(self.root.join("out.html")).unwrap();
            }
        }
    }

    impl Drop for Injected {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    const ROOMY: Duration = Duration::from_secs(60);

    #[test]
    fn a_probe_that_cannot_start_still_exports() {
        let injected = Injected::new("start");
        injected.still_exports("Body\n", ROOMY, || Command::new(injected.root.join("no-such-pandoc")));
    }

    #[test]
    fn a_probe_that_fails_for_another_reason_still_exports() {
        let injected = Injected::new("fails");
        injected.still_exports("Body\n", ROOMY, || injected.pandoc(&["--no-such-option"]));
        // pandoc's own parse-error code, 64, but not about front matter.
        injected.still_exports("Body\n", ROOMY, || injected.pandoc(&["-f", "json", "-t", "json"]));
    }

    #[test]
    fn a_probe_whose_output_is_not_json_still_exports() {
        let injected = Injected::new("html");
        injected.still_exports("Body\n", ROOMY, || injected.pandoc(&["-f", "gfm", "-t", "html"]));
    }

    /// A real pandoc that loops for ever and never reads its input, which is larger than a pipe
    /// holds. It rewrites `beat` while it lives, so a file that has stopped changing is a process
    /// that is gone; on unix its command line is also looked for by name.
    #[test]
    fn a_probe_that_never_ends_is_killed_and_the_export_goes_ahead() {
        let injected = Injected::new("loops");
        let marker = format!("beat-{}", injected.root.file_name().unwrap().to_string_lossy());
        let script = format!(
            "local n = 0 while true do n = n + 1 local f = io.open('{marker}', 'w') if f then f:write(n) f:close() end end"
        );
        let contents = "A line of the essay.\n".repeat(10_000);
        injected.still_exports(&contents, Duration::from_secs(2), || injected.pandoc(&["lua", "-e", &script]));

        let beat = || std::fs::metadata(injected.root.join(&marker)).expect("the loop never ran").modified().unwrap();
        let last = beat();
        std::thread::sleep(Duration::from_millis(500));
        assert_eq!(beat(), last, "the killed probe is still writing");
        #[cfg(unix)]
        {
            let list = std::process::Command::new("ps").args(["-ax", "-o", "command="]).output().unwrap();
            let list = String::from_utf8_lossy(&list.stdout).into_owned();
            assert!(!list.is_empty());
            assert!(!list.contains(&marker), "a pandoc process is left: {list}");
        }
    }

    /// A probe that writes to both its outputs, beside an export that warns: the export's line is
    /// the only one on `export:progress`.
    #[test]
    fn the_probes_output_never_reaches_the_progress_events() {
        use tauri::Listener;
        let injected = Injected::new("noise");
        let app = injected.app.handle();
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let sink = seen.clone();
        app.listen_any(EXPORT_PROGRESS, move |event| sink.lock().unwrap().push(event.payload().to_string()));
        let probe = || injected.pandoc(&["lua", "-e", r#"io.stderr:write("noise\n") print('{"meta":{}}')"#]);
        assert_eq!(read_title(probe(), String::new(), ROOMY), TitleRead::Absent);
        let request = ExportRequest {
            root: &injected.root,
            path: "essay.md",
            out_path: "out.html",
            format: "html",
            contents: "![alt](missing.png)\n",
            title: None,
            env: &injected.env,
            temp: &std::env::temp_dir(),
        };
        tauri::async_runtime::block_on(probe_and_export(app, request, Some(probe()), ROOMY)).unwrap();
        let lines = seen.lock().unwrap().clone();
        assert!(lines.iter().any(|line| line.contains("missing.png")), "{lines:?}");
        assert!(!lines.iter().any(|line| line.contains("noise") || line.contains("meta")), "{lines:?}");
    }
}

/// Task 6.14 on the real pandoc and typst. Unix only: the cases need a folder that refuses writes
/// and a list of processes with their groups.
#[cfg(all(test, unix))]
mod pdf_tests {
    use super::*;
    use crate::export_process::PREFIX;
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::process::CommandExt;
    use std::path::PathBuf;
    use std::sync::Arc;
    use std::time::Instant;

    const ESSAY: &str = "# Essay\n\n![beside](beside.png)\n\n![from the root](assets/root.png)\n";
    const EARLIER: &str = "an earlier export";

    /// How long a test waits for a group the app has ended to stop running. `end_tree` kills pandoc's
    /// whole group and waits for pandoc alone, and typst needs a moment to end, so `ps` can still list
    /// it: for at most 0.25 s on Linux and 1.2 s on a Mac, measured under heavy load.
    const ENDED_GROUP_WAIT: Duration = Duration::from_secs(5);

    /// typst needs several seconds for this one, so a test can act while it runs.
    fn slow_essay() -> String {
        essay_with_code_lines(30_000)
    }

    /// For a test that ends the export. typst left alone finishes `slow_essay` in about 7 s, too close
    /// to `ENDED_GROUP_WAIT`: a typst that nobody ended could end by itself during the wait, unseen.
    fn longer_essay() -> String {
        essay_with_code_lines(60_000)
    }

    fn essay_with_code_lines(lines: usize) -> String {
        format!("{ESSAY}\n```\n{}```\n", "let a = 1;\n".repeat(lines))
    }

    /// A workspace with an essay in a subfolder, one image beside it and one addressed from the root,
    /// and a temporary folder of the test's own.
    struct Case {
        app: tauri::App<tauri::test::MockRuntime>,
        base: PathBuf,
        root: PathBuf,
        temp: PathBuf,
        env: Arc<ChildEnv>,
    }

    impl Case {
        fn new(root_name: &str) -> Case {
            let since = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap();
            let base = std::env::temp_dir()
                .join(format!("essaydown-pdf-case-{}-{}", std::process::id(), since.as_nanos()));
            let (root, temp) = (base.join(root_name), base.join("temp"));
            for folder in [&root.join("notes"), &root.join("assets"), &temp] {
                std::fs::create_dir_all(folder).unwrap();
            }
            let images = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../fixtures/markdown/assets/essay");
            std::fs::copy(images.join("pen-materials.png"), root.join("notes/beside.png")).unwrap();
            std::fs::copy(images.join("golden-age-advert.png"), root.join("assets/root.png")).unwrap();
            let app = crate::configure(tauri::test::mock_builder()).build(crate::context()).unwrap();
            let tools = tools::folder(app.handle()).unwrap();
            let path = pandoc_path_env(&tools, std::env::var_os("PATH").as_deref()).unwrap();
            Case {
                app,
                root: root.canonicalize().unwrap(),
                temp: temp.canonicalize().unwrap(),
                base,
                env: Arc::new(ChildEnv { path, lang: std::env::var_os("LANG") }),
            }
        }

        fn request<'a>(&'a self, out_path: &'a str, format: &'a str, contents: &'a str) -> ExportRequest<'a> {
            ExportRequest {
                root: &self.root,
                path: "notes/essay.md",
                out_path,
                format,
                contents,
                title: Some("essay"),
                env: &self.env,
                temp: &self.temp,
            }
        }

        fn export(&self, out_path: &str, format: &str, contents: &str) -> Result<ExportOutcome, ExportError> {
            let request = self.request(out_path, format, contents);
            tauri::async_runtime::block_on(probe_and_export(self.app.handle(), request, None, Duration::ZERO))
        }

        /// The same export on a task of its own, once typst is running, with pandoc's process id.
        fn start(&self, contents: String) -> (tauri::async_runtime::JoinHandle<Result<ExportOutcome, ExportError>>, u32) {
            self.start_until(contents, "typst never started", |pid| {
                live_in_group(pid).iter().any(|command| command.contains("typst compile"))
            })
        }

        /// The same export on a task of its own, once `ready` accepts pandoc's process id, with that
        /// id. Panics with `never` when that takes 60 s.
        fn start_until(
            &self,
            contents: String,
            never: &str,
            ready: impl Fn(u32) -> bool,
        ) -> (tauri::async_runtime::JoinHandle<Result<ExportOutcome, ExportError>>, u32) {
            let app = self.app.handle().clone();
            let (root, temp, env) = (self.root.clone(), self.temp.clone(), self.env.clone());
            let task = tauri::async_runtime::spawn(async move {
                let request = ExportRequest {
                    root: &root,
                    path: "notes/essay.md",
                    out_path: "notes/essay.pdf",
                    format: "pdf",
                    contents: &contents,
                    title: None,
                    env: &env,
                    temp: &temp,
                };
                probe_and_export(&app, request, None, Duration::ZERO).await
            });
            let deadline = Instant::now() + Duration::from_secs(60);
            loop {
                assert!(Instant::now() < deadline, "{never}");
                if let [pid] = self.app.state::<Exports>().process_ids()[..] {
                    if ready(pid) {
                        return (task, pid);
                    }
                }
                std::thread::sleep(Duration::from_millis(10));
            }
        }

        fn write_earlier_output(&self) {
            std::fs::write(self.root.join("notes/essay.pdf"), EARLIER).unwrap();
        }

        /// What every export that did not finish leaves: nothing new, and the earlier output whole.
        fn assert_nothing_happened(&self, before: &[String]) {
            assert_eq!(tree(&self.temp), Vec::<String>::new(), "a working folder is left");
            assert_eq!(tree(&self.root), before);
            assert_eq!(std::fs::read_to_string(self.root.join("notes/essay.pdf")).unwrap(), EARLIER);
        }
    }

    impl Drop for Case {
        fn drop(&mut self) {
            for folder in [self.root.join("notes"), self.root.clone()] {
                let _ = std::fs::set_permissions(folder, std::fs::Permissions::from_mode(0o755));
            }
            let _ = std::fs::remove_dir_all(&self.base);
        }
    }

    fn set_mode(path: &Path, mode: u32) {
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
    }

    /// Every path below `folder`, relative to it.
    fn tree(folder: &Path) -> Vec<String> {
        fn walk(folder: &Path, base: &Path, paths: &mut Vec<String>) {
            for entry in std::fs::read_dir(folder).into_iter().flatten().flatten() {
                let path = entry.path();
                paths.push(path.strip_prefix(base).unwrap().to_string_lossy().into_owned());
                if path.is_dir() {
                    walk(&path, base, paths);
                }
            }
        }
        let mut paths = Vec::new();
        walk(folder, folder, &mut paths);
        paths.sort();
        paths
    }

    /// The commands of the processes in `group` that still run (one that ended and was not yet
    /// collected by its parent is not running).
    fn live_in_group(group: u32) -> Vec<String> {
        let list = Command::new("ps").args(["-ax", "-o", "pgid=,stat=,command="]).output().unwrap();
        let list = String::from_utf8_lossy(&list.stdout).into_owned();
        assert!(!list.is_empty());
        list.lines()
            .filter_map(|line| {
                let mut words = line.split_whitespace();
                let (of, state) = (words.next()?, words.next()?);
                (of == group.to_string() && !state.starts_with('Z')).then(|| words.collect::<Vec<_>>().join(" "))
            })
            .collect()
    }

    /// For a group the app has just ended: looks again until nothing in it runs, and panics with what
    /// still does after `ENDED_GROUP_WAIT`.
    #[track_caller]
    fn assert_group_ends(group: u32) {
        let deadline = Instant::now() + ENDED_GROUP_WAIT;
        loop {
            let live = live_in_group(group);
            if live.is_empty() {
                return;
            }
            assert!(Instant::now() < deadline, "still running after {ENDED_GROUP_WAIT:?}: {live:?}");
            std::thread::sleep(Duration::from_millis(10));
        }
    }

    /// `sleep` for `seconds`, leading a process group of its own.
    fn sleeper(seconds: &str) -> std::process::Child {
        Command::new("sleep").arg(seconds).process_group(0).spawn().unwrap()
    }

    #[test]
    fn the_wait_for_an_ended_group_panics_with_the_command_that_still_runs_when_its_time_is_over() {
        let mut child = sleeper("600");
        let pid = child.id();
        let began = Instant::now();
        let waited = std::panic::catch_unwind(|| assert_group_ends(pid));
        let took = began.elapsed();
        child.kill().unwrap();
        child.wait().unwrap();
        let panic = waited.expect_err("the wait returned while sleep was running");
        let message = panic.downcast_ref::<String>().unwrap();
        assert!(message.contains("sleep 600"), "{message}");
        assert!(took >= ENDED_GROUP_WAIT, "{took:?}");
        println!("the wait gave up after {took:?}");
    }

    #[test]
    fn the_wait_for_an_ended_group_returns_at_once_when_the_group_is_empty() {
        let mut child = Command::new("true").process_group(0).spawn().unwrap();
        child.wait().unwrap();
        let began = Instant::now();
        assert_group_ends(child.id());
        assert!(began.elapsed() < ENDED_GROUP_WAIT);
    }

    #[test]
    fn the_wait_for_an_ended_group_returns_when_the_group_ends_during_it() {
        let began = Instant::now();
        let mut child = sleeper("1");
        assert_group_ends(child.id());
        assert!(began.elapsed() >= Duration::from_secs(1), "it returned before sleep ended");
        assert!(child.wait().unwrap().success());
    }

    fn images_in(pdf: &Path) -> usize {
        let output = Command::new("pdfimages").arg("-list").arg(pdf).output().expect("pdfimages must be installed");
        assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
        String::from_utf8_lossy(&output.stdout).lines().skip(2).count()
    }

    #[test]
    fn a_pdf_export_works_below_a_root_that_cannot_be_written_and_has_both_images() {
        let case = Case::new("root");
        set_mode(&case.root, 0o555);
        assert!(std::fs::write(case.root.join("x"), "").is_err(), "the root can still be written");
        let mut expected = tree(&case.root);
        let outcome = case.export("notes/essay.pdf", "pdf", ESSAY).unwrap();
        assert_eq!(outcome, ExportOutcome { out_path: "notes/essay.pdf".to_string(), warning: None });
        assert_eq!(images_in(&case.root.join("notes/essay.pdf")), 2);
        expected.push("notes/essay.pdf".to_string());
        expected.sort();
        assert_eq!(tree(&case.root), expected);
        assert_eq!(tree(&case.temp), Vec::<String>::new());
    }

    /// Every path the system reports a change on below the root while `run` runs.
    #[cfg(target_os = "linux")]
    fn changes_during(root: &Path, run: impl FnOnce()) -> std::collections::BTreeSet<String> {
        use notify::{EventKind, RecursiveMode, Watcher};
        let (sender, receiver) = std::sync::mpsc::channel();
        let mut watcher = notify::recommended_watcher(sender).unwrap();
        watcher.watch(root, RecursiveMode::Recursive).unwrap();
        run();
        std::thread::sleep(Duration::from_millis(200));
        drop(watcher);
        receiver
            .into_iter()
            .map(Result::unwrap)
            .filter(|event| !matches!(event.kind, EventKind::Access(_)))
            .flat_map(|event| event.paths)
            .map(|path| path.strip_prefix(root).unwrap().to_string_lossy().into_owned())
            .collect()
    }

    /// The separator route is the control: there the same watcher sees pandoc's working files.
    #[test]
    #[cfg(target_os = "linux")]
    fn a_pdf_export_puts_nothing_in_the_workspace_but_its_output_even_while_it_runs() {
        let case = Case::new("root");
        for out_path in ["notes/essay.pdf", "essay.pdf"] {
            let changed = changes_during(&case.root, || {
                case.export(out_path, "pdf", ESSAY).unwrap();
            });
            assert_eq!(changed.into_iter().collect::<Vec<_>>(), [out_path]);
        }
        let old_route = Case::new("ro:ot");
        let changed = changes_during(&old_route.root, || {
            old_route.export("notes/essay.pdf", "pdf", ESSAY).unwrap();
        });
        assert!(changed.iter().any(|path| path.starts_with("media-")), "{changed:?}");
    }

    #[test]
    fn a_format_that_makes_a_pdf_by_its_extension_also_stays_out_of_the_workspace() {
        let case = Case::new("root");
        set_mode(&case.root, 0o555);
        case.export("notes/essay.pdf", "typst", ESSAY).unwrap();
        assert_eq!(images_in(&case.root.join("notes/essay.pdf")), 2);
        assert_eq!(route_of(&case.request("a.PDF", "typst", ""), None).1, Some(case.temp.as_path()));
        assert_eq!(route_of(&case.request("a.typ", "typst", ""), None).1, None);
    }

    #[test]
    fn the_other_formats_keep_their_argv_and_run_in_the_workspace_root() {
        let case = Case::new("root");
        for (format, extra) in [("docx", None), ("html", Some("--embed-resources")), ("epub", None), ("odt", None)] {
            let out_path = format!("notes/essay.{format}");
            let (args, temp) = route_of(&case.request(&out_path, format, ESSAY), Some("essay"));
            let mut expected = vec![
                "-f", "gfm", "--standalone", "--resource-path=notes", "-o", &out_path, "--pdf-engine=typst", "-t", format,
            ];
            expected.extend(extra);
            expected.extend(["--metadata", "title=essay"]);
            assert_eq!(args, expected);
            assert_eq!(temp, None);
            // The output's address and the second image are both found from the root only.
            assert_eq!(case.export(&out_path, format, ESSAY).unwrap().warning, None, "{format}");
            assert!(case.root.join(&out_path).exists(), "{format}");
        }
    }

    #[test]
    fn a_pdf_export_names_the_documents_folder_and_then_the_root_and_keeps_the_engines_bare_name() {
        let case = Case::new("root");
        let root = case.root.to_str().unwrap();
        let (args, temp) = route_of(&case.request("notes/essay.pdf", "pdf", ESSAY), None);
        assert_eq!(args[3], format!("--resource-path={root}/notes:{root}"));
        assert_eq!(args[4..7], ["-o".to_string(), format!("{root}/notes/essay.pdf"), "--pdf-engine=typst".to_string()]);
        assert_eq!(temp, Some(case.temp.as_path()));
        let top = ExportRequest { path: "essay.md", ..case.request("essay.pdf", "pdf", ESSAY) };
        assert_eq!(route_of(&top, None).0[3], format!("--resource-path={root}:{root}"));
    }

    #[test]
    fn a_workspace_with_the_list_separator_in_its_path_keeps_the_old_route_and_both_images() {
        let case = Case::new("ro:ot");
        let (args, temp) = route_of(&case.request("notes/essay.pdf", "pdf", ESSAY), None);
        assert_eq!(args[3..6], ["--resource-path=notes", "-o", "notes/essay.pdf"]);
        assert_eq!(temp, None);
        let mut expected = tree(&case.root);
        case.export("notes/essay.pdf", "pdf", ESSAY).unwrap();
        assert_eq!(images_in(&case.root.join("notes/essay.pdf")), 2);
        expected.push("notes/essay.pdf".to_string());
        expected.sort();
        assert_eq!(tree(&case.root), expected);
    }

    #[test]
    fn a_pdf_pandoc_cannot_make_leaves_no_folder_no_process_and_the_earlier_output() {
        let case = Case::new("root");
        let whole = std::fs::read(case.root.join("notes/beside.png")).unwrap();
        std::fs::write(case.root.join("notes/beside.png"), &whole[..whole.len() / 2]).unwrap();
        case.write_earlier_output();
        let before = tree(&case.root);
        // Slow, so that its process id can be read; typst then refuses the image. Only pandoc's id is
        // waited for: typst can refuse and be gone between two looks, and its message below shows it ran.
        let (task, pid) = case.start_until(slow_essay(), "no pandoc process was listed", |_| true);
        let error = tauri::async_runtime::block_on(task).unwrap().unwrap_err();
        assert!(matches!(&error, ExportError::Pandoc { code: Some(43), stderr } if stderr.contains("decode")), "{error:?}");
        case.assert_nothing_happened(&before);
        assert_eq!(live_in_group(pid), Vec::<String>::new());
    }

    #[test]
    fn a_pandoc_that_cannot_start_leaves_no_folder_and_the_earlier_output() {
        let case = Case::new("root");
        case.write_earlier_output();
        let before = tree(&case.root);
        let command = Command::new(case.base.join("no-such-pandoc"));
        let run = run_command(case.app.handle(), command, "notes/essay.pdf", ESSAY, Some(&case.temp));
        let error = tauri::async_runtime::block_on(run).unwrap_err();
        assert!(matches!(error, ExportError::Spawn(_)), "{error:?}");
        assert_eq!(case.app.state::<Exports>().process_ids(), Vec::<u32>::new());
        case.assert_nothing_happened(&before);
    }

    #[test]
    fn a_dropped_export_ends_pandoc_and_typst_and_removes_the_folder() {
        for root_name in ["root", "ro:ot"] {
            let case = Case::new(root_name);
            case.write_earlier_output();
            let before = tree(&case.root);
            let (task, pid) = case.start(longer_essay());
            // The old route works in the workspace itself; the new one in a folder of its own.
            assert_eq!(tree(&case.temp).is_empty(), root_name == "ro:ot");
            task.abort();
            assert!(tauri::async_runtime::block_on(task).is_err(), "the export finished before it was dropped");
            assert_group_ends(pid);
            case.assert_nothing_happened(&before);
        }
    }

    /// The real event: the last window goes, the runtime raises `Exit`, and the plugin
    /// `crate::configure` registers answers it. Nothing drops the export's own future here.
    #[test]
    fn closing_the_app_during_an_export_ends_pandoc_and_typst_and_removes_the_folder() {
        let mut case = Case::new("root");
        case.write_earlier_output();
        let before = tree(&case.root);
        let (task, pid) = case.start(longer_essay());
        let spare = crate::configure(tauri::test::mock_builder()).build(crate::context()).unwrap();
        let app = std::mem::replace(&mut case.app, spare);
        app.run_return(|app, event| {
            if let tauri::RunEvent::Ready = event {
                for window in app.webview_windows().values() {
                    window.destroy().unwrap();
                }
            }
        });
        assert_group_ends(pid);
        case.assert_nothing_happened(&before);
        assert!(tauri::async_runtime::block_on(task).unwrap().is_err());
    }

    #[test]
    fn the_next_export_of_any_format_removes_a_folder_a_crash_left() {
        let case = Case::new("root");
        for format in ["pdf", "docx"] {
            let (stale, other) = (case.temp.join(format!("{PREFIX}1-2-3")), case.temp.join("essaydown-other"));
            for folder in [&stale, &other] {
                std::fs::create_dir_all(folder.join("media-1")).unwrap();
            }
            case.export(&format!("notes/essay.{format}"), format, ESSAY).unwrap();
            assert_eq!(tree(&case.temp), ["essaydown-other", "essaydown-other/media-1"], "{format}");
        }
    }

    #[test]
    fn an_output_folder_that_cannot_be_written_is_its_own_error_in_every_format() {
        let case = Case::new("root");
        for (folder, name) in [(case.root.join("notes"), "notes"), (case.root.clone(), ".")] {
            for format in ["docx", "html", "pdf", "epub", "odt"] {
                std::fs::write(folder.join(format!("old.{format}")), EARLIER).unwrap();
            }
            set_mode(&folder, 0o555);
            let before = tree(&case.root);
            for format in ["docx", "html", "pdf", "epub", "odt"] {
                for file in ["old", "new"] {
                    let out_path = if name == "." { format!("{file}.{format}") } else { format!("{name}/{file}.{format}") };
                    let error = case.export(&out_path, format, ESSAY).unwrap_err();
                    assert!(matches!(&error, ExportError::OutputFolder(at) if at == name), "{out_path}: {error:?}");
                }
                assert_eq!(std::fs::read_to_string(folder.join(format!("old.{format}"))).unwrap(), EARLIER);
            }
            assert_eq!(tree(&case.root), before);
            set_mode(&folder, 0o755);
        }
    }

    /// The folder can be written and the file in it cannot: only pandoc's own refusal tells.
    #[test]
    fn an_output_file_that_cannot_be_replaced_is_the_same_error() {
        let case = Case::new("root");
        case.write_earlier_output();
        set_mode(&case.root.join("notes/essay.pdf"), 0o444);
        let before = tree(&case.root);
        for format in ["pdf", "docx"] {
            // The docx writer under a .pdf name is refused by pandoc itself, so it gets its own file.
            let out_path = format!("notes/essay.{format}");
            if format == "docx" {
                std::fs::write(case.root.join(&out_path), EARLIER).unwrap();
                set_mode(&case.root.join(&out_path), 0o444);
            }
            let error = case.export(&out_path, format, ESSAY).unwrap_err();
            assert!(matches!(&error, ExportError::OutputFolder(at) if at == "notes"), "{error:?}");
            assert_eq!(std::fs::read_to_string(case.root.join(&out_path)).unwrap(), EARLIER);
        }
        std::fs::remove_file(case.root.join("notes/essay.docx")).unwrap();
        case.assert_nothing_happened(&before);
    }

    #[test]
    fn only_a_refused_output_is_read_as_one() {
        assert!(is_output_refused("pandoc: a.pdf: withBinaryFile: permission denied (Permission denied)"));
        assert!(is_output_refused("pandoc: a: createDirectory: permission denied (Read-only file system)"));
        assert!(!is_output_refused("[WARNING] Could not fetch resource permission denied.png"));
        assert!(!is_output_refused("pandoc: a: withBinaryFile: resource exhausted (No space left on device)"));
    }
}
