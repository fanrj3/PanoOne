use std::{collections::{BTreeMap, VecDeque}, time::Instant};
use serde_json::{json, Value};

pub const SUMMARY_MILLIS: u64 = 30_000;
pub const RECENT_BYTES: usize = 512 * 1024;
pub const RECENT_EVENTS: usize = 256;

fn routine(item: &Value) -> bool {
    let event = item["event"].as_str().unwrap_or("");
    if !matches!(item["level"].as_str(), Some("info" | "debug")) || item["data"]["outcome"] == "cancelled" { return false; }
    event.starts_with("network.") || event.starts_with("file.") || event == "operation.progress"
        || item["message"] == "元信息处理进度"
        || matches!(item["data"]["action"].as_str(), Some("sync_download_progress" | "get_distributed_job" | "check_service_status"))
}

fn group_key(item: &Value) -> String {
    json!([item["context"]["jobId"], item["context"]["taskId"], item["component"],
        item["data"]["endpointName"], item["data"]["action"], item["data"]["stage"], item["data"]["childPid"]]).to_string()
}

fn error_key(item: &Value) -> String {
    json!([group_key(item), item["context"]["executionId"], item["error"]["code"],
        item["error"]["name"], item["data"]["statusCode"], item["level"], item["event"],
        if item["error"].is_object() { Value::Null } else { item["data"]["summary"]["text"].as_str().map_or(item["message"].clone(), |text| json!(text)) }]).to_string()
}

fn generated(level: &str, event: &str, message: &str, data: Value, context: Value) -> Value {
    json!({"generated": true, "level": level, "event": event, "message": message,
        "data": data, "context": context, "error": null})
}

struct Repeated { last: Value, count: u64, updated: Instant }

pub struct Policy {
    recent: VecDeque<(Value, usize)>,
    recent_bytes: usize,
    groups: BTreeMap<String, Value>,
    errors: BTreeMap<String, Repeated>,
    started: Instant,
}

impl Default for Policy {
    fn default() -> Self {
        Self { recent: VecDeque::new(), recent_bytes: 0, groups: BTreeMap::new(), errors: BTreeMap::new(), started: Instant::now() }
    }
}

impl Policy {
    pub fn confirmed(&mut self, item: &Value) {
        if let Some(previous) = self.errors.get_mut(&error_key(item)) {
            if item["error"].is_object() { previous.last["error"]["incidentId"] = item["error"]["incidentId"].clone(); }
        }
    }

    pub fn receipt(&self, item: &mut Value) {
        if let Some(previous) = self.errors.get(&error_key(item)) {
            if item["error"].is_object() { item["error"]["incidentId"] = previous.last["error"]["incidentId"].clone(); }
        }
    }

    fn remember(&mut self, item: &Value) {
        let bytes = serde_json::to_vec(item).expect("日志事件必须能够编码").len();
        if bytes > RECENT_BYTES { return; }
        while self.recent.len() >= RECENT_EVENTS || self.recent_bytes + bytes > RECENT_BYTES {
            if let Some((_, size)) = self.recent.pop_front() { self.recent_bytes -= size; }
        }
        self.recent.push_back((item.clone(), bytes)); self.recent_bytes += bytes;
    }

    fn summarize(&mut self, item: &Value) {
        let mut key = group_key(item);
        if self.groups.len() >= 63 && !self.groups.contains_key(&key) { key = "other".into(); }
        let group = self.groups.entry(key.clone()).or_insert_with(|| json!({
            "jobId": item["context"]["jobId"], "taskId": item["context"]["taskId"],
            "component": item["component"], "endpointName": item["data"]["endpointName"],
            "action": item["data"]["action"], "stage": item["data"]["stage"], "combined": key == "other",
            "count": 0, "successCount": 0, "failedCount": 0, "retryCount": 0,
            "bytesRead": 0, "bytesWritten": 0, "durationMs": 0.0,
            "minimumDurationMs": null, "maximumDurationMs": 0.0, "lastProgress": null
        }));
        group["count"] = json!(group["count"].as_u64().unwrap() + 1);
        let event = item["event"].as_str().unwrap_or("");
        if !event.ends_with(".started") {
            let failed = item["error"].is_object() || item["data"]["statusCode"].as_u64().is_some_and(|code| code >= 400)
                || matches!(item["data"]["outcome"].as_str(), Some("failed" | "httpError" | "retryableFailure"));
            let field = if failed { "failedCount" } else { "successCount" };
            if failed || item["data"]["outcome"] != "cancelled" && event.ends_with(".finished") { group[field] = json!(group[field].as_u64().unwrap() + 1); }
            if item["data"]["attempt"].as_u64().is_some_and(|attempt| attempt > 1) {
                group["retryCount"] = json!(group["retryCount"].as_u64().unwrap() + 1);
            }
            for field in ["bytesRead", "bytesWritten"] {
                group[field] = json!(group[field].as_u64().unwrap() + item["data"][field].as_u64().unwrap_or(0));
            }
            if let Some(duration) = item["data"]["durationMs"].as_f64() {
                group["durationMs"] = json!(group["durationMs"].as_f64().unwrap() + duration);
                group["minimumDurationMs"] = json!(group["minimumDurationMs"].as_f64().unwrap_or(duration).min(duration));
                group["maximumDurationMs"] = json!(group["maximumDurationMs"].as_f64().unwrap().max(duration));
            }
        }
        if item["data"]["completed"].is_number() {
            group["lastProgress"] = json!({"completed": item["data"]["completed"], "total": item["data"]["total"]});
        }
    }

