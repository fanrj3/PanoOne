//! Parsed acquisition templates. Validation and rendering do no network or filesystem I/O.

use super::transfer_expression::{text, TransferExpression};
use anyhow::{bail, ensure, Context, Result};
use reqwest::Url;
use serde::de::{MapAccess, Visitor};
use serde::Deserialize;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::fmt;
use std::io::Read;
use std::sync::OnceLock;

const MAX_PLAN_BYTES: usize = 64 * 1024;
const MAX_VARIABLES: usize = 64;
const MAX_TEMPLATE_BYTES: usize = 4096;

enum TemplatePart {
    Literal(String),
    Value(TransferExpression),
}

struct Template(Vec<TemplatePart>);

impl Template {
    fn parse(
        input: &str,
        bindings: &HashSet<String>,
        credentials: Option<&HashSet<String>>,
    ) -> Result<Self> {
        ensure!(
            input.len() <= MAX_TEMPLATE_BYTES,
            "plan template exceeds 4096 bytes"
        );
        let mut parts = Vec::new();
        let mut remaining = input;
        while let Some(index) = remaining.find(['{', '}']) {
            if index > 0 {
                parts.push(TemplatePart::Literal(remaining[..index].to_owned()));
            }
            let delimiter = remaining.as_bytes()[index];
            if remaining.as_bytes().get(index + 1) == Some(&delimiter) {
                parts.push(TemplatePart::Literal(char::from(delimiter).to_string()));
                remaining = &remaining[index + 2..];
                continue;
            }
            ensure!(delimiter == b'{', "unmatched '}}' in plan template");
            remaining = &remaining[index + 1..];
            let end = remaining
                .find('}')
                .context("unclosed plan template placeholder")?;
            let path = &remaining[..end];
            ensure!(
                !path.is_empty()
                    && path.split('.').all(|part| !part.is_empty()
                        && part.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')),
                "plan placeholders must be field paths"
            );
            parts.push(TemplatePart::Value(compile_expression(
                path,
                bindings,
                credentials,
            )?));
            remaining = &remaining[end + 1..];
        }
        if !remaining.is_empty() {
            parts.push(TemplatePart::Literal(remaining.to_owned()));
        }
        Ok(Self(parts))
    }

    fn render(&self, context: &Value) -> Result<String> {
        let mut output = String::new();
        for part in &self.0 {
            match part {
                TemplatePart::Literal(value) => output.push_str(value),
                TemplatePart::Value(expression) => {
                    let value = expression.evaluate(context)?;
                    if !value.is_null() {
                        ensure!(
                            !value.is_array() && !value.is_object(),
                            "plan template expected a scalar"
                        );
                        output.push_str(&text(&value));
                    }
                }
            }
            ensure!(
                output.len() <= MAX_PLAN_BYTES,
                "rendered plan template exceeds 64 KiB"
            );
        }
        Ok(output)
    }
}

fn compile_expression(
    input: &str,
    bindings: &HashSet<String>,
    credentials: Option<&HashSet<String>>,
) -> Result<TransferExpression> {
    let expression = TransferExpression::parse(input)?;
    expression.visit_paths(&mut |path| {
        if path[0] == "var" {
            let name = path.get(1).context("expected a variable name after var")?;
            ensure!(bindings.contains(name), "undeclared plan variable {name}");
        }
        if path[0] == "secret" {
            let name = path
                .get(1)
                .context("expected a credential ID after secret")?;
            ensure!(
                path.len() == 2 && credentials.is_some_and(|ids| ids.contains(name)),
                "a plan credential must be declared and used in a request header"
            );
        }
        Ok(())
    })?;
    Ok(expression)
}

#[derive(Default)]
struct ExpressionOrder(Vec<String>);

impl<'de> Deserialize<'de> for ExpressionOrder {
    fn deserialize<D: serde::Deserializer<'de>>(
        deserializer: D,
    ) -> std::result::Result<Self, D::Error> {
        struct OrderedMap;
        impl<'de> Visitor<'de> for OrderedMap {
            type Value = ExpressionOrder;
            fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
                formatter.write_str("an ordered map of named expressions")
            }
            fn visit_map<M: MapAccess<'de>>(
                self,
                mut map: M,
            ) -> std::result::Result<Self::Value, M::Error> {
                let mut names = Vec::new();
                while let Some((name, _)) = map.next_entry::<String, serde::de::IgnoredAny>()? {
                    if names.contains(&name) {
                        return Err(serde::de::Error::custom(format!(
                            "duplicate plan variable {name}"
                        )));
                    }
                    names.push(name);
                }
                Ok(ExpressionOrder(names))
            }
        }
        deserializer.deserialize_map(OrderedMap)
    }
}

