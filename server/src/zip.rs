//! Zip archives, made as they are sent (PKWARE's APPNOTE.TXT, 6.3.10).
//!
//! What goes in is video and audio, which is compressed already, so it is stored as it is. The
//! length of the archive is then known ahead, and nothing of it has to be written down first. A
//! file's checksum goes ahead of its contents, which some readers cannot do without, so each
//! file is read twice.
//!
//! ZIP64 holds what 32 bits cannot: a size or a position of 4 GiB or more, which the videos of
//! a subscription soon pass, and more than 65,534 files.

use crate::error::{Error, Result};
use crate::http::Body;
use crate::log;
use crate::media::paths;
use bytes::Bytes;
use chrono::{DateTime, Datelike, Local, Timelike};
use crc32fast::Hasher;
use http_body_util::{BodyExt, StreamBody};
use hyper::body::Frame;
use std::collections::HashSet;
use std::io;
use std::os::unix::fs::MetadataExt;
use tokio::fs::File;
use tokio::io::AsyncReadExt;
use tokio::sync::mpsc;

const LOCAL_FILE: u32 = 0x0403_4b50;
const DIRECTORY_ENTRY: u32 = 0x0201_4b50;
const END: u32 = 0x0605_4b50;
const END_64: u32 = 0x0606_4b50;
const LOCATOR_64: u32 = 0x0706_4b50;

/// That the name is in UTF-8.
const FLAGS: u16 = 0x0800;
/// What it takes to read an entry, and that it was made on Unix, so that its mode is looked at.
const VERSION: u16 = 20;
const VERSION_64: u16 = 45;
const UNIX: u16 = 3 << 8;

const FULL_16: u16 = u16::MAX;
const FULL_32: u32 = u32::MAX;

const CHUNK: usize = 256 * 1024;

struct Entry {
    path: String,
    name: String,
    size: u64,
    mode: u32,
    time: u16,
    date: u16,
    offset: u64,
    checksum: u32,
}

/// A value as 32 bits, or all ones when it is in the ZIP64 field instead.
fn narrow(value: u64) -> u32 {
    u32::try_from(value).unwrap_or(FULL_32)
}

fn is_large(value: u64) -> bool {
    value >= FULL_32.into()
}

/// The ZIP64 field, which is left out when nothing is in it.
fn extra(values: &[u64]) -> Vec<u8> {
    if values.is_empty() {
        return Vec::new();
    }
    let mut extra = Vec::with_capacity(4 + 8 * values.len());
    extra.extend(1u16.to_le_bytes());
    extra.extend((8 * values.len() as u16).to_le_bytes());
    values.iter().for_each(|value| extra.extend(value.to_le_bytes()));
    extra
}

/// Local time in steps of two seconds, between 1980 and 2107.
fn dos_time(modified: DateTime<Local>) -> (u16, u16) {
    let time = modified.hour() * 2048 + modified.minute() * 32 + modified.second() / 2;
    match modified.year() {
        ..1980 => (0, 1 << 5 | 1),
        2108.. => (23 << 11 | 59 << 5 | 29, 127 << 9 | 12 << 5 | 31),
        year => (time as u16, ((year - 1980) as u32 * 512 + modified.month() * 32 + modified.day()) as u16),
    }
}

impl Entry {
    fn read(path: &str, name: String) -> io::Result<Self> {
        let metadata = std::fs::metadata(path)?;
        let (time, date) = dos_time(metadata.modified()?.into());
        let (size, mode) = (metadata.len(), metadata.mode());
        Ok(Self { path: path.into(), name, size, mode, time, date, offset: 0, checksum: 0 })
    }

    /// What both headers have in the middle.
    fn common(&self, version: u16) -> Vec<u8> {
        let mut fields = Vec::new();
        // The method is 0, which is stored.
        for field in [version, FLAGS, 0, self.time, self.date] {
            fields.extend(field.to_le_bytes());
        }
        for field in [self.checksum, narrow(self.size), narrow(self.size)] {
            fields.extend(field.to_le_bytes());
        }
        fields.extend((self.name.len() as u16).to_le_bytes());
        fields
    }

