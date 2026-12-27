//! Who owns an export's pandoc process and its working folder (task 6.14). Everything here is `std`
//! only.
//!
//! A PDF export runs in a folder of its own under the system's temporary folder, because pandoc
//! writes its working files into its working directory. [`Started`] owns the process and the folder:
//! however the export ends (it returns, fails, or is dropped), the process is ended first and the
//! folder removed after it. [`Exports`] lets the app do the same when it closes, since a process
//! exit drops nothing. A crash runs none of this, so each export begins with [`remove_stale`].

use std::fs::{DirBuilder, File, OpenOptions, TryLockError};
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStderr, ChildStdin, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// The name every working folder starts with, and no other folder of this app or its tests does.
pub(crate) const PREFIX: &str = "essaydown-pdf-work-";

/// Held locked for as long as the folder is in use. The system lets go of the lock when its holders
/// are gone, however they went, so a free lock means a folder nobody uses.
const LOCK: &str = "essaydown.lock";

/// How long [`remove`] keeps trying, 50 ms apart.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Limit {
    Tries(u32),
    Until(Instant),
}

/// About a second: a process killed a moment ago may still be finishing a write in the folder, and
/// on Windows a scanner may hold one of its files. Not longer, because an export's result is
/// returned only after its folder is removed.
const USUAL: Limit = Limit::Tries(20);

/// How long a closing app on Windows keeps trying, for all its exports together. Windows does not
/// remove a folder a process works in, `end_tree` waits for pandoc and not for its typst, and typst
/// was seen to outlive pandoc by more than a second (DECISIONS #082). No later moment of this app
/// would remove the folder, and nobody waits for a result.
const CLOSING_ON_WINDOWS: Duration = Duration::from_secs(10);

/// The limit for the folders of an app that closes, from `now` on.
fn closing_limit(windows: bool, now: Instant) -> Limit {
    if windows {
        Limit::Until(now + CLOSING_ON_WINDOWS)
    } else {
        USUAL
    }
}

/// The three POSIX calls `std` does not offer; it links the library they are in.
#[cfg(unix)]
mod posix {
    extern "C" {
        pub fn kill(pid: i32, signal: i32) -> i32;
        pub fn access(path: *const std::ffi::c_char, mode: i32) -> i32;
        pub fn geteuid() -> u32;
    }
    pub const SIGINT: i32 = 2;
    pub const SIGKILL: i32 = 9;
    /// `W_OK | X_OK`: what adding a file to a folder needs.
    pub const WRITE_AND_ENTER: i32 = 2 | 1;
}

/// A fresh private folder, removed when dropped.
pub(crate) struct WorkFolder {
    path: PathBuf,
    lock: Option<File>,
    /// For the removal on drop, the only one a folder gets.
    limit: Limit,
}

impl WorkFolder {
    pub(crate) fn create(temp: &Path) -> io::Result<WorkFolder> {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        // Another export's `remove_stale` can take a folder between its creation and its lock; that
        // folder is given up and the next name tried.
        for _ in 0..100 {
            let since = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default();
            let count = COUNTER.fetch_add(1, Ordering::Relaxed);
            let path = temp.join(format!("{PREFIX}{}-{}-{count}", std::process::id(), since.as_nanos()));
            match create_private(&path) {
                Err(e) if e.kind() == io::ErrorKind::AlreadyExists => continue,
                created => created?,
            }
            let mut folder = WorkFolder { path, lock: None, limit: USUAL };
            let lock = match File::create(folder.path.join(LOCK)) {
                Err(e) if e.kind() == io::ErrorKind::NotFound => continue,
                opened => opened?,
            };
            match lock.try_lock() {
                Err(TryLockError::WouldBlock) => continue,
                // A file system without locks: `remove_stale` cannot lock there either, and leaves
                // the folder alone.
                Ok(()) | Err(TryLockError::Error(_)) => {}
            }
            if folder.path.join(LOCK).exists() {
                folder.lock = Some(lock);
                return Ok(folder);
            }
        }
        Err(io::Error::other("no working folder could be made"))
    }

