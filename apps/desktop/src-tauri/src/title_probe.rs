//! Which title pandoc reads (task 6.13): before an export, the same bundled pandoc converts the same
//! bytes to its JSON tree (`-f gfm -t json`) and `.meta.title` is read from it, so no YAML rule is
//! guessed in this app. The probe is a help, never a condition: when it cannot answer, the export
//! goes ahead as it did before the probe existed ([`TitleRead::Unknown`]). The one answer that stops
//! an export is pandoc refusing the front matter, because the export itself would fail on it too.

use std::io::{Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::Value;
use tauri::{AppHandle, Runtime};

use crate::export::ChildEnv;
use crate::tools;

/// How long the probe may run before it is killed. A real essay takes well under a second; the rest
/// is room for a slow first start of a large binary (a virus scanner, a cold disk).
pub(crate) const PROBE_BOUND: Duration = Duration::from_secs(10);

/// A longer title is not put on a command line (Windows allows about 32,000 characters in all, and
/// an indentation slip can make a block title swallow the essay): the read counts as `Unknown`.
const MAX_TITLE_BYTES: usize = 4096;

/// pandoc's exit code for input it cannot parse, and its words when that input is the front matter.
const PARSE_ERROR: i32 = 64;
const YAML_ERROR: &str = "Error parsing YAML metadata";

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum TitleRead {
    /// No title, or one with no text: the file's own name is the title.
    Absent,
    /// A title pandoc uses as it stands; nothing is sent.
    Own,
    /// A block title (`title: |`), whose paragraph markup breaks an EPUB's title page: its text, on
    /// one line, is sent instead.
    Block(String),
    /// pandoc cannot read the front matter; its own words.
    FrontMatterUnreadable(String),
    /// The probe gave no answer.
    Unknown,
}

/// The probe's command: the bundled pandoc, in the export's own directory and environment. It is a
/// `std` command, not the shell plugin's, because that one closes stdin only by dropping the handle
/// that can also kill the process.
pub(crate) fn command<R: Runtime>(app: &AppHandle<R>, root: &Path, env: &ChildEnv) -> Option<Command> {
    let pandoc = tools::pandoc(app).ok()?;
    let mut command: Command = pandoc.args(["-f", "gfm", "-t", "json"]).current_dir(root).into();
    env.apply(&mut command);
    Some(command)
}

/// Runs `command` on `contents` for at most `bound`. Blocking: call it off the async runtime.
pub(crate) fn read_title(command: Command, contents: String, bound: Duration) -> TitleRead {
    match run_bounded(command, contents, bound) {
        Some((code, stdout, stderr)) => classify(code, &stdout, &String::from_utf8_lossy(&stderr)),
        None => TitleRead::Unknown,
    }
}

/// The exit code, stdout and stderr, or `None` when the process could not start or was still running
/// at `bound`. The child is held until it has ended, by itself or by the kill, and is always waited
/// for, so nothing is left behind.
fn run_bounded(mut command: Command, input: String, bound: Duration) -> Option<(Option<i32>, Vec<u8>, Vec<u8>)> {
    let mut child = command.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).spawn().ok()?;
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    // Three threads, so that a full pipe in one direction never blocks the others or the bound.
    // Dropping stdin at the end of the first is pandoc's end of file; a write that fails means the
    // process ended early, which its exit code reports.
    std::thread::spawn(move || stdin.map(|mut pipe| pipe.write_all(input.as_bytes())));
    let stdout = std::thread::spawn(move || read_all(stdout));
    let stderr = std::thread::spawn(move || read_all(stderr));

    let deadline = Instant::now() + bound;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(5)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    };
    Some((status.code(), stdout.join().ok()?, stderr.join().ok()?))
}

fn read_all(pipe: Option<impl Read>) -> Vec<u8> {
    let mut bytes = Vec::new();
    if let Some(mut pipe) = pipe {
        let _ = pipe.read_to_end(&mut bytes);
    }
    bytes
}

