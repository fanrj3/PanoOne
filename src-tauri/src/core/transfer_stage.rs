//! Prepare plan requests and evaluate recorded responses independently of transport.

use super::transfer_expression::compare;
use super::transfer_plan::TransferPlan;
use anyhow::{bail, ensure, Context, Result};
use regex::Regex;
use reqwest::Url;
use serde_json::{json, Map, Value};
use std::cmp::Ordering;

pub struct StageRequest {
    pub method: reqwest::Method,
    pub url: Url,
    pub headers: reqwest::header::HeaderMap,
    pub body: Option<String>,
}

#[derive(Debug, PartialEq)]
pub struct StageFailure {
    pub code: String,
    pub category: String,
    pub http_status: Option<u16>,
    pub variables: Map<String, Value>,
    pub message: Option<String>,
    pub retryable: bool,
}

impl StageFailure {
    pub(super) fn with_variables(mut self, variables: Map<String, Value>) -> Self {
        self.variables = variables;
        self
    }
}

type Outcome<T> = Result<T, StageFailure>;

/// The `http` bindings of a response: `{http.status}` is the status code and
/// `{http.reason}` its canonical reason phrase, so a plan can repeat 0.6.6
/// texts that printed the status as `404 Not Found`.
pub(super) fn http_bindings(status: Option<u16>) -> Value {
    let reason = status.map(|status| {
        reqwest::StatusCode::from_u16(status)
            .ok()
            .and_then(|status| status.canonical_reason())
            .unwrap_or("<unknown status code>")
    });
    json!({"status": status, "reason": reason})
}

pub(super) fn escaped(key: &str) -> String {
    key.replace('~', "~0").replace('/', "~1")
}

pub(super) fn bindings(
    context: &Value,
    variables: &Map<String, Value>,
    local: Option<&Map<String, Value>>,
) -> Value {
    let mut view = variables.clone();
    if let Some(local) = local {
        view.extend(local.clone());
    }
    if let Some(context) = context.as_object() {
        view.extend(context.clone());
    }
    view.insert("var".to_owned(), Value::Object(variables.clone()));
    Value::Object(view)
}

pub(super) fn test(plan: &TransferPlan, path: &str, context: &Value) -> Result<bool> {
    let result = plan.evaluate(path, context)?;
    if result.is_null() {
        return Ok(false);
    }
    result
        .as_bool()
        .context("transfer rule must evaluate to a boolean")
}

pub(super) fn fail(
    plan: &TransferPlan,
    path: &str,
    spec: &Value,
    context: &Value,
    default_code: &str,
) -> Result<StageFailure> {
    let message = spec
        .get("message")
        .map(|_| plan.render(&format!("{path}/message"), context))
        .transpose()?;
    let code = spec
        .as_str()
        .or_else(|| spec["fail"].as_str())
        .or_else(|| spec["code"].as_str())
        .unwrap_or(default_code);
    Ok(StageFailure {
        code: code.to_owned(),
        category: spec["category"]
            .as_str()
            .unwrap_or("invalid_data")
            .to_owned(),
        retryable: spec["retryable"].as_bool().unwrap_or(false),
        http_status: None,
        variables: Map::new(),
        message,
    })
}

pub(super) fn status_matches(condition: &str, status: u16) -> Result<bool> {
    let (class, except) = match condition.split_once(" except ") {
        Some((class, except)) => (class, Some(except)),
        None => (condition, None),
    };
    let matches = if let Some(class) = class.strip_suffix("xx") {
        let class = class.parse::<u16>()?;
        ensure!((1..=5).contains(&class), "invalid HTTP status class");
        status / 100 == class
    } else {
        let class = class.parse::<u16>()?;
        ensure!((100..=599).contains(&class), "invalid HTTP status");
        status == class
    };
    let mut excluded = false;
    if let Some(except) = except {
        for item in except.split(',') {
            let code = item.trim().parse::<u16>()?;
            ensure!((100..=599).contains(&code), "invalid HTTP status exception");
            excluded |= status == code;
        }
    }
    Ok(matches && !excluded)
}

