//! Relative output names and existing-file predicates from transfer plans.

use super::download::{sanitize_relative_output_path, DEFAULT_OUTPUT_TEMPLATE};
use super::transfer_expression::text;
use super::transfer_plan::TransferPlan;
use super::transfer_stage::{bindings, test};
use anyhow::{ensure, Context, Result};
use regex::{Captures, Regex};
use serde_json::{json, Map, Value};
use std::sync::LazyLock;

#[derive(Clone, Copy)]
pub struct OutputIdentity<'a> {
    pub source: &'a str,
    pub legacy_provider: Option<&'a str>,
    pub record_id: &'a str,
}

impl OutputIdentity<'_> {
    pub(super) fn provider(&self) -> &str {
        self.legacy_provider
            .filter(|value| !value.is_empty())
            .unwrap_or(self.source)
    }
}

static NAMING_TOKEN: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\{([a-z_]+)\}").unwrap());

fn render_tokens(
    template: &str,
    identity: OutputIdentity<'_>,
    asset: &str,
    variables: &Map<String, Value>,
) -> String {
    let coordinate = |name: &str| {
        format!(
            "{:.8}",
            variables.get(name).and_then(Value::as_f64).unwrap_or(0.0)
        )
    };
    let integer = |name: &str| variables.get(name).and_then(Value::as_f64).unwrap_or(0.0) as i64;
    NAMING_TOKEN
        .replace_all(template, |captures: &Captures<'_>| match &captures[1] {
            "provider" => identity.provider().to_owned(),
            "source_id" | "panoid" => identity.record_id.to_owned(),
            "lat" => coordinate("lat"),
            "lon" => coordinate("lon"),
            "year" => integer("year").to_string(),
            "month" => format!("{:02}", integer("month")),
            "heading" => integer("heading").to_string(),
            "zoom" => integer("zoom").to_string(),
            "source" => identity.source.to_owned(),
            "asset" => asset.to_owned(),
            "variant" => variables.get("variant").map(text).unwrap_or_default(),
            _ => captures[0].to_owned(),
        })
        .into_owned()
}

fn image_extension(path: &mut String, content_type: Option<&str>) {
    let lower = path.to_ascii_lowercase();
    match content_type {
        Some("image/jpeg") | None if !(lower.ends_with(".jpg") || lower.ends_with(".jpeg")) => {
            path.push_str(".jpg")
        }
        Some("image/png") if !lower.ends_with(".png") => {
            if let Some(length) = [".jpg", ".jpeg"]
                .into_iter()
                .find(|suffix| lower.ends_with(suffix))
                .map(str::len)
            {
                path.truncate(path.len() - length);
            }
            path.push_str(".png");
        }
        _ => {}
    }
}

impl TransferPlan {
    pub fn output_name(
        &self,
        context: &Value,
        variables: &Map<String, Value>,
        identity: OutputIdentity<'_>,
        content_type: Option<&str>,
    ) -> Result<String> {
        let bound = bindings(context, variables, None);
        let template = if self.document()["output"].get("template").is_some() {
            match self.evaluate("/output/template", &bound)? {
                Value::String(value) => value,
                Value::Null => String::new(),
                _ => anyhow::bail!("output template expression must return a string"),
            }
        } else {
            String::new()
        };
        let template = if template.trim().is_empty() {
            DEFAULT_OUTPUT_TEMPLATE
        } else {
            &template
        };
        let asset = self.document()["asset"]["kind"]
            .as_str()
            .context("missing asset kind")?;
        let mut path = render_tokens(template, identity, asset, variables);
        if !path.contains(['/', '\\']) && self.document()["output"].get("prefix").is_some() {
            let prefix = self.render("/output/prefix", &bound)?;
            if !prefix.is_empty() {
                path = format!("{}/{}", prefix.trim_end_matches(['/', '\\']), path);
            }
        }
        let mime = content_type
            .and_then(|value| value.split(';').next())
            .map(|value| value.trim().to_ascii_lowercase());
        image_extension(&mut path, mime.as_deref());
        let path = sanitize_relative_output_path(&path);
        ensure!(
            !path.is_empty() && !path.chars().any(char::is_control),
            "invalid transfer output path"
        );
        Ok(path)
    }

    /// Check the dimensions of a candidate whose header was already validated.
    pub fn matches_existing_size(
        &self,
        context: &Value,
        variables: &Map<String, Value>,
        width: u32,
        height: u32,
    ) -> Result<bool> {
        if self.document()["existing"].get("rendered").is_none() {
            return Ok(true);
        }
        let mut bound = bindings(context, variables, None);
        bound["file"] = json!({"width": width, "height": height});
        test(self, "/existing/rendered/sizeCheck", &bound)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_legacy_defaults_and_applies_variant_directory_to_bare_names() {
        let plan = TransferPlan::parse(br#"{
          "planVersion":1,"asset":{"kind":"image"},"stages":[],
          "fetch":{"strategy":"single","variants":[{"id":"2048","url":"{record.url}"}],
                   "choose":[{"largest":true}]},
          "output":{"template":"settings.namingTemplate","vars":{"rw":"0","rh":"0"},
                    "prefix":"{settings.imageSubdir}/{var.variant}-{var.rw}x{var.rh}-q{settings.jpegQuality}/",
                    "prefixWhen":"templateHasNoPath"}
        }"#).unwrap();
        let variables = json!({"lat":51.125,"lon":-0.5,"year":2020,"month":4,"heading":12,
                               "zoom":0,"variant":"2048","rw":0,"rh":0})
        .as_object()
        .unwrap()
        .clone();
        let identity = OutputIdentity {
            source: "test.photos",
            legacy_provider: Some("old"),
            record_id: "photo",
        };
        let mut context = json!({"settings":{"imageSubdir":"images","jpegQuality":80}});
        for (template, expected) in [
            ("{source_id}.jpg", "images/2048-0x0-q80/photo.jpg"),
            (
                "",
                "images/2048-0x0-q80/51.12500000,-0.50000000_2020-04_photo_d12_z0.jpg",
            ),
            (
                "{provider}\\{source}_{asset}_{variant}_{panoid}",
                "old/test.photos_image_2048_photo.jpg",
            ),
        ] {
            context["settings"]["namingTemplate"] = json!(template);
            assert_eq!(
                plan.output_name(&context, &variables, identity, Some("image/jpeg"))
                    .unwrap(),
                expected
            );
        }
        context["settings"]["namingTemplate"] = json!("nested/{source_id}.jpg");
        assert_eq!(
            plan.output_name(&context, &variables, identity, Some("image/png"))
                .unwrap(),
            "nested/photo.png"
        );
    }

    #[test]
    fn checks_rendered_existing_image_dimensions() {
        let plan = TransferPlan::parse(br#"{
          "planVersion":1,"asset":{"kind":"image"},"stages":[],
          "fetch":{"strategy":"single","url":"{record.url}"},
          "existing":{"rendered":{"sizeCheck":"file.width == settings.width && file.height == settings.height"}}
        }"#).unwrap();
        let context = json!({"settings":{"width":20,"height":10}});
        assert!(plan
            .matches_existing_size(&context, &Map::new(), 20, 10)
            .unwrap());
        assert!(!plan
            .matches_existing_size(&context, &Map::new(), 19, 10)
            .unwrap());
    }
}