#[derive(Deserialize)]
struct StageOrder {
    #[serde(default)]
    derive: ExpressionOrder,
}

#[derive(Default, Deserialize)]
struct OutputOrder {
    #[serde(default)]
    vars: ExpressionOrder,
}

#[derive(Deserialize)]
struct PlanOrder {
    stages: Vec<StageOrder>,
    #[serde(default)]
    output: OutputOrder,
}

#[derive(Default)]
struct Syntax {
    expressions: HashMap<String, TransferExpression>,
    templates: HashMap<String, Template>,
    credentials: HashSet<String>,
    extraction_regexes: HashMap<String, regex::Regex>,
}

fn pointer(parent: &str, key: &str) -> String {
    format!("{parent}/{}", key.replace('~', "~0").replace('/', "~1"))
}

impl Syntax {
    fn expression(&mut self, path: &str, input: &str, bindings: &HashSet<String>) -> Result<()> {
        self.expressions.insert(
            path.to_owned(),
            compile_expression(input, bindings, None)
                .with_context(|| format!("invalid expression at {path}"))?,
        );
        Ok(())
    }

    fn visit(
        &mut self,
        path: &str,
        parent: &str,
        key: &str,
        value: &Value,
        bindings: &HashSet<String>,
    ) -> Result<()> {
        if parent.ends_with("/select/item") {
            return Ok(());
        }
        if let Some(input) = value.as_str() {
            let expression = !parent.ends_with("/headers")
                && (matches!(
                    key,
                    "when"
                        | "filter"
                        | "first"
                        | "index"
                        | "fixed"
                        | "width"
                        | "height"
                        | "cols"
                        | "rows"
                        | "sizeCheck"
                        | "template"
                        | "quality"
                        | "options"
                ) || parent.ends_with("/orderBy")
                    || matches!(parent, "/manifest/success" | "/manifest/failure"));
            if expression && !(key == "when" && (input == "parse" || input.starts_with("status ")))
            {
                self.expression(path, input, bindings)?;
            } else if matches!(
                key,
                "url" | "urlTemplate" | "body" | "message" | "prefix" | "sourceId"
            ) || parent.ends_with("/headers")
            {
                self.templates.insert(
                    path.to_owned(),
                    Template::parse(
                        input,
                        bindings,
                        parent.ends_with("/headers").then_some(&self.credentials),
                    )
                    .with_context(|| format!("invalid template at {path}"))?,
                );
            } else if key == "regex" && parent.contains("/extract/") {
                self.extraction_regexes.insert(
                    parent.to_owned(),
                    regex::Regex::new(input)
                        .with_context(|| format!("invalid extraction regex at {path}"))?,
                );
            } else if key == "fromVar" {
                ensure!(
                    bindings.contains(input),
                    "undeclared plan variable at {path}"
                );
            }
        } else if let Some(object) = value.as_object() {
            for (key, value) in object {
                self.visit(&pointer(path, key), path, key, value, bindings)?;
            }
        } else if let Some(array) = value.as_array() {
            for (index, value) in array.iter().enumerate() {
                let key = index.to_string();
                self.visit(&pointer(path, &key), path, &key, value, bindings)?;
            }
        }
        Ok(())
    }

    fn variables(
        &mut self,
        path: &str,
        names: &[String],
        values: &Value,
        bindings: &mut HashSet<String>,
    ) -> Result<()> {
        for name in names {
            self.expression(
                &pointer(path, name),
                values[name].as_str().unwrap(),
                bindings,
            )?;
            bindings.insert(name.clone());
        }
        Ok(())
    }
}

/// A plan validated against its schema and compiled syntax.
pub struct TransferPlan {
    document: Value,
    syntax: Syntax,
    order: PlanOrder,
}

impl TransferPlan {
    pub fn read(input: impl Read) -> Result<Self> {
        let mut bytes = Vec::new();
        input
            .take((MAX_PLAN_BYTES + 1) as u64)
            .read_to_end(&mut bytes)?;
        Self::parse(&bytes)
    }