    pub(crate) fn path(&self) -> &Path {
        &self.path
    }
}

fn create_private(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    return std::os::unix::fs::DirBuilderExt::mode(&mut DirBuilder::new(), 0o700).create(path);
    // The temporary folder is already the user's own on Windows.
    #[cfg(not(unix))]
    DirBuilder::new().create(path)
}

impl Drop for WorkFolder {
    fn drop(&mut self) {
        // Closed first: Windows does not remove a folder with an open file in it.
        self.lock = None;
        remove(&self.path, self.limit);
    }
}

/// Removes a folder, trying again until `limit`; always tries once.
fn remove(path: &Path, limit: Limit) {
    #[cfg(test)]
    tests::note_removal(path, limit);
    let mut tries = 0;
    loop {
        match std::fs::remove_dir_all(path) {
            Ok(()) => return,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return,
            Err(_) => std::thread::sleep(Duration::from_millis(50)),
        }
        tries += 1;
        let over = match limit {
            Limit::Tries(most) => tries >= most,
            Limit::Until(end) => Instant::now() >= end,
        };
        if over {
            return;
        }
    }
}

/// Removes the working folders in `temp` that a crash left behind: this app's prefix, this user's
/// own, a real folder and not a link, and its lock free.
pub(crate) fn remove_stale(temp: &Path) {
    let Ok(entries) = std::fs::read_dir(temp) else { return };
    for entry in entries.flatten() {
        if !entry.file_name().to_string_lossy().starts_with(PREFIX) {
            continue;
        }
        let Ok(metadata) = entry.metadata() else { continue };
        if !metadata.is_dir() {
            continue;
        }
        #[cfg(unix)]
        // SAFETY: `geteuid` takes nothing and cannot fail.
        if std::os::unix::fs::MetadataExt::uid(&metadata) != unsafe { posix::geteuid() } {
            continue;
        }
        let path = entry.path();
        // Created when missing: a crash can come between the folder and its lock.
        let lock = OpenOptions::new().write(true).create(true).truncate(false).open(path.join(LOCK));
        let Ok(lock) = lock else { continue };
        if lock.try_lock().is_err() {
            continue;
        }
        // Windows gives the lock back when the app is gone, although a pandoc it left may still be
        // running there. A folder a process works in cannot be renamed on Windows, so that decides.
        #[cfg(windows)]
        let path = {
            drop(lock);
            let mut claimed = path.clone().into_os_string();
            claimed.push("-old");
            if std::fs::rename(&path, &claimed).is_err() {
                continue;
            }
            PathBuf::from(claimed)
        };
        remove(&path, USUAL);
    }
}

/// A process and its working folder; `None` once ended.
struct Run {
    child: Option<Child>,
    folder: Option<WorkFolder>,
}

impl Run {
    /// Ends the process if it still runs, then removes the folder. Doing it twice does nothing.
    fn end(&mut self) {
        self.end_process();
        self.folder = None;
    }

    fn end_process(&mut self) {
        if let Some(child) = self.child.take() {
            end_tree(child);
        }
    }

    fn remove_folder(&mut self, limit: Limit) {
        if let Some(mut folder) = self.folder.take() {
            folder.limit = limit;
        }
    }
}