    fn header(&self) -> Vec<u8> {
        let sizes = [self.size; 2];
        let extra = extra(if is_large(self.size) { &sizes } else { &[] });
        let version = if extra.is_empty() { VERSION } else { VERSION_64 };
        let mut header = LOCAL_FILE.to_le_bytes().to_vec();
        header.extend(self.common(version));
        header.extend((extra.len() as u16).to_le_bytes());
        header.extend(self.name.as_bytes());
        header.extend(extra);
        header
    }

    fn directory_entry(&self) -> Vec<u8> {
        // Only what does not fit its own field, in this order.
        let sizes: &[u64] = if is_large(self.size) { &[self.size; 2] } else { &[] };
        let offset: &[u64] = if is_large(self.offset) { &[self.offset] } else { &[] };
        let extra = extra(&[sizes, offset].concat());
        let version = if extra.is_empty() { VERSION } else { VERSION_64 };
        let mut entry = DIRECTORY_ENTRY.to_le_bytes().to_vec();
        entry.extend((UNIX | version).to_le_bytes());
        entry.extend(self.common(version));
        entry.extend((extra.len() as u16).to_le_bytes());
        // No comment, the first and only disk, and nothing to say of the contents.
        entry.extend([0; 6]);
        entry.extend((self.mode << 16).to_le_bytes());
        entry.extend(narrow(self.offset).to_le_bytes());
        entry.extend(self.name.as_bytes());
        entry.extend(extra);
        entry
    }
}

/// The records after the directory, by which a reader finds it.
fn ending(count: u64, size: u64, offset: u64) -> Vec<u8> {
    let mut ending = Vec::new();
    if count >= FULL_16.into() || is_large(size) || is_large(offset) {
        ending.extend(END_64.to_le_bytes());
        // The size of the rest of this record.
        ending.extend(44u64.to_le_bytes());
        ending.extend((UNIX | VERSION_64).to_le_bytes());
        ending.extend(VERSION_64.to_le_bytes());
        ending.extend([0; 8]);
        for field in [count, count, size, offset] {
            ending.extend(field.to_le_bytes());
        }
        ending.extend(LOCATOR_64.to_le_bytes());
        ending.extend([0; 4]);
        ending.extend((offset + size).to_le_bytes());
        ending.extend(1u32.to_le_bytes());
    }
    let count = u16::try_from(count).unwrap_or(FULL_16).to_le_bytes();
    ending.extend(END.to_le_bytes());
    ending.extend([0; 4]);
    ending.extend(count);
    ending.extend(count);
    ending.extend(narrow(size).to_le_bytes());
    ending.extend(narrow(offset).to_le_bytes());
    ending.extend([0; 2]);
    ending
}

/// A name nothing in the archive has yet. Files of different folders can have the same one.
fn free_name(path: &str, taken: &mut HashSet<String>) -> String {
    let name = path.rsplit('/').next().unwrap_or(path);
    let (base, extension) = (paths::without_extension(name), paths::extension(name));
    let numbered = (2..).map(|count| format!("{base} ({count}){extension}"));
    let mut names = std::iter::once(name.to_string()).chain(numbered);
    names.find(|name| taken.insert(name.clone())).expect("the numbers do not run out")
}

pub struct Archive {
    entries: Vec<Entry>,
    /// Where the directory starts, and the length of the whole.
    directory: u64,
    length: u64,
}

impl Archive {
    /// An archive of these files, each by its name alone. One that is listed twice is in it once.
    pub fn of(files: &[String]) -> Result<Self> {
        let (mut seen, mut taken) = (HashSet::new(), HashSet::new());
        let mut entries = Vec::new();
        let mut position = 0;
        for path in files.iter().filter(|path| seen.insert(*path)) {
            let entry = Entry::read(path, free_name(path, &mut taken));
            let mut entry = entry.map_err(|error| Error::from(error).context(format!("{path} cannot be read")))?;
            entry.offset = position;
            position += entry.header().len() as u64 + entry.size;
            entries.push(entry);
        }
        let size = entries.iter().map(|entry| entry.directory_entry().len() as u64).sum();
        let length = position + size + ending(entries.len() as u64, size, position).len() as u64;
        Ok(Self { entries, directory: position, length })
    }

