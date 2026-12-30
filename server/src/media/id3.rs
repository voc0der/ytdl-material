//! The tag of an MP3.

use std::fs::{self, File};
use std::io::{self, BufReader, Read, Seek, SeekFrom, Write};

const HEADER: usize = 10;

/// A size as the header has it: seven bits to a byte.
fn synchsafe(size: usize) -> [u8; 4] {
    [21, 14, 7, 0].map(|shift| (size >> shift & 0x7F) as u8)
}

fn frame(id: &[u8; 4], text: &str) -> Vec<u8> {
    // UTF-16, after the byte that says so.
    let mut content = vec![1, 0xFF, 0xFE];
    content.extend(text.encode_utf16().flat_map(u16::to_le_bytes));
    let mut frame = id.to_vec();
    frame.extend((content.len() as u32).to_be_bytes());
    frame.extend([0, 0]);
    frame.extend(content);
    frame
}

fn tag(title: Option<&str>, artist: Option<&str>) -> Vec<u8> {
    let frames = [(b"TIT2", title), (b"TPE1", artist)];
    let frames: Vec<u8> = frames.iter().filter_map(|(id, text)| text.map(|text| frame(id, text))).flatten().collect();
    let mut tag = b"ID3\x03\x00\x00".to_vec();
    tag.extend(synchsafe(frames.len()));
    tag.extend(frames);
    tag
}

/// Where the sound starts, past the tags that are there.
fn end_of_tags(file: &mut (impl Read + Seek)) -> io::Result<u64> {
    let mut start = 0;
    loop {
        file.seek(SeekFrom::Start(start))?;
        let mut header = Vec::new();
        file.by_ref().take(HEADER as u64).read_to_end(&mut header)?;
        if header.len() < HEADER || !header.starts_with(b"ID3") {
            return Ok(start);
        }
        let size = header[6..].iter().fold(0, |size, byte| size << 7 | u64::from(byte & 0x7F));
        let footer = if header[5] & 0x10 != 0 { HEADER as u64 } else { 0 };
        start += HEADER as u64 + size + footer;
    }
}

/// Gives a file a tag with a title and an artist, in place of the one it has.
pub fn write(path: &str, title: Option<&str>, artist: Option<&str>) -> io::Result<()> {
    let mut source = BufReader::new(File::open(path)?);
    let start = end_of_tags(&mut source)?;
    source.seek(SeekFrom::Start(start))?;
    let temporary = format!("{path}.tagged");
    let mut write = || {
        let mut target = File::create(&temporary)?;
        target.set_permissions(source.get_ref().metadata()?.permissions())?;
        target.write_all(&tag(title, artist))?;
        io::copy(&mut source, &mut target)?;
        fs::rename(&temporary, path)
    };
    let written = write();
    if written.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    written
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;

    #[test]
    fn a_tag_takes_the_place_of_the_old_one() {
        let folder = TempDir::new();
        let path = folder.path().join("a.mp3");
        let path = path.to_str().unwrap();
        let old = [&b"ID3\x04\x00\x00\x00\x00\x01\x00"[..], &[0; 128], b"sound"].concat();
        fs::write(path, old).unwrap();
        write(path, Some("Tï"), None).unwrap();
        let expected = b"ID3\x03\x00\x00\x00\x00\x00\x11TIT2\x00\x00\x00\x07\x00\x00\x01\xFF\xFET\x00\xEF\x00sound";
        assert_eq!(fs::read(path).unwrap(), expected);
        write(path, Some("x"), Some("y")).unwrap();
        assert!(fs::read(path).unwrap().ends_with(b"TPE1\x00\x00\x00\x05\x00\x00\x01\xFF\xFEy\x00sound"));
    }

    #[test]
    fn a_file_that_cannot_be_replaced_stays_as_it_is() {
        let dir = TempDir::new();
        let path = dir.path().join("a.mp3").to_string_lossy().into_owned();
        fs::write(&path, "sound").unwrap();
        fs::create_dir(format!("{path}.tagged")).unwrap();
        assert!(write(&path, Some("Title"), None).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"sound");
    }
}
