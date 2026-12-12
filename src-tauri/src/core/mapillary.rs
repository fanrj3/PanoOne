use super::*;
use super::image_geometry::output_dimensions;
use chrono::{DateTime, Datelike};
use serde::de::{Error as _, SeqAccess, Visitor};
use std::process::Stdio;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

const FIELDS: &str = "id,geometry,computed_geometry,captured_at,compass_angle,computed_compass_angle,is_pano,camera_type,width,height,sequence,creator,thumb_256_url,thumb_1024_url,thumb_2048_url,thumb_original_url";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct MapillaryOptions {
    #[serde(skip_serializing)]
    pub access_token: String,
    pub image_size: String,
    pub bbox: Option<[f64; 4]>,
    pub metadata_dir: Option<String>,
    pub metadata_file: Option<String>,
    pub image_subdir: String,
    pub metadata: Option<Value>,
}

impl Default for MapillaryOptions {
    fn default() -> Self {
        Self { access_token: String::new(), image_size: "2048".to_string(), bbox: None, metadata_dir: None,
            metadata_file: None, image_subdir: "mapillary".to_string(), metadata: None }
    }
}

fn token(config: &JobConfig) -> Result<String> {
    let value = if config.mapillary.access_token.trim().is_empty() {
        env::var("MAPILLARY_ACCESS_TOKEN").unwrap_or_default()
    } else {
        config.mapillary.access_token.trim().to_string()
    };
    if value.is_empty() { return Err(anyhow!("请输入 Mapillary Token，或设置 MAPILLARY_ACCESS_TOKEN")); }
    Ok(value)
}

pub(super) fn validate(config: &JobConfig) -> Result<()> {
    if config.mapillary.bbox.is_some() || (config.mapillary.metadata_dir.is_none() && config.mapillary.metadata_file.is_none() && config.mapillary.metadata.is_none()) {
        token(config)?;
    }
    if !matches!(config.source_size_mode.as_str(), "manual" | "auto") {
        return Err(anyhow!("来源尺寸选择方式必须为 manual 或 auto"));
    }
    if !["256", "1024", "2048", "original"].contains(&config.mapillary.image_size.as_str()) {
        return Err(anyhow!("Mapillary 影像规格必须为 256、1024、2048 或 original"));
    }
    if let Some([west, south, east, north]) = config.mapillary.bbox {
        if ![west, south, east, north].iter().all(|v| v.is_finite())
            || west < -180.0 || east > 180.0 || west >= east || south < -85.0 || north > 85.0 || south >= north {
            return Err(anyhow!("bbox 必须满足 west < east、south < north，纬度范围为 -85 至 85"));
        }
        if !config.input_paths.is_empty() || !config.inline_panoids.trim().is_empty() {
            return Err(anyhow!("请选择区域获取或影像 ID 输入中的一种方式"));
        }
    }
    if config.save_depth_maps || config.save_depth_map_metadata { return Err(anyhow!("Mapillary 下载不支持 Google depth map 设置")); }
    if !matches!(config.mapillary.image_subdir.as_str(), "mapillary" | "images/mapillary") {
        return Err(anyhow!("Mapillary 图片目录必须为 mapillary 或 images/mapillary"));
    }
    Ok(())
}

struct MetadataVisitor<F>(F);

impl<'de, F: FnMut(Value) -> Result<()>> Visitor<'de> for MetadataVisitor<F> {
    type Value = ();

    fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
        formatter.write_str("Mapillary 元信息记录数组")
    }

    fn visit_seq<A: SeqAccess<'de>>(mut self, mut sequence: A) -> std::result::Result<(), A::Error> {
        let mut seen = HashSet::new();
        while let Some(raw) = sequence.next_element::<Value>()? {
            let id = image_id(&raw["id"]).map_err(A::Error::custom)?;
            if raw.get("provider").is_some_and(|value| value.as_str() != Some("mapillary")) {
                return Err(A::Error::custom("下载元信息包含其他来源的记录"));
            }
            if !seen.insert(id.clone()) {
                return Err(A::Error::custom(format!("下载元信息包含重复的影像 ID：{id}")));
            }
            (self.0)(raw).map_err(A::Error::custom)?;
        }
        Ok(())
    }
}

pub fn visit_metadata(path: &Path, callback: impl FnMut(Value) -> Result<()>) -> Result<()> {
    let file = fs::File::open(path).with_context(|| format!("无法读取 Mapillary 下载元信息：{}", path.display()))?;
    let reader = std::io::BufReader::with_capacity(256 * 1024, file);
    let mut deserializer = serde_json::Deserializer::from_reader(reader);
    serde::Deserializer::deserialize_seq(&mut deserializer, MetadataVisitor(callback))
        .with_context(|| format!("Mapillary 下载元信息无效：{}", path.display()))?;
    deserializer.end()?;
    Ok(())
}

#[cfg(test)]
pub(super) fn download_inputs(
    config: &JobConfig,
    panoids: Vec<String>,
    cancel: Arc<AtomicBool>,
    workers: usize,
) -> (futures::stream::BoxStream<'static, (String, Option<Value>)>, Option<tokio::task::JoinHandle<Result<()>>>) {
    let Some(path) = config.mapillary.metadata_file.clone().filter(|_| config.provider == "mapillary") else {
        return (stream::iter(panoids.into_iter().map(|id| (id, None))).boxed(), None);
    };
    let (sender, receiver) = mpsc::channel(workers.clamp(1, 64));
    let producer = tokio::task::spawn_blocking(move || {
        let mut remaining: HashSet<String> = panoids.into_iter().collect();
        visit_metadata(Path::new(&path), |raw| {
            if cancel.load(Ordering::SeqCst) { return Err(anyhow!("cancelled")); }
            let id = image_id(&raw["id"])?;
            if remaining.remove(&id) {
                sender.blocking_send((id, Some(raw))).map_err(|_| anyhow!("下载元信息队列已关闭"))?;
            }
            Ok(())
        })?;
        if !remaining.is_empty() {
            return Err(anyhow!("下载元信息缺少 {} 条待下载记录", remaining.len()));
        }
        Ok(())
    });
    let input = stream::unfold(receiver, |mut receiver| async move {
        receiver.recv().await.map(|record| (record, receiver))
    }).boxed();
    (input, Some(producer))
}