    /// The archive as the body of an answer. It is made no further once the client is gone.
    pub fn into_body(self) -> Body {
        let length = self.length;
        let (sender, mut receiver) = mpsc::channel(2);
        tokio::spawn(async move {
            if let Err(Halt::Failed(error)) = self.send(&sender).await {
                log::error(format!("An archive could not be sent whole: {error}"));
                let _ = sender.send(Err(error)).await;
            }
        });
        let parts = futures_util::stream::poll_fn(move |context| receiver.poll_recv(context));
        let frames = futures_util::StreamExt::map(parts, |part: io::Result<Bytes>| part.map(Frame::data));
        Body::Stream(Some(length), StreamBody::new(frames).boxed_unsync())
    }

    async fn send(mut self, sender: &Sender) -> std::result::Result<(), Halt> {
        for entry in &mut self.entries {
            let mut checksum = Hasher::new();
            let mut read = 0;
            let mut file = File::open(&entry.path).await?;
            loop {
                let part = part_of(&mut file, entry.size - read).await?;
                if part.is_empty() {
                    break;
                }
                checksum.update(&part);
                read += part.len() as u64;
            }
            entry.checksum = checksum.finalize();
            give(sender, entry.header().into()).await?;
            let mut file = File::open(&entry.path).await?;
            let mut left = entry.size;
            let mut checksum = Hasher::new();
            while left > 0 {
                let part = part_of(&mut file, left).await?;
                if part.is_empty() {
                    break;
                }
                checksum.update(&part);
                left -= part.len() as u64;
                give(sender, part).await?;
            }
            if left > 0 || checksum.finalize() != entry.checksum {
                let what = format!("{} changed while it was being sent", entry.path);
                return Err(Halt::Failed(io::Error::other(what)));
            }
        }
        let directory: Vec<u8> = self.entries.iter().flat_map(Entry::directory_entry).collect();
        let ending = ending(self.entries.len() as u64, directory.len() as u64, self.directory);
        give(sender, directory.into()).await?;
        give(sender, ending.into()).await
    }
}

type Sender = mpsc::Sender<io::Result<Bytes>>;

/// Why an archive was not sent to its end.
enum Halt {
    Failed(io::Error),
    /// Nobody is there to have the rest.
    Gone,
}

impl From<io::Error> for Halt {
    fn from(error: io::Error) -> Self {
        Self::Failed(error)
    }
}

async fn give(sender: &Sender, part: Bytes) -> std::result::Result<(), Halt> {
    sender.send(Ok(part)).await.map_err(|_| Halt::Gone)
}

