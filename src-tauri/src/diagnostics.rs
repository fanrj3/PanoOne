use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;

pub const DIAGNOSTICS_SCHEMA_VERSION: u32 = 1;
pub const DIAGNOSTICS_REDACTED_VALUE: &str = "[REDACTED]";
pub const DIAGNOSTICS_USER_HOME_PLACEHOLDER: &str = "%USERPROFILE%";

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsBundle {
    pub schema_version: u32,
    pub generated_at: String,
    pub app: DiagnosticsApp,
    pub environment: DiagnosticsEnvironment,
    pub service: Option<DiagnosticsService>,
    pub jobs: Vec<DiagnosticsJobSummary>,
    pub recent_errors: Vec<DiagnosticsError>,
    pub files: DiagnosticsFiles,
    pub redaction: DiagnosticsRedaction,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsApp {
    pub name: String,
    pub version: String,
    pub build_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsEnvironment {
    pub os: String,
    pub arch: String,
    pub family: String,
    pub cpu_count: Option<usize>,
    pub memory_bytes: Option<u64>,
    pub locale: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsService {
    pub reachable: bool,
    pub health_ok: bool,
    pub version_ok: bool,
    pub name: String,
    pub version: String,
    pub build_id: String,
    pub features: Vec<String>,
    pub area_metadata_supported: bool,
    pub warnings: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsJobSummary {
    pub job_id: String,
    pub kind: String,
    pub state: String,
    pub stage: String,
    pub started_at_millis: Option<i64>,
    pub finished_at_millis: Option<i64>,
    pub total: usize,
    pub queued: usize,
    pub completed: usize,
    pub success: usize,
    pub exists: usize,
    pub failed: usize,
    pub no_streetview: usize,
    pub no_metadata: usize,
    pub bytes_written: u64,
    pub bytes_per_second: f64,
    pub images_per_minute: f64,
    pub in_flight_workers: usize,
    pub last_cancel_check_millis: Option<i64>,
    pub output_dir_present: bool,
    pub manifest_path_present: bool,
    pub checkpoint_path_present: bool,
    pub recent_errors: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsError {
    pub source: String,
    pub message: String,
    pub timestamp_millis: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsFiles {
    pub logs: Vec<DiagnosticsFileRef>,
    pub manifests: Vec<DiagnosticsFileRef>,
    pub checkpoints: Vec<DiagnosticsFileRef>,
    pub run_summaries: Vec<DiagnosticsFileRef>,
    pub failed_lists: Vec<DiagnosticsFileRef>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsFileRef {
    pub label: String,
    pub path_hint: String,
    pub size_bytes: Option<u64>,
    pub modified_at_millis: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsRedaction {
    pub applied: bool,
    pub rules: Vec<String>,
    pub user_home_placeholder: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsExportRequest {
    #[serde(default)]
    pub scope: crate::observability::export::ReportScope,
    pub service: Option<DiagnosticsService>,
    pub jobs: Vec<DiagnosticsJobSummary>,
    pub recent_errors: Vec<DiagnosticsError>,
    pub files: DiagnosticsFiles,
    pub hidden_server_urls: Vec<String>,
    pub ui_context: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsExportPayload {
    pub bundle: DiagnosticsBundle,
    pub ui_context: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiagnosticsExportResult {
    pub path: String,
    pub summary: String,
    pub redaction: DiagnosticsRedaction,
}

#[derive(Debug, Clone, Default)]
pub struct DiagnosticsRedactionContext {
    pub user_home: Option<String>,
    pub hidden_server_urls: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiagnosticsRedactionResult {
    pub text: String,
    pub rules: Vec<String>,
}

impl DiagnosticsRedactionResult {
    pub fn applied(&self) -> bool {
        !self.rules.is_empty()
    }
}

pub fn redact_diagnostics_text(
    input: &str,
    context: &DiagnosticsRedactionContext,
) -> DiagnosticsRedactionResult {
    let mut text = input.to_string();
    let mut rules = Vec::new();

    apply_regex_redaction(
        &mut text,
        &mut rules,
        "bearerToken",
        r"(?i)\bbearer\s+[A-Za-z0-9._~+/=-]{8,}",
        "Bearer [REDACTED]",
    );
    apply_secret_field_redaction(&mut text, &mut rules);
    apply_google_key_redaction(&mut text, &mut rules);
    apply_literal_redactions(
        &mut text,
        &mut rules,
        "hiddenServerUrl",
        &context.hidden_server_urls,
        DIAGNOSTICS_REDACTED_VALUE,
    );

    if let Some(home) = context.user_home.as_deref() {
        let home = home.trim();
        if !home.is_empty() && text.contains(home) {
            text = text.replace(home, DIAGNOSTICS_USER_HOME_PLACEHOLDER);
            push_rule(&mut rules, "userHome");
        }
    }

    DiagnosticsRedactionResult { text, rules }
}

fn apply_secret_field_redaction(text: &mut String, rules: &mut Vec<String>) {
    let pattern = Regex::new(
        r#"(?ix)
        (?P<prefix>["']?)
        (?P<key>
            license[_-]?key
          | signing[_-]?secret
          | server[_-]?secret
          | google[_-]?(?:maps[_-]?)?(?:api[_-]?)?key
          | api[_-]?key
          | token
        )
        (?P<suffix>["']?)
        (?P<sep>\s*[:=]\s*)
        (?P<quote>["']?)
        (?P<value>[^"',\s}]+)
        ["']?
        "#,
    )
    .expect("valid diagnostics secret field regex");
    let mut matched = false;
    let next = pattern
        .replace_all(text, |captures: &regex::Captures<'_>| {
            matched = true;
            let prefix = captures
                .name("prefix")
                .map(|item| item.as_str())
                .unwrap_or("");
            let key = captures.name("key").map(|item| item.as_str()).unwrap_or("");
            let suffix = captures
                .name("suffix")
                .map(|item| item.as_str())
                .unwrap_or("");
            let sep = captures
                .name("sep")
                .map(|item| item.as_str())
                .unwrap_or(": ");
            let quote = captures
                .name("quote")
                .map(|item| item.as_str())
                .unwrap_or("");
            format!("{prefix}{key}{suffix}{sep}{quote}{DIAGNOSTICS_REDACTED_VALUE}{quote}")
        })
        .into_owned();
    if matched {
        *text = next;
        push_rule(rules, "secretField");
    }
}

fn apply_google_key_redaction(text: &mut String, rules: &mut Vec<String>) {
    apply_regex_redaction(
        text,
        rules,
        "googleApiKey",
        r"\bAIza[0-9A-Za-z_-]{20,}\b",
        DIAGNOSTICS_REDACTED_VALUE,
    );
}

fn apply_regex_redaction(
    text: &mut String,
    rules: &mut Vec<String>,
    rule: &str,
    pattern: &str,
    replacement: &str,
) {
    let regex = Regex::new(pattern).expect("valid diagnostics redaction regex");
    if regex.is_match(text) {
        *text = regex.replace_all(text, replacement).into_owned();
        push_rule(rules, rule);
    }
}

fn apply_literal_redactions(
    text: &mut String,
    rules: &mut Vec<String>,
    rule: &str,
    values: &[String],
    replacement: &str,
) {
    for value in values {
        let value = value.trim();
        if value.is_empty() {
            continue;
        }
        if text.contains(value) {
            *text = text.replace(value, replacement);
            push_rule(rules, rule);
        }
    }
}

fn push_rule(rules: &mut Vec<String>, rule: &str) {
    if !rules.iter().any(|item| item == rule) {
        rules.push(rule.to_string());
    }
}

impl DiagnosticsBundle {
    pub fn empty(
        generated_at: impl Into<String>,
        app: DiagnosticsApp,
        environment: DiagnosticsEnvironment,
    ) -> Self {
        Self {
            schema_version: DIAGNOSTICS_SCHEMA_VERSION,
            generated_at: generated_at.into(),
            app,
            environment,
            service: None,
            jobs: Vec::new(),
            recent_errors: Vec::new(),
            files: DiagnosticsFiles::default(),
            redaction: DiagnosticsRedaction {
                applied: false,
                rules: Vec::new(),
                user_home_placeholder: DIAGNOSTICS_USER_HOME_PLACEHOLDER.to_string(),
            },
        }
    }
}

pub fn build_diagnostics_bundle(
    generated_at: String,
    app: DiagnosticsApp,
    environment: DiagnosticsEnvironment,
    request: DiagnosticsExportRequest,
    redaction_rules: Vec<String>,
) -> DiagnosticsExportPayload {
    DiagnosticsExportPayload {
        bundle: DiagnosticsBundle {
            schema_version: DIAGNOSTICS_SCHEMA_VERSION,
            generated_at,
            app,
            environment,
            service: request.service,
            jobs: request.jobs,
            recent_errors: request.recent_errors,
            files: request.files,
            redaction: DiagnosticsRedaction {
                applied: !redaction_rules.is_empty(),
                rules: redaction_rules,
                user_home_placeholder: DIAGNOSTICS_USER_HOME_PLACEHOLDER.to_string(),
            },
        },
        ui_context: request.ui_context,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    fn fixture() -> DiagnosticsBundle {
        DiagnosticsBundle {
            service: Some(DiagnosticsService {
                reachable: true,
                health_ok: true,
                version_ok: true,
                name: "PanoOn Local Service".to_string(),
                version: "0.1.0".to_string(),
                build_id: "dev".to_string(),
                features: vec!["areaMetadata".to_string(), "workers".to_string()],
                area_metadata_supported: true,
                warnings: Vec::new(),
            }),
            jobs: vec![DiagnosticsJobSummary {
                job_id: "job-1".to_string(),
                kind: "image".to_string(),
                state: "completed".to_string(),
                stage: "done".to_string(),
                started_at_millis: Some(1),
                finished_at_millis: Some(2),
                total: 10,
                queued: 0,
                completed: 9,
                success: 8,
                exists: 1,
                failed: 1,
                no_streetview: 0,
                no_metadata: 0,
                bytes_written: 4096,
                bytes_per_second: 0.0,
                images_per_minute: 0.0,
                in_flight_workers: 0,
                last_cancel_check_millis: None,
                output_dir_present: true,
                manifest_path_present: true,
                checkpoint_path_present: true,
                recent_errors: vec!["redacted sample error".to_string()],
            }],
            recent_errors: vec![DiagnosticsError {
                source: "service".to_string(),
                message: "redacted sample error".to_string(),
                timestamp_millis: Some(3),
            }],
            files: DiagnosticsFiles {
                logs: vec![DiagnosticsFileRef {
                    label: "app-log".to_string(),
                    path_hint: "%USERPROFILE%/AppData/Local/PanoOn/app.log".to_string(),
                    size_bytes: Some(128),
                    modified_at_millis: Some(4),
                }],
                ..DiagnosticsFiles::default()
            },
            redaction: DiagnosticsRedaction {
                applied: true,
                rules: vec!["licenseKey".to_string(), "googleApiKey".to_string()],
                user_home_placeholder: "%USERPROFILE%".to_string(),
            },
            ..DiagnosticsBundle::empty(
                "2026-07-09T00:00:00Z",
                DiagnosticsApp {
                    name: "PanoOn".to_string(),
                    version: "0.1.0".to_string(),
                    build_id: "dev".to_string(),
                },
                DiagnosticsEnvironment {
                    os: "windows".to_string(),
                    arch: "x86_64".to_string(),
                    family: "windows".to_string(),
                    cpu_count: Some(16),
                    memory_bytes: Some(32 * 1024 * 1024 * 1024),
                    locale: Some("zh-CN".to_string()),
                },
            )
        }
    }

    #[test]
    fn diagnostics_bundle_schema_uses_stable_camel_case_sections() {
        let value = serde_json::to_value(fixture()).unwrap();
        let object = value.as_object().unwrap();
        for key in [
            "schemaVersion",
            "generatedAt",
            "app",
            "environment",
            "service",
            "jobs",
            "recentErrors",
            "files",
            "redaction",
        ] {
            assert!(object.contains_key(key), "missing key {key}");
        }
        assert_eq!(
            value["schemaVersion"],
            Value::from(DIAGNOSTICS_SCHEMA_VERSION)
        );
        assert_eq!(value["environment"]["cpuCount"], Value::from(16));
        assert_eq!(value["files"]["runSummaries"], Value::Array(Vec::new()));
        assert_eq!(value["jobs"][0]["manifestPathPresent"], Value::from(true));
    }

    #[test]
    fn empty_diagnostics_bundle_keeps_required_sections_present() {
        let bundle = DiagnosticsBundle::empty(
            "2026-07-09T00:00:00Z",
            DiagnosticsApp {
                name: "PanoOn".to_string(),
                version: "0.1.0".to_string(),
                build_id: String::new(),
            },
            DiagnosticsEnvironment {
                os: "windows".to_string(),
                arch: "x86_64".to_string(),
                family: "windows".to_string(),
                cpu_count: None,
                memory_bytes: None,
                locale: None,
            },
        );

        let value = serde_json::to_value(bundle).unwrap();
        assert_eq!(
            value["schemaVersion"],
            Value::from(DIAGNOSTICS_SCHEMA_VERSION)
        );
        assert!(value["service"].is_null());
        assert_eq!(value["jobs"], Value::Array(Vec::new()));
        assert_eq!(value["files"]["logs"], Value::Array(Vec::new()));
        assert_eq!(
            value["redaction"]["userHomePlaceholder"],
            Value::from("%USERPROFILE%")
        );
    }

    #[test]
    fn diagnostics_redactor_replaces_core_secret_shapes() {
        let context = DiagnosticsRedactionContext {
            user_home: Some("C:\\Users\\tester".to_string()),
            hidden_server_urls: vec!["https://private.example.test".to_string()],
        };
        let result = redact_diagnostics_text(
            "licenseKey: PANOON-DEMO-PRO\nAuthorization: Bearer abcdefghijklmnop\npath=C:\\Users\\tester\\logs\nurl=https://private.example.test\nkey=AIzaabcdefghijklmnopqrstuvwxyz",
            &context,
        );

        assert!(result.applied());
        assert!(result.rules.contains(&"secretField".to_string()));
        assert!(result.rules.contains(&"bearerToken".to_string()));
        assert!(result.rules.contains(&"googleApiKey".to_string()));
        assert!(result.rules.contains(&"hiddenServerUrl".to_string()));
        assert!(result.rules.contains(&"userHome".to_string()));
        assert!(!result.text.contains("PANOON-DEMO-PRO"));
        assert!(!result.text.contains("abcdefghijklmnop"));
        assert!(!result.text.contains("C:\\Users\\tester"));
        assert!(!result.text.contains("private.example.test"));
        assert!(!result.text.contains("AIzaabcdefghijklmnopqrstuvwxyz"));
        assert!(result.text.contains(DIAGNOSTICS_USER_HOME_PLACEHOLDER));
    }

    #[test]
    fn diagnostics_redactor_leaves_plain_text_unchanged() {
        let input = "status=ok\nserver=http://127.0.0.1:8787\npath=D:\\data\\panoon";
        let result = redact_diagnostics_text(input, &DiagnosticsRedactionContext::default());

        assert!(!result.applied());
        assert_eq!(result.text, input);
        assert!(result.rules.is_empty());
    }

    #[test]
    fn diagnostics_redactor_covers_secret_field_variants() {
        let result = redact_diagnostics_text(
            "license_key='key-one'\nsigningSecret: secret-two\nserver-secret = secret-three\napiKey: key-four\ngoogleMapsApiKey: key-five\ntoken=token-six",
            &DiagnosticsRedactionContext::default(),
        );

        assert_eq!(result.rules, vec!["secretField"]);
        for leaked in [
            "key-one",
            "secret-two",
            "secret-three",
            "key-four",
            "key-five",
            "token-six",
        ] {
            assert!(!result.text.contains(leaked), "{leaked} leaked");
        }
        assert_eq!(result.text.matches(DIAGNOSTICS_REDACTED_VALUE).count(), 6);
        assert!(result.text.contains("license_key='[REDACTED]'"));
        assert!(result.text.contains("signingSecret: [REDACTED]"));
        assert!(result.text.contains("server-secret = [REDACTED]"));
    }

    #[test]
    fn diagnostics_redactor_covers_json_secret_field_names() {
        let result = redact_diagnostics_text(
            r#"{
  "licenseKey": "key-one",
  "signingSecret": "secret-two",
  "token": "token-three"
}"#,
            &DiagnosticsRedactionContext::default(),
        );

        assert_eq!(result.rules, vec!["secretField"]);
        assert!(!result.text.contains("key-one"));
        assert!(!result.text.contains("secret-two"));
        assert!(!result.text.contains("token-three"));
        assert!(result.text.contains(r#""licenseKey": "[REDACTED]""#));
        assert!(serde_json::from_str::<Value>(&result.text).is_ok());
    }

    #[test]
    fn diagnostics_redactor_covers_standalone_bearer_and_google_keys() {
        let result = redact_diagnostics_text(
            "Authorization: Bearer header.payload-signature\nmaps=AIzaabcdefghijklmnopqrstuvwxyz123456",
            &DiagnosticsRedactionContext::default(),
        );

        assert!(result.rules.contains(&"bearerToken".to_string()));
        assert!(result.rules.contains(&"googleApiKey".to_string()));
        assert!(!result.text.contains("header.payload-signature"));
        assert!(!result.text.contains("AIzaabcdefghijklmnopqrstuvwxyz123456"));
        assert!(result.text.contains("Authorization: Bearer [REDACTED]"));
    }

    #[test]
    fn diagnostics_redactor_replaces_contextual_paths_and_hidden_urls() {
        let context = DiagnosticsRedactionContext {
            user_home: Some("C:\\Users\\tester".to_string()),
            hidden_server_urls: vec![
                "https://license.internal.example".to_string(),
                "http://metadata.internal.example:8787".to_string(),
            ],
        };
        let result = redact_diagnostics_text(
            "log=C:\\Users\\tester\\AppData\\Local\\PanoOn\\app.log\nlicense=https://license.internal.example\narea=http://metadata.internal.example:8787/jobs/1",
            &context,
        );

        assert!(result.rules.contains(&"userHome".to_string()));
        assert!(result.rules.contains(&"hiddenServerUrl".to_string()));
        assert!(!result.text.contains("C:\\Users\\tester"));
        assert!(!result.text.contains("license.internal.example"));
        assert!(!result.text.contains("metadata.internal.example"));
        assert!(result
            .text
            .contains("%USERPROFILE%\\AppData\\Local\\PanoOn\\app.log"));
    }

    #[test]
    fn diagnostics_redactor_records_each_rule_once() {
        let context = DiagnosticsRedactionContext {
            user_home: None,
            hidden_server_urls: vec!["https://private.example.test".to_string()],
        };
        let result = redact_diagnostics_text(
            "token=one\ntoken=two\nAuthorization: Bearer abcdefghijklmnop\nAuthorization: Bearer qrstuvwxyz123456\nfirst=https://private.example.test/a\nsecond=https://private.example.test/b",
            &context,
        );

        assert_eq!(
            result.rules,
            vec!["bearerToken", "secretField", "hiddenServerUrl"]
        );
        assert_eq!(
            result
                .rules
                .iter()
                .filter(|rule| rule.as_str() == "secretField")
                .count(),
            1
        );
        assert!(!result.text.contains("abcdefghijklmnop"));
        assert!(!result.text.contains("qrstuvwxyz123456"));
        assert!(!result.text.contains("private.example.test"));
    }
}