fn image_id(value: &Value) -> Result<String> {
    let id = value.as_str().map(str::to_string)
        .or_else(|| value.as_u64().map(|value| value.to_string()))
        .ok_or_else(|| anyhow!("Mapillary 影像 ID 必须是数字字符串"))?;
    if id.is_empty() || !id.bytes().all(|c| c.is_ascii_digit()) {
        return Err(anyhow!("无效的 Mapillary 影像 ID：{id}"));
    }
    Ok(id)
}

fn json_ids(value: &Value, ids: &mut Vec<String>) -> Result<()> {
    match value {
        Value::Array(items) => { for item in items { json_ids(item, ids)?; } }
        Value::Object(object) => {
            if let Some(provider) = object.get("provider").and_then(Value::as_str) {
                if provider != "mapillary" { return Err(anyhow!("输入记录的数据来源与 Mapillary 不一致")); }
            }
            if let Some(id) = object.get("source_id").or_else(|| object.get("id")).or_else(|| object.get("panoid")) {
                ids.push(image_id(id)?);
            } else if let Some(data) = object.get("data").or_else(|| object.get("images")) {
                json_ids(data, ids)?;
            } else { return Err(anyhow!("JSON 输入需要影像 id、source_id 或 data 数组")); }
        }
        _ => ids.push(image_id(value)?),
    }
    Ok(())
}

/// Parses the Mapillary ID columns and objects accepted by the download input.
pub fn parse_mapillary_structured_ids(text: &str, extension: &str) -> Result<Vec<String>> {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut ids = Vec::new();
    match extension {
        "json" => json_ids(&serde_json::from_str(text)?, &mut ids)?,
        "csv" => {
            let mut reader = csv::ReaderBuilder::new()
                .trim(csv::Trim::All)
                .from_reader(text.as_bytes());
            let headers = reader.headers()?.clone();
            let column = ["source_id", "id", "panoid"]
                .iter()
                .find_map(|key| headers.iter().position(|header| header == *key))
                .ok_or_else(|| anyhow!("CSV 缺少 source_id、id 或 panoid 列"))?;
            let provider_column = headers.iter().position(|header| header == "provider");
            for row in reader.records() {
                let row = row?;
                if provider_column.is_some_and(|index| row.get(index) != Some("mapillary")) {
                    return Err(anyhow!("CSV 中包含其他来源的记录"));
                }
                ids.push(image_id(&Value::String(row.get(column).unwrap_or("").to_string()))?);
            }
        }
        _ => return Err(anyhow!("Mapillary 结构化 ID 清单需要 CSV 或 JSON 格式")),
    }
    Ok(ids)
}

pub(super) fn parse_sources(config: &JobConfig) -> Result<ParseResult> {
    let mut ids = Vec::new();
    for path in &config.input_paths {
        if config.mapillary.metadata_file.as_deref() == Some(path.as_str()) {
            visit_metadata(Path::new(path), |raw| { ids.push(image_id(&raw["id"])?); Ok(()) })?;
            continue;
        }
        let text = fs::read_to_string(path).with_context(|| format!("无法读取 {path}"))?;
        match Path::new(path).extension().and_then(|ext| ext.to_str()).unwrap_or("").to_ascii_lowercase().as_str() {
            extension @ ("json" | "csv") => ids.extend(parse_mapillary_structured_ids(&text, extension)?),
            _ => { for line in text.lines().map(str::trim).filter(|line| !line.is_empty()) {
                ids.push(image_id(&Value::String(line.to_string()))?);
            } }
        }
    }
    let inline = config.inline_panoids.trim();
    if config.input_paths.is_empty() && inline.is_empty() {
        if let Some(path) = &config.mapillary.metadata_file {
            visit_metadata(Path::new(path), |raw| { ids.push(image_id(&raw["id"])?); Ok(()) })?;
        }
    }
    if inline.starts_with('[') || inline.starts_with('{') {
        json_ids(&serde_json::from_str(inline)?, &mut ids)?;
    } else {
        for id in inline.split_whitespace() { ids.push(image_id(&Value::String(id.to_string()))?); }
    }
    let mut seen = HashSet::new();
    let original_count = ids.len();
    ids.retain(|id| seen.insert(id.clone()));
    Ok(ParseResult { count: ids.len(), duplicate_count: original_count - ids.len(), invalid_count: 0,
        sample: ids.iter().take(8).cloned().collect(), panoids: ids, invalid_lines: Vec::new() })
}