/// Ends pandoc and the typst it started, and waits for pandoc.
#[cfg(unix)]
fn end_tree(mut child: Child) {
    // The process leads its own group (`Exports::start`), and typst is in it.
    let group = -(child.id() as i32);
    // An interrupt first: pandoc then removes its own working files, which matters on the route that
    // still runs in the workspace. It ends in a few milliseconds; the kill is for when it does not.
    // SAFETY: `kill` takes two integers and touches no memory of this process.
    unsafe { posix::kill(group, posix::SIGINT) };
    for _ in 0..200 {
        if !matches!(child.try_wait(), Ok(None)) {
            break;
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    unsafe { posix::kill(group, posix::SIGKILL) };
    let _ = child.wait();
}

#[cfg(windows)]
fn end_tree(mut child: Child) {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    // Windows has no process groups to kill; `taskkill /T` ends a process and those it started.
    let system = std::env::var_os("SystemRoot").unwrap_or_else(|| "C:\\Windows".into());
    let _ = Command::new(Path::new(&system).join("System32").join("taskkill.exe"))
        .args(["/T", "/F", "/PID", &child.id().to_string()])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .status();
    let _ = child.kill();
    let _ = child.wait();
}

#[derive(Default)]
struct Registry {
    closing: bool,
    runs: Vec<Arc<Mutex<Run>>>,
}

/// The exports that are running. Managed by the app, which calls [`Exports::end_all`] as it closes.
#[derive(Default)]
pub(crate) struct Exports(Mutex<Registry>);

impl Exports {
    /// Starts `command`, in `folder` when there is one and in the directory it already has when not.
    /// When it cannot start, the folder is gone by the time the error is returned.
    pub(crate) fn start(&self, mut command: Command, temp: Option<&Path>) -> io::Result<Started<'_>> {
        // Held from before the folder exists until the run is listed, so a closing app never misses one.
        let mut registry = self.0.lock().unwrap();
        if registry.closing {
            return Err(io::Error::other("the app is closing"));
        }
        let folder = temp.map(WorkFolder::create).transpose()?;
        command.stdin(Stdio::piped()).stdout(Stdio::null()).stderr(Stdio::piped());
        if let Some(folder) = &folder {
            command.current_dir(folder.path());
            // pandoc writes nothing here (its output is a file). It holds the locked file open, so
            // on unix the folder stays in use for as long as pandoc lives, even if this app crashes.
            if let Some(lock) = &folder.lock {
                command.stdout(lock.try_clone()?);
            }
        }
        #[cfg(unix)]
        std::os::unix::process::CommandExt::process_group(&mut command, 0);
        let mut child = command.spawn()?;
        let stdin = child.stdin.take();
        let stderr = child.stderr.take();
        let run = Arc::new(Mutex::new(Run { child: Some(child), folder }));
        registry.runs.push(run.clone());
        Ok(Started { exports: self, run, stdin, stderr })
    }

    /// Ends every running export and lets no other start. For the closing app: see `closing_limit`.
    pub(crate) fn end_all(&self) {
        self.end_all_on(cfg!(windows));
    }

    fn end_all_on(&self, windows: bool) {
        let mut registry = self.0.lock().unwrap();
        registry.closing = true;
        // All processes first, so that a folder that stays cannot use up the shared time while
        // another export still runs. The locks are held throughout: an export that sees its process
        // gone would otherwise remove its folder itself, with the usual limit.
        let mut runs: Vec<_> = registry.runs.iter().map(|run| run.lock().unwrap()).collect();
        for run in &mut runs {
            run.end_process();
        }
        let limit = closing_limit(windows, Instant::now());
        for run in &mut runs {
            run.remove_folder(limit);
        }
    }

    /// The running processes' ids.
    #[cfg(all(test, unix))]
    pub(crate) fn process_ids(&self) -> Vec<u32> {
        let registry = self.0.lock().unwrap();
        registry.runs.iter().filter_map(|run| run.lock().unwrap().child.as_ref().map(Child::id)).collect()
    }
}

/// A started export. Dropping it ends the process, then removes the folder.
pub(crate) struct Started<'a> {
    exports: &'a Exports,
    run: Arc<Mutex<Run>>,
    pub(crate) stdin: Option<ChildStdin>,
    pub(crate) stderr: Option<ChildStderr>,
}