    pub fn observe(&mut self, item: Value, debug: bool) -> Vec<Value> {
        let mut output = self.drain(false);
        if item["event"].as_str().is_some_and(|event| event.ends_with(".finished")) && item["error"].is_null()
            && matches!(item["level"].as_str(), Some("info" | "debug"))
            && !matches!(item["data"]["outcome"].as_str(), Some("cancelled" | "failed" | "httpError" | "retryableFailure"))
            && item["data"]["statusCode"].as_u64().is_none_or(|code| code < 400) {
            self.errors.retain(|_, previous| {
                if group_key(&previous.last) != group_key(&item) { return true; }
                if previous.count > 0 {
                    let mut event = previous.last.clone(); event["generated"] = json!(true);
                    event["data"]["summary"] = json!({"occurrences": previous.count, "repeated": true}); output.push(event);
                }
                false
            });
        }
        if routine(&item) {
            self.summarize(&item);
            if debug { output.push(item); } else { self.remember(&item); }
            return output;
        }
        let warning = matches!(item["level"].as_str(), Some("warn" | "error"));
        if warning {
            self.summarize(&item);
            let key = error_key(&item);
            if let Some(previous) = self.errors.get_mut(&key) {
                let incident = previous.last["error"]["incidentId"].clone();
                if item["error"].is_object() {
                    let mut item = item; item["error"]["incidentId"] = incident;
                    previous.last = item.clone(); previous.updated = Instant::now();
                    output.push(item); return output;
                }
                previous.count += 1; previous.last = item;
                if previous.last["error"].is_object() { previous.last["error"]["incidentId"] = incident; }
                return output;
            }
            if self.errors.len() >= 64 { output.extend(self.drain(true)); self.errors.clear(); }
            self.errors.insert(key, Repeated { last: item.clone(), count: 0, updated: Instant::now() });
        }
        if matches!(item["level"].as_str(), Some("error" | "fatal")) {
            let job = item["context"]["jobId"].as_str();
            let operation = item["context"]["operationId"].as_str();
            let mut retained = VecDeque::new();
            while let Some((recent, bytes)) = self.recent.pop_front() {
                if job.is_none() && operation.is_none() || job.is_some() && recent["context"]["jobId"].as_str() == job
                    || operation.is_some() && recent["context"]["operationId"].as_str() == operation {
                    self.recent_bytes -= bytes; output.push(recent);
                } else { retained.push_back((recent, bytes)); }
            }
            self.recent = retained;
        }
        output.push(item);
        output
    }

    pub fn drain(&mut self, force: bool) -> Vec<Value> {
        let mut output = Vec::new();
        let elapsed = self.started.elapsed().as_millis() as u64;
        if !force && elapsed < SUMMARY_MILLIS { return output; }
        let mut retained = VecDeque::new();
        while let Some((item, bytes)) = self.recent.pop_front() {
            let related = self.errors.values().any(|error| {
                let context = &error.last["context"];
                context["jobId"].is_null() && context["operationId"].is_null()
                    || context["jobId"].is_string() && context["jobId"] == item["context"]["jobId"]
                    || context["operationId"].is_string() && context["operationId"] == item["context"]["operationId"]
            });
            if related { self.recent_bytes -= bytes; output.push(item); } else { retained.push_back((item, bytes)); }
        }
        self.recent = retained;
        if !self.groups.is_empty() {
            output.push(generated("info", "telemetry.summary", "任务运行统计",
                json!({"windowMs": elapsed, "summary": {"groups": std::mem::take(&mut self.groups).into_values().collect::<Vec<_>>()}}), json!({})));
        }
        self.errors.retain(|_, repeated| {
            if repeated.count > 0 {
                let mut item = repeated.last.clone();
                if !item["data"]["summary"].is_object() { item["data"]["summary"] = json!({}); }
                item["data"]["summary"]["occurrences"] = json!(repeated.count);
                item["data"]["summary"]["repeated"] = json!(true);
                item["generated"] = json!(true);
                output.push(item); repeated.count = 0; repeated.updated = Instant::now();
                true
            } else { repeated.updated.elapsed().as_secs() < 60 }
        });
        self.started = Instant::now();
        output
    }
}