pub(super) fn failure_for(
    plan: &TransferPlan,
    path: &str,
    stage: &Value,
    context: &Value,
    status: u16,
    parse_error: bool,
) -> Result<Option<StageFailure>> {
    if let Some(failures) = stage["failures"].as_array() {
        for (index, spec) in failures.iter().enumerate() {
            let path = format!("{path}/failures/{index}");
            let rule = spec["when"].as_str().unwrap();
            let applies = if rule == "parse" {
                parse_error
            } else if let Some(condition) = rule.strip_prefix("status ") {
                !parse_error && status_matches(condition, status)?
            } else {
                !parse_error && test(plan, &format!("{path}/when"), context)?
            };
            if applies {
                let mut failure = fail(plan, &path, spec, context, "failed")?;
                failure.http_status = Some(status);
                return Ok(Some(failure));
            }
        }
    }
    Ok(None)
}

impl TransferPlan {
    pub fn stage_request(
        &self,
        index: usize,
        context: &Value,
        variables: &Map<String, Value>,
        allowed_hosts: &[String],
        header_choice: usize,
    ) -> Result<Option<StageRequest>> {
        let stage = self.document()["stages"]
            .get(index)
            .context("transfer stage index out of range")?;
        let path = format!("/stages/{index}");
        let context = bindings(context, variables, None);
        if stage.get("when").is_some() && !test(self, &format!("{path}/when"), &context)? {
            return Ok(None);
        }
        let path = format!("{path}/request");
        let request = &stage["request"];
        let method = request["method"].as_str().unwrap().parse()?;
        let url = self.render_url(&format!("{path}/url"), &context, allowed_hosts)?;
        let mut headers = reqwest::header::HeaderMap::new();
        if let Some(configured) = request["headers"].as_object() {
            for key in configured.keys() {
                let name: reqwest::header::HeaderName = key.parse()?;
                ensure!(
                    name != reqwest::header::HOST && name != reqwest::header::PROXY_AUTHORIZATION,
                    "plan cannot override a routing header"
                );
                let value = self.render(&format!("{path}/headers/{}", escaped(key)), &context)?;
                let mut value: reqwest::header::HeaderValue = value.parse()?;
                value.set_sensitive(true);
                headers.insert(name, value);
            }
        }
        if let Some(choices) = request["headerChoices"].as_object() {
            for (key, values) in choices {
                let name: reqwest::header::HeaderName = key.parse()?;
                ensure!(
                    name != reqwest::header::HOST && name != reqwest::header::PROXY_AUTHORIZATION,
                    "plan cannot override a routing header"
                );
                let values = values.as_array().unwrap();
                headers.insert(
                    name,
                    values[header_choice % values.len()]
                        .as_str()
                        .unwrap()
                        .parse()?,
                );
            }
        }
        let body = request
            .get("body")
            .map(|_| self.render(&format!("{path}/body"), &context))
            .transpose()?;
        Ok(Some(StageRequest {
            method,
            url,
            headers,
            body,
        }))
    }