pub(super) async fn prepare(config: &mut JobConfig, snapshot: &SharedSnapshot, cancel: &AtomicBool) -> Result<Option<Vec<String>>> {
    validate(config)?;
    let Some(bbox) = config.mapillary.bbox else { return Ok(None); };
    set_stage(snapshot, "metadata");
    let mut command = runtime_command()?;
    command.env("PYTHONIOENCODING", "utf-8")
        .stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x08000000);
    let mut child = command.spawn().context("无法启动 Mapillary 区域获取程序")?;
    let request = serde_json::json!({ "accessToken": token(config)?, "bbox": bbox,
        "outputDir": config.output_dir, "workers": config.workers, "timeoutSecs": config.request_timeout_secs,
        "retries": config.metadata_retries, "proxyUrl": config.proxy_url });
    let mut stdin = child.stdin.take().unwrap();
    stdin.write_all(&serde_json::to_vec(&request)?).await?;
    stdin.shutdown().await?;
    drop(stdin);
    let stderr = child.stderr.take().unwrap();
    let stderr_task = tokio::spawn(async move {
        let mut lines = BufReader::new(stderr).lines();
        let mut tail = VecDeque::new();
        while let Some(line) = lines.next_line().await? {
            if tail.len() >= 12 { tail.pop_front(); }
            tail.push_back(line);
        }
        Ok::<_, std::io::Error>(tail.into_iter().collect::<Vec<_>>().join("\n"))
    });
    let mut lines = BufReader::new(child.stdout.take().unwrap()).lines();
    let mut result_path = None;
    loop {
        let line = tokio::select! {
            _ = wait_for_cancel(cancel) => {
                #[cfg(windows)]
                {
                    if let Some(pid) = child.id() {
                        let status = tokio::process::Command::new("taskkill")
                            .args(["/PID", &pid.to_string(), "/T", "/F"])
                            .creation_flags(0x08000000).stdout(Stdio::null()).stderr(Stdio::null()).status().await?;
                        if !status.success() && child.try_wait()?.is_none() { return Err(anyhow!("无法终止 Mapillary 区域获取程序")); }
                        child.wait().await?;
                    }
                }
                #[cfg(not(windows))]
                child.kill().await?;
                stderr_task.abort();
                return Err(anyhow!("区域获取已取消；重新启动相同区域时继续读取缓存"));
            },
            line = lines.next_line() => line?,
        };
        let Some(line) = line else { break; };
        let event: Value = serde_json::from_str(&line).context("Mapillary 进度格式无效")?;
        if let Some(path) = event.get("result").and_then(Value::as_str) { result_path = Some(PathBuf::from(path)); }
        if let (Some(done), Some(total)) = (event["completed"].as_u64(), event["total"].as_u64()) {
            snapshot.lock().unwrap().stage_progress = vec![JobStageProgress {
                key: "metadata".to_string(), label: "Mapillary 元信息".to_string(),
                total: total as usize, completed: done as usize, failed: 0, state: "active".to_string(),
            }];
        }
    }
    let status = child.wait().await?;
    let detail = stderr_task.await??;
    if !status.success() { return Err(anyhow!("Mapillary 区域获取失败：{}", detail.replace(&token(config)?, "[redacted]"))); }
    let path = result_path.ok_or_else(|| anyhow!("Mapillary 没有返回结果路径"))?;
    let mut ids = Vec::new();
    visit_metadata(&path, |raw| { ids.push(image_id(&raw["id"])?); Ok(()) })?;
    config.mapillary.metadata_file = Some(path.to_string_lossy().to_string());
    Ok(Some(ids))
}

pub(crate) fn runtime_command() -> Result<tokio::process::Command> {
    Ok(runtime_command_std()?.into())
}

pub(crate) fn runtime_command_std() -> Result<std::process::Command> {
    if let Ok(path) = env::var("PANOON_MAPILLARY_RUNTIME") { return Ok(std::process::Command::new(path)); }
    if let Ok(python) = env::var("PANOON_MAPILLARY_PYTHON") {
        let script = Path::new(env!("CARGO_MANIFEST_DIR")).join("../mapillary-runtime/fetch.py");
        if !script.is_file() { return Err(anyhow!("找不到 Mapillary 区域获取脚本")); }
        let mut command = std::process::Command::new(python);
        command.arg("-u").arg(script).env("PYTHONIOENCODING", "utf-8");
        return Ok(command);
    }
    let current = env::current_exe()?;
    let directory = current.parent().ok_or_else(|| anyhow!("无法确定程序目录"))?;
    #[allow(unused_mut)]
    let mut bundled = bundled_runtime_candidates(directory);
    #[allow(unused_mut)]
    let mut candidates = packaged_runtime_candidates(directory);
    #[cfg(debug_assertions)]
    {
        let target = Path::new(env!("CARGO_MANIFEST_DIR")).join("target");
        if is_development_runtime_directory(directory, &target) {
            let root = Path::new(env!("CARGO_MANIFEST_DIR"));
            let executable = runtime_executable_name();
            bundled.push(root.join("binaries/python-runtime"));
            candidates.push(root.join("../build/mapillary-onedir/panoon-mapillary").join(executable));
            candidates.push(root.join("binaries/panoon-mapillary-runtime").join(executable));
        }
    }
    if let Some(runtime) = bundled.into_iter().find(|runtime| is_bundled_runtime(runtime)) {
        return Ok(bundled_runtime_command(&runtime));
    }
    // A platform that cannot use the bundled CPython keeps the frozen data engine (design §7.3).
    if let Some(path) = candidates.into_iter().find(|path| path.is_file()) {
        return Ok(std::process::Command::new(path));
    }
    Err(anyhow!(
        "区域获取需要安装包中的 python-runtime，或通过 PANOON_MAPILLARY_PYTHON 指定已安装依赖的 Python"
    ))
}

/// The bundled CPython inside a `python-runtime` directory (scripts/python-runtime/build.mjs).
fn bundled_python(runtime: &Path) -> PathBuf {
    if cfg!(windows) {
        runtime.join("python").join("python.exe")
    } else {
        runtime.join("python").join("bin").join("python3")
    }
}

fn bundled_script(runtime: &Path) -> PathBuf {
    runtime.join("mapillary-runtime").join("fetch.py")
}

fn is_bundled_runtime(runtime: &Path) -> bool {
    bundled_python(runtime).is_file() && bundled_script(runtime).is_file()
}

/// Runs the data engine on the bundled interpreter. `-B` keeps it from writing
/// bytecode into the installed app (the build precompiled everything), `-s`
/// skips the user's site-packages, and PYTHONHOME/PYTHONPATH could point the
/// interpreter at another Python's standard library or packages.
fn bundled_runtime_command(runtime: &Path) -> std::process::Command {
    let mut command = std::process::Command::new(bundled_python(runtime));
    command
        .args(["-B", "-s", "-u"])
        .arg(bundled_script(runtime))
        .env_remove("PYTHONHOME")
        .env_remove("PYTHONPATH");
    command
}

