//! AI Conversation Reactor — manages the full LLM conversation loop.
//!
//! The reactor uses a polling model for napi integration. TS calls:
//!   start_conversation() → poll_conversation() in a loop → provide_tool_results()
//! Events are buffered in an mpsc channel. The tokio task handles SSE streaming,
//! tool call detection, and multi-turn follow-ups.
//!
//! Poll event types:
//!   {"type":"token","data":"hello"}     — content delta
//!   {"type":"tool_calls","data":[...]}   — tool calls to execute
//!   {"type":"error","data":"message"}    — non-terminal diagnostic; the
//!                                          terminal event follows it
//!   {"type":"done","data":{"fullContent":"...","chainComplete":true,"status":"complete"}}
//!                                        — terminal event, delivered exactly once
//!   "waiting"                            — no events yet, keep polling
//!
//! `status` is `complete`, `cancelled` or `failed`; only `complete` means the
//! chain finished. A completed conversation stays registered until its terminal
//! event is polled, so a missed poll can never be mistaken for success.

use crate::ai::client::{
    chat_completion, parse_frame, ChatCompletionRequest, ChatMessage, SseDecoder, SseFrame,
};
use futures_util::StreamExt;
use std::collections::HashMap;
use std::sync::OnceLock;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::{Duration, Instant};

/// How long a finished conversation keeps its terminal event for a poll.
const FINISHED_CONVERSATION_TTL: Duration = Duration::from_secs(600);
/// Hard cap on finished conversations held for callers that stopped polling.
const MAX_FINISHED_CONVERSATIONS: usize = 32;
/// How long a tool turn waits for its results before failing.
const TOOL_RESULTS_TIMEOUT: Duration = Duration::from_secs(30);

/// Lazy global tokio runtime for spawning reactor tasks from sync napi context.
fn reactor_runtime() -> &'static tokio::runtime::Runtime {
    static RT: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
    RT.get_or_init(|| {
        tokio::runtime::Runtime::new()
            .expect("Failed to create tokio runtime for AI reactor")
    })
}

// ─── Types ───

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct ToolCallInfo {
    pub id: String,
    pub name: String,
    pub arguments: String,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct ToolResult {
    pub tool_call_id: String,
    pub tool_name: String,
    pub content: String,
}

#[derive(Debug, Clone, serde::Serialize)]
struct ReactorEvent {
    #[serde(rename = "type")]
    event_type: String,
    data: serde_json::Value,
}

/// Text of one streamed turn plus any tool calls it requested.
struct StreamedTurn {
    content: String,
    tool_calls: Vec<ToolCallInfo>,
}

/// Why one turn stopped before completing.
enum TurnFailure {
    /// The caller aborted while the turn was running.
    Cancelled { partial_content: String },
    /// The provider, transport or protocol failed.
    Failed { message: String, partial_content: String },
}

/// How the conversation loop ended.
enum LoopOutcome {
    Complete { full_content: String },
    Cancelled { full_content: String },
}

/// Loop failure that still carries the assistant text streamed before it.
struct LoopFailure {
    message: String,
    full_content: String,
}

// ─── Conversation State ───

pub struct ReactorState {
    pub endpoint: String,
    pub api_key: String,
    pub model: String,
    pub messages: Vec<ChatMessage>,
    pub tools_json: String,
    pub max_turns: i32,
    pub temperature: f64,
    pub abort_flag: Arc<AtomicBool>,
    /// Events from the async task to the poller
    pub events_rx: Arc<Mutex<tokio::sync::mpsc::UnboundedReceiver<String>>>,
    /// Channel to receive tool results from TS
    pub tool_results_tx: tokio::sync::mpsc::UnboundedSender<Vec<ToolResult>>,
}

// ─── Global Registry ───

static REGISTRY: Mutex<Option<HashMap<String, ConversationHandle>>> = Mutex::new(None);

struct ConversationHandle {
    abort_flag: Arc<AtomicBool>,
    events_rx: Arc<Mutex<tokio::sync::mpsc::UnboundedReceiver<String>>>,
    tool_results_tx: tokio::sync::mpsc::UnboundedSender<Vec<ToolResult>>,
    /// Set once the task emitted its terminal event; `None` while running.
    finished_at: Option<Instant>,
}

fn registry_map() -> &'static Mutex<Option<HashMap<String, ConversationHandle>>> {
    let reg = &REGISTRY;
    {
        let mut guard = reg.lock().unwrap();
        if guard.is_none() {
            *guard = Some(HashMap::new());
        }
    }
    reg
}

