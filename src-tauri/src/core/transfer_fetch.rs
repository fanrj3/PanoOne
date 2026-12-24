//! Resolve fetch strategy inputs for one record after its request stages.

use super::transfer_expression::text;
use super::transfer_plan::TransferPlan;
use super::transfer_stage::{bindings, escaped, fail, test, StageFailure};
use anyhow::{bail, ensure, Context, Result};
use reqwest::header::{HeaderMap, HeaderName, HeaderValue};
use reqwest::Url;
use serde_json::{json, Map, Value};
use std::collections::HashSet;

pub struct FetchCandidate {
    pub id: Option<String>,
    pub url: Url,
}

pub struct SingleFetch {
    pub candidates: Vec<FetchCandidate>,
    pub headers: HeaderMap,
    pub target_size: Option<(u32, u32)>,
    pub too_small_failure: Option<String>,
}

#[derive(Debug)]
pub struct TileFetch {
    pub headers: HeaderMap,
    pub exact_tile_size: bool,
    pub columns: u32,
    pub rows: u32,
    pub tile_size: (u32, u32),
    pub crop: (u32, u32),
    pub blank_missing: bool,
}

pub struct FetchPart {
    pub name: String,
    pub content_type: Option<String>,
    pub source: PartSource,
}

pub enum PartSource {
    Url(Url),
    StageValue(Value),
}

pub enum FetchStrategy {
    Single(SingleFetch),
    Tiles(TileFetch),
    Multi(Vec<FetchPart>),
    Plugin,
}

pub struct PreparedFetch {
    pub strategy: FetchStrategy,
    pub variables: Map<String, Value>,
}

impl TileFetch {
    pub fn url(
        &self,
        plan: &TransferPlan,
        context: &Value,
        variables: &Map<String, Value>,
        column: u32,
        row: u32,
        hosts: &[String],
    ) -> Result<Url> {
        ensure!(
            column < self.columns && row < self.rows,
            "tile index is outside the plan grid"
        );
        let mut context = bindings(context, variables, None);
        context["x"] = json!(column);
        context["y"] = json!(row);
        plan.render_url("/fetch/urlTemplate", &context, hosts)
    }
}

fn positive_dimension(value: &Value) -> Option<u32> {
    let value = value.as_f64()?;
    (value > 0.0 && value <= f64::from(u32::MAX) && value.fract() == 0.0).then_some(value as u32)
}

fn dimension(value: &Value) -> Result<u32> {
    positive_dimension(value).context("transfer plan needs a positive integer dimension")
}

fn evaluated_dimensions(plan: &TransferPlan, path: &str, context: &Value) -> Result<(u32, u32)> {
    Ok((
        dimension(&plan.evaluate(&format!("{path}/width"), context)?)?,
        dimension(&plan.evaluate(&format!("{path}/height"), context)?)?,
    ))
}

impl TransferPlan {
    pub fn prepare_fetch(
        &self,
        context: &Value,
        mut variables: Map<String, Value>,
        hosts: &[String],
    ) -> Result<Result<PreparedFetch, StageFailure>> {
        for name in self.output_variables() {
            let view = bindings(context, &variables, None);
            let value = self.evaluate(&format!("/output/vars/{}", escaped(name)), &view)?;
            variables.insert(name.clone(), value);
        }
        let view = bindings(context, &variables, None);
        if let Some(rules) = self.document()["validate"].as_array() {
            for (index, rule) in rules.iter().enumerate() {
                let path = format!("/validate/{index}");
                if test(self, &format!("{path}/when"), &view)? {
                    return Ok(Err(
                        fail(self, &path, rule, &view, "failed")?.with_variables(variables)
                    ));
                }
            }
        }
        let fetch = &self.document()["fetch"];
        let strategy = match fetch["strategy"].as_str().unwrap() {
            "single" => match single(self, fetch, &view, hosts)? {
                Ok(fetch) => FetchStrategy::Single(fetch),
                Err(failure) => return Ok(Err(failure.with_variables(variables))),
            },
            "tiles" => FetchStrategy::Tiles(tiles(self, fetch, &view)?),
            "multi" => FetchStrategy::Multi(multi(self, fetch, &view, &variables, hosts)?),
            "plugin" => FetchStrategy::Plugin,
            _ => unreachable!(),
        };
        Ok(Ok(PreparedFetch {
            strategy,
            variables,
        }))
    }
}