impl Started<'_> {
    pub(crate) fn waiter(&self) -> Waiter {
        Waiter(self.run.clone())
    }
}

impl Drop for Started<'_> {
    fn drop(&mut self) {
        self.run.lock().unwrap().end();
        self.exports.0.lock().unwrap().runs.retain(|run| !Arc::ptr_eq(run, &self.run));
    }
}

/// Waits for the process from another thread, without keeping it alive or stopping `end`.
pub(crate) struct Waiter(Arc<Mutex<Run>>);

impl Waiter {
    /// Blocking. An error when the export was ended from outside.
    pub(crate) fn wait(&self) -> io::Result<ExitStatus> {
        loop {
            {
                let mut run = self.0.lock().unwrap();
                let Some(child) = run.child.as_mut() else {
                    return Err(io::Error::other("the export was stopped"));
                };
                if let Some(status) = child.try_wait()? {
                    // Killed by something else, pandoc did not wait for its typst: end that too.
                    if status.code().is_some() {
                        run.child = None;
                    } else {
                        run.end();
                    }
                    return Ok(status);
                }
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}

/// Whether a file can be added to `output`'s folder, or, when that does not exist yet, to the
/// nearest one that does (pandoc makes the folders in between). Asked without writing anything. On
/// Windows only an attempt can tell, so there it is always `true` and pandoc's own refusal decides.
#[cfg(unix)]
pub(crate) fn folder_is_writable(output: &Path) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Some(folder) = output.ancestors().skip(1).find(|folder| folder.exists()) else { return true };
    let Ok(folder) = std::ffi::CString::new(folder.as_os_str().as_bytes()) else { return true };
    // SAFETY: `folder` is a NUL-terminated string that outlives the call.
    unsafe { posix::access(folder.as_ptr(), posix::WRITE_AND_ENTER) == 0 }
}

#[cfg(not(unix))]
pub(crate) fn folder_is_writable(_output: &Path) -> bool {
    true
}

/// What the platform puts between the folders of a search path; pandoc splits `--resource-path` on
/// it (filepath's `splitSearchPath`), and there is no way to write it as part of a folder's name.
const LIST_SEPARATOR: char = if cfg!(windows) { ';' } else { ':' };

/// `--resource-path` for a pandoc that does not run in the workspace: `folders` in order. `None` when
/// a name cannot be put in the list.
pub(crate) fn search_path(folders: &[&str]) -> Option<String> {
    if folders.iter().any(|folder| folder.contains(LIST_SEPARATOR)) {
        return None;
    }
    Some(folders.join(&LIST_SEPARATOR.to_string()))
}

/// An absolute path as pandoc's command line can carry it. `None` when it cannot: a name that is not
/// Unicode, or a Windows path with no plain spelling.
pub(crate) fn plain_path(path: &Path) -> Option<String> {
    let text = path.to_str()?;
    #[cfg(windows)]
    return without_verbatim_prefix(text);
    #[cfg(not(windows))]
    Some(text.to_string())
}

/// `canonicalize` on Windows answers `\\?\C:\essays`, and Windows takes such a path literally: `/`
/// does not separate folders in it and `..` does not go up. pandoc joins an image's address to the
/// folder as it stands, and its runtime passes a `\\?\` path on unchanged (GHC `utils/fs/fs.c`,
/// `create_device_name`), so `\\?\C:\essays\assets/a.png` is not found. The plain spelling is.
#[cfg(any(windows, test))]
fn without_verbatim_prefix(path: &str) -> Option<String> {
    let Some(rest) = path.strip_prefix(r"\\?\") else { return Some(path.to_string()) };
    if let Some(share) = rest.strip_prefix(r"UNC\") {
        return Some(format!(r"\\{share}"));
    }
    let drive = rest.as_bytes();
    let is_drive = drive.len() >= 3 && drive[0].is_ascii_alphabetic() && &drive[1..3] == br":\";
    is_drive.then(|| rest.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A temporary folder of the test's own, so what it lists is only its own.
    struct Temp(PathBuf);

    impl Temp {
        fn new(name: &str) -> Temp {
            let since = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap();
            let path = std::env::temp_dir()
                .join(format!("essaydown-process-{name}-{}-{}", std::process::id(), since.as_nanos()));
            std::fs::create_dir_all(&path).unwrap();
            Temp(path.canonicalize().unwrap())
        }

        fn names(&self) -> Vec<String> {
            let entries = std::fs::read_dir(&self.0).unwrap();
            let mut names: Vec<_> =
                entries.map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned()).collect();
            names.sort();
            names
        }
    }

    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    thread_local! {
        static REMOVALS: std::cell::RefCell<Vec<(PathBuf, Limit)>> = const { std::cell::RefCell::new(Vec::new()) };
    }

    /// Called by `remove`, on the thread of the test that led to it.
    pub(super) fn note_removal(path: &Path, limit: Limit) {
        REMOVALS.with_borrow_mut(|removals| removals.push((path.to_path_buf(), limit)));
    }

    /// The removals on this test's thread since the last call.
    fn removals() -> Vec<(PathBuf, Limit)> {
        REMOVALS.take()
    }

    /// A process that outlasts every test here unless it is ended.
    fn long_process() -> Command {
        let mut command = Command::new(if cfg!(windows) { "ping" } else { "sleep" });
        command.args(if cfg!(windows) { &["-n", "60", "127.0.0.1"][..] } else { &["60"] });
        command
    }

    /// In the plain spelling of `temp`, as the app has it.
    fn start_long<'a>(exports: &'a Exports, temp: &Temp) -> Started<'a> {
        let plain = plain_path(&temp.0).unwrap();
        exports.start(long_process(), Some(Path::new(&plain))).unwrap()
    }

    fn folder_of(started: &Started) -> PathBuf {
        started.run.lock().unwrap().folder.as_ref().unwrap().path().to_path_buf()
    }

    /// Keeps `folder` from being removed until dropped.
    struct Hold {
        #[cfg(unix)]
        shut: PathBuf,
        #[cfg(windows)]
        _open: File,
    }

    impl Hold {
        /// A file in a subfolder nobody may change.
        #[cfg(unix)]
        fn new(folder: &Path) -> Hold {
            use std::os::unix::fs::PermissionsExt;
            let shut = folder.join("shut");
            std::fs::create_dir(&shut).unwrap();
            std::fs::write(shut.join("a.png"), "x").unwrap();
            std::fs::set_permissions(&shut, std::fs::Permissions::from_mode(0o555)).unwrap();
            Hold { shut }
        }

        /// A file opened without sharing.
        #[cfg(windows)]
        fn new(folder: &Path) -> Hold {
            use std::os::windows::fs::OpenOptionsExt;
            let mut options = OpenOptions::new();
            Hold { _open: options.write(true).create(true).share_mode(0).open(folder.join("a.png")).unwrap() }
        }
    }

    #[cfg(unix)]
    impl Drop for Hold {
        fn drop(&mut self) {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&self.shut, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    #[test]
    fn a_removal_with_a_longer_limit_goes_on_until_the_folder_can_be_removed() {
        let temp = Temp::new("longer");
        let folder = temp.0.join("held");
        std::fs::create_dir(&folder).unwrap();
        let hold = Hold::new(&folder);
        // Longer than the usual tries last.
        let held = Duration::from_millis(1500);
        let begun = Instant::now();
        let release = std::thread::spawn(move || {
            std::thread::sleep(held);
            drop(hold);
        });
        remove(&folder, Limit::Until(begun + Duration::from_secs(30)));
        let took = begun.elapsed();
        release.join().unwrap();
        assert!(!folder.exists());
        assert!(took >= held, "removed while it was held, after {took:?}");
        assert!(took < Duration::from_secs(15), "went on after the folder could be removed: {took:?}");
    }

    #[test]
    fn a_removal_gives_up_at_its_limit() {
        let temp = Temp::new("limit");
        let folder = temp.0.join("held");
        std::fs::create_dir(&folder).unwrap();
        let hold = Hold::new(&folder);
        let limit = Duration::from_millis(1500);
        let begun = Instant::now();
        remove(&folder, Limit::Until(begun + limit));
        let took = begun.elapsed();
        assert!(folder.exists());
        assert!(took >= limit, "gave up early, after {took:?}");
        assert!(took < Duration::from_secs(15), "went on past its limit: {took:?}");
        drop(hold);
    }

    #[test]
    fn a_closing_app_has_ten_seconds_on_windows_and_the_usual_limit_elsewhere() {
        let now = Instant::now();
        assert_eq!(closing_limit(true, now), Limit::Until(now + Duration::from_secs(10)));
        assert_eq!(closing_limit(false, now), Limit::Tries(20));
        assert_eq!(USUAL, Limit::Tries(20));
    }

    #[test]
    fn route_end_all_uses_the_closing_limit_once_for_all_exports() {
        for windows in [true, false] {
            let temp = Temp::new("route-closing");
            let exports = Exports::default();
            let one = start_long(&exports, &temp);
            let two = start_long(&exports, &temp);
            let folders = [folder_of(&one), folder_of(&two)];
            removals();
            let before = Instant::now();
            exports.end_all_on(windows);
            let after = Instant::now();
            let done = removals();
            assert_eq!(done.iter().map(|(path, _)| path.clone()).collect::<Vec<_>>(), folders);
            assert_eq!(done[0].1, done[1].1, "each export got a limit of its own");
            match done[0].1 {
                Limit::Until(end) if windows => {
                    assert!((before + CLOSING_ON_WINDOWS..=after + CLOSING_ON_WINDOWS).contains(&end));
                }
                limit => assert!(!windows && limit == USUAL, "windows: {windows}, {limit:?}"),
            }
            assert_eq!(temp.names(), Vec::<String>::new());
        }
    }

    #[test]
    fn end_all_uses_the_limit_of_the_system_it_runs_on() {
        let temp = Temp::new("route-system");
        let exports = Exports::default();
        let _started = start_long(&exports, &temp);
        removals();
        exports.end_all();
        let done = removals();
        assert_eq!(done.len(), 1);
        assert_eq!(matches!(done[0].1, Limit::Until(_)), cfg!(windows));
    }

    #[test]
    fn a_folder_end_all_gave_up_on_is_not_tried_again() {
        let temp = Temp::new("one-round");
        let exports = Exports::default();
        let started = start_long(&exports, &temp);
        let folder = folder_of(&started);
        let hold = Hold::new(&folder);
        removals();
        exports.end_all_on(false);
        assert!(folder.exists(), "nothing held the folder");
        drop(started);
        assert_eq!(removals(), [(folder, USUAL)]);
        drop(hold);
    }

    #[test]
    fn route_remove_stale_uses_the_usual_limit() {
        let temp = Temp::new("route-stale");
        std::fs::create_dir(temp.0.join(format!("{PREFIX}1-1-0"))).unwrap();
        removals();
        remove_stale(&temp.0);
        assert_eq!(removals().iter().map(|(_, limit)| *limit).collect::<Vec<_>>(), [USUAL]);
        assert_eq!(temp.names(), Vec::<String>::new());
    }

    /// Unix only: on Windows a killed process has an exit code like any other, so `wait` leaves the
    /// folder to the drop of `Started` there.
    #[test]
    #[cfg(unix)]
    fn route_waiter_wait_uses_the_usual_limit_for_an_export_killed_from_outside() {
        let temp = Temp::new("route-waiter");
        let exports = Exports::default();
        let started = start_long(&exports, &temp);
        let folder = folder_of(&started);
        removals();
        // SAFETY: `kill` takes two integers and touches no memory of this process.
        unsafe { posix::kill(exports.process_ids()[0] as i32, posix::SIGKILL) };
        assert_eq!(started.waiter().wait().unwrap().code(), None);
        assert_eq!(removals(), [(folder, USUAL)]);
    }

    #[test]
    fn route_dropped_started_uses_the_usual_limit() {
        let temp = Temp::new("route-started");
        let exports = Exports::default();
        let started = start_long(&exports, &temp);
        let folder = folder_of(&started);
        removals();
        drop(started);
        assert_eq!(removals(), [(folder, USUAL)]);
    }

    #[test]
    fn route_dropped_work_folder_uses_the_usual_limit() {
        let temp = Temp::new("route-folder");
        let folder = WorkFolder::create(&temp.0).unwrap();
        let path = folder.path().to_path_buf();
        removals();
        drop(folder);
        assert_eq!(removals(), [(path, USUAL)]);
    }

    #[test]
    fn a_work_folder_is_new_private_and_removed_with_its_contents_when_dropped() {
        let temp = Temp::new("folder");
        let one = WorkFolder::create(&temp.0).unwrap();
        let two = WorkFolder::create(&temp.0).unwrap();
        assert_ne!(one.path(), two.path());
        assert!(temp.names().iter().all(|name| name.starts_with(PREFIX)));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(one.path()).unwrap().permissions().mode() & 0o777, 0o700);
        }
        std::fs::create_dir(one.path().join("media")).unwrap();
        std::fs::write(one.path().join("media").join("a.png"), "x").unwrap();
        drop(one);
        assert_eq!(temp.names(), [two.path().file_name().unwrap().to_str().unwrap()]);
        drop(two);
        assert_eq!(temp.names(), Vec::<String>::new());
    }

    #[test]
    fn remove_stale_takes_the_apps_abandoned_folders_and_nothing_else() {
        let temp = Temp::new("stale");
        // Left by a crash: with its lock file, and before it was made.
        for (name, file) in [("1-1-0", LOCK), ("1-1-1", "essay.typ")] {
            let folder = temp.0.join(format!("{PREFIX}{name}"));
            std::fs::create_dir_all(folder.join("media-1")).unwrap();
            std::fs::write(folder.join(file), "").unwrap();
        }
        std::fs::create_dir(temp.0.join(format!("{PREFIX}1-1-2"))).unwrap();
        let in_use = WorkFolder::create(&temp.0).unwrap();
        std::fs::write(in_use.path().join("essay.typ"), "x").unwrap();
        // Not the app's working folders.
        std::fs::create_dir(temp.0.join("essaydown-pdf")).unwrap();
        std::fs::create_dir(temp.0.join(format!("my-{PREFIX}1"))).unwrap();
        let file = format!("{PREFIX}a-file");
        std::fs::write(temp.0.join(&file), "x").unwrap();

        remove_stale(&temp.0);

        let name = in_use.path().file_name().unwrap().to_str().unwrap().to_string();
        let mut left = vec!["essaydown-pdf".to_string(), format!("my-{PREFIX}1"), file, name];
        left.sort();
        assert_eq!(temp.names(), left);
        assert!(in_use.path().join("essay.typ").exists());
    }

    #[test]
    #[cfg(unix)]
    fn remove_stale_does_not_follow_a_link_with_the_apps_name() {
        let temp = Temp::new("link");
        let target = temp.0.join("essays");
        std::fs::create_dir(&target).unwrap();
        std::fs::write(target.join("a.md"), "x").unwrap();
        std::os::unix::fs::symlink(&target, temp.0.join(format!("{PREFIX}link"))).unwrap();
        remove_stale(&temp.0);
        assert_eq!(std::fs::read_dir(&target).unwrap().count(), 1);
        assert_eq!(temp.names(), [format!("{PREFIX}link"), "essays".to_string()]);
    }

    /// The app crashed and its pandoc did not: the process still holds the lock it was given.
    #[test]
    #[cfg(unix)]
    fn a_folder_whose_app_crashed_is_in_use_until_its_process_ends() {
        let temp = Temp::new("orphan");
        let exports = Exports::default();
        let mut command = Command::new("sleep");
        command.arg("60");
        let started = exports.start(command, Some(&temp.0)).unwrap();
        // What a crash does to this app's side: its lock is closed, and nothing is removed.
        let mut folder = started.run.lock().unwrap().folder.take().unwrap();
        let path = folder.path().to_path_buf();
        folder.lock = None;
        std::mem::forget(folder);
        remove_stale(&temp.0);
        assert!(path.exists(), "a folder in use was removed");
        drop(started);
        // More than once: a process another test starts at this moment holds a copy of every open
        // file for an instant, this lock among them. A later export would take the folder.
        for _ in 0..200 {
            remove_stale(&temp.0);
            if !path.exists() {
                return;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        panic!("the folder is still there");
    }

    #[test]
    fn nothing_starts_once_the_app_is_closing_and_no_folder_is_made() {
        let temp = Temp::new("closing");
        let exports = Exports::default();
        exports.end_all();
        assert!(exports.start(Command::new("pandoc"), Some(&temp.0)).is_err());
        assert_eq!(temp.names(), Vec::<String>::new());
    }

    #[test]
    fn a_finished_export_is_no_longer_listed() {
        let exports = Exports::default();
        // The test binary, which only prints its list of tests.
        let mut command = Command::new(std::env::current_exe().unwrap());
        command.arg("--list");
        let started = exports.start(command, None).unwrap();
        assert_eq!(exports.0.lock().unwrap().runs.len(), 1);
        drop(started);
        assert_eq!(exports.0.lock().unwrap().runs.len(), 0);
    }

    #[test]
    #[cfg(unix)]
    fn a_folder_is_writable_by_its_permissions_or_by_those_of_the_nearest_one_that_exists() {
        use std::os::unix::fs::PermissionsExt;
        let temp = Temp::new("access");
        let (open, shut) = (temp.0.join("open"), temp.0.join("shut"));
        for folder in [&open, &shut] {
            std::fs::create_dir(folder).unwrap();
            std::fs::write(folder.join("old.pdf"), "x").unwrap();
        }
        std::fs::set_permissions(&shut, std::fs::Permissions::from_mode(0o555)).unwrap();
        for name in ["old.pdf", "new.pdf", "sub/deeper/new.pdf"] {
            assert!(folder_is_writable(&open.join(name)), "{name}");
            assert!(!folder_is_writable(&shut.join(name)), "{name}");
        }
        std::fs::set_permissions(&shut, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    #[test]
    fn a_search_path_keeps_the_order_and_refuses_a_name_with_the_separator() {
        let separator = LIST_SEPARATOR;
        assert_eq!(search_path(&["a", "b"]), Some(format!("a{separator}b")));
        assert_eq!(search_path(&[&format!("a{separator}"), "b"]), None);
        assert_eq!(search_path(&["a", &format!("{separator}b")]), None);
    }

    #[test]
    fn a_verbatim_windows_path_becomes_its_plain_spelling() {
        let plain = |path| without_verbatim_prefix(path);
        assert_eq!(plain(r"\\?\C:\essays\notes/a").as_deref(), Some(r"C:\essays\notes/a"));
        assert_eq!(plain(r"\\?\UNC\server\share\essays").as_deref(), Some(r"\\server\share\essays"));
        assert_eq!(plain(r"C:\essays").as_deref(), Some(r"C:\essays"));
        assert_eq!(plain(r"\\server\share").as_deref(), Some(r"\\server\share"));
        assert_eq!(plain(r"\\?\Volume{0}\essays"), None);
    }
}