/// Tauri resources: next to the app on Windows and Linux, in Contents/Resources on macOS.
fn bundled_runtime_candidates(directory: &Path) -> Vec<PathBuf> {
    vec![
        directory.join("python-runtime"),
        directory.join("resources").join("python-runtime"),
        directory.join("..").join("Resources").join("python-runtime"),
    ]
}

fn runtime_executable_name() -> &'static str {
    if cfg!(windows) { "panoon-mapillary.exe" } else { "panoon-mapillary" }
}

fn packaged_runtime_candidates(directory: &Path) -> Vec<PathBuf> {
    let executable = runtime_executable_name();
    vec![
        // Tauri resources keep the onedir distribution next to the app.
        directory.join("panoon-mapillary-runtime").join(executable),
        directory.join("resources").join("panoon-mapillary-runtime").join(executable),
        directory.join("..").join("Resources").join("panoon-mapillary-runtime").join(executable),
        // Legacy onefile builds shipped the executable directly next to the app.
        directory.join(executable),
    ]
}

#[cfg(debug_assertions)]
fn is_development_runtime_directory(directory: &Path, target: &Path) -> bool {
    // A copied debug build is a portable installation. Never jump back to the
    // build machine's runtime: its Windows integrity label can prevent Python
    // from writing even an otherwise valid user temporary directory.
    let (Ok(directory), Ok(target)) = (directory.canonicalize(), target.canonicalize()) else {
        return false;
    };
    directory.starts_with(target)
}

pub fn session_metadata(config: &JobConfig, id: &str) -> Result<Option<Value>> {
    image_id(&Value::String(id.to_string()))?;
    let raw = if let Some(raw) = &config.mapillary.metadata {
        raw.clone()
    } else if config.mapillary.metadata_file.is_some() {
        return Err(anyhow!("影像 {id} 尚未从完整下载元信息中读取"));
    } else if let Some(directory) = &config.mapillary.metadata_dir {
        let path = Path::new(directory).join(format!("{id}.json"));
        let bytes = fs::read(&path).with_context(|| format!("Mapillary metadata：影像 {id} 的已保存元信息无法读取：{}", path.display()))?;
        serde_json::from_slice(&bytes).with_context(|| format!("Mapillary metadata：影像 {id} 的已保存元信息格式无效"))?
    } else {
        return Ok(None);
    };
    if image_id(&raw["id"])? != id {
        return Err(anyhow!("Mapillary metadata：已保存元信息与影像 {id} 不匹配"));
    }
    Ok(Some(raw))
}

fn image_url(raw: &Value, size: &str) -> Result<reqwest::Url> {
    let field = format!("thumb_{size}_url");
    let id = image_id(&raw["id"])?;
    let available = ["256", "1024", "2048", "original"].into_iter()
        .filter(|size| raw[format!("thumb_{size}_url")].as_str()
            .and_then(|value| reqwest::Url::parse(value).ok()).is_some_and(|url| url.scheme() == "https" && url.host_str().is_some()))
        .collect::<Vec<_>>().join("、");
    raw[&field].as_str().and_then(|value| reqwest::Url::parse(value).ok())
        .filter(|url| url.scheme() == "https" && url.host_str().is_some())
        .ok_or_else(|| anyhow!("Mapillary metadata：影像 {id} 缺少可用的 {field}；可用规格：{}", if available.is_empty() { "无" } else { &available }))
}

async fn graph_metadata(client: &Client, config: &JobConfig, id: &str, cancel: &AtomicBool) -> Result<Value> {
    let url = format!("https://graph.mapillary.com/{id}");
    for attempt in 0..config.metadata_retries.max(1) {
        let response = tokio::select! {
            _ = wait_for_cancel(cancel) => return Err(anyhow!("cancelled")),
            response = crate::observability::network::request_json(client.get(&url).header("Authorization", format!("OAuth {}", token(config)?)).query(&[("fields", FIELDS)]), "mapillary.metadata", "GET", attempt + 1, false) => response,
        };
        match response {
            Ok((status, raw)) if status.is_success() => {
                if image_id(&raw["id"])? != id { return Err(anyhow!("Mapillary 返回了不同的影像 ID")); }
                return Ok(raw);
            }
            Ok((status, _)) => {
                if !is_retryable_http_status(status) || attempt + 1 == config.metadata_retries.max(1) {
                    return Err(anyhow!("Mapillary metadata HTTP {}", status.as_u16()));
                }
            }
            Err(error) if attempt + 1 == config.metadata_retries.max(1) => return Err(error),
            Err(_) => {}
        }
        sleep_or_cancel(backoff_delay(500, attempt), cancel).await?;
    }
    Err(anyhow!("Mapillary metadata 请求没有返回结果"))
}

fn metadata(raw: &Value, id: &str) -> Result<PanoramaMetadata> {
    let geometry = raw.get("computed_geometry").filter(|v| !v.is_null()).or_else(|| raw.get("geometry"))
        .ok_or_else(|| anyhow!("Mapillary metadata 缺少坐标"))?;
    let lon = geometry["coordinates"][0].as_f64().ok_or_else(|| anyhow!("无效的经度"))?;
    let lat = geometry["coordinates"][1].as_f64().ok_or_else(|| anyhow!("无效的纬度"))?;
    if !(-180.0..=180.0).contains(&lon) || !(-90.0..=90.0).contains(&lat) { return Err(anyhow!("坐标超出有效范围")); }
    let captured = raw["captured_at"].as_i64().and_then(DateTime::from_timestamp_millis);
    let heading = raw["computed_compass_angle"].as_f64().or_else(|| raw["compass_angle"].as_f64());
    let is_pano = raw["is_pano"].as_bool().ok_or_else(|| anyhow!("Mapillary metadata 缺少 is_pano"))?;
    Ok(PanoramaMetadata {
        source: SourceMetadata { source_zoom: None, provider: "mapillary".to_string(), heading,
            captured_at: captured.map(|date| date.to_rfc3339()).unwrap_or_default(),
            image_type: if is_pano { "panorama" } else { "perspective" }.to_string(),
            sequence_id: raw["sequence"].as_str().unwrap_or("").to_string(), metadata_path: String::new() },
        panoid: id.to_string(), lat, lon, heading: heading.map(|v| v.rem_euclid(360.0).round() as i32).unwrap_or(0),
        year: captured.map(|date| date.year()).unwrap_or(0), month: captured.map(|date| date.month() as i32).unwrap_or(0),
        width: 0, height: 0, depth_map: None,
    })
}

