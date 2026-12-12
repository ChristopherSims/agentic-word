//! OpenAI-compatible HTTP client via reqwest.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ChatMessage {
    pub role: String,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_calls: Option<serde_json::Value>,
}

#[derive(Debug, Clone, Serialize)]
pub struct ChatCompletionRequest {
    pub model: String,
    pub messages: Vec<ChatMessage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tools: Option<Vec<serde_json::Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stream: Option<bool>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ChatCompletionResponse {
    pub choices: Vec<Choice>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Choice {
    pub message: AssistantMessage,
    #[serde(default)]
    pub finish_reason: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct AssistantMessage {
    #[serde(default)]
    pub content: Option<String>,
    #[serde(default)]
    pub tool_calls: Option<Vec<ToolCall>>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct ToolCall {
    pub id: String,
    pub function: FunctionCall,
}

#[derive(Debug, Clone, Deserialize)]
pub struct FunctionCall {
    pub name: String,
    pub arguments: String,
}

/// Non-streaming chat completion.
pub async fn chat_completion(
    endpoint: &str,
    api_key: &str,
    request: &ChatCompletionRequest,
) -> Result<ChatCompletionResponse, String> {
    let client = reqwest::Client::new();
    let resp = client
        .post(endpoint)
        .header("Authorization", format!("Bearer {}", api_key))
        .header("Content-Type", "application/json")
        .json(request)
        .send()
        .await
        .map_err(|e| format!("HTTP error: {}", e))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!("API error {}: {}", status, body));
    }

    resp.json::<ChatCompletionResponse>()
        .await
        .map_err(|e| format!("Parse error: {}", e))
}

/// Streaming chat completion via SSE.
/// Calls `on_token` for each content delta.
pub async fn stream_chat_completion(
    endpoint: &str,
    api_key: &str,
    request: &ChatCompletionRequest,
    mut on_token: impl FnMut(String),
) -> Result<String, String> {
    use futures_util::StreamExt;

    let client = reqwest::Client::new();
    let stream_req = ChatCompletionRequest {
        stream: Some(true),
        ..request.clone()
    };

    let resp = client
        .post(endpoint)
        .header("Authorization", format!("Bearer {}", api_key))
        .header("Content-Type", "application/json")
        .json(&stream_req)
        .send()
        .await
        .map_err(|e| format!("HTTP error: {}", e))?;

    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(format!("API error {}: {}", status, body));
    }

    let mut full_content = String::new();
    let mut stream = resp.bytes_stream();
    let mut decoder = SseDecoder::new();
    let mut completed = false;

    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("Stream error: {}", e))?;
        for line in decoder.push(&chunk)? {
            match parse_frame(&line)? {
                SseFrame::Done => completed = true,
                SseFrame::Event(event) => {
                    if let Some(delta) = content_delta(&event) {
                        full_content.push_str(&delta);
                        on_token(delta);
                    }
                }
                SseFrame::Ignore => {}
            }
            if completed {
                break;
            }
        }
        if completed {
            break;
        }
    }

    // A stream that stops without its terminator may still hold a complete
    // final event; anything shorter is truncated and must not be dropped.
    if !completed {
        if let Some(line) = decoder.finish()? {
            if let SseFrame::Event(event) = parse_frame(&line)? {
                if let Some(delta) = content_delta(&event) {
                    full_content.push_str(&delta);
                    on_token(delta);
                }
            }
        }
    }

    Ok(full_content)
}

fn content_delta(event: &serde_json::Value) -> Option<String> {
    event["choices"][0]["delta"]["content"].as_str().map(str::to_string)
}

// ─── SSE Framing ───
//
// Transport chunks do not follow line or event boundaries: one `data:` line, a
// JSON body, a tool-call argument fragment or even a single multibyte character
// may be split across chunks. Bytes are therefore buffered until a complete
// line is available, so parsing never sees a truncated event and UTF-8 is only
// decoded for whole lines.

