//! A program that is not one of the export's own works in the export's folder while the export ends
//! (DECISIONS #082, #083). Only Windows refuses to remove such a folder, so only there do these tests
//! tell a good limit from a bad one; elsewhere they pass whatever the limit.
//!
//! This file uses only `Exports` (`default`, `start`, `end_all`) and the drop of what `start` returns,
//! so that it also compiles against the `export_process.rs` from before the fix.

use crate::export_process::Exports;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{channel, Sender};
use std::thread::JoinHandle;
use std::time::Duration;

/// A program that does nothing for a minute, longer than any test here.
fn idle_program() -> Command {
    let (program, arguments): (_, &[&str]) =
        if cfg!(windows) { ("ping", &["-n", "60", "127.0.0.1"]) } else { ("sleep", &["60"]) };
    let mut command = Command::new(program);
    command.args(arguments);
    command
}

/// The test's own temporary folder.
struct Temp(PathBuf);

impl Temp {
    fn new(name: &str) -> Temp {
        let since = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap();
        let path = std::env::temp_dir()
            .join(format!("essaydown-close-{name}-{}-{}", std::process::id(), since.as_nanos()));
        std::fs::create_dir_all(&path).unwrap();
        Temp(path)
    }

    /// The working folder of the one export started here.
    fn work_folder(&self) -> PathBuf {
        let mut entries = std::fs::read_dir(&self.0).unwrap();
        let folder = entries.next().expect("the export has no folder").unwrap().path();
        assert!(entries.next().is_none(), "more than the export's folder");
        folder
    }
}

impl Drop for Temp {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// A program this test started, with the export's folder as its current directory.
struct Visitor {
    send_away: Sender<()>,
    stay: JoinHandle<bool>,
}

impl Visitor {
    /// Leaves after `stay`, or when sent away before that.
    fn enter(folder: &Path, stay: Duration) -> Visitor {
        let mut command = idle_program();
        command.current_dir(folder).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
        let mut program: Child = command.spawn().unwrap();
        let (send_away, sent_away) = channel();
        let stay = std::thread::spawn(move || {
            let early = sent_away.recv_timeout(stay).is_ok();
            let ran = matches!(program.try_wait(), Ok(None));
            let _ = program.kill();
            let _ = program.wait();
            assert!(ran, "the program ended by itself");
            early
        });
        Visitor { send_away, stay }
    }

    /// Whether the program was still in the folder when this was called.
    fn send_away(self) -> bool {
        let _ = self.send_away.send(());
        self.stay.join().unwrap()
    }
}

#[test]
fn closing_the_app_removes_the_folder_of_an_export_another_program_is_still_in() {
    let temp = Temp::new("all");
    let exports = Exports::default();
    let _started = exports.start(idle_program(), Some(&temp.0)).unwrap();
    let folder = temp.work_folder();
    // Between 2 and 3 s, nearer to 3: the old code gave up about 1 s after the export's process ended.
    let visitor = Visitor::enter(&folder, Duration::from_millis(2800));
    exports.end_all();
    let left = folder.exists();
    visitor.send_away();
    assert!(!left, "the folder is still there after the app closed");
}

#[test]
fn an_export_that_ends_does_not_wait_for_another_program_in_its_folder() {
    let temp = Temp::new("one");
    let exports = Exports::default();
    let started = exports.start(idle_program(), Some(&temp.0)).unwrap();
    // Less than the 10 s of a closing app, which would wait until the program is gone.
    let visitor = Visitor::enter(&temp.work_folder(), Duration::from_secs(6));
    drop(started);
    assert!(visitor.send_away(), "the export ended only after the other program had");
}