    /// Applies one response atomically. Failed stages leave the prior variables intact.
    pub fn apply_stage_response(
        &self,
        index: usize,
        context: &Value,
        variables: &mut Map<String, Value>,
        status: u16,
        raw_body: &[u8],
    ) -> Result<Outcome<()>> {
        let stage = self.document()["stages"]
            .get(index)
            .context("transfer stage index out of range")?;
        let path = format!("/stages/{index}");
        let mut context = Value::Object(context.as_object().cloned().unwrap_or_default());
        context["http"] = http_bindings(Some(status));
        let bound = bindings(&context, variables, None);
        if let Some(failure) = failure_for(self, &path, stage, &bound, status, false)? {
            return Ok(Err(failure));
        }
        if !(200..300).contains(&status) {
            return Ok(Err(StageFailure {
                code: "failed".to_owned(),
                category: "network".to_owned(),
                message: None,
                retryable: status >= 500 || status == 408 || status == 429,
                http_status: Some(status),
                variables: Map::new(),
            }));
        }
        let response = &stage["response"];
        if response["minBytes"]["value"]
            .as_u64()
            .is_some_and(|minimum| (raw_body.len() as u64) < minimum)
        {
            return Ok(Err(fail(
                self,
                &format!("{path}/response/minBytes/failure"),
                &response["minBytes"]["failure"],
                &bound,
                "failed",
            )?));
        }
        let skip = response["skipBytes"].as_u64().unwrap_or(0);
        let payload = usize::try_from(skip)
            .ok()
            .and_then(|skip| raw_body.get(skip..));
        let value = payload.and_then(|bytes| match response["format"].as_str().unwrap() {
            "json" => serde_json::from_slice(bytes).ok(),
            "text" => std::str::from_utf8(bytes)
                .ok()
                .map(|s| Value::String(s.to_owned())),
            "bytes" => Some(Value::Null),
            _ => unreachable!(),
        });
        let Some(value) = value else {
            return Ok(Err(
                match failure_for(self, &path, stage, &bound, status, true)? {
                    Some(failure) => failure,
                    None => fail(self, "", &Value::Null, &bound, "failed")?,
                },
            ));
        };
        let mut next = variables.clone();
        if let Some(extract) = stage["extract"].as_object() {
            for (name, spec) in extract {
                let extraction_path = format!("{path}/extract/{}", escaped(name));
                let selected = extracted(&value, spec, self.extraction_regex(&extraction_path));
                let effective = match selected.or_else(|| spec.get("default").cloned()) {
                    Some(value) => value,
                    None if spec["optional"].as_bool() == Some(true) => Value::Null,
                    None => {
                        return Ok(Err(fail(
                            self,
                            &format!("{path}/extract/{}/failure", escaped(name)),
                            &spec["failure"],
                            &bindings(&context, &next, None),
                            "failed",
                        )?));
                    }
                };
                next.insert(name.to_owned(), effective);
            }
        }
        if let Some(selection) = stage.get("select") {
            match select(
                self,
                &format!("{path}/select"),
                selection,
                &value,
                &context,
                &next,
            )? {
                Ok(selected) => {
                    next.insert(selection["var"].as_str().unwrap().to_owned(), selected);
                }
                Err(failure) => return Ok(Err(failure)),
            }
        }
        for name in self.variables_for_stage(index).unwrap() {
            let value = self.evaluate(
                &format!("{path}/derive/{}", escaped(name)),
                &bindings(&context, &next, None),
            )?;
            next.insert(name.clone(), value);
        }
        *variables = next;
        Ok(Ok(()))
    }
}

fn extracted(value: &Value, spec: &Value, regex: Option<&Regex>) -> Option<Value> {
    let kind = spec["type"].as_str().unwrap();
    let selected = if let Some(pointer) = spec["pointer"].as_str() {
        value.pointer(pointer).cloned()
    } else if let (Some(input), Some(regex)) = (value.as_str(), regex) {
        regex
            .captures(input)
            .and_then(|capture| capture.get(1).or_else(|| capture.get(0)))
            .and_then(|capture| {
                if kind == "string" {
                    Some(Value::String(capture.as_str().to_owned()))
                } else {
                    serde_json::from_str(capture.as_str()).ok()
                }
            })
    } else {
        None
    };
    selected.filter(|value| match kind {
        "number" => value.is_number(),
        "integer" => value.is_i64() || value.is_u64(),
        "string" => value.is_string(),
        "boolean" => value.is_boolean(),
        "array" => value.is_array(),
        "object" => value.is_object(),
        _ => unreachable!(),
    })
}

