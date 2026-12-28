//! Puts audio back in sync after yt-dlp cut ranges out of a video.
//!
//! It cuts without encoding again, so the part after a cut starts at the keyframe before the
//! end of the cut, and brings that part's audio along. ffmpeg squeezes that audio into an
//! instant, each packet a tick after the last, but the sound is all still there, and what comes
//! after it plays late by as much. Dropping the squeezed packets puts it right. The squeezed
//! frames stay, as the frames after the cut are decoded from them.

use super::{paths, probe};
use crate::downloads::args;
use crate::error::{Error, Result};
use crate::log;
use std::collections::HashMap;
use std::path::Path;

/// No media extension, so that a scan of the library never imports a copy that was left.
const PART_SUFFIX: &str = ".audio-sync-part";

/// Whether a file is one this can put right.
pub fn can_rewrite(path: &str) -> bool {
    muxer(path).is_some()
}

pub fn cuts_ranges(arguments: &[String]) -> bool {
    ["--sponsorblock-remove", "--remove-chapters"].iter().any(|option| args::has(arguments, option))
}

/// The containers a copy comes out of with everything else as it was. Not Matroska, where cover
/// art comes back as an ordinary video track.
fn muxer(path: &str) -> Option<&'static str> {
    match paths::extension(path).to_lowercase().as_str() {
        ".mp4" | ".m4v" => Some("mp4"),
        ".mov" => Some("mov"),
        ".webm" => Some("webm"),
        _ => None,
    }
}

#[derive(Default, Debug, PartialEq)]
struct Stream {
    packets: usize,
    /// The first and last packet of each run that a cut squeezed together.
    runs: Vec<(usize, usize)>,
}

impl Stream {
    fn of(times: &[Option<i64>]) -> Self {
        let mut runs: Vec<(usize, usize)> = Vec::new();
        for at in 1..times.len() {
            // ffmpeg moves a squeezed packet one tick on in MP4, and none in WebM. A real one
            // lasts 20 ticks or more.
            let (Some(before), Some(time)) = (times[at - 1], times[at]) else { continue };
            if !(0..=1).contains(&(time - before)) {
                continue;
            }
            match runs.last_mut() {
                Some(run) if run.1 + 1 == at => run.1 = at,
                _ => runs.push((at, at)),
            }
        }
        Self { packets: times.len(), runs }
    }

    fn squeezed(&self) -> usize {
        self.runs.iter().map(|(first, last)| last - first + 1).sum()
    }
}

/// The streams in ffprobe's list of the audio's packets, where each line starts with what it
/// is about.
fn read_streams(listed: &str) -> Vec<Stream> {
    let mut order: Vec<usize> = Vec::new();
    let mut times: HashMap<usize, Vec<Option<i64>>> = HashMap::new();
    for line in listed.lines() {
        let mut fields = line.trim().split(',');
        let (Some(what), Some(Ok(index))) = (fields.next(), fields.next().map(str::parse)) else { continue };
        match what {
            "stream" => order.push(index),
            "packet" => times.entry(index).or_default().push(fields.next().and_then(|time| time.parse().ok())),
            _ => {}
        }
    }
    order.iter().map(|index| Stream::of(times.get(index).map_or(&[], |times| times))).collect()
}

async fn streams(path: &str) -> Result<Vec<Stream>> {
    let entries = "stream=index:packet=stream_index,dts";
    let arguments = ["-v", "error", "-select_streams", "a", "-show_entries", entries, "-of", "csv=p=1", path];
    let listed = probe::ffprobe(&arguments).await.ok_or_else(|| Error::new("ffprobe could not read its audio"))?;
    Ok(read_streams(&listed))
}

/// Drops the audio that cuts left in a file, and says how many packets that was. The copy only
/// takes the file's place once it has every other packet.
pub async fn resync(path: &str) -> Result<usize> {
    let muxer = muxer(path).ok_or_else(|| Error::new("its container cannot be rewritten"))?;
    let before = streams(path).await?;
    let dropped = before.iter().map(Stream::squeezed).sum();
    if dropped == 0 {
        return Ok(0);
    }
    let copy = format!("{path}{PART_SUFFIX}");
    let written = rewrite(path, &copy, muxer, &before).await;
    if written.is_err() {
        let _ = tokio::fs::remove_file(&copy).await;
    }
    written.map(|()| dropped)
}

/// Checks that a copy has every packet of the original but the squeezed ones.
fn is_without_squeezed(before: &[Stream], after: Vec<Stream>) -> Result<()> {
    let expected = before.iter().map(|stream| Stream { packets: stream.packets - stream.squeezed(), runs: Vec::new() });
    if after.into_iter().eq(expected) {
        return Ok(());
    }
    Err(Error::new("the copy did not come out with the packets it should have"))
}