/// The one part of pandoc's JSON this app reads. `meta` is required, so other JSON is no answer.
#[derive(serde::Deserialize)]
struct Document {
    meta: serde_json::Map<String, Value>,
}

fn classify(code: Option<i32>, stdout: &[u8], stderr: &str) -> TitleRead {
    if code == Some(PARSE_ERROR) && stderr.contains(YAML_ERROR) {
        return TitleRead::FrontMatterUnreadable(stderr.trim().to_string());
    }
    if code != Some(0) {
        return TitleRead::Unknown;
    }
    let Ok(document) = serde_json::from_slice::<Document>(stdout) else {
        return TitleRead::Unknown;
    };
    let Some(title) = document.meta.get("title") else {
        return TitleRead::Absent;
    };
    let text = one_line(title);
    if text.trim().is_empty() {
        TitleRead::Absent
    } else if title["t"] != "MetaBlocks" {
        TitleRead::Own
    } else if text.len() > MAX_TITLE_BYTES {
        TitleRead::Unknown
    } else {
        TitleRead::Block(text)
    }
}

/// The text of a pandoc value on one line: every run of white space or control characters (a NUL
/// cannot go on a command line) becomes one space. A no-break space is a character of the title and
/// stays.
fn one_line(value: &Value) -> String {
    let mut text = String::new();
    push_text(value, &mut text);
    text.split(|c: char| c == ' ' || c.is_control() || c == '\u{2028}' || c == '\u{2029}')
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ")
}