fn select(
    plan: &TransferPlan,
    path: &str,
    spec: &Value,
    body: &Value,
    context: &Value,
    variables: &Map<String, Value>,
) -> Result<Outcome<Value>> {
    let source = body
        .pointer(spec["from"].as_str().unwrap())
        .and_then(Value::as_array);
    let entries = spec["item"].as_object().unwrap();
    let items: Vec<Option<Map<String, Value>>> = source
        .into_iter()
        .flatten()
        .enumerate()
        .map(|(index, item)| {
            entries
                .iter()
                .map(|(name, pointer)| {
                    let pointer = pointer.as_str().unwrap();
                    let selected = if pointer == "$index" {
                        Some(json!(index))
                    } else {
                        item.pointer(pointer)
                            .filter(|value| !value.is_null())
                            .cloned()
                    };
                    selected.map(|value| (name.clone(), value))
                })
                .collect()
        })
        .collect();
    let base = bindings(context, variables, None);
    let mut ordered = Vec::new();
    for item in items.iter().flatten() {
        let local = bindings(context, variables, Some(item));
        if spec.get("filter").is_some() && !test(plan, &format!("{path}/filter"), &local)? {
            continue;
        }
        let order = spec["orderBy"]
            .as_array()
            .into_iter()
            .flatten()
            .enumerate()
            .map(|(index, _)| plan.evaluate(&format!("{path}/orderBy/{index}"), &local))
            .collect::<Result<Vec<_>>>()?;
        ordered.push((item, order));
    }
    ordered.sort_by(|left, right| {
        left.1
            .iter()
            .zip(&right.1)
            .find_map(|(a, b)| {
                let order = sort_rank(a)
                    .cmp(&sort_rank(b))
                    .then_with(|| compare(a, b).unwrap_or(Ordering::Equal));
                (order != Ordering::Equal).then_some(order)
            })
            .unwrap_or(Ordering::Equal)
    });
    for (index, rule) in spec["pick"].as_array().unwrap().iter().enumerate() {
        let rule_path = format!("{path}/pick/{index}");
        if rule.get("when").is_some() && !test(plan, &format!("{rule_path}/when"), &base)? {
            continue;
        }
        if rule.get("index").is_some() {
            let index = plan.evaluate(&format!("{rule_path}/index"), &base)?;
            let index = index
                .as_f64()
                .filter(|n| n.fract() == 0.0 && *n >= 0.0)
                .map(|n| n as usize);
            if let Some(item) = index
                .and_then(|index| items.get(index))
                .and_then(Option::as_ref)
            {
                return Ok(Ok(Value::Object(item.clone())));
            }
            return Ok(Err(fail(
                plan,
                &format!("{rule_path}/missing"),
                &rule["missing"],
                &base,
                "failed",
            )?));
        }
        for (item, _) in &ordered {
            if test(
                plan,
                &format!("{rule_path}/first"),
                &bindings(context, variables, Some(item)),
            )? {
                return Ok(Ok(Value::Object((*item).clone())));
            }
        }
    }
    if ordered.is_empty() {
        return Ok(Err(fail(
            plan,
            &format!("{path}/empty"),
            &spec["empty"],
            &base,
            "failed",
        )?));
    }
    match spec["else"].as_str() {
        Some("first") => Ok(Ok(Value::Object(ordered[0].0.clone()))),
        Some("last") => Ok(Ok(Value::Object(ordered.last().unwrap().0.clone()))),
        None => Ok(Err(fail(
            plan,
            &format!("{path}/else"),
            &spec["else"],
            &base,
            "failed",
        )?)),
        _ => bail!("invalid transfer selection fallback"),
    }
}

