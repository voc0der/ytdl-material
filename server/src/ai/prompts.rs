//! What a model is asked to write about a stretch of a file.

/// How something is written up.
#[derive(Clone, Copy, PartialEq, Debug)]
pub enum Style {
    Exact,
    Brief,
    Detailed,
    Descriptive,
    Novel,
}

pub const SYSTEM: &str = "You turn stretches of a video or recording into text for a media library. Write in the \
     language that is spoken, or in English when nothing is said. Reply with only the text asked for: no \
     introduction, no headings and no comments about the task.";

impl Style {
    const ALL: [Self; 5] = [Self::Exact, Self::Brief, Self::Detailed, Self::Descriptive, Self::Novel];

    pub fn named(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|style| style.name() == name)
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::Exact => "exact",
            Self::Brief => "brief",
            Self::Detailed => "detailed",
            Self::Descriptive => "descriptive",
            Self::Novel => "novel",
        }
    }

    /// Of what the model hears.
    fn of_sound(self) -> &'static str {
        match self {
            Self::Exact => "Transcribe everything said in the audio, word for word.",
            Self::Brief => "Sum up what is said in the audio in one or two sentences.",
            Self::Detailed => "Write notes on what is said in the audio, covering every point in order.",
            Self::Descriptive => {
                "Transcribe everything said in the audio, word for word, and describe other sounds that matter, such \
                 as music, laughter or sound effects, in square brackets."
            }
            Self::Novel => {
                "Retell what happens in the audio as a passage from a novel, in the past tense, with what people say \
                 as quoted dialogue."
            }
        }
    }

    /// Of the words Whisper wrote down. A descriptive one comes with the sound as well.
    fn of_words(self) -> &'static str {
        match self {
            Self::Exact => "Write out what is said exactly as speech recognition wrote it down.",
            Self::Brief => "Sum up what is said in one or two sentences.",
            Self::Detailed => "Write notes on what is said, covering every point in order.",
            Self::Descriptive => {
                "Write out what is said exactly as speech recognition wrote it down, and describe other sounds in the \
                 audio that matter, such as music, laughter or sound effects, in square brackets where they happen."
            }
            Self::Novel => {
                "Retell what happens as a passage from a novel, in the past tense, with what people say as quoted \
                 dialogue."
            }
        }
    }

    /// Of the pictures, into the same text as what is said.
    fn of_pictures_too(self) -> &'static str {
        match self {
            Self::Exact => {
                "Where it matters, add what the frames show in square brackets: copy on-screen text exactly and state \
                 plainly what is visible, without interpreting it."
            }
            Self::Brief => {
                "Where it matters, add the most important thing the frames show, in a few words in square brackets."
            }
            Self::Detailed => {
                "Add what the frames show that helps follow along, such as on-screen text, demonstrations and changes \
                 of scene, in square brackets where it fits."
            }
            Self::Descriptive => {
                "Describe what the frames show, including people, places, actions, mood and on-screen text, in square \
                 brackets where it fits."
            }
            Self::Novel => "Weave what the frames show into the text as description of the scene.",
        }
    }

    /// Of the pictures alone, when nothing is heard.
    fn of_pictures(self) -> &'static str {
        match self {
            Self::Exact => {
                "Copy any on-screen text exactly and state plainly what is visible, without interpreting it."
            }
            Self::Brief => "Say in a sentence what the frames show.",
            Self::Detailed => {
                "Describe what the frames show that helps follow along, such as on-screen text, demonstrations and \
                 changes of scene."
            }
            Self::Descriptive => {
                "Describe what the frames show, including people, places, actions, mood and on-screen text."
            }
            Self::Novel => "Describe what the frames show as a passage from a novel, in the past tense.",
        }
    }
}

/// What there is of a stretch.
pub struct Stretch<'a> {
    pub speech: Option<Style>,
    /// What Whisper wrote down. None when the model hears it itself.
    pub words: Option<&'a str>,
    pub cues: Option<Style>,
    pub pictures: usize,
    /// How the text so far ends.
    pub previous: &'a str,
}

impl Stretch<'_> {
    pub fn prompt(&self) -> String {
        let mut lines = Vec::new();
        match (self.speech, self.words) {
            (Some(speech), Some(words)) => {
                lines.push(match words {
                    "" => "Speech recognition heard nothing said in this stretch.".to_string(),
                    words => format!("Speech recognition wrote down what is said in this stretch: \"{words}\""),
                });
                lines.push(speech.of_words().into());
            }
            (Some(speech), None) => lines.push(speech.of_sound().into()),
            (None, _) => {}
        }
        if let Some(cues) = self.cues {
            let what = match self.pictures {
                1 => "The image is a frame".to_string(),
                count => format!("The {count} images are frames, in order,"),
            };
            let has_speech = self.speech.is_some();
            lines.push(format!("{what} from {}.", if has_speech { "the same stretch" } else { "a stretch of video" }));
            lines.push(if has_speech { cues.of_pictures_too() } else { cues.of_pictures() }.into());
        }
        if !self.previous.is_empty() {
            lines
                .push(format!("The text so far ends: \"{}\" Carry on from there without repeating it.", self.previous));
        }
        lines.push(match self.speech {
            Some(_) => "If nothing is said and nothing worth noting is shown, reply with nothing.".into(),
            None => "If nothing worth noting is shown, reply with nothing.".into(),
        });
        lines.join("\n")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn prompt(speech: Option<Style>, words: Option<&str>, cues: Option<Style>) -> String {
        Stretch { speech, words, cues, pictures: 2, previous: "" }.prompt()
    }

    #[test]
    fn every_style_asks_for_something_else() {
        let prompts: Vec<String> = Style::ALL
            .into_iter()
            .flat_map(|style| {
                assert_eq!(Style::named(style.name()), Some(style));
                [
                    prompt(Some(style), None, None),
                    prompt(Some(style), Some("Hello."), None),
                    prompt(Some(style), None, Some(style)),
                    prompt(None, None, Some(style)),
                ]
            })
            .collect();
        let different: std::collections::HashSet<_> = prompts.iter().collect();
        assert_eq!(different.len(), Style::ALL.len() * 4);
        assert_eq!(Style::named("loud"), None);
    }

    #[test]
    fn says_what_there_is_of_the_stretch() {
        let silent = prompt(None, None, Some(Style::Brief));
        assert!(silent.starts_with("The 2 images are frames, in order, from a stretch of video."));
        assert!(silent.ends_with("If nothing worth noting is shown, reply with nothing."));
        let heard = prompt(Some(Style::Exact), Some(""), None);
        assert!(heard.starts_with("Speech recognition heard nothing said") && heard.contains("nothing is said"));
        let next = Stretch { speech: Some(Style::Novel), words: None, cues: None, pictures: 0, previous: "He left." };
        assert!(next.prompt().contains("The text so far ends: \"He left.\" Carry on"));
    }
}
