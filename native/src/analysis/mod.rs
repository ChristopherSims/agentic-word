pub mod readability;
pub mod stats;
pub mod tone;
pub mod keywords;
pub mod scheduler;

use crate::core::types::{AnalysisResult};

/// ProseMirror nodes that hold the content of one text block.
const TEXT_BLOCK_TYPES: [&str; 5] = ["paragraph", "heading", "codeBlock", "tableCell", "tableHeader"];

/// Run the full analysis pipeline on ProseMirror JSON content.
pub fn run_analysis(pm_json: &str) -> AnalysisResult {
    let text = crate::storage::prose_mirror::extract_text_from_json(pm_json);
    scheduler::run_analysis_inner_with_paragraphs(&text, document_paragraph_count(pm_json))
}

/// Count text-bearing block nodes, because extracted text joins every block
/// with a single space and cannot express paragraph boundaries afterwards.
/// Returns `None` when the payload is not a ProseMirror document, so the
/// blank-line fallback in `stats` keeps applying.
fn document_paragraph_count(pm_json: &str) -> Option<i32> {
    let document: serde_json::Value = serde_json::from_str(pm_json).ok()?;
    Some(count_blocks(&document))
}

fn count_blocks(node: &serde_json::Value) -> i32 {
    let node_type = node.get("type").and_then(|value| value.as_str()).unwrap_or_default();
    if TEXT_BLOCK_TYPES.contains(&node_type) {
        return i32::from(block_has_text(node));
    }

    node.get("content")
        .and_then(|value| value.as_array())
        .map(|children| children.iter().map(count_blocks).sum())
        .unwrap_or(0)
}

fn block_has_text(node: &serde_json::Value) -> bool {
    if let Some(text) = node.get("text").and_then(|value| value.as_str()) {
        if !text.trim().is_empty() {
            return true;
        }
    }

    node.get("content")
        .and_then(|value| value.as_array())
        .map(|children| children.iter().any(block_has_text))
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::{count_blocks, run_analysis};

    fn doc(blocks: &str) -> String {
        format!(r#"{{"type":"doc","content":[{blocks}]}}"#)
    }

    fn paragraph(text: &str) -> String {
        format!(r#"{{"type":"paragraph","content":[{{"type":"text","text":"{text}"}}]}}"#)
    }

    #[test]
    fn preserves_paragraph_boundaries_from_the_document() {
        let blocks = [
            paragraph("First sentence here. And another."),
            r#"{"type":"heading","attrs":{"level":2},"content":[{"type":"text","text":"Heading"}]}"#.to_string(),
            paragraph("Final short one!"),
        ];
        let analysis = run_analysis(&doc(&blocks.join(",")));

        let stats = analysis.stats.expect("stats");
        assert_eq!(stats.paragraph_count, 3);
        assert!(stats.word_count > 0);
        assert!(stats.sentence_count >= 3);
    }

    #[test]
    fn counts_nested_list_paragraphs_once() {
        let nested = doc(&format!(
            r#"{{"type":"bulletList","content":[
                {{"type":"listItem","content":[{}]}},
                {{"type":"listItem","content":[{}]}}
            ]}}"#,
            paragraph("One item."),
            paragraph("Two item.")
        ));

        assert_eq!(run_analysis(&nested).stats.expect("stats").paragraph_count, 2);
    }

    #[test]
    fn ignores_empty_blocks_and_non_text_blocks() {
        let empty = doc(&format!(
            r#"{{"type":"paragraph","content":[]}},{},{{"type":"horizontalRule"}}"#,
            paragraph("Only real block.")
        ));

        assert_eq!(run_analysis(&empty).stats.expect("stats").paragraph_count, 1);
        assert_eq!(count_blocks(&serde_json::json!({ "type": "doc", "content": [] })), 0);
    }

    #[test]
    fn reports_finite_scores_for_empty_and_unparsable_input() {
        for pm_json in [doc(""), "{not json".to_string()] {
            let analysis = run_analysis(&pm_json);
            let readability = analysis.readability.expect("readability");
            let stats = analysis.stats.expect("stats");

            for value in [
                readability.flesch_kincaid_grade,
                readability.flesch_reading_ease,
                readability.gunning_fog,
                readability.smog_index,
                readability.coleman_liau,
                stats.avg_sentence_length,
                stats.avg_word_length,
                stats.reading_time_minutes_200wpm,
            ] {
                assert!(value.is_finite(), "non-finite analysis value: {value}");
            }
            assert_eq!(stats.word_count, 0);
            assert_eq!(stats.paragraph_count, 0);
            assert_eq!(readability.flesch_kincaid_grade, 0.0);
            assert_eq!(readability.gunning_fog, 0.0);
        }
    }
}