fn fetch_headers(plan: &TransferPlan, fetch: &Value, context: &Value) -> Result<HeaderMap> {
    let mut headers = HeaderMap::new();
    if let Some(configured) = fetch["headers"].as_object() {
        for key in configured.keys() {
            let name: HeaderName = key.parse()?;
            ensure!(
                name != reqwest::header::HOST && name != reqwest::header::PROXY_AUTHORIZATION,
                "plan cannot override a routing header"
            );
            let mut value: HeaderValue = plan
                .render(&format!("/fetch/headers/{}", escaped(key)), context)?
                .parse()?;
            value.set_sensitive(true);
            headers.insert(name, value);
        }
    }
    Ok(headers)
}

fn single(
    plan: &TransferPlan,
    fetch: &Value,
    context: &Value,
    hosts: &[String],
) -> Result<Result<SingleFetch, StageFailure>> {
    let mut resolved = SingleFetch {
        candidates: Vec::new(),
        headers: fetch_headers(plan, fetch, context)?,
        target_size: None,
        too_small_failure: None,
    };
    let Some(variants) = fetch["variants"].as_array() else {
        let url = plan.render("/fetch/url", context)?;
        if url.is_empty() {
            return Ok(Err(fail(
                plan,
                "/fetch/unavailable",
                &fetch["unavailable"],
                context,
                "failed",
            )?));
        }
        resolved.candidates.push(FetchCandidate {
            id: None,
            url: TransferPlan::checked_url(&url, hosts)?,
        });
        return Ok(Ok(resolved));
    };
    let mut available = Vec::new();
    let mut ids = HashSet::new();
    for (index, variant) in variants.iter().enumerate() {
        let id = variant["id"].as_str().unwrap();
        ensure!(ids.insert(id), "duplicate transfer variant ID");
        let url = plan.render(&format!("/fetch/variants/{index}/url"), context)?;
        if !url.is_empty() {
            available.push((
                index,
                FetchCandidate {
                    id: Some(id.to_owned()),
                    url: TransferPlan::checked_url(&url, hosts)?,
                },
            ));
        }
    }
    let mut details = context.clone();
    details["variants"] = json!({"available": available.iter().filter_map(|(_, candidate)| candidate.id.as_deref())
        .collect::<Vec<_>>().join("、")});
    for (index, rule) in fetch["choose"]
        .as_array()
        .context("variant fetch requires a selection rule")?
        .iter()
        .enumerate()
    {
        if rule.get("when").is_some()
            && !test(plan, &format!("/fetch/choose/{index}/when"), context)?
        {
            continue;
        }
        if rule.get("fixed").is_some() {
            let fixed = plan.evaluate(&format!("/fetch/choose/{index}/fixed"), context)?;
            let id = text(&fixed);
            let matched = available
                .into_iter()
                .find(|(_, candidate)| candidate.id.as_deref() == Some(&id));
            if let Some((_, candidate)) = matched {
                resolved.candidates.push(candidate);
                return Ok(Ok(resolved));
            }
            details["variant"] = json!({"field": id});
            return Ok(Err(fail(
                plan,
                "/fetch/unavailableFixed",
                &fetch["unavailableFixed"],
                &details,
                "failed",
            )?));
        }
        if available.is_empty() {
            return Ok(Err(fail(
                plan,
                "/fetch/unavailable",
                &fetch["unavailable"],
                &details,
                "failed",
            )?));
        }
        if rule.get("largest").is_some() {
            resolved.candidates.push(available.pop().unwrap().1);
            return Ok(Ok(resolved));
        }
        for key in ["width", "height"] {
            if fetch["needsSize"].get(key).is_some()
                && positive_dimension(&context["record"][key]).is_none()
            {
                return Ok(Err(fail(
                    plan,
                    &format!("/fetch/needsSize/{key}"),
                    &fetch["needsSize"][key],
                    &details,
                    "failed",
                )?));
            }
        }
        let target = evaluated_dimensions(
            plan,
            &format!("/fetch/choose/{index}/firstCovering"),
            context,
        )?;
        details["target"] = json!({"width":target.0,"height":target.1});
        let mut first = None;
        for (position, (variant_index, _)) in available.iter().enumerate() {
            let size =
                evaluated_dimensions(plan, &format!("/fetch/variants/{variant_index}"), context)?;
            if size.0 >= target.0 && size.1 >= target.1 {
                first = Some(position);
                break;
            }
        }
        let Some(first) = first else {
            return Ok(Err(fail(
                plan,
                "/fetch/noCovering",
                &fetch["noCovering"],
                &details,
                "failed",
            )?));
        };
        resolved.candidates = available
            .into_iter()
            .skip(first)
            .map(|(_, candidate)| candidate)
            .collect();
        resolved.target_size = Some(target);
        resolved.too_small_failure = rule
            .get("tooSmall")
            .map(|_| format!("/fetch/choose/{index}/tooSmall"));
        return Ok(Ok(resolved));
    }
    bail!("no transfer variant selection rule applies")
}