    pub fn parse(input: &[u8]) -> Result<Self> {
        ensure!(
            input.len() <= MAX_PLAN_BYTES,
            "transfer plan exceeds 64 KiB"
        );
        let document: Value =
            serde_json::from_slice(input).context("invalid transfer plan JSON")?;
        static VALIDATOR: OnceLock<jsonschema::Validator> = OnceLock::new();
        let validator = VALIDATOR.get_or_init(|| {
            let schema =
                serde_json::from_str(include_str!("../../../schemas/fetch-plan-1.json")).unwrap();
            jsonschema::validator_for(&schema).expect("valid embedded transfer plan schema")
        });
        if let Err(error) = validator.validate(&document) {
            bail!("transfer plan schema error at {}", error.instance_path);
        }
        let order: PlanOrder = serde_json::from_slice(input)?;
        let stages = document["stages"].as_array().unwrap();
        let credentials = document["credentials"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|name| name.as_str().unwrap().to_owned())
            .collect();
        let mut syntax = Syntax {
            credentials,
            ..Syntax::default()
        };
        let mut bindings = HashSet::new();
        let mut stage_ids = HashSet::new();

        for (index, (stage, stage_order)) in stages.iter().zip(&order.stages).enumerate() {
            let path = format!("/stages/{index}");
            ensure!(
                stage_ids.insert(stage["id"].as_str().unwrap()),
                "duplicate transfer stage ID"
            );
            for key in ["when", "request"] {
                syntax.visit(&pointer(&path, key), &path, key, &stage[key], &bindings)?;
            }
            if let Some(extract) = stage["extract"].as_object() {
                bindings.extend(extract.keys().cloned());
            }
            syntax.visit(
                &pointer(&path, "select"),
                &path,
                "select",
                &stage["select"],
                &bindings,
            )?;
            if let Some(name) = stage["select"]["var"].as_str() {
                bindings.insert(name.to_owned());
            }
            syntax.variables(
                &pointer(&path, "derive"),
                &stage_order.derive.0,
                &stage["derive"],
                &mut bindings,
            )?;
            for key in ["response", "extract", "failures", "retries"] {
                syntax.visit(&pointer(&path, key), &path, key, &stage[key], &bindings)?;
            }
        }

        if document["fetch"]["variants"].is_array() {
            bindings.insert("variant".to_owned());
        }
        syntax.variables(
            "/output/vars",
            &order.output.vars.0,
            &document["output"]["vars"],
            &mut bindings,
        )?;
        let plugin = document["fetch"]["strategy"] == "plugin";
        ensure!(
            !plugin || !bindings.contains("pluginMetadata"),
            "pluginMetadata is reserved for source.acquire"
        );
        ensure!(
            bindings.len() + usize::from(plugin) <= MAX_VARIABLES,
            "transfer plan exceeds 64 variables"
        );
        for (key, value) in document.as_object().unwrap() {
            if key == "output" {
                for item in ["template", "prefix"] {
                    syntax.visit(
                        &pointer("/output", item),
                        "/output",
                        item,
                        &value[item],
                        &bindings,
                    )?;
                }
            } else if key != "stages" {
                if plugin && matches!(key.as_str(), "postprocess" | "manifest") {
                    let mut available = bindings.clone();
                    available.insert("pluginMetadata".into());
                    syntax.visit(&pointer("", key), "", key, value, &available)?;
                } else {
                    syntax.visit(&pointer("", key), "", key, value, &bindings)?;
                }
            }
        }
        Ok(Self {
            document,
            syntax,
            order,
        })
    }

    pub fn document(&self) -> &Value {
        &self.document
    }

    pub fn variables_for_stage(&self, stage: usize) -> Option<&[String]> {
        self.order
            .stages
            .get(stage)
            .map(|stage| stage.derive.0.as_slice())
    }

    pub fn output_variables(&self) -> &[String] {
        &self.order.output.vars.0
    }

    pub fn evaluate(&self, pointer: &str, context: &Value) -> Result<Value> {
        self.syntax
            .expressions
            .get(pointer)
            .context("missing compiled plan expression")?
            .evaluate(context)
    }

    pub fn render(&self, pointer: &str, context: &Value) -> Result<String> {
        self.syntax
            .templates
            .get(pointer)
            .context("missing compiled plan template")?
            .render(context)
    }

    pub(super) fn extraction_regex(&self, path: &str) -> Option<&regex::Regex> {
        self.syntax.extraction_regexes.get(path)
    }

    pub fn render_url(
        &self,
        pointer: &str,
        context: &Value,
        allowed_hosts: &[String],
    ) -> Result<Url> {
        let rendered = self.render(pointer, context)?;
        Self::checked_url(&rendered, allowed_hosts)
    }