fn encode_image(bytes: &[u8], output_dimensions: (u32, u32), required: Option<(u32, u32)>, can_increase: bool, quality: u8) -> Result<Option<EncodedPanorama>> {
    let image = image::load_from_memory(bytes)?;
    if let Some((w, h)) = required.filter(|(w, h)| image.width() < *w || image.height() < *h) {
        if can_increase { return Ok(None); }
        return Err(anyhow!("Mapillary metadata：已有规格链接返回的影像尺寸 {} × {} 无法满足所需的 {w} × {h}", image.width(), image.height()));
    }
    let image = if (image.width(), image.height()) != output_dimensions {
        image.resize_exact(output_dimensions.0, output_dimensions.1, imageops::FilterType::Lanczos3)
    } else { image };
    Ok(Some(encode_panorama(image.into_rgb8(), quality)?))
}

fn source_size_candidates(raw: &Value, config: &JobConfig) -> Result<(Vec<String>, Option<(u32, u32)>)> {
    if config.source_size_mode == "manual" {
        image_url(raw, &config.mapillary.image_size)?;
        return Ok((vec![config.mapillary.image_size.clone()], None));
    }
    let sizes = ["256", "1024", "2048", "original"].into_iter()
        .filter(|size| image_url(raw, size).is_ok())
        .map(str::to_string).collect::<Vec<_>>();
    if sizes.is_empty() { return Err(anyhow!("Mapillary metadata：影像 {} 的已保存元信息没有可用规格链接", image_id(&raw["id"])?)); }
    let (Some(width), Some(height)) = (config.resize_width, config.resize_height) else {
        return Ok((vec![sizes.last().unwrap().clone()], None));
    };
    if width == 0 || height == 0 { return Ok((vec![sizes.last().unwrap().clone()], None)); }
    let original_width = raw["width"].as_u64().and_then(|value| u32::try_from(value).ok()).filter(|value| *value > 0)
        .ok_or_else(|| anyhow!("自动选择 Mapillary 规格需要原始影像宽度"))?;
    let original_height = raw["height"].as_u64().and_then(|value| u32::try_from(value).ok()).filter(|value| *value > 0)
        .ok_or_else(|| anyhow!("自动选择 Mapillary 规格需要原始影像高度"))?;
    let required = output_dimensions(original_width, original_height, Some(width), Some(height));
    // 规格用于选择请求；下载后继续使用解码得到的真实尺寸检查所需像素。
    let first = sizes.iter().position(|size| {
        let available_width = if size == "original" { original_width } else { size.parse::<u32>().unwrap().min(original_width) };
        let available_height = (f64::from(original_height) * f64::from(available_width) / f64::from(original_width)).ceil() as u32;
        available_width >= required.0 && available_height >= required.1
    }).ok_or_else(|| anyhow!("Mapillary metadata：影像 {} 没有满足 {} × {} 输出尺寸的规格链接；可用规格：{}", image_id(&raw["id"]).unwrap_or_default(), required.0, required.1, sizes.join("、")))?;
    Ok((sizes[first..].to_vec(), Some(required)))
}

async fn image_bytes(client: &Client, config: &JobConfig, raw: &Value, size: &str, cancel: &AtomicBool,
    refreshed: &mut Option<Value>,
) -> Result<Vec<u8>> {
    let current=refreshed.as_ref().unwrap_or(raw);
    let id=image_id(&current["id"])?;
    let url = image_url(current, size)?;
    let mut bytes = None;
    for attempt in 0..config.tile_retries.max(1) {
        let response = tokio::select! {
            _ = wait_for_cancel(cancel) => return Err(anyhow!("cancelled")),
            response = crate::observability::network::request_bytes(client.get(url.clone()), "mapillary.image", attempt + 1) => response,
        };
        match response {
            Ok((status, received)) if status.is_success() => {
                bytes = Some(received);
                break;
            }
            Ok((status,_)) if matches!(status.as_u16(),401|403) && refreshed.is_none() => {
                let has_token=!config.mapillary.access_token.trim().is_empty()
                    || env::var("MAPILLARY_ACCESS_TOKEN").is_ok_and(|value|!value.trim().is_empty());
                if !has_token {
                    return Err(anyhow!("Mapillary image：影像 {id}，规格 {size}，HTTP {}；刷新链接需要 Mapillary Token",status.as_u16()));
                }
                let updated=graph_metadata(client,config,&id,cancel).await
                    .with_context(||format!("Mapillary 影像 {id} 的下载链接刷新失败"))?;
                let updated_url=image_url(&updated,size)?;
                *refreshed=Some(updated);
                let (status,received)=tokio::select! {
                    _=wait_for_cancel(cancel)=>return Err(anyhow!("cancelled")),
                    response=crate::observability::network::request_bytes(client.get(updated_url),"mapillary.image.refreshed",1)=>response?,
                };
                if !status.is_success() {
                    return Err(anyhow!("Mapillary image：影像 {id} 刷新链接后的请求失败，规格 {size}，HTTP {}",status.as_u16()));
                }
                return Ok(received);
            }
            Ok((status, _)) if !is_retryable_http_status(status) || attempt + 1 == config.tile_retries.max(1) => {
                return Err(anyhow!("Mapillary image：影像 {}，规格 {size}，HTTP {}；请检查已保存链接是否仍然有效", image_id(&raw["id"])?, status.as_u16()));
            }
            Err(error) if attempt + 1 == config.tile_retries.max(1) => return Err(error),
            _ => {}
        }
        sleep_or_cancel(backoff_delay(500, attempt), cancel).await?;
    }
    bytes.ok_or_else(|| anyhow!("Mapillary 图像下载没有返回数据"))
}

