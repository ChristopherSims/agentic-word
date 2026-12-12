//! Readability score computation (Flesch-Kincaid, Gunning Fog, SMOG, Coleman-Liau).

use crate::core::types::ReadabilityScores;

/// Compute readability scores from document text.
pub fn compute_readability(text: &str) -> ReadabilityScores {
    let sentences = count_sentences(text);
    let words = count_words(text);
    let syllables = count_syllables(text);
    let chars = text.chars().filter(|c| !c.is_whitespace()).count();

    if words == 0 || sentences == 0 {
        return ReadabilityScores {
            flesch_kincaid_grade: 0.0,
            flesch_reading_ease: 100.0,
            gunning_fog: 0.0,
            smog_index: 0.0,
            coleman_liau: 0.0,
        };
    }

    let words_f = words as f64;
    let sentences_f = sentences as f64;
    let syllables_f = syllables as f64;
    let chars_f = chars as f64;

    // Flesch-Kincaid Grade Level
    let fk_grade = 0.39 * (words_f / sentences_f) + 11.8 * (syllables_f / words_f) - 15.59;
    // Flesch Reading Ease
    let fk_ease = 206.835 - 1.015 * (words_f / sentences_f) - 84.6 * (syllables_f / words_f);
    // Gunning Fog Index
    let complex_words = count_complex_words(text) as f64;
    let fog = 0.4 * ((words_f / sentences_f) + 100.0 * (complex_words / words_f));
    // SMOG Index
    let poly = count_polysyllables(text) as f64;
    let smog = 1.0430 * (30.0 * poly / sentences_f).sqrt() + 3.1291;
    // Coleman-Liau
    let cl = 0.0588 * (chars_f / words_f * 100.0) - 0.296 * (sentences_f / words_f * 100.0) - 15.8;

    ReadabilityScores {
        flesch_kincaid_grade: fk_grade.max(0.0),
        flesch_reading_ease: fk_ease.max(0.0).min(100.0),
        gunning_fog: fog.max(0.0),
        smog_index: smog.max(0.0),
        coleman_liau: cl.max(0.0),
    }
}

fn count_sentences(text: &str) -> usize {
    let punctuation = text.chars().filter(|c| *c == '.' || *c == '!' || *c == '?').count();
    if punctuation == 0 {
        usize::from(!text.trim().is_empty())
    } else {
        punctuation
    }
}

fn count_words(text: &str) -> usize {
    text.split_whitespace().count()
}

fn count_syllables(text: &str) -> usize {
    text.split_whitespace().map(syllables_in_word).sum()
}

fn syllables_in_word(word: &str) -> usize {
    let word = word.to_lowercase();
    let vowels = "aeiouy";
    let mut count = 0;
    let mut prev_vowel = false;

    for c in word.chars() {
        if vowels.contains(c) {
            if !prev_vowel { count += 1; }
            prev_vowel = true;
        } else {
            prev_vowel = false;
        }
    }

    // Silent e at end
    if word.ends_with('e') && count > 1 { count -= 1; }
    count.max(1)
}

fn count_complex_words(text: &str) -> usize {
    text.split_whitespace().filter(|w| syllables_in_word(w) >= 3).count()
}

fn count_polysyllables(text: &str) -> usize {
    text.split_whitespace().filter(|w| syllables_in_word(w) >= 3).count()
}

#[cfg(test)]
mod tests {
    use super::compute_readability;

    #[test]
    fn returns_zeroed_scores_for_text_without_words_or_sentences() {
        for text in ["", "   "] {
            let scores = compute_readability(text);
            assert_eq!(scores.flesch_kincaid_grade, 0.0, "text: {text:?}");
            assert_eq!(scores.gunning_fog, 0.0, "text: {text:?}");
            assert_eq!(scores.smog_index, 0.0, "text: {text:?}");
            assert_eq!(scores.coleman_liau, 0.0, "text: {text:?}");
            assert_eq!(scores.flesch_reading_ease, 100.0, "text: {text:?}");
        }

        let punctuation = compute_readability(".!?");
        assert_eq!(punctuation.flesch_kincaid_grade, 0.0);
        assert!(punctuation.gunning_fog.is_finite());
    }

    #[test]
    fn treats_unpunctuated_text_as_one_sentence() {
        let scores = compute_readability("The quick brown fox jumps over the lazy dog");
        assert!(scores.flesch_kincaid_grade.is_finite());
        assert!(scores.flesch_kincaid_grade >= 0.0);
        assert!(scores.smog_index.is_finite());
    }
}