    pub(super) fn checked_url(rendered: &str, allowed_hosts: &[String]) -> Result<Url> {
        let url =
            Url::parse(rendered).map_err(|_| anyhow::anyhow!("invalid rendered transfer URL"))?;
        ensure!(
            url.scheme() == "https"
                && url.port().is_none()
                && url.username().is_empty()
                && url.password().is_none()
                && url.fragment().is_none(),
            "transfer URL must use HTTPS without credentials, custom port or fragment"
        );
        let host = url.host_str().context("transfer URL is missing a host")?;
        ensure!(
            host.trim_matches(['[', ']'])
                .parse::<std::net::IpAddr>()
                .is_err()
                && host != "localhost"
                && !host.ends_with(".localhost"),
            "transfer URL must address a named, non-loopback host"
        );
        ensure!(
            allowed_hosts.iter().any(|allowed| {
                if let Some(suffix) = allowed.strip_prefix("*.") {
                    let suffix_start = host.len().saturating_sub(suffix.len());
                    suffix_start > 1
                        && host.as_bytes().get(suffix_start - 1) == Some(&b'.')
                        && host
                            .get(suffix_start..)
                            .is_some_and(|value| value.eq_ignore_ascii_case(suffix))
                } else {
                    host.eq_ignore_ascii_case(allowed)
                }
            }),
            "transfer URL host is not declared in plugin permissions"
        );
        Ok(url)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn compiles_bundled_image_plans() -> Result<()> {
        let plugins = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../plugins");
        for (plugin, strategy) in [("panoone.gsv", "tiles"), ("panoone.mapillary", "single")] {
            let file = std::fs::File::open(plugins.join(plugin).join("image-plan.json"))?;
            let plan = TransferPlan::read(file)?;
            assert_eq!(plan.document()["fetch"]["strategy"], strategy);
        }
        Ok(())
    }

    #[test]
    fn compiles_plan_schema_examples() {
        let fixtures =
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../schemas/examples/valid");
        for entry in std::fs::read_dir(fixtures).unwrap() {
            let path = entry.unwrap().path();
            if path
                .file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("plan.")
            {
                TransferPlan::read(std::fs::File::open(path).unwrap()).unwrap();
            }
        }
    }

    #[test]
    fn compiles_declaration_order_and_rejects_forward_references() {
        let text = r#"{"planVersion":1,"asset":{"kind":"image"},"stages":[],
            "fetch":{"strategy":"single","url":"{record.url}"},
            "output":{"template":"settings.name","vars":{"z":"2","a":"var.z * 3"}}}"#;
        let plan = TransferPlan::parse(text.as_bytes()).unwrap();
        assert_eq!(plan.output_variables(), ["z", "a"]);
        assert_eq!(
            plan.evaluate("/output/vars/a", &json!({"var":{"z":2}}))
                .unwrap()
                .as_f64(),
            Some(6.0)
        );
        let invalid = text.replace(r#""z":"2","a":"var.z * 3""#, r#""a":"var.z * 3","z":"2""#);
        assert!(TransferPlan::parse(invalid.as_bytes()).is_err());
        let invalid = text.replace("{record.url}", "{var.unknown}");
        assert!(TransferPlan::parse(invalid.as_bytes()).is_err());
    }

    #[test]
    fn checks_the_actual_rendered_host_and_supports_literal_braces() {
        let plan = TransferPlan::parse(br#"{"planVersion":1,"asset":{"kind":"image"},"stages":[],
           "fetch":{"strategy":"single","url":"{record.url}","headers":{"X-JSON":"{{\"id\":{record.id}}}"}}}"#).unwrap();
        let hosts = vec!["assets.example.test".to_owned()];
        let context = json!({"record":{"id":10,"url":"https://assets.example.test/image.jpg"}});
        assert_eq!(
            plan.render("/fetch/headers/X-JSON", &context).unwrap(),
            r#"{"id":10}"#
        );
        assert_eq!(
            plan.render_url("/fetch/url", &context, &hosts)
                .unwrap()
                .path(),
            "/image.jpg"
        );
        for url in [
            "http://assets.example.test",
            "https://assets.example.test.evil",
            "https://assets.example.test@evil.test",
            "https://assets.example.test:8443",
            "https://127.0.0.1/",
        ] {
            assert!(plan
                .render_url("/fetch/url", &json!({"record":{"url":url}}), &hosts)
                .is_err());
        }
        let cdn = ["*.cdn.example.test".to_owned()];
        assert!(TransferPlan::checked_url("https://images.cdn.example.test/a", &cdn).is_ok());
        assert!(TransferPlan::checked_url("https://cdn.example.test/a", &cdn).is_err());
        assert!(TransferPlan::checked_url("https://othercdn.example.test/a", &cdn).is_err());
        assert!(TransferPlan::checked_url("https://images.cdn.example.test.evil/a", &cdn).is_err());
    }
}