/// Upper bound for one buffered, not yet terminated event line. A provider that
/// never terminates a line must fail the stream instead of growing the buffer
/// without limit.
pub const MAX_EVENT_BYTES: usize = 2 * 1024 * 1024;

/// One decoded SSE frame from an OpenAI-compatible provider.
#[derive(Debug)]
pub enum SseFrame {
    /// The provider signalled the end of the stream.
    Done,
    /// A JSON event payload.
    Event(serde_json::Value),
    /// A field or payload that carries no stream data.
    Ignore,
}

/// Buffering decoder that turns arbitrary transport chunks into complete lines.
#[derive(Debug)]
pub struct SseDecoder {
    buffer: Vec<u8>,
    max_event_bytes: usize,
}

impl SseDecoder {
    pub fn new() -> Self {
        Self::with_limit(MAX_EVENT_BYTES)
    }

    pub fn with_limit(max_event_bytes: usize) -> Self {
        SseDecoder {
            buffer: Vec::new(),
            max_event_bytes,
        }
    }

    /// Append a transport chunk and return every line it completed.
    pub fn push(&mut self, chunk: &[u8]) -> Result<Vec<String>, String> {
        self.buffer.extend_from_slice(chunk);
        let mut lines = Vec::new();
        while let Some(position) = self.buffer.iter().position(|byte| *byte == b'\n') {
            let mut line: Vec<u8> = self.buffer.drain(..=position).collect();
            line.pop();
            if line.last() == Some(&b'\r') {
                line.pop();
            }
            lines.push(
                String::from_utf8(line).map_err(|_| "SSE stream is not valid UTF-8".to_string())?,
            );
        }
        if self.buffer.len() > self.max_event_bytes {
            return Err(format!("SSE event exceeds {} bytes", self.max_event_bytes));
        }
        Ok(lines)
    }

    /// Finish the stream. A residual line is returned only when it is already a
    /// complete event (some providers omit the final newline); anything else is
    /// a truncated event that must not be silently dropped.
    pub fn finish(&mut self) -> Result<Option<String>, String> {
        if self.buffer.is_empty() {
            return Ok(None);
        }
        if self.buffer.iter().all(|byte| byte.is_ascii_whitespace()) {
            self.buffer.clear();
            return Ok(None);
        }
        let line = String::from_utf8(std::mem::take(&mut self.buffer))
            .map_err(|_| "SSE stream is not valid UTF-8".to_string())?;
        if is_complete_event_line(&line) {
            Ok(Some(line))
        } else {
            Err("Incomplete SSE event at end of stream".to_string())
        }
    }
}

impl Default for SseDecoder {
    fn default() -> Self {
        Self::new()
    }
}

/// Payload of an SSE `data:` field, with or without the optional space.
pub fn data_payload(line: &str) -> Option<&str> {
    line.strip_prefix("data:")
        .map(|rest| rest.strip_prefix(' ').unwrap_or(rest))
}

/// Parse one line into a frame. Malformed JSON is an error: silently skipping it
/// loses assistant text or tool arguments while reporting a successful run.
pub fn parse_frame(line: &str) -> Result<SseFrame, String> {
    let Some(data) = data_payload(line) else {
        return Ok(SseFrame::Ignore);
    };
    if data == "[DONE]" {
        return Ok(SseFrame::Done);
    }
    if data.is_empty() {
        return Ok(SseFrame::Ignore);
    }
    let event = serde_json::from_str::<serde_json::Value>(data)
        .map_err(|_| format!("Malformed SSE event payload ({} bytes)", data.len()))?;
    if let Some(error) = event.get("error") {
        let message = error
            .get("message")
            .and_then(|value| value.as_str())
            .map(str::to_string)
            .unwrap_or_else(|| error.to_string());
        return Err(format!("Provider stream error: {}", message));
    }
    Ok(SseFrame::Event(event))
}