fn tiles(plan: &TransferPlan, fetch: &Value, context: &Value) -> Result<TileFetch> {
    let columns = dimension(&plan.evaluate("/fetch/cols", context)?)?;
    let rows = dimension(&plan.evaluate("/fetch/rows", context)?)?;
    let tile_size = (
        dimension(&fetch["tileWidth"])?,
        dimension(&fetch["tileHeight"])?,
    );
    let full_width = columns
        .checked_mul(tile_size.0)
        .context("tile grid width overflows")?;
    let full_height = rows
        .checked_mul(tile_size.1)
        .context("tile grid height overflows")?;
    let crop = if fetch.get("crop").is_some() {
        evaluated_dimensions(plan, "/fetch/crop", context)?
    } else {
        (full_width, full_height)
    };
    ensure!(
        crop.0 <= full_width && crop.1 <= full_height,
        "tile crop exceeds the grid size"
    );
    Ok(TileFetch {
        headers: fetch_headers(plan, fetch, context)?,
        exact_tile_size: fetch["exactTileSize"] == true,
        columns,
        rows,
        tile_size,
        crop,
        blank_missing: fetch["missingTile"] == "blank",
    })
}

fn multi(
    plan: &TransferPlan,
    fetch: &Value,
    context: &Value,
    variables: &Map<String, Value>,
    hosts: &[String],
) -> Result<Vec<FetchPart>> {
    let mut names = HashSet::new();
    fetch["parts"]
        .as_array()
        .unwrap()
        .iter()
        .enumerate()
        .map(|(index, part)| {
            let name = part["name"].as_str().unwrap();
            ensure!(
                !matches!(name, "." | "..") && names.insert(name),
                "invalid or duplicate transfer part name"
            );
            let source = if let Some(variable) = part["fromVar"].as_str() {
                PartSource::StageValue(variables.get(variable).cloned().unwrap_or(Value::Null))
            } else {
                PartSource::Url(plan.render_url(
                    &format!("/fetch/parts/{index}/url"),
                    context,
                    hosts,
                )?)
            };
            Ok(FetchPart {
                name: name.to_owned(),
                content_type: part["contentType"].as_str().map(str::to_owned),
                source,
            })
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn variants_choose_in_order_and_keep_escalation_candidates() {
        let plan = TransferPlan::parse(
            br#"{
          "planVersion":1,"asset":{"kind":"image"},"stages":[],
          "output":{"template":"settings.name","vars":{"size":"settings.target"}},
          "fetch":{"strategy":"single","variants":[
            {"id":"small","url":"{record.small}","width":"100","height":"50"},
            {"id":"medium","url":"{record.medium}","width":"200","height":"100"},
            {"id":"large","url":"{record.large}","width":"400","height":"200"}],
            "choose":[{"when":"settings.manual","fixed":"settings.variant"},
                      {"firstCovering":{"width":"var.size","height":"75"}}],
            "unavailableFixed":{"fail":"missing","message":"missing {variant.field}"}}
        }"#,
        )
        .unwrap();
        let hosts = ["assets.example.test".into()];
        let mut context = json!({"record":{"small":"https://assets.example.test/1","medium":"https://assets.example.test/2",
            "large":"https://assets.example.test/3"},"settings":{"manual":false,"target":180}});
        let prepared = plan
            .prepare_fetch(&context, Map::new(), &hosts)
            .unwrap()
            .unwrap();
        let FetchStrategy::Single(fetch) = prepared.strategy else {
            panic!("wrong strategy");
        };
        assert_eq!(fetch.target_size, Some((180, 75)));
        assert_eq!(
            fetch
                .candidates
                .iter()
                .map(|candidate| candidate.id.as_deref().unwrap())
                .collect::<Vec<_>>(),
            ["medium", "large"]
        );
        context["settings"]["manual"] = true.into();
        context["settings"]["variant"] = "absent".into();
        let result = plan.prepare_fetch(&context, Map::new(), &hosts).unwrap();
        let Err(failure) = result else {
            panic!("missing fixed variant was accepted");
        };
        assert_eq!(failure.message.as_deref(), Some("missing absent"));
    }

    #[test]
    fn rejects_routing_headers_and_undeclared_credentials_in_tile_plans() {
        let hosts = ["assets.example.test".into()];
        let mut document = json!({
            "planVersion":1, "asset":{"kind":"image"}, "stages":[],
            "fetch":{
                "strategy":"tiles", "urlTemplate":"https://assets.example.test/{x}/{y}",
                "tileWidth":512, "tileHeight":512, "cols":"2", "rows":"1", "missingTile":"fail"
            }
        });
        for header in ["Host", "pRoXy-AuThOrIzAtIoN"] {
            document["fetch"]["headers"] = json!({(header):"example.test"});
            let plan = TransferPlan::parse(&serde_json::to_vec(&document).unwrap()).unwrap();
            let Err(error) = plan.prepare_fetch(&json!({}), Map::new(), &hosts) else {
                panic!("routing header accepted");
            };
            assert!(error.to_string().contains("routing header"));
        }
        document["fetch"]["headers"] = json!({"Referer":"{record.url}"});
        let plan = TransferPlan::parse(&serde_json::to_vec(&document).unwrap()).unwrap();
        let context = json!({"record":{"url":"https://assets.example.test/\r\nX-Other: 1"}});
        assert!(plan.prepare_fetch(&context, Map::new(), &hosts).is_err());
        document["fetch"]["headers"] = json!({"Authorization":"Bearer {secret.token}"});
        assert!(TransferPlan::parse(&serde_json::to_vec(&document).unwrap()).is_err());
    }

    #[test]
    fn validates_tile_dimensions_and_resolves_only_in_range_coordinates() {
        let plan = TransferPlan::parse(
            br#"{
          "planVersion":1,"asset":{"kind":"image"},"stages":[],
          "fetch":{"strategy":"tiles","urlTemplate":"https://assets.example.test/{x}/{y}.jpg",
            "tileWidth":128,"tileHeight":128,"cols":"2","rows":"1","missingTile":"blank",
            "crop":{"width":"record.width","height":"128"}}
        }"#,
        )
        .unwrap();
        let hosts = ["assets.example.test".into()];
        let context = json!({"record":{"width":199}});
        let prepared = plan
            .prepare_fetch(&context, Map::new(), &hosts)
            .unwrap()
            .unwrap();
        let FetchStrategy::Tiles(fetch) = prepared.strategy else {
            panic!("wrong strategy");
        };
        assert_eq!(fetch.crop, (199, 128));
        assert!(fetch.headers.is_empty());
        assert!(!fetch.exact_tile_size);
        assert!(fetch.blank_missing);
        assert_eq!(
            fetch
                .url(&plan, &context, &prepared.variables, 1, 0, &hosts)
                .unwrap()
                .path(),
            "/1/0.jpg"
        );
        assert!(fetch
            .url(&plan, &context, &prepared.variables, 2, 0, &hosts)
            .is_err());
        assert!(plan
            .prepare_fetch(&json!({"record":{"width":300}}), Map::new(), &hosts)
            .is_err());
    }
}
