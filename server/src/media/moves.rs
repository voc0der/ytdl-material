//! Moving files that belong together.

use crate::error::{Error, Result};
use crate::log;
use std::collections::HashSet;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};

pub struct Move {
    pub from: PathBuf,
    pub to: PathBuf,
}

/// Why the moves cannot be made, if they cannot. Nothing is ever written over.
fn obstacle(moves: &[Move]) -> Option<String> {
    let mut taken = HashSet::new();
    for step in moves {
        let to = step.to.display();
        if !taken.insert(&step.to) {
            return Some(format!("more than one file would be moved to '{to}'"));
        }
        if fs::symlink_metadata(&step.to).is_ok() {
            return Some(format!("there is something at '{to}' already"));
        }
    }
    None
}

/// Moves a file, also to another disk. There, it has its name only once it is whole.
fn move_file(from: &Path, to: &Path) -> io::Result<()> {
    if let Some(folder) = to.parent() {
        fs::create_dir_all(folder)?;
    }
    match fs::rename(from, to) {
        Err(error) if error.kind() == io::ErrorKind::CrossesDevices => {}
        result => return result,
    }
    let mut partial = to.as_os_str().to_owned();
    partial.push(".moving");
    let copied = fs::copy(from, &partial).and_then(|_| fs::rename(&partial, to));
    if copied.is_err() {
        let _ = fs::remove_file(&partial);
    }
    copied?;
    fs::remove_file(from)
}

/// Makes every move, or none: a failure puts back what was moved before it.
pub fn make(moves: &[Move]) -> Result<()> {
    if let Some(obstacle) = obstacle(moves) {
        return Err(Error::new(obstacle));
    }
    for (done, step) in moves.iter().enumerate() {
        let Err(error) = move_file(&step.from, &step.to) else { continue };
        for step in moves[..done].iter().rev() {
            let back = move_file(&step.to, &step.from);
            back.unwrap_or_else(|error| log::error(format!("Could not move '{}' back: {error}", step.to.display())));
        }
        return Err(Error::from(error).context(format!("Could not move '{}'", step.from.display())));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;

    #[test]
    fn a_move_that_fails_leaves_everything_where_it_was() {
        let dir = TempDir::new();
        let (from, to) = (dir.path().join("a"), dir.path().join("new/a"));
        fs::write(&from, "x").unwrap();
        // The second needs a folder where the first has just put a file.
        let second = dir.path().join("b");
        fs::write(&second, "x").unwrap();
        let moves = [Move { from: from.clone(), to: to.clone() }, Move { from: second.clone(), to: to.join("b") }];
        assert!(make(&moves).is_err());
        assert!(from.exists() && second.exists() && !to.exists());
        assert!(make(&[Move { from: from.clone(), to: second.clone() }]).is_err());
        let twice = [Move { from, to: to.clone() }, Move { from: second, to }];
        assert!(obstacle(&twice).is_some());
    }

    #[test]
    fn moves_to_another_disk_and_back() {
        let (here, there) = (TempDir::new(), TempDir::new_in(Path::new("/dev/shm")));
        let (from, to) = (here.path().join("a"), there.path().join("new/a"));
        fs::write(&from, "x").unwrap();
        make(&[Move { from: from.clone(), to: to.clone() }]).unwrap();
        assert!(!from.exists() && fs::read_to_string(&to).unwrap() == "x");
        assert_eq!(fs::read_dir(to.parent().unwrap()).unwrap().count(), 1);
        // What is no file cannot be copied, and leaves nothing half made.
        let folder = here.path().join("folder");
        fs::create_dir(&folder).unwrap();
        assert!(make(&[Move { from: folder.clone(), to: there.path().join("folder") }]).is_err());
        assert!(folder.exists() && fs::read_dir(there.path()).unwrap().count() == 1);
        assert!(move_file(&folder, Path::new("")).is_err());
    }
}