fn is_complete_event_line(line: &str) -> bool {
    match data_payload(line) {
        Some(data) if data == "[DONE]" => true,
        Some(data) => serde_json::from_str::<serde_json::Value>(data).is_ok(),
        None => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn decode_all(chunks: &[&[u8]]) -> Result<Vec<String>, String> {
        let mut decoder = SseDecoder::new();
        let mut lines = Vec::new();
        for chunk in chunks {
            lines.extend(decoder.push(chunk)?);
        }
        if let Some(line) = decoder.finish()? {
            lines.push(line);
        }
        Ok(lines)
    }

    #[test]
    fn reassembles_events_and_multibyte_text_split_across_byte_chunks() {
        let body =
            "data: {\"choices\":[{\"delta\":{\"content\":\"héllo 🦀\"}}]}\n\ndata: [DONE]\n\n";
        let bytes = body.as_bytes();
        // One byte per chunk splits every line, the JSON body and both UTF-8
        // code points above.
        let chunks: Vec<&[u8]> = bytes.chunks(1).collect();
        let lines = decode_all(&chunks).unwrap();
        assert_eq!(
            lines,
            vec![
                "data: {\"choices\":[{\"delta\":{\"content\":\"héllo 🦀\"}}]}".to_string(),
                String::new(),
                "data: [DONE]".to_string(),
                String::new(),
            ]
        );
        let payload = data_payload(&lines[0]).unwrap();
        let event: serde_json::Value = serde_json::from_str(payload).unwrap();
        assert_eq!(event["choices"][0]["delta"]["content"], "héllo 🦀");
    }

    #[test]
    fn keeps_incomplete_events_out_of_the_stream() {
        let mut decoder = SseDecoder::new();
        assert!(decoder.push(b"data: {\"choices\":[").unwrap().is_empty());
        assert_eq!(
            decoder.push(b"{\"delta\":{\"content\":\"half\"}}]}\n").unwrap(),
            vec!["data: {\"choices\":[{\"delta\":{\"content\":\"half\"}}]}".to_string()]
        );
        assert!(decoder.finish().unwrap().is_none());
    }

    #[test]
    fn rejects_truncated_events_and_invalid_utf8() {
        let mut decoder = SseDecoder::new();
        decoder.push(b"data: {\"choices\":").unwrap();
        assert!(decoder.finish().is_err());

        let mut decoder = SseDecoder::new();
        decoder.push(&[0xff, 0xfe, b'\n']).unwrap_err();
    }

    #[test]
    fn accepts_a_complete_final_event_without_a_trailing_newline() {
        let mut decoder = SseDecoder::new();
        decoder.push(b"data: [DONE]").unwrap();
        assert_eq!(decoder.finish().unwrap(), Some("data: [DONE]".to_string()));
    }

    #[test]
    fn bounds_buffered_event_size() {
        let mut decoder = SseDecoder::with_limit(8);
        let error = decoder.push(b"data: 0123456789").unwrap_err();
        assert!(error.contains("exceeds"), "unexpected error: {}", error);
    }

    #[test]
    fn parses_frames_and_surfaces_provider_errors() {
        assert!(matches!(parse_frame(": keep-alive").unwrap(), SseFrame::Ignore));
        assert!(matches!(parse_frame("data: ").unwrap(), SseFrame::Ignore));
        assert!(matches!(parse_frame("data: [DONE]").unwrap(), SseFrame::Done));
        match parse_frame("data:{\"choices\":[]}").unwrap() {
            SseFrame::Event(event) => assert!(event["choices"].is_array()),
            other => panic!("expected event, got {:?}", other),
        }
        assert!(parse_frame("data: {\"choices\":").is_err());
        let provider_error = parse_frame("data: {\"error\":{\"message\":\"rate limited\"}}").unwrap_err();
        assert!(provider_error.contains("rate limited"));
    }
}