fn sort_rank(value: &Value) -> u8 {
    match value {
        Value::Bool(_) => 0,
        Value::Number(_) => 1,
        Value::String(_) => 2,
        Value::Array(_) => 3,
        Value::Object(_) => 4,
        Value::Null => 5,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plan() -> TransferPlan {
        TransferPlan::parse(br#"{
          "planVersion":1,"asset":{"kind":"image"},
          "stages":[{
            "id":"metadata","when":"settings.enabled",
            "request":{"method":"GET","url":"https://assets.example.test/metadata/{record.id}",
                       "headerChoices":{"User-Agent":["primary","secondary"]}},
            "response":{"format":"json","minBytes":{"value":12,"failure":"missing"},"skipBytes":5},
            "extract":{"raw":{"pointer":"/heading","type":"number","failure":"missing_heading"},
                       "year":{"pointer":"/year","type":"integer","default":2000}},
            "select":{"var":"level","from":"/levels","item":{"width":"/0","height":"/1","position":"$index"},
                      "filter":"width > 0","orderBy":["width * height"],
                      "pick":[{"when":"settings.manual","index":"settings.level","missing":{"fail":"invalid_level"}},
                              {"first":"width >= settings.target"}],
                      "else":"last","empty":{"fail":"invalid_level"}},
            "derive":{"heading":"round(mod(180 - raw, 360))","width":"level.width"},
            "failures":[{"when":"status 4xx except 408, 429","code":"missing","category":"not_found","retryable":false},
                        {"when":"parse","code":"unreadable","category":"invalid_data","retryable":false,
                         "message":"metadata for {record.id}, HTTP {http.status}"}]
          }],
          "fetch":{"strategy":"single","url":"https://assets.example.test/image/{record.id}"}
        }"#).unwrap()
    }

    #[test]
    fn renders_request_and_selects_levels_from_a_prefixed_response() {
        let plan = plan();
        let mut variables = Map::new();
        let mut context =
            json!({"record":{"id":"abc"},"settings":{"enabled":true,"manual":false,"target":200}});
        let request = plan
            .stage_request(0, &context, &variables, &["assets.example.test".into()], 1)
            .unwrap()
            .unwrap();
        assert_eq!(request.url.path(), "/metadata/abc");
        assert_eq!(request.headers["User-Agent"], "secondary");
        let response = br#"abcde{"heading":270,"levels":[[300,150],[128,64],[256,128]]}"#;
        plan.apply_stage_response(0, &context, &mut variables, 200, response)
            .unwrap()
            .unwrap();
        assert_eq!(variables["level"]["position"], 2);
        assert_eq!(variables["width"], 256);
        assert_eq!(variables["year"], 2000);
        assert_eq!(variables["heading"].as_f64(), Some(270.0));
        context["settings"]["manual"] = true.into();
        context["settings"]["level"] = 0.into();
        plan.apply_stage_response(0, &context, &mut variables, 200, response)
            .unwrap()
            .unwrap();
        assert_eq!(variables["width"], 300);
        context["settings"]["enabled"] = false.into();
        assert!(plan
            .stage_request(0, &context, &variables, &[], 0)
            .unwrap()
            .is_none());
    }

    #[test]
    fn classifies_status_short_body_and_parse_failure_without_updating_variables() {
        let plan = plan();
        let context = json!({"record":{"id":"abc"}});
        let mut variables = Map::from_iter([("width".to_owned(), json!(42))]);
        let not_found = plan
            .apply_stage_response(0, &context, &mut variables, 404, b"")
            .unwrap()
            .unwrap_err();
        assert_eq!(
            (&*not_found.code, &*not_found.category),
            ("missing", "not_found")
        );
        let retry = plan
            .apply_stage_response(0, &context, &mut variables, 429, b"")
            .unwrap()
            .unwrap_err();
        assert!(retry.retryable);
        let short = plan
            .apply_stage_response(0, &context, &mut variables, 200, b"12345{}")
            .unwrap()
            .unwrap_err();
        assert_eq!(short.code, "missing");
        let parse = plan
            .apply_stage_response(0, &context, &mut variables, 200, b"12345not valid")
            .unwrap()
            .unwrap_err();
        assert_eq!(parse.code, "unreadable");
        assert_eq!(parse.message.as_deref(), Some("metadata for abc, HTTP 200"));
        assert_eq!(variables, Map::from_iter([("width".to_owned(), json!(42))]));
    }
}