pub(crate) fn existing_output(config: &JobConfig, output: &Path, id: &str, raw: &Value) -> Result<Option<ManifestRow>> {
    if config.provider != "mapillary" || image_id(&raw["id"])? != id
        || raw.get("provider").is_some_and(|value| value.as_str() != Some("mapillary")) {
        return Err(anyhow!("Mapillary metadata：数据来源或影像 ID 不匹配"));
    }
    if config.indexed_output { return Ok(None); }
    if !config.overwrite {
        let metadata = metadata(raw, id)?;
        let (sizes, required) = source_size_candidates(raw, config)?;
        for size in &sizes {
            let mut effective = config.clone();
            effective.mapillary.image_size = size.clone();
            let filename = filename(&effective, &metadata);
            let path = output.join(&filename);
            if valid_existing_output(output, &filename) {
                let image = ImageReader::open(&path)?.with_guessed_format()?.decode()?;
                validate_saved_image_header(&path, Some(image.width()), Some(image.height())).map_err(|e| anyhow!(e))?;
                if required.is_some_and(|(w, h)| image.width() < w || image.height() < h) {
                    continue;
                }
                return Ok(Some(ManifestRow::with_metadata_dimensions(&metadata, "exists", 0, filename, "", image.width(), image.height(), DepthMapInfo::disabled())));
            }
        }
    }
    Ok(None)
}

async fn existing_output_async(config: &JobConfig, output: &Path, id: &str, raw: &Value, cancel: &AtomicBool) -> Result<Option<ManifestRow>> {
    if config.provider != "mapillary" || image_id(&raw["id"])? != id
        || raw.get("provider").is_some_and(|value| value.as_str() != Some("mapillary")) {
        return Err(anyhow!("Mapillary metadata：数据来源或影像 ID 不匹配"));
    }
    if config.overwrite || config.indexed_output { return Ok(None); }
    let metadata = metadata(raw, id)?;
    let (sizes, _) = source_size_candidates(raw, config)?;
    let mut largest = None;
    for size in sizes {
        let mut effective = config.clone();
        effective.mapillary.image_size = size;
        let filename = filename(&effective, &metadata);
        if valid_existing_output(output, &filename) {
            let dimensions = image::image_dimensions(output.join(filename))?;
            if largest.is_none_or(|(w, h)| u64::from(w) * u64::from(h) < u64::from(dimensions.0) * u64::from(dimensions.1)) {
                largest = Some(dimensions);
            }
        }
    }
    let Some((width, height)) = largest else { return Ok(None); };
    let memory_permit = acquire_image_memory(width, height, None, None, 0, cancel).await?;
    let config = config.clone();
    let output = output.to_path_buf();
    let id = id.to_string();
    let raw = raw.clone();
    tokio::task::spawn_blocking(move || {
        let _memory_permit = memory_permit;
        existing_output(&config, &output, &id, &raw)
    }).await.context("已有 Mapillary 影像检查线程失败")?
}

pub(super) async fn download_one(client: &Client, config: &JobConfig, output: &Path, id: &str, cancel: &AtomicBool, processing: &Arc<Semaphore>) -> Result<PendingRow> {
    validate(config)?;
    if cancel.load(Ordering::SeqCst) { return Err(anyhow!("cancelled")); }
    let raw = match session_metadata(config, id)? {
        Some(raw) => raw,
        None => graph_metadata(client, config, id, cancel).await?,
    };
    if let Some(row) = existing_output_async(config, output, id, &raw, cancel).await? {
        return Ok(PendingRow::Row(row));
    }
    let mut metadata = metadata(&raw, id)?;
    let (sizes, required) = source_size_candidates(&raw, config)?;
    let mut selected = None;
    let mut refreshed=None;
    for (index, size) in sizes.iter().enumerate() {
        let bytes = image_bytes(client, config, &raw, size, cancel,&mut refreshed).await?;
        let (source_width, source_height) = ImageReader::new(std::io::Cursor::new(&bytes))
            .with_guessed_format()?.into_dimensions()?;
        let dimensions = output_dimensions(source_width, source_height, config.resize_width, config.resize_height);
        let memory_permit = acquire_image_memory(source_width, source_height,
            Some(dimensions.0), Some(dimensions.1), bytes.len() as u64, cancel).await?;
        let permit = tokio::select! {
            biased;
            _ = wait_for_cancel(cancel) => return Err(anyhow!("cancelled")),
            permit = Arc::clone(processing).acquire_owned() => permit?,
        };
        let quality = config.jpeg_quality;
        let can_increase = index + 1 < sizes.len();
        let (encoded, memory_permit) = tokio::task::spawn_blocking(move || -> Result<_> {
            let _permit = permit;
            Ok((encode_image(&bytes, dimensions, required, can_increase, quality)?, memory_permit))
        }).await??;
        if let Some(encoded) = encoded {
            selected = Some((size.clone(), encoded, memory_permit));
            break;
        }
    }
    let (selected_size, encoded, memory_permit) = selected.ok_or_else(|| anyhow!("Mapillary 没有可用的来源尺寸"))?;
    metadata.width = encoded.width;
    metadata.height = encoded.height;
    let mut effective = config.clone();
    effective.mapillary.image_size = selected_size;
    let filename = filename(&effective, &metadata);
    Ok(PendingRow::Write(WriteJob { panoid: id.to_string(), destination: output.join(&filename), filename,
        metadata, bytes: encoded.bytes, final_width: encoded.width, final_height: encoded.height, zoom: 0,
        memory_permit: Some(memory_permit) }))
}

