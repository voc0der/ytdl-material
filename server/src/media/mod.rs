//! Media files on disk: where they may be, what is in them and what lies beside them.

pub mod codecs;
pub mod crop;
pub mod cut_audio;
pub mod id3;
pub mod metadata;
pub mod moves;
pub mod nfo;
pub mod paths;
pub mod probe;
pub mod sidecar;
pub mod transcoding;

#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Kind {
    Audio,
    Video,
}

impl Kind {
    pub fn of(is_audio: bool) -> Self {
        if is_audio { Self::Audio } else { Self::Video }
    }

    /// As records and folders name it. Anything but audio is video.
    pub fn named(name: &str) -> Self {
        Self::of(name == "audio")
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Audio => "audio",
            Self::Video => "video",
        }
    }

    /// The extension a library file of this kind has, with its dot.
    pub fn extension(self) -> &'static str {
        match self {
            Self::Audio => ".mp3",
            Self::Video => ".mp4",
        }
    }
}

/// Files that are being made. They go when that is given up, also as the server stops.
pub struct Unfinished(pub Vec<String>);

impl Unfinished {
    /// They are finished.
    pub fn keep(&mut self) {
        self.0.clear();
    }
}

impl Drop for Unfinished {
    fn drop(&mut self) {
        for path in &self.0 {
            let _ = std::fs::remove_file(path);
        }
    }
}