async fn rewrite(path: &str, copy: &str, muxer: &str, before: &[Stream]) -> Result<()> {
    let mut arguments: Vec<String> =
        ["-y", "-i", path, "-map", "0", "-dn", "-ignore_unknown", "-c", "copy", "-map_metadata", "0"]
            .map(String::from)
            .into();
    for (at, stream) in before.iter().enumerate().filter(|(_, stream)| !stream.runs.is_empty()) {
        let runs: Vec<String> =
            stream.runs.iter().map(|(first, last)| format!("between(n\\,{first}\\,{last})")).collect();
        arguments.extend([format!("-bsf:a:{at}"), format!("noise=drop={}", runs.join("+"))]);
    }
    if muxer != "webm" {
        arguments.extend(["-movflags", "+faststart"].map(String::from));
    }
    arguments.extend(["-f", muxer, copy].map(String::from));
    log::debug(|| format!("ffmpeg {}", arguments.join(" ")));
    let arguments: Vec<&str> = arguments.iter().map(String::as_str).collect();
    probe::ffmpeg(&arguments).await.map_err(|error| Error::new(format!("ffmpeg failed: {error}")))?;

    is_without_squeezed(before, streams(copy).await?)?;
    let original = std::fs::metadata(path)?;
    std::fs::set_permissions(copy, original.permissions())?;
    let times = std::fs::FileTimes::new().set_accessed(original.accessed()?).set_modified(original.modified()?);
    std::fs::File::options().write(true).open(copy)?.set_times(times)?;
    Ok(std::fs::rename(copy, Path::new(path))?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::testing::TempDir;
    use std::process::Command;

    #[test]
    fn squeezed_packets_are_found_in_each_stream() {
        let mut listed = String::from("stream,1\nstream,2\n");
        for time in ["0", "1024", "1025", "1026", "2050", "N/A", "2051", "2051"] {
            listed += &format!("packet,1,{time}\n");
        }
        listed += "packet,2,0\npacket,2,900\n";
        let streams = read_streams(&listed);
        assert_eq!(streams[0], Stream { packets: 8, runs: vec![(2, 3), (7, 7)] });
        assert_eq!(streams[0].squeezed(), 3);
        assert_eq!(streams[1], Stream { packets: 2, runs: vec![] });

        let copy = |packets| vec![Stream { packets, runs: vec![] }, Stream { packets: 2, runs: vec![] }];
        assert!(is_without_squeezed(&streams, copy(5)).is_ok());
        assert!(is_without_squeezed(&streams, copy(8)).is_err());
        assert!(is_without_squeezed(&streams, copy(5).drain(..1).collect()).is_err());
    }

    #[test]
    fn knows_what_it_can_rewrite() {
        assert_eq!(
            ["a.MP4", "a.m4v", "a.mov", "a.webm", "a.mkv", "a"].map(muxer),
            [Some("mp4"), Some("mp4"), Some("mov"), Some("webm"), None, None]
        );
        assert!(can_rewrite("a.mov") && !can_rewrite("a.mkv"));
        assert_eq!(read_streams("format,1\nstream,x\nstream,0\n"), [Stream::default()]);
    }

    /// A second of sound that ffmpeg made, whose times are squeezed after half of it.
    fn cut(dir: &TempDir, name: &str) -> String {
        let path = dir.path().join(name).to_string_lossy().into_owned();
        // Every packet of the second half comes one tick after the one before it.
        let times = "if(lt(N\\,12)\\,N*1024\\,12*1024+N)";
        let made = Command::new("ffmpeg")
            .args(["-v", "error", "-f", "lavfi", "-i", "sine=duration=1:sample_rate=48000", "-ac", "1"])
            .args(["-bsf:a", &format!("setts=ts={times}"), &path])
            .status();
        assert!(made.unwrap().success());
        path
    }

    #[tokio::test]
    async fn the_sound_that_cuts_left_is_dropped() {
        let dir = TempDir::new();
        for name in ["a.mp4", "a.webm"] {
            let path = cut(&dir, name);
            let before = streams(&path).await.unwrap();
            // Where the copy would go is taken, so the file stays as it is.
            let copy = format!("{path}{PART_SUFFIX}");
            std::fs::create_dir(&copy).unwrap();
            assert!(resync(&path).await.is_err(), "{before:?}");
            assert_eq!(streams(&path).await.unwrap(), before);
            std::fs::remove_dir(&copy).unwrap();

            let dropped = resync(&path).await.unwrap();
            assert!(dropped > 0 && streams(&path).await.unwrap()[0].packets == before[0].packets - dropped, "{name}");
            assert_eq!(resync(&path).await.unwrap(), 0);
        }
    }
}