fn generate_conv_id() -> String {
    // A millisecond timestamp repeats for back-to-back starts and would replace
    // another live conversation's handle in the registry.
    format!("conv_{}", uuid::Uuid::new_v4())
}

// ─── Public API ───

/// Start a new AI conversation. Returns a conversation ID.
pub fn start_conversation(
    endpoint: String,
    api_key: String,
    model: String,
    messages_json: String,
    tools_json: String,
    max_turns: i32,
    temperature: f64,
) -> Result<String, String> {
    // Endpoint is used as-is — user provides the full chat completions URL

    let conv_id = generate_conv_id();
    let abort_flag = Arc::new(AtomicBool::new(false));

    let messages: Vec<ChatMessage> = serde_json::from_str(&messages_json)
        .map_err(|e| format!("Failed to parse messages: {}", e))?;

    let (events_tx, events_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
    let (tool_results_tx, tool_results_rx) = tokio::sync::mpsc::unbounded_channel::<Vec<ToolResult>>();

    // Register handle
    {
        let mut guard = registry_map().lock().unwrap();
        let map = guard.as_mut().unwrap();
        prune_finished(map);
        map.insert(conv_id.clone(), ConversationHandle {
            abort_flag: abort_flag.clone(),
            events_rx: Arc::new(Mutex::new(events_rx)),
            tool_results_tx: tool_results_tx.clone(),
            finished_at: None,
        });
    }

    // Spawn the async conversation loop. The task owns the terminal event: the
    // loop only reports how it ended, so a failure or cancellation can never be
    // recorded as a successful completion.
    let conv_id_clone = conv_id.clone();
    reactor_runtime().spawn(async move {
        let terminal_tx = events_tx.clone();
        let outcome = run_conversation_loop(
            endpoint, api_key, model, messages, tools_json,
            max_turns, temperature, abort_flag, events_tx,
            tool_results_rx,
        ).await;
        match outcome {
            Ok(LoopOutcome::Complete { full_content }) => {
                let _ = terminal_tx.send(terminal_event("complete", &full_content, true, None));
            }
            Ok(LoopOutcome::Cancelled { full_content }) => {
                let _ = terminal_tx.send(terminal_event("cancelled", &full_content, false, None));
            }
            Err(failure) => {
                let _ = terminal_tx.send(error_event(&failure.message));
                let _ = terminal_tx.send(terminal_event(
                    "failed", &failure.full_content, false, Some(&failure.message),
                ));
            }
        }
        finish_conversation(&conv_id_clone);
    });

    Ok(conv_id)
}

/// Poll for the next event from an ongoing conversation.
/// Returns a JSON event string, or "\"waiting\"" if no events available.
pub fn poll_conversation(conv_id: &str) -> Result<String, String> {
    let mut guard = registry_map().lock().unwrap();
    let map = guard.as_mut().unwrap();
    let mut remove = false;

    let event = {
        let Some(handle) = map.get_mut(conv_id) else {
            return Ok(terminal_event(
                "failed", "", false,
                Some(&format!("Conversation {} is no longer active", conv_id)),
            ));
        };
        let mut rx = handle.events_rx.lock().unwrap();
        match rx.try_recv() {
            Ok(event) => {
                remove = is_terminal_payload(&event);
                event
            }
            Err(tokio::sync::mpsc::error::TryRecvError::Empty) if handle.finished_at.is_some() => {
                // The task finished but its terminal event never reached the
                // queue (a panic inside the task): report the failure once.
                remove = true;
                terminal_event("failed", "", false, Some("Conversation ended without a terminal event"))
            }
            Err(tokio::sync::mpsc::error::TryRecvError::Empty) => "\"waiting\"".to_string(),
            Err(tokio::sync::mpsc::error::TryRecvError::Disconnected) => {
                remove = true;
                terminal_event("failed", "", false, Some("Conversation stream closed unexpectedly"))
            }
        }
    };

    if remove {
        map.remove(conv_id);
    }
    Ok(event)
}

/// Provide tool execution results back to an ongoing conversation.
pub fn provide_tool_results(conv_id: &str, results_json: &str) -> Result<(), String> {
    let guard = registry_map().lock().unwrap();
    let map = guard.as_ref().unwrap();
    let handle = map.get(conv_id)
        .ok_or_else(|| format!("Conversation {} not found", conv_id))?;

    let results: Vec<ToolResult> = serde_json::from_str(results_json)
        .map_err(|e| format!("Failed to parse tool results: {}", e))?;

    handle.tool_results_tx.send(results)
        .map_err(|e| format!("Failed to send tool results: {}", e))
}

/// Abort an ongoing conversation.
pub fn abort_conversation(conv_id: &str) -> Result<(), String> {
    let guard = registry_map().lock().unwrap();
    let map = guard.as_ref().unwrap();
    let handle = map.get(conv_id)
        .ok_or_else(|| format!("Conversation {} not found", conv_id))?;
    handle.abort_flag.store(true, Ordering::SeqCst);
    Ok(())
}

fn finish_conversation(conv_id: &str) {
    if let Ok(mut guard) = REGISTRY.lock() {
        let Some(map) = guard.as_mut() else { return };
        if let Some(handle) = map.get_mut(conv_id) {
            handle.finished_at = Some(Instant::now());
        }
        prune_finished(map);
    }
}

/// Terminal events are kept until polled; abandoned ones are bounded by age and
/// count so a caller that stops polling cannot grow the registry without limit.
fn prune_finished(map: &mut HashMap<String, ConversationHandle>) {
    if let Some(cutoff) = Instant::now().checked_sub(FINISHED_CONVERSATION_TTL) {
        map.retain(|_, handle| handle.finished_at.map_or(true, |finished| finished > cutoff));
    }

    let mut finished: Vec<(String, Instant)> = map
        .iter()
        .filter_map(|(id, handle)| handle.finished_at.map(|at| (id.clone(), at)))
        .collect();
    if finished.len() <= MAX_FINISHED_CONVERSATIONS {
        return;
    }
    finished.sort_by_key(|(_, at)| *at);
    let excess = finished.len() - MAX_FINISHED_CONVERSATIONS;
    for (id, _) in finished.into_iter().take(excess) {
        map.remove(&id);
    }
}

// ─── Event Encoding ───

fn emit(events_tx: &tokio::sync::mpsc::UnboundedSender<String>, event_type: &str, data: serde_json::Value) {
    let event = ReactorEvent { event_type: event_type.to_string(), data };
    let _ = events_tx.send(serde_json::to_string(&event).unwrap_or_default());
}

fn error_event(message: &str) -> String {
    serde_json::json!({ "type": "error", "data": message }).to_string()
}

fn terminal_event(status: &str, full_content: &str, chain_complete: bool, error: Option<&str>) -> String {
    let mut data = serde_json::json!({
        "fullContent": full_content,
        "chainComplete": chain_complete,
        "status": status,
    });
    if let Some(error) = error {
        data["error"] = serde_json::json!(error);
    }
    serde_json::json!({ "type": "done", "data": data }).to_string()
}

fn is_terminal_payload(event: &str) -> bool {
    serde_json::from_str::<serde_json::Value>(event)
        .map(|event| event["type"] == "done")
        .unwrap_or(false)
}

// ─── Core Conversation Loop ───

async fn run_conversation_loop(
    endpoint: String,
    api_key: String,
    model: String,
    mut messages: Vec<ChatMessage>,
    tools_json: String,
    max_turns: i32,
    temperature: f64,
    abort_flag: Arc<AtomicBool>,
    events_tx: tokio::sync::mpsc::UnboundedSender<String>,
    mut tool_results_rx: tokio::sync::mpsc::UnboundedReceiver<Vec<ToolResult>>,
) -> Result<LoopOutcome, LoopFailure> {
    // Everything the assistant said across the chain. The terminal event reports
    // this, not the last turn, so earlier text survives a tool turn.
    let mut aggregate = String::new();
    let mut turn = 0;

    loop {
        if abort_flag.load(Ordering::SeqCst) {
            return Ok(LoopOutcome::Cancelled { full_content: aggregate });
        }

        if turn >= max_turns {
            return Err(LoopFailure {
                message: format!("Max turns ({}) reached", max_turns),
                full_content: aggregate,
            });
        }

        let first_turn = turn == 0;
        let turn_result = if first_turn {
            stream_turn(
                &endpoint, &api_key, &model, &messages, &tools_json,
                temperature, &abort_flag, &events_tx,
            ).await
        } else {
            follow_up_turn(
                &endpoint, &api_key, &model, &messages, &tools_json, &abort_flag,
            ).await
        };

        let streamed = match turn_result {
            Ok(streamed) => streamed,
            Err(TurnFailure::Cancelled { partial_content }) => {
                aggregate.push_str(&partial_content);
                return Ok(LoopOutcome::Cancelled { full_content: aggregate });
            }
            Err(TurnFailure::Failed { message, partial_content }) => {
                // Partial text was already streamed; report it in the terminal
                // event so retained content matches what the user saw.
                aggregate.push_str(&partial_content);
                return Err(LoopFailure { message, full_content: aggregate });
            }
        };

        let pending = append_turn_content(&mut aggregate, &streamed.content);
        if !first_turn && !pending.is_empty() {
            // Follow-up turns are buffered; emit one burst with the same
            // separator the aggregate used so streamed text stays identical.
            emit(&events_tx, "token", serde_json::json!(pending));
        }

        if streamed.tool_calls.is_empty() {
            return Ok(LoopOutcome::Complete { full_content: aggregate });
        }

        emit(&events_tx, "tool_calls", serde_json::to_value(&streamed.tool_calls).unwrap_or_default());
        messages.push(build_assistant_message(&streamed.content, &streamed.tool_calls));

        let results = match tokio::time::timeout(TOOL_RESULTS_TIMEOUT, tool_results_rx.recv()).await {
            Ok(Some(results)) => results,
            Ok(None) => {
                return Err(LoopFailure {
                    message: "Tool result channel closed".to_string(),
                    full_content: aggregate,
                });
            }
            Err(_) => {
                return Err(LoopFailure {
                    message: "Timeout waiting for tool results".to_string(),
                    full_content: aggregate,
                });
            }
        };

        for result in &results {
            messages.push(ChatMessage {
                role: "tool".to_string(),
                content: serde_json::to_string(&result.content).unwrap_or_else(|_| result.content.clone()),
                tool_call_id: Some(result.tool_call_id.clone()),
                tool_calls: None,
            });
        }

        turn += 1;
    }
}

/// Append one turn's assistant text to the chain-wide aggregate and return the
/// text that still has to be streamed to the caller.
fn append_turn_content(aggregate: &mut String, content: &str) -> String {
    if content.is_empty() {
        return String::new();
    }
    let separator = if aggregate.is_empty() { "" } else { "\n\n" };
    aggregate.push_str(separator);
    aggregate.push_str(content);
    format!("{}{}", separator, content)
}

// ─── Streaming First Turn ───

async fn stream_turn(
    endpoint: &str,
    api_key: &str,
    model: &str,
    messages: &[ChatMessage],
    tools_json: &str,
    temperature: f64,
    abort_flag: &Arc<AtomicBool>,
    events_tx: &tokio::sync::mpsc::UnboundedSender<String>,
) -> Result<StreamedTurn, TurnFailure> {
    let tools = parse_tools(tools_json)?;

    let client = reqwest::Client::new();
    let request = ChatCompletionRequest {
        model: model.to_string(),
        messages: messages.to_vec(),
        tools,
        temperature: Some(temperature as f32),
        max_tokens: Some(4096),
        stream: Some(true),
    };

    let resp = client
        .post(endpoint)
        .header("Authorization", format!("Bearer {}", api_key))
        .header("Content-Type", "application/json")
        .json(&request)
        .send()
        .await
        .map_err(|e| TurnFailure::Failed {
            message: format!("HTTP error: {}", e),
            partial_content: String::new(),
        })?;

    if !resp.status().is_success() {
        let status = resp.status();
        let body = resp.text().await.unwrap_or_default();
        return Err(TurnFailure::Failed {
            message: format!("API error {}: {}", status, body),
            partial_content: String::new(),
        });
    }

    let mut stream = resp.bytes_stream();
    let mut decoder = SseDecoder::new();
    let mut content = String::new();
    let mut tool_calls = ToolCallBuilder::default();
    let mut completed = false;

    while let Some(chunk) = stream.next().await {
        if abort_flag.load(Ordering::SeqCst) {
            return Err(TurnFailure::Cancelled { partial_content: content });
        }

        let chunk = chunk.map_err(|e| TurnFailure::Failed {
            message: format!("Stream error: {}", e),
            partial_content: content.clone(),
        })?;

        let lines = decoder.push(&chunk).map_err(|message| TurnFailure::Failed {
            message,
            partial_content: content.clone(),
        })?;

        for line in lines {
            match parse_frame(&line) {
                Ok(SseFrame::Done) => completed = true,
                Ok(SseFrame::Event(event)) => apply_stream_event(&event, &mut content, &mut tool_calls, events_tx),
                Ok(SseFrame::Ignore) => {}
                Err(message) => {
                    return Err(TurnFailure::Failed { message, partial_content: content });
                }
            }
            if completed {
                break;
            }
        }
        if completed {
            break;
        }
    }

    if !completed {
        match decoder.finish() {
            Ok(Some(line)) => {
                if let Ok(SseFrame::Event(event)) = parse_frame(&line) {
                    apply_stream_event(&event, &mut content, &mut tool_calls, events_tx);
                }
            }
            Ok(None) => {}
            Err(message) => return Err(TurnFailure::Failed { message, partial_content: content }),
        }
    }

    Ok(StreamedTurn { content, tool_calls: tool_calls.finish() })
}

/// Apply one decoded provider event to the turn's text and tool calls.
fn apply_stream_event(
    event: &serde_json::Value,
    content: &mut String,
    tool_calls: &mut ToolCallBuilder,
    events_tx: &tokio::sync::mpsc::UnboundedSender<String>,
) {
    let delta = &event["choices"][0]["delta"];

    if let Some(text) = delta["content"].as_str() {
        if !text.is_empty() {
            content.push_str(text);
            emit(events_tx, "token", serde_json::json!(text));
        }
    }

    if let Some(deltas) = delta["tool_calls"].as_array() {
        for delta in deltas {
            tool_calls.apply_delta(delta);
        }
    }
}

// ─── Non-Streaming Follow-Up Turn ───

async fn follow_up_turn(
    endpoint: &str,
    api_key: &str,
    model: &str,
    messages: &[ChatMessage],
    tools_json: &str,
    abort_flag: &Arc<AtomicBool>,
) -> Result<StreamedTurn, TurnFailure> {
    if abort_flag.load(Ordering::SeqCst) {
        return Err(TurnFailure::Cancelled { partial_content: String::new() });
    }

    let tools = parse_tools(tools_json)?;

    let request = ChatCompletionRequest {
        model: model.to_string(),
        messages: messages.to_vec(),
        tools,
        temperature: Some(0.7),
        max_tokens: Some(4096),
        stream: Some(false),
    };

    let response = chat_completion(endpoint, api_key, &request).await
        .map_err(|message| TurnFailure::Failed { message, partial_content: String::new() })?;

    let first_choice = response.choices.into_iter().next()
        .ok_or_else(|| TurnFailure::Failed {
            message: "No choices in response".to_string(),
            partial_content: String::new(),
        })?;

    let tool_calls = first_choice.message.tool_calls
        .unwrap_or_default()
        .into_iter()
        .map(|tc| ToolCallInfo {
            id: tc.id,
            name: tc.function.name,
            arguments: tc.function.arguments,
        })
        .collect();

    Ok(StreamedTurn {
        content: first_choice.message.content.unwrap_or_default(),
        tool_calls,
    })
}

fn parse_tools(tools_json: &str) -> Result<Option<Vec<serde_json::Value>>, TurnFailure> {
    if tools_json.is_empty() || tools_json == "[]" {
        return Ok(None);
    }
    serde_json::from_str(tools_json)
        .map(Some)
        .map_err(|e| TurnFailure::Failed {
            message: format!("Invalid tools JSON: {}", e),
            partial_content: String::new(),
        })
}

// ─── Helpers ───

#[derive(Debug, Default, serde::Serialize)]
struct ToolCallAccum {
    id: String,
    name: String,
    arguments: String,
}

/// Accumulates streamed tool-call deltas.
#[derive(Debug, Default)]
struct ToolCallBuilder {
    slots: Vec<Option<ToolCallAccum>>,
}

impl ToolCallBuilder {
    /// Deltas are keyed by `index` and the fragments of parallel calls
    /// interleave, so arguments must never be appended to a single "last" call.
    fn apply_delta(&mut self, delta: &serde_json::Value) {
        let slot = match delta["index"].as_u64() {
            Some(index) => index as usize,
            None => match delta["id"].as_str() {
                Some(id) => self.slots
                    .iter()
                    .position(|slot| slot.as_ref().is_some_and(|call| call.id == id))
                    .unwrap_or(self.slots.len()),
                None => self.slots.len().saturating_sub(1),
            },
        };

        if self.slots.len() <= slot {
            self.slots.resize_with(slot + 1, || None);
        }
        let call = self.slots[slot].get_or_insert_with(ToolCallAccum::default);
        if let Some(id) = delta["id"].as_str().filter(|id| !id.is_empty()) {
            call.id = id.to_string();
        }
        if let Some(name) = delta["function"]["name"].as_str().filter(|name| !name.is_empty()) {
            call.name = name.to_string();
        }
        if let Some(arguments) = delta["function"]["arguments"].as_str() {
            call.arguments.push_str(arguments);
        }
    }

    fn finish(self) -> Vec<ToolCallInfo> {
        self.slots
            .into_iter()
            .flatten()
            .filter(|call| !call.name.is_empty() || !call.id.is_empty())
            .map(|call| ToolCallInfo {
                id: call.id,
                name: call.name,
                arguments: call.arguments,
            })
            .collect()
    }
}

fn build_assistant_message(content: &str, tool_calls: &[ToolCallInfo]) -> ChatMessage {
    let tcs: Vec<serde_json::Value> = tool_calls
        .iter()
        .map(|tc| serde_json::json!({
            "id": tc.id,
            "type": "function",
            "function": {
                "name": tc.name,
                "arguments": tc.arguments,
            }
        }))
        .collect();

    ChatMessage {
        role: "assistant".to_string(),
        content: content.to_string(),
        tool_call_id: None,
        tool_calls: if tcs.is_empty() { None } else { Some(serde_json::Value::Array(tcs)) },
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::MutexGuard;

    /// The registry is process-global; tests that inspect it take this lock so
    /// their counts are not disturbed by a parallel sibling.
    static REGISTRY_TEST_LOCK: Mutex<()> = Mutex::new(());

    fn lock_registry() -> MutexGuard<'static, ()> {
        REGISTRY_TEST_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn test_id(label: &str) -> String {
        format!("test_{}_{}", label, uuid::Uuid::new_v4())
    }

    fn insert_handle(id: &str) -> tokio::sync::mpsc::UnboundedSender<String> {
        let (events_tx, events_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        let (tool_results_tx, _tool_results_rx) = tokio::sync::mpsc::unbounded_channel::<Vec<ToolResult>>();
        registry_map().lock().unwrap().as_mut().unwrap().insert(id.to_string(), ConversationHandle {
            abort_flag: Arc::new(AtomicBool::new(false)),
            events_rx: Arc::new(Mutex::new(events_rx)),
            tool_results_tx,
            finished_at: None,
        });
        events_tx
    }

    #[test]
    fn terminal_event_survives_the_task_and_is_delivered_once() {
        let _guard = lock_registry();
        let id = test_id("terminal");
        let events_tx = insert_handle(&id);

        events_tx.send(error_event("provider refused")).unwrap();
        events_tx.send(terminal_event("failed", "partial text", false, Some("provider refused"))).unwrap();
        finish_conversation(&id);

        let error = poll_conversation(&id).unwrap();
        assert!(error.contains("\"type\":\"error\""), "unexpected event: {}", error);

        let terminal = poll_conversation(&id).unwrap();
        let terminal: serde_json::Value = serde_json::from_str(&terminal).unwrap();
        assert_eq!(terminal["type"], "done");
        assert_eq!(terminal["data"]["status"], "failed");
        assert_eq!(terminal["data"]["fullContent"], "partial text");
        assert_eq!(terminal["data"]["chainComplete"], false);
        assert_eq!(terminal["data"]["error"], "provider refused");

        // The record is gone, and a missing record reports failure — never a
        // synthetic successful completion.
        let gone: serde_json::Value = serde_json::from_str(&poll_conversation(&id).unwrap()).unwrap();
        assert_eq!(gone["type"], "done");
        assert_eq!(gone["data"]["status"], "failed");
        assert!(gone["data"]["error"].as_str().unwrap().contains("no longer active"));
    }

    #[test]
    fn finished_conversation_without_terminal_event_reports_failure_once() {
        let _guard = lock_registry();
        let id = test_id("panicked");
        let _events_tx = insert_handle(&id);
        finish_conversation(&id);

        let event: serde_json::Value = serde_json::from_str(&poll_conversation(&id).unwrap()).unwrap();
        assert_eq!(event["type"], "done");
        assert_eq!(event["data"]["status"], "failed");
        assert_eq!(event["data"]["chainComplete"], false);

        let gone: serde_json::Value = serde_json::from_str(&poll_conversation(&id).unwrap()).unwrap();
        assert_eq!(gone["data"]["status"], "failed");
    }

    #[test]
    fn abandoned_finished_conversations_are_bounded() {
        let _guard = lock_registry();
        let mut ids = Vec::new();
        for index in 0..MAX_FINISHED_CONVERSATIONS + 4 {
            let id = test_id(&format!("abandoned{}", index));
            let _events_tx = insert_handle(&id);
            finish_conversation(&id);
            ids.push(id);
        }

        let retained = registry_map().lock().unwrap().as_ref().unwrap()
            .values()
            .filter(|handle| handle.finished_at.is_some())
            .count();
        assert!(retained <= MAX_FINISHED_CONVERSATIONS, "retained {} finished conversations", retained);

        // Cleanup so later assertions in this binary see an empty registry.
        let mut guard = registry_map().lock().unwrap();
        let map = guard.as_mut().unwrap();
        for id in ids {
            map.remove(&id);
        }
    }

    #[test]
    fn streamed_tool_arguments_survive_byte_split_chunks() {
        let body = concat!(
            "data: {\"choices\":[{\"delta\":{\"content\":\"Grüße 🦀\"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_a\",",
            "\"function\":{\"name\":\"document_insert\",\"arguments\":\"\"}}]}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,",
            "\"function\":{\"arguments\":\"{\\\"text\\\":\\\"Grüße\"}}]}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,",
            "\"function\":{\"arguments\":\" 🦀\\\"}\"}}]}}]}\n\n",
            "data: [DONE]\n\n",
        );

        let (events_tx, mut events_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        let mut content = String::new();
        let mut builder = ToolCallBuilder::default();
        let mut decoder = SseDecoder::new();
        for byte in body.as_bytes() {
            for line in decoder.push(&[*byte]).unwrap() {
                if let Ok(SseFrame::Event(event)) = parse_frame(&line) {
                    apply_stream_event(&event, &mut content, &mut builder, &events_tx);
                }
            }
        }
        assert!(decoder.finish().unwrap().is_none());

        assert_eq!(content, "Grüße 🦀");
        let calls = builder.finish();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].id, "call_a");
        assert_eq!(calls[0].name, "document_insert");
        assert_eq!(calls[0].arguments, "{\"text\":\"Grüße 🦀\"}");

        // Streamed tokens must reproduce the turn text exactly.
        let mut streamed = String::new();
        while let Ok(token) = events_rx.try_recv() {
            let event: serde_json::Value = serde_json::from_str(&token).unwrap();
            streamed.push_str(event["data"].as_str().unwrap());
        }
        assert_eq!(streamed, content);
    }

    #[test]
    fn turn_text_is_aggregated_across_tool_turns_without_duplication() {
        let mut aggregate = String::new();
        assert_eq!(append_turn_content(&mut aggregate, "I will check the document."), "I will check the document.");
        assert_eq!(append_turn_content(&mut aggregate, ""), "");
        assert_eq!(append_turn_content(&mut aggregate, "Here is the answer."), "\n\nHere is the answer.");
        assert_eq!(aggregate, "I will check the document.\n\nHere is the answer.");
    }

    #[test]
    fn tool_call_arguments_split_across_deltas_are_reassembled_per_index() {
        let deltas = vec![
            serde_json::json!({ "index": 0, "id": "call_a", "function": { "name": "document_insert", "arguments": "" } }),
            serde_json::json!({ "index": 1, "id": "call_b", "function": { "name": "document_read", "arguments": "" } }),
            serde_json::json!({ "index": 0, "function": { "arguments": "{\"text\":\"h" } }),
            serde_json::json!({ "index": 1, "function": { "arguments": "{\"path\":\"b" } }),
            serde_json::json!({ "index": 0, "function": { "arguments": "ello\"}" } }),
            serde_json::json!({ "index": 1, "function": { "arguments": ".html\"}" } }),
        ];
        let mut builder = ToolCallBuilder::default();
        for delta in &deltas {
            builder.apply_delta(delta);
        }
        let calls = builder.finish();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].id, "call_a");
        assert_eq!(calls[0].name, "document_insert");
        assert_eq!(calls[0].arguments, "{\"text\":\"hello\"}");
        assert_eq!(calls[1].id, "call_b");
        assert_eq!(calls[1].name, "document_read");
        assert_eq!(calls[1].arguments, "{\"path\":\"b.html\"}");
    }
}
