use serde_json::{json, Value};
use uuid::Uuid;

pub const EVENT_SCHEMA: &str = include_str!("../../../service-runtime/observability/runtime-event.schema.json");

pub const MAX_EVENT_BYTES: usize = 256 * 1024;
pub const MAX_QUEUE_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_QUEUE_EVENTS: usize = 4096;
pub const LOG_FILE_BYTES: u64 = 2 * 1024 * 1024;
pub const MAX_REPORT_BYTES: u64 = 8 * 1024 * 1024;
pub const AUTOMATIC_REPORT_BYTES: u64 = 2 * 1024 * 1024;
pub const MAX_OBSERVED_EVENT_IDS: usize = 16384;
pub const MAX_PRODUCER_RANGES: usize = 1024;
pub const MAX_SOURCE_METADATA_BYTES: usize = 256 * 1024;

#[derive(Debug)]
pub struct RecordedError {
    pub source: anyhow::Error,
    pub diagnostics: Value,
}
impl std::fmt::Display for RecordedError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(formatter, "{}；incidentId={}", super::redaction::text(&self.source.to_string()), self.diagnostics["incidentId"].as_str().unwrap())
    }
}
impl std::error::Error for RecordedError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> { Some(self.source.as_ref()) }
}

pub fn render_error(error: anyhow::Error) -> String {
    if let Some(recorded) = error.downcast_ref::<RecordedError>() {
        let mut payload = json!({"message": super::redaction::text(&recorded.source.to_string()), "panoonDiagnostics": recorded.diagnostics});
        if let Some(logger) = super::LOGGER.get() {
            let id = recorded.diagnostics["incidentId"].as_str().unwrap();
            let state = std::fs::File::open(logger.root.join("incidents").join(format!("{id}.json")))
                .map_err(anyhow::Error::from).and_then(|file| serde_json::from_reader::<_, Value>(std::io::Read::take(file, 1024 * 1024)).map_err(anyhow::Error::from));
            payload["report"] = match state {
                Ok(state) => {
                    let complete = if state["revision"].as_u64().unwrap_or(0) > 0 {
                        state["reportId"].as_str().map(|id| super::export::report_receipt(&logger.root, id)).transpose()
                            .map(|index| index.map_or(Value::Null, |index| index["completeForRequestedScope"].clone()))
                    } else { Ok(Value::Null) };
                    let path = if state["revision"].as_u64().unwrap_or(0) > 0 {
                        state["reportId"].as_str().map(|id| super::export::report_path(&logger.root, id)).transpose()
                    } else { Ok(None) };
                    match (path, complete) {
                        (Ok(path), Ok(complete)) => json!({"reportId": state["reportId"], "revision": state["revision"], "state": state["state"],
                            "path": path.filter(|path| path.is_file()), "completeForRequestedScope": complete, "exportError": state["exportError"]}),
                        (Err(error), _) | (_, Err(error)) => json!({"reportId": state["reportId"], "state": state["state"], "exportError": super::redaction::text(&error.to_string())}),
                    }
                },
                Err(error) => json!({"state": "unavailable", "exportError": super::redaction::text(&error.to_string())}),
            };
        }
        return payload.to_string();
    }
    super::redaction::text(&error.to_string())
}

pub fn normalize_error(error: &anyhow::Error, code: &str, origin: &str) -> Value {
    if let Some(recorded) = error.downcast_ref::<RecordedError>() { return recorded.diagnostics.clone(); }
    normalize_std_error(error.as_ref(), code, origin)
}

pub fn normalize_std_error(error: &(dyn std::error::Error + 'static), code: &str, origin: &str) -> Value {
    let system = error.downcast_ref::<std::io::Error>();
    let chain = std::iter::successors(error.source(), |cause| cause.source());
    let causes = chain.take(128).map(|cause| {
        let system = cause.downcast_ref::<std::io::Error>();
        json!({"name": if system.is_some() {"IoError"} else {"Error"}, "message": cause.to_string(),
            "code": system.and_then(std::io::Error::raw_os_error), "stack": null})
    }).collect::<Vec<_>>();
    json!({"errorId": Uuid::new_v4().to_string(), "incidentId": Uuid::new_v4().to_string(),
        "name": if system.is_some() {"IoError"} else {"Error"}, "code": code, "message": error.to_string(), "stack": std::backtrace::Backtrace::force_capture().to_string(),
        "causes": causes, "origin": origin, "retryable": false,
        "details": {"systemCode": system.and_then(std::io::Error::raw_os_error),
            "causeLimitReached": std::iter::successors(error.source(), |cause| cause.source()).take(129).count() > 128}})
}
