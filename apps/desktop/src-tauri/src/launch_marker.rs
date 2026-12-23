//! The launch marker (task 6.1): `release-candidate.yml` starts each installed build with
//! `--launch-marker <path>` and waits for that file, which says this build's window loaded its
//! page. Without the flag nothing is written. A file already at the path is left as it is.

use std::ffi::OsString;
use std::fs::OpenOptions;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

const FLAG: &str = "--launch-marker";

/// The path after the first `--launch-marker` in `args`, if there is one.
pub(crate) fn path_from_args(args: impl IntoIterator<Item = OsString>) -> Option<PathBuf> {
    path_after(FLAG, args)
}

/// The path after the first `flag` in `args`, if there is one.
pub(crate) fn path_after(flag: &str, args: impl IntoIterator<Item = OsString>) -> Option<PathBuf> {
    let mut args = args.into_iter();
    args.find(|arg| arg == flag)?;
    args.next().filter(|path| !path.is_empty()).map(PathBuf::from)
}

/// Creates `path` holding `text` (the version, for the marker); fails if anything is already there.
pub(crate) fn write(path: &Path, text: &str) -> io::Result<()> {
    OpenOptions::new().write(true).create_new(true).open(path)?.write_all(text.as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<OsString> {
        list.iter().map(OsString::from).collect()
    }

    #[test]
    fn the_path_is_the_argument_after_the_flag() {
        let found = path_from_args(args(&["app", "-psn_0_1", "--launch-marker", "/tmp/a b", "x"]));
        assert_eq!(found, Some(PathBuf::from("/tmp/a b")));
    }

    #[test]
    fn no_flag_or_no_path_after_it_means_no_marker() {
        assert_eq!(path_from_args(args(&["app", "/tmp/a"])), None);
        assert_eq!(path_from_args(args(&["app", "--launch-marker"])), None);
        assert_eq!(path_from_args(args(&["app", "--launch-marker", ""])), None);
    }

    #[test]
    fn the_marker_holds_the_version() {
        let dir = tempfile_dir("holds");
        let path = dir.join("marker");
        write(&path, "0.1.0-rc1").unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "0.1.0-rc1");
        std::fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn a_file_already_there_is_not_written_over() {
        let dir = tempfile_dir("kept");
        let path = dir.join("essay.md");
        std::fs::write(&path, "my essay").unwrap();
        assert_eq!(write(&path, "0.1.0").unwrap_err().kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "my essay");
        std::fs::remove_dir_all(dir).unwrap();
    }

    fn tempfile_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("essaydown-marker-{}-{name}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }
}