/// The next part of a file, up to a limit, or nothing at its end.
async fn part_of(file: &mut File, limit: u64) -> io::Result<Bytes> {
    let mut part = Vec::with_capacity(CHUNK.min(limit as usize));
    file.take(limit.min(CHUNK as u64)).read_to_end(&mut part).await?;
    Ok(part.into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;
    use std::process::Command;

    async fn whole(body: Body) -> Vec<u8> {
        let Body::Stream(length, stream) = body else { panic!("it is a stream") };
        let bytes = stream.collect().await.unwrap().to_bytes().to_vec();
        assert_eq!(length, Some(bytes.len() as u64));
        bytes
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn other_programs_can_read_an_archive() {
        let dir = TempDir::new();
        let file = |name: &str, contents: &[u8]| {
            let path = dir.path().join(name);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, contents).unwrap();
            path.to_string_lossy().into_owned()
        };
        let large = vec![7; CHUNK * 2 + 5];
        let files = [
            file("a/Käse 1.mp4", b"one"),
            file("b/Käse 1.mp4", &large),
            file("b/empty.mp4", b""),
            file("a/Käse 1.mp4", b"one"),
        ];
        let archive = whole(Archive::of(&files).unwrap().into_body()).await;
        let path = dir.path().join("all.zip");
        std::fs::write(&path, archive).unwrap();
        let script = "import sys, zipfile\nz = zipfile.ZipFile(sys.argv[1])\nassert z.testzip() is None\n\
                      print([(i.filename, i.file_size) for i in z.infolist()])";
        let Ok(read) = Command::new("python3").args(["-I", "-c", script]).arg(&path).output() else { return };
        let expected = format!("[('Käse 1.mp4', 3), ('Käse 1 (2).mp4', {}), ('empty.mp4', 0)]", large.len());
        assert_eq!(String::from_utf8_lossy(&read.stdout).trim(), expected, "{read:?}");
    }

    /// Only with `YTDL_TEST_ZIP64_DIR`, a folder on a disk with 5 GB free. The large file takes no
    /// room, but its archive does.
    #[tokio::test(flavor = "multi_thread")]
    async fn other_programs_can_read_an_archive_over_4_gib() {
        let Some(folder) = std::env::var_os("YTDL_TEST_ZIP64_DIR") else { return };
        let dir = TempDir::new_in(folder.as_ref());
        let path = |name: &str| dir.path().join(name).to_string_lossy().into_owned();
        std::fs::File::create(path("large.mp4")).unwrap().set_len(17 << 28).unwrap();
        std::fs::write(path("after.mp4"), b"after").unwrap();
        let Body::Stream(length, stream) = Archive::of(&[path("large.mp4"), path("after.mp4")]).unwrap().into_body()
        else {
            panic!("it is a stream")
        };
        let mut stream = std::pin::pin!(stream);
        let mut archive = File::create(path("all.zip")).await.unwrap();
        while let Some(frame) = stream.frame().await {
            tokio::io::AsyncWriteExt::write_all(&mut archive, &frame.unwrap().into_data().unwrap()).await.unwrap();
        }
        tokio::io::AsyncWriteExt::flush(&mut archive).await.unwrap();
        assert_eq!(archive.metadata().await.unwrap().len(), length.unwrap());
        let script = "import sys, zipfile\nz = zipfile.ZipFile(sys.argv[1])\nassert z.testzip() is None\n\
                      print([i.file_size for i in z.infolist()], z.read('after.mp4'))";
        let read = Command::new("python3").args(["-I", "-c", script]).arg(path("all.zip")).output().unwrap();
        assert_eq!(String::from_utf8_lossy(&read.stdout).trim(), format!("[{}, 5] b'after'", 17u64 << 28), "{read:?}");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_file_that_shrinks_ends_the_archive() {
        let dir = TempDir::new();
        let path = dir.path().join("a.mp4").to_string_lossy().into_owned();
        std::fs::write(&path, "contents").unwrap();
        let archive = Archive::of(std::slice::from_ref(&path)).unwrap();
        std::fs::write(&path, "less").unwrap();
        let Body::Stream(_, stream) = archive.into_body() else { panic!("it is a stream") };
        assert!(stream.collect().await.is_err());
        assert!(Archive::of(&["/nowhere/a.mp4".into()]).is_err());
    }

    #[test]
    fn what_does_not_fit_goes_into_the_64_bit_fields() {
        let mut entry = Entry {
            path: "a".into(),
            name: "a".into(),
            size: 5 << 30,
            mode: 0o100_644,
            time: 0,
            date: 33,
            offset: 6 << 30,
            checksum: 1,
        };
        let read = |bytes: &[u8]| u64::from_le_bytes(bytes.try_into().unwrap());
        let header = entry.header();
        assert_eq!((header.len(), &header[18..26]), (31 + 20, &[255; 8][..]));
        assert_eq!((read(&header[35..43]), read(&header[43..51])), (5 << 30, 5 << 30));
        let listed = entry.directory_entry();
        assert_eq!((listed.len(), read(&listed[67..75])), (47 + 28, 6 << 30));
        entry.size = 3;
        assert_eq!((entry.header().len(), entry.directory_entry().len()), (31, 47 + 12));
        assert_eq!(ending(2, 100, 200).len(), 22);
        assert_eq!(ending(2, 100, 5 << 30).len(), 56 + 20 + 22);
        assert_eq!(ending(65_535, 100, 200).len(), 56 + 20 + 22);
    }

    #[test]
    fn times_stay_within_what_the_format_holds() {
        let at = |text: &str| dos_time(DateTime::parse_from_rfc3339(text).unwrap().with_timezone(&Local));
        assert_eq!(at("1970-06-01T00:00:00Z"), (0, 33));
        assert_eq!(at("2200-06-01T00:00:00Z").1, 127 << 9 | 12 << 5 | 31);
        assert_eq!(at("2024-06-15T12:00:00Z").1, 44 << 9 | 6 << 5 | 15);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn a_file_that_is_gone_ends_the_archive() {
        let dir = TempDir::new();
        let path = dir.path().join("a.mp4").to_string_lossy().into_owned();
        std::fs::write(&path, "contents").unwrap();
        let archive = Archive::of(std::slice::from_ref(&path)).unwrap();
        std::fs::remove_file(&path).unwrap();
        let Body::Stream(_, stream) = archive.into_body() else { panic!("it is a stream") };
        assert!(stream.collect().await.is_err());
    }
}