fn filename(config: &JobConfig, metadata: &PanoramaMetadata) -> String {
    let template = config.naming_template.replace("{provider}", "mapillary").replace("{source_id}", &metadata.panoid);
    let name = render_filename(&template, metadata, 0);
    // A template with a path is already relative to outputDir; a bare filename
    // keeps the historical imageSubdir/size/quality prefix.
    if template.contains('/') || template.contains('\\') {
        return name;
    }
    // 规格和输出尺寸参与目录名，保证不同下载设置的结果独立保存。
    format!("{}/{}-{}x{}-q{}/{}", config.mapillary.image_subdir, config.mapillary.image_size,
        config.resize_width.unwrap_or(0), config.resize_height.unwrap_or(0), config.jpeg_quality, name)
}

pub fn image_projection(path: &Path) -> Result<Option<String>> {
    let path = path.canonicalize()?;
    for directory in path.ancestors().skip(1) {
        let manifest = directory.join("download_manifest.csv");
        if manifest.is_file() {
            let mut reader = csv::Reader::from_path(manifest)?;
            for row in reader.deserialize::<ManifestRow>() {
                let row = row?;
                if !row.filename.is_empty() && directory.join(&row.filename) == path
                    && matches!(row.image_type.as_str(), "panorama" | "perspective") {
                    return Ok(Some(row.image_type));
                }
            }
        }
        let input = directory.join("input.json");
        let config_path = directory.join("config.json");
        if input.is_file() && config_path.is_file() {
            let stored: Value = serde_json::from_slice(&fs::read(config_path)?)?;
            if stored["provider"].as_str() != Some("mapillary") { continue; }
            let mut merged = serde_json::to_value(JobConfig::default())?;
            merged.as_object_mut().unwrap().extend(stored.as_object().ok_or_else(|| anyhow!("下载配置必须为对象"))?.clone());
            let mut config: JobConfig = serde_json::from_value(merged)?;
            let output = directory.join(&config.output_dir).canonicalize()?;
            let mut projection = None;
            visit_metadata(&input, |raw| {
                if projection.is_some() { return Ok(()); }
                let metadata = metadata(&raw, &image_id(&raw["id"])?)?;
                for size in ["256", "1024", "2048", "original"] {
                    config.mapillary.image_size = size.to_string();
                    if output.join(filename(&config, &metadata)) == path {
                        projection = Some(metadata.source.image_type.clone());
                        break;
                    }
                }
                Ok(())
            })?;
            return projection.map(Some).ok_or_else(|| anyhow!("完整下载元信息中找不到此图片：{}", path.display()));
        }
    }
    Ok(None)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn metadata_runtime_stays_with_the_portable_application() {
        let portable = Path::new(env!("CARGO_MANIFEST_DIR")).join("../便携应用 preview");
        let bundled = bundled_runtime_candidates(&portable);
        assert_eq!(bundled[0], portable.join("python-runtime"));
        assert!(bundled.iter().all(|path| path.starts_with(&portable)));
        let candidates = packaged_runtime_candidates(&portable);
        assert_eq!(candidates[0], portable.join("panoon-mapillary-runtime").join(runtime_executable_name()));
        assert!(candidates.iter().all(|path| path.starts_with(&portable)));
        assert_eq!(candidates.len(), 4);
        #[cfg(debug_assertions)]
        {
            let root = Path::new(env!("CARGO_MANIFEST_DIR"));
            let target = root.join("target");
            assert!(is_development_runtime_directory(&target.join("debug"), &target));
            assert!(!is_development_runtime_directory(root, &target));
            // An existing portable directory must also be rejected; checking a
            // missing path alone would only exercise canonicalize's error case.
            assert!(!is_development_runtime_directory(&env::temp_dir(), &target));
            assert!(!is_development_runtime_directory(&portable, &target));
        }
    }

    #[test]
    fn bundled_runtime_runs_fetch_py_on_its_own_interpreter() -> Result<()> {
        let runtime = env::temp_dir().join(format!("panoon-python-runtime-{}", uuid::Uuid::new_v4()));
        assert!(!is_bundled_runtime(&runtime));
        fs::create_dir_all(bundled_python(&runtime).parent().unwrap())?;
        fs::write(bundled_python(&runtime), "")?;
        assert!(!is_bundled_runtime(&runtime), "the interpreter alone is not a runtime");
        fs::create_dir_all(runtime.join("mapillary-runtime"))?;
        fs::write(bundled_script(&runtime), "")?;
        assert!(is_bundled_runtime(&runtime));
        let command = bundled_runtime_command(&runtime);
        assert_eq!(Path::new(command.get_program()), bundled_python(&runtime));
        let args: Vec<_> = command.get_args().map(|arg| arg.to_os_string()).collect();
        assert_eq!(args[..3], ["-B", "-s", "-u"].map(std::ffi::OsString::from));
        assert_eq!(Path::new(&args[3]), bundled_script(&runtime));
        let removed: Vec<_> = command.get_envs().filter(|(_, value)| value.is_none()).map(|(key, _)| key.to_os_string()).collect();
        assert!(removed.contains(&"PYTHONHOME".into()) && removed.contains(&"PYTHONPATH".into()));
        fs::remove_dir_all(&runtime)?;
        Ok(())
    }

    #[tokio::test]
    #[ignore = "需要 PANOON_REAL_DOWNLOAD_IMAGE 指定真实 JPEG"]
    async fn real_image_resize_memory_bounds() -> Result<()> {
        let bytes = fs::read(env::var("PANOON_REAL_DOWNLOAD_IMAGE")?)?;
        let source = ImageReader::new(std::io::Cursor::new(&bytes)).with_guessed_format()?.into_dimensions()?;
        assert!(source.0 > 4 && source.1 > 4);
        let cancel = AtomicBool::new(false);
        let unchanged = output_dimensions(source.0, source.1, Some(u32::MAX), Some(u32::MAX));
        assert_eq!(unchanged, source);
        let dimensions = output_dimensions(source.0, source.1, Some(source.0 / 4), Some(source.1 / 2));
        let expected = image::load_from_memory(&bytes)?.resize(source.0 / 4, source.1 / 2, imageops::FilterType::Lanczos3);
        assert_eq!(dimensions, (expected.width(), expected.height()));
        for output in [unchanged, dimensions] {
            let _memory_permit = acquire_image_memory(source.0, source.1, Some(output.0), Some(output.1), bytes.len() as u64, &cancel).await?;
            let encoded = encode_image(&bytes, output, None, false, 95)?.unwrap();
            let decoded = image::load_from_memory(&encoded.bytes)?;
            assert_eq!((encoded.width, encoded.height), output);
            assert_eq!((decoded.width(), decoded.height()), output);
        }
        let required = Some((source.0 + 1, source.1 + 1));
        assert!(encode_image(&bytes, source, required, true, 95)?.is_none());
        assert!(encode_image(&bytes, source, required, false, 95).is_err());
        Ok(())
    }

    #[tokio::test]
    #[ignore = "需要 PANOON_REAL_METADATA_INPUT 指定真实元信息"]
    async fn real_metadata_stream() -> Result<()> {
        let path = env::var("PANOON_REAL_METADATA_INPUT")?;
        let records: Vec<Value> = serde_json::from_slice(&fs::read(&path)?)?;
        assert!(!records.is_empty());
        let config = JobConfig {
            provider: "mapillary".to_string(),
            input_paths: vec![path.clone()],
            mapillary: MapillaryOptions { metadata_file: Some(path), ..Default::default() },
            ..Default::default()
        };
        let parsed = parse_sources(&config)?;
        assert_eq!(parsed.count, records.len());
        for selection in [parsed.panoids.clone(), vec![parsed.panoids.last().unwrap().clone()]] {
            let (mut input, producer) = download_inputs(&config, selection.clone(), Arc::new(AtomicBool::new(false)), 1);
            let mut received = Vec::new();
            while let Some((id, raw)) = input.next().await {
                let expected = records.iter().find(|record| image_id(&record["id"]).unwrap() == id).unwrap();
                assert_eq!(raw.as_ref(), Some(expected));
                received.push(id);
            }
            producer.unwrap().await??;
            assert_eq!(received, selection);
        }
        let (mut input, producer) = download_inputs(&config, parsed.panoids, Arc::new(AtomicBool::new(true)), 1);
        assert!(input.next().await.is_none());
        assert!(format!("{:#}", producer.unwrap().await?.unwrap_err()).contains("cancelled"));
        Ok(())
    }

    #[test]
    #[ignore = "需要 PANOON_REAL_DOWNLOAD_REPORT 指定真实下载检查报告"]
    fn real_download_projection() -> Result<()> {
        let report: Value = serde_json::from_slice(&fs::read(env::var("PANOON_REAL_DOWNLOAD_REPORT")?)?)?;
        let output = Path::new(report["task"]["outputDir"].as_str().unwrap());
        let before_manifest = Path::new(report["projectionBeforeManifest"].as_str().unwrap());
        let mut merged = serde_json::to_value(JobConfig::default())?;
        merged.as_object_mut().unwrap().extend(report["task"]["config"].as_object().unwrap().clone());
        let config: JobConfig = serde_json::from_value(merged)?;
        let mut records = HashMap::new();
        visit_metadata(Path::new(report["task"]["metadataFile"].as_str().unwrap()), |raw| {
            records.insert(image_id(&raw["id"])?, raw);
            Ok(())
        })?;
        let mut reader = csv::Reader::from_path(output.join("download_manifest.csv"))?;
        let mut checked = 0;
        for row in reader.deserialize::<ManifestRow>() {
            let row = row?;
            if !matches!(row.status.as_str(), "success" | "exists") { continue; }
            assert_eq!(image_projection(&output.join(&row.filename))?, Some(row.image_type.clone()));
            assert_eq!(image_projection(&before_manifest.join(&row.filename))?, Some(row.image_type.clone()));
            let raw = records.get(&row.panoid).unwrap();
            let existing = existing_output(&config, output, &row.panoid, raw)?.unwrap();
            let image = image::open(output.join(&row.filename))?;
            assert_eq!(existing.provider, "mapillary");
            assert_eq!(existing.source_id, row.panoid);
            assert_eq!(existing.filename, row.filename);
            assert_eq!(existing.image_type, row.image_type);
            assert_eq!(existing.width.parse::<u32>()?, image.width());
            assert_eq!(existing.height.parse::<u32>()?, image.height());
            assert!(existing_output(&config, output, &format!("{}-mismatch", row.panoid), raw).is_err());
            let mut other_provider = config.clone();
            other_provider.provider = "google".to_string();
            assert!(existing_output(&other_provider, output, &row.panoid, raw).is_err());
            let mut resized = config.clone();
            resized.resize_width = Some(image.width() + 1);
            resized.resize_height = Some(image.height() + 1);
            assert!(existing_output(&resized, output, &row.panoid, raw)?.is_none());
            let mut automatic = config.clone();
            automatic.source_size_mode = "auto".to_string();
            if let Some(automatic_row) = existing_output(&automatic, output, &row.panoid, raw)? {
                let (sizes, _) = source_size_candidates(raw, &automatic)?;
                automatic.mapillary.image_size = sizes[0].clone();
                assert_eq!(automatic_row.filename, filename(&automatic, &metadata(raw, &row.panoid)?));
            }
            for size in ["256", "1024", "2048", "original"] {
                if size == config.mapillary.image_size || image_url(raw, size).is_err() { continue; }
                let mut other_size = config.clone();
                other_size.mapillary.image_size = size.to_string();
                if let Some(other) = existing_output(&other_size, output, &row.panoid, raw)? {
                    assert_ne!(other.filename, row.filename);
                }
            }
            checked += 1;
        }
        assert!(checked > 0);
        Ok(())
    }
}