/// The characters a reader would see, as pandoc itself makes `dc:title` from a value: markup is
/// dropped, and so are raw HTML and footnotes. Strings that are not text (raw HTML, a link's address,
/// an attribute) are only ever reached as bare strings, which add nothing.
///
/// `MetaBool` (`title: true`) adds nothing either: pandoc has no text for it where a title is
/// needed, so an EPUB gets an empty link in its contents (epubcheck RSC-005).
fn push_text(value: &Value, text: &mut String) {
    match value {
        Value::Array(items) => items.iter().for_each(|item| push_text(item, text)),
        Value::Object(node) => {
            let content = node.get("c").unwrap_or(&Value::Null);
            match node.get("t").and_then(Value::as_str) {
                Some("Str" | "MetaString") => text.push_str(content.as_str().unwrap_or_default()),
                // [attributes or kind, text]
                Some("Code" | "Math") => text.push_str(content[1].as_str().unwrap_or_default()),
                Some("CodeBlock") => {
                    text.push_str(content[1].as_str().unwrap_or_default());
                    text.push(' ');
                }
                Some("Space" | "SoftBreak" | "LineBreak") => text.push(' '),
                Some("Note") => {}
                Some("MetaMap") => content.as_object().into_iter().flat_map(|map| map.values()).for_each(|item| {
                    push_text(item, text);
                    text.push(' ');
                }),
                // Every other node is its children; the ones that end a line of text end a word too.
                Some(kind) => {
                    push_text(content, text);
                    if matches!(kind, "Para" | "Plain" | "Header" | "MetaInlines") {
                        text.push(' ');
                    }
                }
                None => {}
            }
        }
        _ => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The probe starts pandoc with the same environment the export does (task 6.22).
    #[test]
    fn the_probe_is_started_without_a_lang_that_names_no_language() {
        let app = crate::configure(tauri::test::mock_builder()).build(crate::context()).unwrap();
        for (given, passed) in [("C.UTF-8", None), ("fr_FR.UTF-8", Some("fr_FR.UTF-8"))] {
            let env = ChildEnv { path: "tools".into(), lang: Some(given.into()) };
            let command = command(app.handle(), Path::new("."), &env).unwrap();
            let lang = command.get_envs().find(|(name, _)| *name == "LANG").map(|(_, value)| value);
            assert_eq!(lang, Some(passed.map(std::ffi::OsStr::new)), "{given}");
        }
    }

    fn blocks(blocks: &str) -> Vec<u8> {
        format!(r#"{{"meta":{{"title":{{"t":"MetaBlocks","c":[{blocks}]}}}},"blocks":[]}}"#).into_bytes()
    }

    #[test]
    fn only_exit_64_with_the_yaml_words_is_a_front_matter_error() {
        let words = "Error parsing YAML metadata at (line 1, column 1):\nYAML parse exception\n";
        assert_eq!(classify(Some(64), b"", words), TitleRead::FrontMatterUnreadable(words.trim().to_string()));
        assert_eq!(classify(Some(64), b"", "JSON parse error"), TitleRead::Unknown);
        assert_eq!(classify(Some(1), b"", words), TitleRead::Unknown);
        assert_eq!(classify(None, b"", words), TitleRead::Unknown);
    }

    #[test]
    fn a_document_from_a_run_that_failed_is_no_answer() {
        for code in [Some(1), Some(64), None] {
            assert_eq!(classify(code, br#"{"meta":{},"blocks":[]}"#, ""), TitleRead::Unknown);
        }
    }

    #[test]
    fn markup_raw_html_and_footnotes_add_no_text() {
        let title = blocks(concat!(
            r#"{"t":"Para","c":[{"t":"RawInline","c":["html","<b>"]},{"t":"Str","c":"A"},{"t":"RawInline","c":["html","</b>"]},"#,
            r#"{"t":"Note","c":[{"t":"Para","c":[{"t":"Str","c":"aside"}]}]},{"t":"Space"},"#,
            r#"{"t":"Link","c":[["id",["class"],[]],[{"t":"Strong","c":[{"t":"Str","c":"link"}]}],["address","tip"]]}]},"#,
            r#"{"t":"RawBlock","c":["html","<hr>"]},{"t":"CodeBlock","c":[["",[],[]],"x = 1\ny"]},{"t":"Plain","c":[{"t":"Str","c":"end"}]}"#,
        ));
        assert_eq!(classify(Some(0), &title, ""), TitleRead::Block("A link x = 1 y end".to_string()));
    }

    #[test]
    fn output_that_is_not_a_pandoc_document_is_no_answer() {
        for stdout in ["", "<p>hello</p>", "[]", "{}", r#"{"meta":[]}"#, r#"{"meta":{"title":"#] {
            assert_eq!(classify(Some(0), stdout.as_bytes(), ""), TitleRead::Unknown, "{stdout}");
        }
        assert_eq!(classify(Some(0), br#"{"meta":{},"blocks":[]}"#, ""), TitleRead::Absent);
    }

    #[test]
    fn a_document_nested_deeper_than_the_json_reader_recurses_is_still_read() {
        let deep = format!(r#"{{"blocks":{}{},"meta":{{}}}}"#, "[".repeat(5000), "]".repeat(5000));
        assert_eq!(classify(Some(0), deep.as_bytes(), ""), TitleRead::Absent);
    }

    #[test]
    fn control_characters_and_line_breaks_become_one_space_and_a_no_break_space_stays() {
        let title = blocks(r#"{"t":"Para","c":[{"t":"Str","c":"a\u0000b\u2028\u0001c"},{"t":"SoftBreak"},{"t":"Str","c":"d\u00a0e"}]}"#);
        assert_eq!(classify(Some(0), &title, ""), TitleRead::Block("a b c d\u{a0}e".to_string()));
    }

    #[test]
    fn a_block_title_too_long_for_a_command_line_is_no_answer() {
        let of = |length: usize| blocks(&format!(r#"{{"t":"Para","c":[{{"t":"Str","c":"{}"}}]}}"#, "a".repeat(length)));
        assert_eq!(classify(Some(0), &of(MAX_TITLE_BYTES), ""), TitleRead::Block("a".repeat(MAX_TITLE_BYTES)));
        assert_eq!(classify(Some(0), &of(MAX_TITLE_BYTES + 1), ""), TitleRead::Unknown);
    }
}
