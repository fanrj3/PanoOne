use super::*;
use fs2::FileExt;
use rusqlite::{params, Connection, OpenFlags, OptionalExtension, Transaction};
use sha2::{Digest, Sha256};
use std::path::Component;
use std::sync::MutexGuard;

pub const DOWNLOAD_INDEX_VERSION: i64 = 1;

const SCHEMA: &str = "
CREATE TABLE index_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT INTO index_meta VALUES ('schema_version', '1'), ('coverage', 'managed');
CREATE TABLE jobs (
    job_id TEXT PRIMARY KEY, provider TEXT NOT NULL, config_json TEXT NOT NULL,
    spec_hash TEXT NOT NULL, input_hash TEXT NOT NULL, state TEXT NOT NULL,
    created_at_millis INTEGER NOT NULL, updated_at_millis INTEGER NOT NULL,
    total INTEGER NOT NULL CHECK(total >= 0), pending INTEGER NOT NULL CHECK(pending >= 0),
    inflight INTEGER NOT NULL DEFAULT 0 CHECK(inflight >= 0),
    success INTEGER NOT NULL DEFAULT 0 CHECK(success >= 0),
    exists_count INTEGER NOT NULL DEFAULT 0 CHECK(exists_count >= 0),
    failed INTEGER NOT NULL DEFAULT 0 CHECK(failed >= 0),
    no_metadata INTEGER NOT NULL DEFAULT 0 CHECK(no_metadata >= 0),
    no_streetview INTEGER NOT NULL DEFAULT 0 CHECK(no_streetview >= 0),
    bytes_written INTEGER NOT NULL DEFAULT 0 CHECK(bytes_written >= 0),
    revision INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX jobs_identity ON jobs (input_hash, spec_hash, updated_at_millis DESC);
CREATE TABLE items (
    job_id TEXT NOT NULL REFERENCES jobs(job_id), ordinal INTEGER NOT NULL,
    source_id TEXT NOT NULL, metadata_json TEXT, state TEXT NOT NULL,
    result_json TEXT, prepared_json TEXT, attempts INTEGER NOT NULL DEFAULT 0,
    bytes_written INTEGER NOT NULL DEFAULT 0, updated_at_millis INTEGER NOT NULL,
    PRIMARY KEY(job_id, source_id), UNIQUE(job_id, ordinal),
    CHECK(state IN ('pending','inflight','interrupted','success','exists','failed','no_metadata','no_streetview'))
);
CREATE INDEX items_pending ON items (job_id, state, ordinal);
CREATE INDEX items_source ON items (source_id, job_id, state);
CREATE TABLE assets (
    asset_id INTEGER PRIMARY KEY, provider TEXT NOT NULL, source_id TEXT NOT NULL,
    spec_hash TEXT NOT NULL, filename TEXT NOT NULL UNIQUE, bytes INTEGER NOT NULL,
    width INTEGER NOT NULL, height INTEGER NOT NULL, latitude REAL, longitude REAL,
    lat_cell INTEGER, lon_cell INTEGER, artifacts_json TEXT NOT NULL,
    result_json TEXT NOT NULL, verified_at_millis INTEGER NOT NULL, sha256 TEXT,
    complete INTEGER NOT NULL DEFAULT 1 CHECK(complete IN (0,1)),
    UNIQUE(provider, source_id, spec_hash)
);
CREATE INDEX assets_latitude ON assets (lat_cell, lon_cell, latitude);
CREATE INDEX assets_longitude ON assets (lat_cell, lon_cell, longitude);
CREATE TABLE output_stats (
    id INTEGER PRIMARY KEY CHECK(id=1), images INTEGER NOT NULL CHECK(images >= 0),
    bytes INTEGER NOT NULL CHECK(bytes >= 0), geolocated INTEGER NOT NULL CHECK(geolocated >= 0),
    revision INTEGER NOT NULL, updated_at_millis INTEGER NOT NULL
);
INSERT INTO output_stats VALUES (1,0,0,0,0,0);
CREATE TABLE output_cells (
    lat_cell INTEGER NOT NULL, lon_cell INTEGER NOT NULL, images INTEGER NOT NULL CHECK(images >= 0),
    sum_latitude REAL NOT NULL, sum_longitude REAL NOT NULL,
    min_latitude REAL NOT NULL, max_latitude REAL NOT NULL,
    min_longitude REAL NOT NULL, max_longitude REAL NOT NULL,
    PRIMARY KEY(lat_cell,lon_cell)
);
CREATE TABLE output_results (
    provider TEXT NOT NULL, source_id TEXT NOT NULL, result_json TEXT NOT NULL,
    updated_at_millis INTEGER NOT NULL, PRIMARY KEY(provider,source_id)
);
CREATE TABLE output_claims (
    filename TEXT PRIMARY KEY, provider TEXT NOT NULL, source_id TEXT NOT NULL,
    spec_hash TEXT NOT NULL, job_id TEXT, state TEXT NOT NULL,
    updated_at_millis INTEGER NOT NULL,
    CHECK(state IN ('preparing','committed','repair'))
);
CREATE INDEX output_claims_source ON output_claims (provider, source_id, spec_hash);
CREATE INDEX output_claims_job ON output_claims (job_id, source_id, state);
CREATE TABLE migrations (
    name TEXT PRIMARY KEY, state TEXT NOT NULL, cursor TEXT NOT NULL,
    verified INTEGER NOT NULL DEFAULT 0, updated_at_millis INTEGER NOT NULL
);
CREATE TABLE migration_errors (
    provider TEXT NOT NULL, source_id TEXT NOT NULL, spec_hash TEXT NOT NULL,
    filename TEXT NOT NULL, error TEXT NOT NULL, updated_at_millis INTEGER NOT NULL,
    PRIMARY KEY(provider,source_id,spec_hash)
);
PRAGMA user_version = 1;
";

pub struct DownloadIndex {
    connection: Mutex<Connection>,
    root: PathBuf,
    output_configs: Mutex<HashMap<String, JobConfig>>,
    _writer_lock: std::fs::File,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexedSummary {
    pub total: usize,
    pub pending: usize,
    pub inflight: usize,
    pub completed: usize,
    pub success: usize,
    pub exists: usize,
    pub failed: usize,
    pub no_metadata: usize,
    pub no_streetview: usize,
    pub bytes_written: u64,
    pub state: String,
    pub updated_at_millis: i64,
    pub revision: i64,
}

#[derive(Debug, Clone)]
pub struct IndexedJob {
    pub job_id: String,
    pub config: JobConfig,
    pub summary: IndexedSummary,
    pub created_at_millis: i64,
}

#[derive(Debug, Clone)]
pub struct IndexedInput {
    pub ordinal: i64,
    pub source_id: String,
    pub metadata: Option<Value>,
}

#[derive(Debug, Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecoverySummary {
    pub inspected: usize,
    pub recovered: usize,
    pub pending: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct IndexedMigration {
    pub name: String,
    pub state: String,
    pub cursor: String,
    pub verified: usize,
    pub updated_at_millis: i64,
}

#[derive(Debug, Default, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IndexedVerification {
    pub checked: usize,
    pub valid: usize,
    pub invalid: usize,
    pub errors: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct IndexedAssetImport {
    pub verified: bool,
    pub error: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReusedIndexedImage {
    pub row: ManifestRow,
    pub sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct PreparedOutput {
    row: ManifestRow,
    paths: Vec<String>,
    previous_artifacts: Vec<Artifact>,
    expected_sha256: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Artifact {
    path: String,
    bytes: u64,
    modified_at_millis: i64,
}

struct VerifiedOutput {
    artifacts: Vec<Artifact>,
    bytes: u64,
    width: u32,
    height: u32,
    sha256: Option<String>,
    complete: bool,
}

impl DownloadIndex {
    pub fn path(output_dir: &Path) -> PathBuf {
        output_dir.join(".panoon").join("downloads.sqlite")
    }

    pub fn open(output_dir: &Path) -> Result<Self> {
        std::fs::create_dir_all(output_dir)?;
        let root = output_dir.canonicalize()?;
        let directory = root.join(".panoon");
        std::fs::create_dir_all(&directory)?;
        if !directory.canonicalize()?.starts_with(&root) { return Err(anyhow!("下载状态目录超出输出目录")); }
        let writer_lock = std::fs::OpenOptions::new().read(true).write(true).create(true)
            .truncate(false).open(directory.join("downloads.lock"))?;
        FileExt::try_lock_exclusive(&writer_lock).context("影像输出目录正由另一个下载任务使用")?;
        let mut connection = Connection::open(Self::path(&root)).context("无法打开下载状态数据库")?;
        connection.busy_timeout(Duration::from_secs(5))?;
        let version: i64 = connection.query_row("PRAGMA user_version", [], |row| row.get(0))?;
        if version != 0 { check_schema(&connection)?; }
        connection.execute_batch("PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA temp_store=MEMORY;")?;
        if version == 0 {
            let table_count: i64 = connection.query_row(
                "SELECT COUNT(*) FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'", [], |row| row.get(0))?;
            if table_count != 0 { return Err(anyhow!("下载状态数据库缺少版本信息")); }
            let transaction = connection.transaction()?;
            transaction.execute_batch(SCHEMA)?;
            transaction.commit()?;
        } else {
            check_schema(&connection)?;
        }
        Ok(Self { connection: Mutex::new(connection), root, output_configs: Mutex::new(HashMap::new()), _writer_lock: writer_lock })
    }

    fn connection(&self) -> Result<MutexGuard<'_, Connection>> {
        self.connection.lock().map_err(|_| anyhow!("下载状态数据库连接不可用"))
    }

    fn output_config(&self, job_id: &str) -> Result<JobConfig> {
        let mut configs = self.output_configs.lock().map_err(|_| anyhow!("下载输出设置不可用"))?;
        if let Some(config) = configs.get(job_id) { return Ok(config.clone()); }
        let mut config = self.job(job_id)?.config;
        config.input_paths.clear();
        config.inline_panoids.clear();
        config.mapillary.metadata = None;
        config.diagnostics_context = Value::Null;
        configs.insert(job_id.to_string(),config.clone());
        Ok(config)
    }

    pub fn create_job(&self, job_id: &str, config: &JobConfig, panoids: &[String]) -> Result<()> {
        if job_id.trim().is_empty() || panoids.is_empty() { return Err(anyhow!("下载任务需要有效编号和完整输入清单")); }
        let timestamp = Utc::now().timestamp_millis();
        let mut saved = config.clone();
        saved.output_dir = self.root.to_string_lossy().to_string();
        saved.diagnostics_context = Value::Null;
        let config_json = serde_json::to_string(&saved)?;
        let spec_hash = download_spec_hash(config)?;
        let input_hash = download_input_identity(config)?;
        let total = i64::try_from(panoids.len())?;
        let mut connection = self.connection()?;
        let transaction = connection.transaction()?;
        transaction.execute("INSERT INTO jobs(job_id,provider,config_json,spec_hash,input_hash,state,created_at_millis,updated_at_millis,total,pending)
            VALUES (?1,?2,?3,?4,?5,'planning',?6,?6,?7,?7)",
            params![job_id, config.provider, config_json, spec_hash, input_hash, timestamp, total])?;
        {
            let mut statement = transaction.prepare("INSERT INTO items(job_id,ordinal,source_id,state,updated_at_millis) VALUES(?1,?2,?3,'pending',?4)")?;
            for (ordinal, source_id) in panoids.iter().enumerate() {
                if source_id.trim().is_empty() { return Err(anyhow!("下载输入包含空影像 ID")); }
                statement.execute(params![job_id, i64::try_from(ordinal)?, source_id, timestamp])?;
            }
        }
        transaction.commit()?;
        Ok(())
    }

    pub fn job_exists(&self, job_id: &str) -> Result<bool> {
        Ok(self.connection()?.query_row("SELECT EXISTS(SELECT 1 FROM jobs WHERE job_id=?1)", [job_id], |row| row.get(0))?)
    }

    pub fn set_input_metadata(&self, job_id: &str, source_id: &str, metadata: &Value) -> Result<()> {
        self.set_input_metadata_batch(job_id, &[(source_id.to_string(), metadata.clone())])
    }

    pub fn set_input_metadata_batch(&self, job_id: &str, inputs: &[(String, Value)]) -> Result<()> {
        let mut connection = self.connection()?;
        let transaction = connection.transaction()?;
        let state: String = transaction.query_row("SELECT state FROM jobs WHERE job_id=?1", [job_id], |row| row.get(0))?;
        if state != "planning" { return Err(anyhow!("下载输入计划已经发布")); }
        {
            let mut statement = transaction.prepare("UPDATE items SET metadata_json=?3 WHERE job_id=?1 AND source_id=?2")?;
            for (source_id, metadata) in inputs {
                if metadata.get("id").and_then(Value::as_str) != Some(source_id.as_str())
                    && metadata.get("id").and_then(Value::as_u64).map(|value| value.to_string()).as_deref() != Some(source_id.as_str()) {
                    return Err(anyhow!("下载元信息与影像 ID 不一致：{source_id}"));
                }
                if statement.execute(params![job_id, source_id, serde_json::to_string(metadata)?])? != 1 {
                    return Err(anyhow!("下载元信息不属于输入计划：{source_id}"));
                }
            }
        }
        transaction.commit()?;
        Ok(())
    }

    pub fn pending_page(&self, job_id: &str, after_ordinal: i64, limit: usize) -> Result<Vec<IndexedInput>> {
        let connection = self.connection()?;
        let mut statement = connection.prepare("SELECT ordinal,source_id,metadata_json FROM items
            WHERE job_id=?1 AND state='pending' AND ordinal>?2 ORDER BY ordinal LIMIT ?3")?;
        let mut cursor = statement.query(params![job_id, after_ordinal, page_limit(limit)?])?;
        let mut inputs = Vec::new();
        while let Some(row) = cursor.next()? {
            let metadata: Option<String> = row.get(2)?;
            inputs.push(IndexedInput { ordinal: row.get(0)?, source_id: row.get(1)?,
                metadata: metadata.map(|value| serde_json::from_str(&value)).transpose()? });
        }
        Ok(inputs)
    }

    pub fn begin_item(&self, job_id: &str, source_id: &str) -> Result<()> {
        let mut connection = self.connection()?;
        let transaction = connection.transaction()?;
        let state = item_state(&transaction, job_id, source_id)?;
        if state.0 != "pending" { return Err(anyhow!("影像尚未进入待下载状态：{source_id}")); }
        transition(&transaction, job_id, source_id, "inflight", None, 0)?;
        transaction.execute("UPDATE items SET attempts=attempts+1,prepared_json=NULL WHERE job_id=?1 AND source_id=?2", params![job_id, source_id])?;
        transaction.execute("UPDATE jobs SET state='running' WHERE job_id=?1 AND state='paused'",[job_id])?;
        transaction.commit()?;
        Ok(())
    }

    pub fn prepare_output(&self, job_id: &str, source_id: &str, row: &ManifestRow, paths: &[PathBuf]) -> Result<()> {
        self.prepare_output_internal(job_id,source_id,row,paths,None)
    }

    pub fn prepare_output_with_sha256(&self, job_id: &str, source_id: &str, row: &ManifestRow, paths: &[PathBuf], sha256: &str) -> Result<()> {
        if sha256.len()!=64 || !sha256.bytes().all(|value|value.is_ascii_hexdigit()) {
            return Err(anyhow!("下载影像 SHA256 无效"));
        }
        self.prepare_output_internal(job_id,source_id,row,paths,Some(sha256.to_ascii_lowercase()))
    }

    fn prepare_output_internal(&self, job_id: &str, source_id: &str, row: &ManifestRow, paths: &[PathBuf], expected_sha256: Option<String>) -> Result<()> {
        if row.panoid != source_id || row.filename.is_empty() || paths.is_empty() {
            return Err(anyhow!("待发布影像缺少完整输出信息"));
        }
        let paths = paths.iter().map(|path| relative_name(path)).collect::<Result<Vec<_>>>()?;
        let filename = relative_name(Path::new(&row.filename))?;
        if !paths.contains(&filename) { return Err(anyhow!("待发布文件清单缺少 JPEG")); }
        let config=self.output_config(job_id)?;
        let required=required_paths(&config,row,None)?;
        if required.iter().any(|path|!paths.contains(path)) { return Err(anyhow!("待发布文件清单缺少要求的附属文件")); }
        let mut previous_artifacts=Vec::new();
        for path in &paths {
            validate_target(&self.root,path)?;
            if self.root.join(path).try_exists()? { previous_artifacts.push(artifact_signature(&self.root,path)?); }
        }
        let mut connection = self.connection()?;
        let transaction=connection.transaction()?;
        claim_paths(&transaction,&self.root,job_id,source_id,&config,&paths)?;
        let prepared = serde_json::to_string(&PreparedOutput { row: row.clone(), paths, previous_artifacts, expected_sha256 })?;
        if transaction.execute("UPDATE items SET prepared_json=?3,updated_at_millis=?4 WHERE job_id=?1 AND source_id=?2 AND state='inflight'",
            params![job_id, source_id, prepared, Utc::now().timestamp_millis()])? != 1 {
            return Err(anyhow!("影像尚未进入下载状态：{source_id}"));
        }
        transaction.commit()?;
        Ok(())
    }

    pub fn commit_row(&self, job_id: &str, row: &ManifestRow, bytes_written: u64) -> Result<ManifestRow> {
        let config = self.output_config(job_id)?;
        let mut row = normalized_row(row, &config)?;
        let source_id = row.panoid.clone();
        let verified = if matches!(row.status.as_str(), "success" | "exists") {
            let prepared = self.prepared(job_id, &source_id)?;
            let paths = required_paths(&config, &row, prepared.as_ref())?;
            match verify_output(&self.root, &row, &paths) {
                Ok(mut verified)=>{
                    verified.sha256=prepared.as_ref().and_then(|prepared|prepared.expected_sha256.clone());
                    row.width = verified.width.to_string();
                    row.height = verified.height.to_string();
                    Some(verified)
                }
                Err(error)=>{
                    row.status="failed".to_string();
                    row.stage="write".to_string();
                    row.failure_stage="write".to_string();
                    row.failure_category="output_validation".to_string();
                    row.error=format!("下载输出校验失败：{error:#}");
                    match verify_output(&self.root,&row,&[row.filename.clone()]) {
                        Ok(mut image)=>{
                            image.complete=false;
                            image.sha256=prepared.as_ref().and_then(|prepared|prepared.expected_sha256.clone());
                            row.width=image.width.to_string();
                            row.height=image.height.to_string();
                            Some(image)
                        }
                        Err(_)=>None,
                    }
                }
            }
        } else { None };
        let mut connection = self.connection()?;
        let transaction = connection.transaction()?;
        let bytes=if matches!(row.status.as_str(),"success"|"exists") {bytes_written} else {0};
        commit_result(&transaction, job_id, &config, &row, bytes, verified.as_ref())?;
        transaction.commit()?;
        Ok(row)
    }

    fn prepared(&self, job_id: &str, source_id: &str) -> Result<Option<PreparedOutput>> {
        let value: Option<String> = self.connection()?.query_row(
            "SELECT prepared_json FROM items WHERE job_id=?1 AND source_id=?2", params![job_id, source_id], |row| row.get(0))?;
        Ok(value.map(|value| serde_json::from_str(&value)).transpose()?)
    }

    pub fn recover_inflight(&self, job_id: &str) -> Result<RecoverySummary> {
        let job = self.job(job_id)?;
        if job.summary.state == "planning" { return Err(anyhow!("下载输入计划尚未完成，请重新建立任务")); }
        let mut report = RecoverySummary::default();
        let mut after = -1;
        loop {
            let inputs = {
                let connection = self.connection()?;
                let mut statement = connection.prepare("SELECT ordinal,source_id,prepared_json FROM items
                    WHERE job_id=?1 AND state IN ('inflight','interrupted') AND ordinal>?2 ORDER BY ordinal LIMIT 128")?;
                let values = statement.query_map(params![job_id, after], |row| Ok((row.get::<_,i64>(0)?, row.get::<_,String>(1)?, row.get::<_,Option<String>>(2)?)))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                values
            };
            if inputs.is_empty() { break; }
            for (ordinal, source_id, prepared) in inputs {
                after = ordinal;
                report.inspected += 1;
                let prepared: Option<PreparedOutput> = prepared.map(|value| serde_json::from_str(&value)).transpose()?;
                if let Some(prepared) = prepared {
                    let paths = required_paths(&job.config, &prepared.row, Some(&prepared))?;
                    let mut changed=true;
                    for previous in &prepared.previous_artifacts {
                        if prepared.expected_sha256.is_some() && previous.path==prepared.row.filename { continue; }
                        if self.root.join(&previous.path).try_exists()? {
                            let current = artifact_signature(&self.root,&previous.path)?;
                            if current.bytes==previous.bytes && current.modified_at_millis==previous.modified_at_millis { changed=false; }
                        }
                    }
                    if changed && output_files_present(&self.root, &paths)? {
                        match verify_complete_output(&self.root, &prepared.row, &paths, prepared.expected_sha256.as_deref()) {
                            Ok(verified) => {
                                let mut row = normalized_row(&prepared.row, &job.config)?;
                                row.status = "success".to_string();
                                row.width = verified.width.to_string();
                                row.height = verified.height.to_string();
                                let mut connection = self.connection()?;
                                let transaction = connection.transaction()?;
                                commit_result(&transaction, job_id, &job.config, &row, verified.bytes, Some(&verified))?;
                                transaction.commit()?;
                                report.recovered += 1;
                                continue;
                            }
                            Err(error) => {
                                // 校验失败的文件保留原位，重新下载时完成替换。
                                let mut connection = self.connection()?;
                                let transaction = connection.transaction()?;
                                let row = ManifestRow::status_for_provider(&job.config.provider, &source_id, "cancelled", job.config.zoom,
                                    format!("中断输出需要重新下载：{error:#}"));
                                transition(&transaction, job_id, &source_id, "pending", Some(&serde_json::to_string(&row)?), 0)?;
                                transaction.commit()?;
                                report.pending += 1;
                                continue;
                            }
                        }
                    }
                }
                let mut connection = self.connection()?;
                let transaction = connection.transaction()?;
                transition(&transaction, job_id, &source_id, "pending", None, 0)?;
                transaction.commit()?;
                report.pending += 1;
            }
        }
        Ok(report)
    }

    pub fn resume_job(&self, job_id: &str, retry_failed: bool) -> Result<IndexedJob> {
        let job = self.job(job_id)?;
        if job.summary.state == "planning" { return Err(anyhow!("下载输入计划尚未完成，请重新建立任务")); }
        self.recover_inflight(job_id)?;
        if retry_failed {
            let mut connection = self.connection()?;
            let transaction = connection.transaction()?;
            transaction.execute("UPDATE jobs SET bytes_written=bytes_written-COALESCE((SELECT SUM(bytes_written) FROM items
                WHERE job_id=?1 AND state IN ('failed','no_metadata','no_streetview')),0) WHERE job_id=?1",[job_id])?;
            transaction.execute("UPDATE items SET state='pending',result_json=NULL,prepared_json=NULL,bytes_written=0,updated_at_millis=?2
                WHERE job_id=?1 AND state IN ('failed','no_metadata','no_streetview')", params![job_id,Utc::now().timestamp_millis()])?;
            transaction.execute("UPDATE jobs SET pending=pending+failed+no_metadata+no_streetview,failed=0,no_metadata=0,no_streetview=0,
                revision=revision+1,updated_at_millis=?2 WHERE job_id=?1", params![job_id,Utc::now().timestamp_millis()])?;
            transaction.commit()?;
        }
        self.set_job_state(job_id, "running")?;
        self.job(job_id)
    }

    pub fn summary(&self, job_id: &str) -> Result<IndexedSummary> {
        let connection = self.connection()?;
        read_summary(&connection,job_id)
    }

    pub fn job(&self, job_id: &str) -> Result<IndexedJob> {
        let connection = self.connection()?;
        read_job(&connection,&self.root,job_id)
    }

    pub fn set_job_state(&self, job_id: &str, state: &str) -> Result<()> {
        if !matches!(state, "planning"|"queued"|"running"|"pausing"|"paused"|"cancelling"|"cancelled"|"interrupted"|"failed"|"completed"|"completed_with_errors") {
            return Err(anyhow!("下载任务状态无效：{state}"));
        }
        let mut connection = self.connection()?;
        let transaction = connection.transaction()?;
        let job = read_job(&transaction, &self.root, job_id)?;
        if job.summary.state == "planning" && state != "planning" {
            if job.config.provider == "mapillary" && job.config.mapillary.metadata_file.is_some() {
                let missing: bool = transaction.query_row("SELECT EXISTS(SELECT 1 FROM items WHERE job_id=?1 AND metadata_json IS NULL)", [job_id], |row| row.get(0))?;
                if missing { return Err(anyhow!("Mapillary 下载输入元信息尚未保存完整")); }
            }
        }
        transaction.execute("UPDATE jobs SET state=?2,updated_at_millis=?3,revision=revision+1 WHERE job_id=?1", params![job_id,state,Utc::now().timestamp_millis()])?;
        transaction.commit()?;
        Ok(())
    }

    pub fn load_job(output_dir: &Path, job_id: &str) -> Result<IndexedJob> {
        let connection = open_readonly(output_dir)?;
        read_job(&connection, output_dir, job_id)
    }

    pub fn find_job(output_dir: &Path, config: &JobConfig, optional_job_id: Option<&str>) -> Result<Option<IndexedJob>> {
        if !Self::path(output_dir).try_exists()? { return Ok(None); }
        let connection = open_readonly(output_dir)?;
        let spec_hash = download_spec_hash(config)?;
        let id = if let Some(job_id) = optional_job_id {
            let saved: Option<(String,String)> = connection.query_row("SELECT job_id,spec_hash FROM jobs WHERE job_id=?1", [job_id], |row| Ok((row.get(0)?,row.get(1)?))).optional()?;
            match saved {
                Some((id,saved_spec)) => {
                    if saved_spec != spec_hash { return Err(anyhow!("恢复下载任务的输出设置发生变化")); }
                    Some(id)
                }
                None => None,
            }
        } else {
            connection.query_row("SELECT job_id FROM jobs WHERE input_hash=?1 AND spec_hash=?2 AND state NOT IN ('completed','completed_with_errors')
                ORDER BY updated_at_millis DESC LIMIT 1", params![download_input_identity(config)?,spec_hash], |row| row.get(0)).optional()?
        };
        id.map(|id| {
            let job = read_job(&connection, output_dir, &id)?;
            if job.summary.state == "planning" { return Err(anyhow!("下载输入计划尚未完成，请重新建立任务")); }
            Ok(job)
        }).transpose()
    }

    pub fn reuse_assets(&self, job_id: &str) -> Result<usize> {
        let job = self.job(job_id)?;
        if job.config.overwrite { return Ok(0); }
        let spec_hash = download_spec_hash(&job.config)?;
        let mut reused = 0;
        let mut after = -1;
        loop {
            let values = {
                let connection = self.connection()?;
                let mut statement = connection.prepare("SELECT i.ordinal,a.result_json FROM items i JOIN assets a
                    ON a.provider=?2 AND a.source_id=i.source_id AND a.spec_hash=?3 AND a.complete=1
                    WHERE i.job_id=?1 AND i.state='pending' AND i.ordinal>?4 ORDER BY i.ordinal LIMIT 256")?;
                let values = statement.query_map(params![job_id,job.config.provider,spec_hash,after], |row| Ok((row.get::<_,i64>(0)?,row.get::<_,String>(1)?)))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                values
            };
            if values.is_empty() { break; }
            let mut connection = self.connection()?;
            let transaction = connection.transaction()?;
            for (ordinal, value) in values {
                after = ordinal;
                let mut row: ManifestRow = serde_json::from_str(&value)?;
                row.status = "exists".to_string();
                row.error.clear();
                transition(&transaction, job_id, &row.panoid, "exists", Some(&serde_json::to_string(&row)?), 0)?;
                reused += 1;
            }
            transaction.commit()?;
        }
        Ok(reused)
    }

    pub fn visit_rows(&self, job_id: &str, mut callback: impl FnMut(ManifestRow) -> Result<()>) -> Result<()> {
        let connection = self.connection()?;
        let mut statement = connection.prepare("SELECT result_json FROM items WHERE job_id=?1 AND result_json IS NOT NULL ORDER BY ordinal")?;
        let mut cursor = statement.query([job_id])?;
        while let Some(row) = cursor.next()? { callback(serde_json::from_str(&row.get::<_,String>(0)?)?)?; }
        Ok(())
    }

    pub fn visit_output_rows(&self, mut callback: impl FnMut(ManifestRow) -> Result<()>) -> Result<()> {
        let connection = self.connection()?;
        let mut statement = connection.prepare("SELECT result_json FROM output_results ORDER BY provider,source_id")?;
        let mut cursor = statement.query([])?;
        while let Some(row) = cursor.next()? { callback(serde_json::from_str(&row.get::<_,String>(0)?)?)?; }
        Ok(())
    }

    pub fn migration(&self, name: &str) -> Result<Option<IndexedMigration>> {
        Ok(self.connection()?.query_row("SELECT name,state,cursor,verified,updated_at_millis FROM migrations WHERE name=?1", [name], |row| {
            Ok(IndexedMigration { name:row.get(0)?,state:row.get(1)?,cursor:row.get(2)?,verified:row.get::<_,i64>(3)? as usize,updated_at_millis:row.get(4)? })
        }).optional()?)
    }

    pub fn save_migration(&self, name: &str, state: &str, cursor: &str, verified: usize) -> Result<()> {
        if !matches!(state, "running"|"completed"|"failed") { return Err(anyhow!("下载索引迁移状态无效")); }
        self.connection()?.execute("INSERT INTO migrations(name,state,cursor,verified,updated_at_millis) VALUES(?1,?2,?3,?4,?5)
            ON CONFLICT(name) DO UPDATE SET state=excluded.state,cursor=excluded.cursor,verified=excluded.verified,updated_at_millis=excluded.updated_at_millis",
            params![name,state,cursor,i64::try_from(verified)?,Utc::now().timestamp_millis()])?;
        Ok(())
    }

    pub fn import_verified_row(&self, job_id: &str, row: &ManifestRow, source_config: &JobConfig) -> Result<()> {
        let config = self.output_config(job_id)?;
        if download_spec_hash(&config)? != download_spec_hash(source_config)? {
            return Err(anyhow!("已有影像的输出设置与下载任务不一致"));
        }
        if !matches!(row.status.as_str(),"success"|"exists") { return Err(anyhow!("只有已完成影像可以导入下载索引")); }
        let paths = required_paths(&config,row,None)?;
        let verified=verify_complete_output(&self.root,row,&paths,None)?;
        let mut row=normalized_row(row,&config)?;
        row.width=verified.width.to_string();
        row.height=verified.height.to_string();
        let mut connection=self.connection()?;
        let transaction=connection.transaction()?;
        commit_result(&transaction,job_id,&config,&row,0,Some(&verified))?;
        transaction.commit()?;
        Ok(())
    }

    pub fn import_legacy_result(&self,row: &ManifestRow) -> Result<()> {
        if row.panoid.is_empty() || row.provider.is_empty() { return Err(anyhow!("旧下载结果缺少来源或影像 ID")); }
        let json=serde_json::to_string(row)?;
        self.connection()?.execute("INSERT OR IGNORE INTO output_results(provider,source_id,result_json,updated_at_millis) VALUES(?1,?2,?3,?4)",
            params![row.provider,row.panoid,json,Utc::now().timestamp_millis()])?;
        Ok(())
    }

    pub fn import_verified_asset(&self,row: &ManifestRow,source_config: &JobConfig) -> Result<IndexedAssetImport> {
        if !matches!(row.status.as_str(),"success"|"exists") { return Err(anyhow!("只有已完成影像可以导入文件索引")); }
        let mut row=normalized_row(row,source_config)?;
        let paths=required_paths(source_config,&row,None)?;
        for path in &paths { validate_target(&self.root,path)?; }
        let spec_hash=download_spec_hash(source_config)?;
        let existing:Option<(String,String,String,bool)>=self.connection()?.query_row(
            "SELECT provider,source_id,spec_hash,complete FROM assets WHERE filename=?1",[&row.filename],
            |row|Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?))).optional()?;
        if let Some((provider,source_id,saved_spec,complete))=existing {
            if provider==row.provider && source_id==row.panoid && saved_spec==spec_hash {
                if complete { return Ok(IndexedAssetImport {verified:true,error:None}); }
            } else {
            let message=format!("文件已经登记为其他影像或输出设置，旧记录未导入：{}",row.filename);
            let mut connection=self.connection()?;
            let transaction=connection.transaction()?;
            save_migration_error(&transaction,&row,&spec_hash,&message)?;
            transaction.commit()?;
            return Ok(IndexedAssetImport {verified:false,error:Some(message)});
            }
        }
        let verified=match verify_complete_output(&self.root,&row,&paths,None) {
            Ok(verified)=>verified,
            Err(error)=>{
                if error.downcast_ref::<serde_json::Error>().is_some() { return Err(error); }
                let message=format!("已有下载文件核验失败：{error:#}");
                let mut connection=self.connection()?;
                let transaction=connection.transaction()?;
                save_migration_error(&transaction,&row,&spec_hash,&message)?;
                for path in &paths {
                    transaction.execute("INSERT INTO output_claims(filename,provider,source_id,spec_hash,job_id,state,updated_at_millis) VALUES(?1,?2,?3,?4,NULL,'repair',?5)
                        ON CONFLICT(filename) DO UPDATE SET state='repair',updated_at_millis=excluded.updated_at_millis
                        WHERE provider=excluded.provider AND source_id=excluded.source_id AND spec_hash=excluded.spec_hash",
                        params![path,row.provider,row.panoid,spec_hash,Utc::now().timestamp_millis()])?;
                }
                row.status="failed".to_string();
                row.stage="write".to_string();
                row.failure_stage="write".to_string();
                row.failure_category="output_validation".to_string();
                row.error=message.clone();
                transaction.execute("INSERT INTO output_results(provider,source_id,result_json,updated_at_millis) VALUES(?1,?2,?3,?4)
                    ON CONFLICT(provider,source_id) DO UPDATE SET result_json=excluded.result_json,updated_at_millis=excluded.updated_at_millis
                    WHERE NOT EXISTS(SELECT 1 FROM assets WHERE provider=?1 AND source_id=?2 AND complete=1)",
                    params![row.provider,row.panoid,serde_json::to_string(&row)?,Utc::now().timestamp_millis()])?;
                transaction.commit()?;
                return Ok(IndexedAssetImport {verified:false,error:Some(message)});
            }
        };
        row.width=verified.width.to_string();
        row.height=verified.height.to_string();
        let json=serde_json::to_string(&row)?;
        let mut connection=self.connection()?;
        let transaction=connection.transaction()?;
        store_asset(&transaction,source_config,&row,&json,&verified)?;
        transaction.execute("INSERT INTO output_results(provider,source_id,result_json,updated_at_millis) VALUES(?1,?2,?3,?4)
            ON CONFLICT(provider,source_id) DO UPDATE SET result_json=excluded.result_json,updated_at_millis=excluded.updated_at_millis",
            params![row.provider,row.panoid,json,Utc::now().timestamp_millis()])?;
        transaction.commit()?;
        Ok(IndexedAssetImport {verified:true,error:None})
    }

    pub fn verify_assets(&self) -> Result<IndexedVerification> {
        let mut report = IndexedVerification::default();
        let mut after = 0;
        loop {
            let assets = {
                let connection = self.connection()?;
                let mut statement = connection.prepare("SELECT asset_id,provider,source_id,spec_hash,result_json,artifacts_json,sha256 FROM assets
                    WHERE asset_id>?1 ORDER BY asset_id LIMIT 128")?;
                let values = statement.query_map([after],|row|Ok((row.get::<_,i64>(0)?,row.get::<_,String>(1)?,row.get::<_,String>(2)?,
                    row.get::<_,String>(3)?,row.get::<_,String>(4)?,row.get::<_,String>(5)?,row.get::<_,Option<String>>(6)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
                values
            };
            if assets.is_empty() { break; }
            for (asset_id,provider,source_id,spec_hash,json,artifacts,sha256) in assets {
                after=asset_id;
                report.checked+=1;
                let row: ManifestRow=serde_json::from_str(&json)?;
                let artifacts: Vec<Artifact>=serde_json::from_str(&artifacts)?;
                let paths=artifacts.iter().map(|item|item.path.clone()).collect::<Vec<_>>();
                let verification=verify_complete_output(&self.root,&row,&paths,sha256.as_deref()).and_then(|verified| {
                    if verified.artifacts.iter().zip(&artifacts).any(|(current,saved)|current.bytes!=saved.bytes || current.modified_at_millis!=saved.modified_at_millis) {
                        return Err(anyhow!("下载文件已被应用外修改：{}",row.filename));
                    }
                    Ok(())
                });
                match verification {
                    Ok(())=>report.valid+=1,
                    Err(error)=>{
                        report.invalid+=1;
                        if report.errors.len()<20 { report.errors.push(format!("{source_id}: {error:#}")); }
                        let mut connection=self.connection()?;
                        let transaction=connection.transaction()?;
                        let jobs={
                            let mut statement=transaction.prepare("SELECT i.job_id FROM items i JOIN jobs j ON j.job_id=i.job_id
                                WHERE i.source_id=?1 AND j.provider=?2 AND j.spec_hash=?3 AND i.state IN ('success','exists')")?;
                            let values=statement.query_map(params![source_id,provider,spec_hash],|row|row.get::<_,String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
                            values
                        };
                        for job_id in jobs {
                            transition(&transaction,&job_id,&source_id,"pending",None,0)?;
                            transaction.execute("UPDATE jobs SET state='interrupted' WHERE job_id=?1",[job_id])?;
                        }
                        remove_asset(&transaction,asset_id,true)?;
                        transaction.execute("DELETE FROM output_results WHERE provider=?1 AND source_id=?2 AND result_json=?3",params![provider,source_id,json])?;
                        transaction.commit()?;
                    }
                }
            }
        }
        self.connection()?.execute("INSERT INTO index_meta(key,value) VALUES('verified_at_millis',?1)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value",[Utc::now().timestamp_millis().to_string()])?;
        Ok(report)
    }

    pub fn mark_coverage_complete(&self) -> Result<()> {
        self.connection()?.execute("UPDATE index_meta SET value='complete' WHERE key='coverage'", [])?;
        Ok(())
    }

    pub fn coverage_complete(&self) -> Result<bool> {
        Ok(self.connection()?.query_row("SELECT value='complete' FROM index_meta WHERE key='coverage'", [], |row| row.get(0))?)
    }
}

pub fn download_spec_hash(config: &JobConfig) -> Result<String> {
    hash_json(&serde_json::json!({"version":1,"provider":config.provider,"sourceSizeMode":config.source_size_mode,
        "zoom":config.zoom,"resizeWidth":config.resize_width,"resizeHeight":config.resize_height,
        "jpegQuality":config.jpeg_quality,"panoramaMetadata":config.panorama_metadata,
        "saveDepthMaps":config.save_depth_maps,"saveDepthMapMetadata":config.save_depth_map_metadata,
        "namingTemplate":config.naming_template,"mapillaryImageSize":config.mapillary.image_size,
        "mapillaryImageSubdir":config.mapillary.image_subdir}))
}

pub fn project_image_spec(provider: &str, settings: &serde_json::Map<String, Value>) -> Result<String> {
    let mut config = serde_json::to_value(JobConfig::default())?;
    config["provider"] = serde_json::json!(provider);
    for key in [
        "sourceSizeMode", "zoom", "jpegQuality", "namingTemplate", "panoramaMetadata",
        "saveDepthMaps", "saveDepthMapMetadata",
    ] {
        if let Some(value) = settings.get(key) {
            config[key] = value.clone();
        }
    }
    for key in ["resizeWidth", "resizeHeight"] {
        if let Some(value) = settings.get(key).filter(|value| value.as_u64() != Some(0)) {
            config[key] = value.clone();
        }
    }
    for key in ["imageSize", "imageSubdir"] {
        if let Some(value) = settings.get(key) {
            config["mapillary"][key] = value.clone();
        }
    }
    download_spec_hash(&serde_json::from_value(config)?)
}

/// Copy matching, verified images into a separate acquisition directory.
pub fn copy_indexed_images(
    source_dir: &Path,
    output_dir: &Path,
    provider: &str,
    spec_hash: &str,
    ids: &[String],
) -> Result<Vec<ReusedIndexedImage>> {
    let source = source_dir.canonicalize()?;
    let output = output_dir.canonicalize()?;
    if output == source || !output.is_dir()
        || (output.parent() != Some(source.as_path()) && output.parent() != source.parent()) {
        return Err(anyhow!("采集与旧索引必须使用独立输出目录"));
    }
    let database = match DownloadIndex::path(&source).canonicalize() {
        Ok(path) => path,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.into()),
    };
    if !database.starts_with(&source) {
        return Err(anyhow!("旧下载索引超出原输出目录"));
    }
    let Ok(connection) = open_readonly(&source) else { return Ok(Vec::new()); };
    let Ok(mut query) = connection.prepare(
        "SELECT a.filename,a.result_json,a.artifacts_json,a.sha256 FROM assets a
        JOIN output_claims c ON c.filename=a.filename AND c.provider=a.provider
            AND c.source_id=a.source_id AND c.spec_hash=a.spec_hash
        WHERE a.provider=?1 AND a.source_id=?2 AND a.spec_hash=?3 AND a.complete=1 AND c.state='committed'",
    ) else { return Ok(Vec::new()); };
    let mut reused = Vec::new();
    for id in ids {
        let Some((filename, result, artifacts, sha256)) = query.query_row(
            params![provider, id, spec_hash],
            |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?,
                row.get::<_, String>(2)?, row.get::<_, Option<String>>(3)?)),
        ).optional()? else {
            continue;
        };
        let Ok(mut row) = serde_json::from_str::<ManifestRow>(&result) else { continue; };
        let Ok(artifacts) = serde_json::from_str::<Vec<Artifact>>(&artifacts) else { continue; };
        let Ok(relative) = relative_name(Path::new(&filename.replace('\\', "/"))) else { continue; };
        let [artifact] = artifacts.as_slice() else { continue; };
        if row.provider != provider || row.panoid != *id || row.source_id != *id
            || !matches!(row.status.as_str(), "success" | "exists")
            || row.filename != filename || artifact.path != relative
            || relative.split('/').next().is_some_and(|part| [
                ".panoon", "download_manifest.csv", "failed_panoids.txt", "failed_retries.json",
            ].iter().any(|name| part.eq_ignore_ascii_case(name))) {
            continue;
        }
        row.filename = relative;
        let Ok(verified) = verify_complete_output(
            &source, &row, std::slice::from_ref(&row.filename), sha256.as_deref(),
        ) else { continue; };
        let current = &verified.artifacts[0];
        if current.bytes != artifact.bytes
            || (sha256.is_none() && current.modified_at_millis != artifact.modified_at_millis) {
            continue;
        }
        let sha256 = verified.sha256.context("已核验影像缺少摘要")?;
        let destination = output.join(&row.filename);
        validate_target(&output, &row.filename)?;
        if destination.symlink_metadata().is_ok() {
            // A cancelled import may have published the copy before saving its checkpoint.
            verify_complete_output(&output, &row, std::slice::from_ref(&row.filename), Some(&sha256))?;
        } else {
            let parent = destination.parent().context("影像目标缺少父目录")?;
            std::fs::create_dir_all(parent)?;
            let parent = parent.canonicalize()?;
            if !parent.starts_with(&output) { return Err(anyhow!("影像目标超出采集目录")); }
            let destination = parent.join(destination.file_name().context("缺少影像文件名")?);
            let input = source.join(&row.filename);
            atomicwrites::AtomicFile::new(&destination, atomicwrites::DisallowOverwrite)
                .write(|file| -> Result<()> {
                    use std::io::{Read, Write};
                    let mut input = std::fs::File::open(input)?;
                    let mut digest = Sha256::new();
                    let mut buffer = [0_u8; 64 * 1024];
                    loop {
                        let length = input.read(&mut buffer)?;
                        if length == 0 { break; }
                        digest.update(&buffer[..length]);
                        file.write_all(&buffer[..length])?;
                    }
                    if format!("{:x}", digest.finalize()) != sha256 {
                        return Err(anyhow!("复制期间源影像内容发生变化"));
                    }
                    Ok(())
                }).map_err(|error| anyhow!("复制索引影像失败：{error}"))?;
        }
        row.status = "exists".to_string();
        row.stage = "done".to_string();
        row.width = verified.width.to_string();
        row.height = verified.height.to_string();
        row.error.clear();
        row.failure_stage.clear();
        row.failure_category.clear();
        row.metadata_path.clear();
        reused.push(ReusedIndexedImage { row, sha256 });
    }
    Ok(reused)
}

pub fn download_input_identity(config: &JobConfig) -> Result<String> {
    hash_json(&serde_json::json!({"version":1,"provider":config.provider,"paths":config.input_paths,
        "inline":config.inline_panoids,"metadataFile":config.mapillary.metadata_file,
        "metadataDir":config.mapillary.metadata_dir,"bbox":config.mapillary.bbox,"metadata":config.mapillary.metadata}))
}

fn hash_json(value: &Value) -> Result<String> {
    Ok(format!("sha256:{:x}", Sha256::digest(serde_json::to_vec(value)?)))
}

fn save_migration_error(transaction: &Transaction<'_>,row: &ManifestRow,spec_hash: &str,message: &str) -> Result<()> {
    transaction.execute("INSERT INTO migration_errors(provider,source_id,spec_hash,filename,error,updated_at_millis) VALUES(?1,?2,?3,?4,?5,?6)
        ON CONFLICT(provider,source_id,spec_hash) DO UPDATE SET filename=excluded.filename,error=excluded.error,updated_at_millis=excluded.updated_at_millis",
        params![row.provider,row.panoid,spec_hash,row.filename,message,Utc::now().timestamp_millis()])?;
    Ok(())
}

fn open_readonly(output_dir: &Path) -> Result<Connection> {
    let connection = Connection::open_with_flags(DownloadIndex::path(output_dir), OpenFlags::SQLITE_OPEN_READ_ONLY)
        .context("无法读取下载状态数据库")?;
    connection.busy_timeout(Duration::from_secs(5))?;
    connection.execute_batch("PRAGMA query_only=ON; PRAGMA temp_store=MEMORY;")?;
    check_schema(&connection)?;
    Ok(connection)
}

fn check_schema(connection: &Connection) -> Result<()> {
    let version: i64 = connection.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version != DOWNLOAD_INDEX_VERSION { return Err(anyhow!("下载状态数据库版本不受支持：{version}")); }
    let stored: String = connection.query_row("SELECT value FROM index_meta WHERE key='schema_version'", [], |row| row.get(0))?;
    if stored != DOWNLOAD_INDEX_VERSION.to_string() { return Err(anyhow!("下载状态数据库版本信息不一致")); }
    Ok(())
}

fn read_summary(connection: &Connection, job_id: &str) -> Result<IndexedSummary> {
    let summary = connection.query_row("SELECT total,pending,inflight,success,exists_count,failed,no_metadata,no_streetview,bytes_written,state,updated_at_millis,revision
        FROM jobs WHERE job_id=?1", [job_id], |row| {
        let total = row.get::<_,i64>(0)? as usize;
        let pending = row.get::<_,i64>(1)? as usize;
        let inflight = row.get::<_,i64>(2)? as usize;
        Ok(IndexedSummary { total,pending,inflight,completed:total-pending-inflight,
            success:row.get::<_,i64>(3)? as usize,exists:row.get::<_,i64>(4)? as usize,
            failed:row.get::<_,i64>(5)? as usize,no_metadata:row.get::<_,i64>(6)? as usize,
            no_streetview:row.get::<_,i64>(7)? as usize,bytes_written:row.get::<_,i64>(8)? as u64,
            state:row.get(9)?,updated_at_millis:row.get(10)?,revision:row.get(11)? })
    }).with_context(|| format!("下载索引中没有任务：{job_id}"))?;
    Ok(summary)
}

fn read_job(connection: &Connection, output_dir: &Path, job_id: &str) -> Result<IndexedJob> {
    let (config,created_at_millis): (String,i64) = connection.query_row(
        "SELECT config_json,created_at_millis FROM jobs WHERE job_id=?1", [job_id], |row| Ok((row.get(0)?,row.get(1)?)))?;
    let mut config: JobConfig = serde_json::from_str(&config)?;
    config.output_dir = output_dir.to_string_lossy().to_string();
    Ok(IndexedJob { job_id:job_id.to_string(),config,summary:read_summary(connection,job_id)?,created_at_millis })
}

fn page_limit(limit: usize) -> Result<i64> {
    if !(1..=4096).contains(&limit) { return Err(anyhow!("下载索引每次读取数量需要为 1 至 4096")); }
    Ok(i64::try_from(limit)?)
}

fn relative_name(path: &Path) -> Result<String> {
    if path.as_os_str().is_empty() || path.components().any(|part| !matches!(part,Component::Normal(_))) {
        return Err(anyhow!("下载索引文件路径需要位于输出目录内：{}",path.display()));
    }
    let value = path.to_str().ok_or_else(|| anyhow!("下载文件路径需要有效 UTF-8"))?;
    Ok(value.replace('\\',"/"))
}

fn normalized_row(row: &ManifestRow, config: &JobConfig) -> Result<ManifestRow> {
    if row.panoid.is_empty() { return Err(anyhow!("下载结果缺少影像 ID")); }
    if !row.provider.is_empty() && row.provider != config.provider { return Err(anyhow!("下载结果来源与任务不一致")); }
    let mut row = row.clone();
    row.provider = config.provider.clone();
    row.source_id = row.panoid.clone();
    if !row.filename.is_empty() { row.filename = relative_name(Path::new(&row.filename))?; }
    if !row.depth_map_path.is_empty() { row.depth_map_path = relative_name(Path::new(&row.depth_map_path))?; }
    Ok(row)
}

fn required_paths(config: &JobConfig, row: &ManifestRow, prepared: Option<&PreparedOutput>) -> Result<Vec<String>> {
    let filename = relative_name(Path::new(&row.filename))?;
    let mut paths = vec![filename.clone()];
    let image = Path::new(&filename);
    let stem = image.with_extension("");
    if config.save_depth_maps {
        paths.push(format!("{}.depthmap.png",stem.to_string_lossy()));
    }
    if config.save_depth_map_metadata {
        paths.push(format!("{}.depthmap.json",stem.to_string_lossy()));
    }
    if let Some(prepared) = prepared {
        for path in &prepared.paths {
            let path = relative_name(Path::new(path))?;
            if !paths.contains(&path) { paths.push(path); }
        }
    }
    Ok(paths)
}

fn output_files_present(root: &Path, paths: &[String]) -> Result<bool> {
    for path in paths {
        if !root.join(relative_name(Path::new(path))?).try_exists()? { return Ok(false); }
    }
    Ok(true)
}

fn verify_output(root: &Path, row: &ManifestRow, paths: &[String]) -> Result<VerifiedOutput> {
    let mut artifacts = Vec::with_capacity(paths.len());
    for name in paths {
        artifacts.push(artifact_metadata(root,name)?);
    }
    let filename = relative_name(Path::new(&row.filename))?;
    let jpeg = root.join(&filename);
    let reader = image::ImageReader::open(&jpeg)?.with_guessed_format()?;
    if reader.format() != Some(image::ImageFormat::Jpeg) { return Err(anyhow!("下载影像需要有效 JPEG：{filename}")); }
    let dimensions = reader.into_dimensions()?;
    for (saved,actual) in [(&row.width,dimensions.0),(&row.height,dimensions.1)] {
        if !saved.is_empty() && saved.parse::<u32>()? != actual { return Err(anyhow!("下载影像尺寸与记录不一致：{filename}")); }
    }
    let bytes = artifacts.iter().find(|entry| entry.path==filename).ok_or_else(|| anyhow!("下载文件清单缺少 JPEG"))?.bytes;
    Ok(VerifiedOutput { artifacts,bytes,width:dimensions.0,height:dimensions.1,sha256:None,complete:true })
}

fn artifact_metadata(root: &Path, name: &str) -> Result<Artifact> {
    let artifact=artifact_signature(root,name)?;
    if artifact.bytes==0 { return Err(anyhow!("下载文件内容为空：{name}")); }
    Ok(artifact)
}

fn artifact_signature(root: &Path, name: &str) -> Result<Artifact> {
    let name=relative_name(Path::new(name))?;
    let resolved=root.join(&name).canonicalize().with_context(||format!("下载文件不存在：{name}"))?;
    if !resolved.starts_with(root) { return Err(anyhow!("下载文件超出输出目录：{name}")); }
    let info=std::fs::metadata(&resolved)?;
    if !info.is_file() { return Err(anyhow!("下载目标需要为文件：{name}")); }
    let modified=info.modified()?.duration_since(std::time::UNIX_EPOCH)?.as_millis();
    Ok(Artifact { path:name,bytes:info.len(),modified_at_millis:i64::try_from(modified)? })
}

fn validate_target(root: &Path,name: &str) -> Result<()> {
    let target=root.join(relative_name(Path::new(name))?);
    let mut existing=target.as_path();
    while !existing.try_exists()? {
        existing=existing.parent().ok_or_else(||anyhow!("下载目标缺少有效父目录"))?;
    }
    if !existing.canonicalize()?.starts_with(root) { return Err(anyhow!("下载目标超出输出目录：{name}")); }
    Ok(())
}

fn claim_paths(transaction: &Transaction<'_>,root: &Path,job_id: &str,source_id: &str,config: &JobConfig,paths: &[String]) -> Result<()> {
    let spec_hash=download_spec_hash(config)?;
    for path in paths {
        let previous:Option<(String,String,String,String)>=transaction.query_row(
            "SELECT provider,source_id,spec_hash,state FROM output_claims WHERE filename=?1",[path],
            |row|Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?))).optional()?;
        if !config.overwrite {
            match &previous {
                Some((provider,owner_id,owner_spec,state))=>{
                    if provider!=&config.provider || owner_id!=source_id || owner_spec!=&spec_hash {
                        return Err(anyhow!("输出路径已属于其他影像或输出设置，请修改命名设置或启用覆盖：{path}"));
                    }
                    if state=="committed" && root.join(path).try_exists()? {
                        return Err(anyhow!("输出文件已经完成，请使用索引恢复或启用覆盖：{path}"));
                    }
                }
                None if root.join(path).try_exists()?=>return Err(anyhow!("输出文件缺少可确认的下载设置，请完成旧任务索引迁移或启用覆盖：{path}")),
                None=>{}
            }
        }
        transaction.execute("INSERT INTO output_claims(filename,provider,source_id,spec_hash,job_id,state,updated_at_millis) VALUES(?1,?2,?3,?4,?5,'preparing',?6)
            ON CONFLICT(filename) DO UPDATE SET provider=excluded.provider,source_id=excluded.source_id,spec_hash=excluded.spec_hash,job_id=excluded.job_id,state='preparing',updated_at_millis=excluded.updated_at_millis",
            params![path,config.provider,source_id,spec_hash,job_id,Utc::now().timestamp_millis()])?;
    }
    if config.overwrite {
        for path in paths {
            let asset:Option<i64>=transaction.query_row("SELECT asset_id FROM assets WHERE filename=?1",[path],|row|row.get(0)).optional()?;
            if let Some(asset_id)=asset { remove_asset(transaction,asset_id,true)?; }
        }
        for path in paths {
            transaction.execute("UPDATE output_claims SET state='preparing' WHERE filename=?1 AND job_id=?2",params![path,job_id])?;
        }
    }
    Ok(())
}

fn verify_complete_output(root: &Path,row: &ManifestRow,paths: &[String],sha256: Option<&str>) -> Result<VerifiedOutput> {
    let mut output=verify_output(root,row,paths)?;
    let image_path=root.join(&row.filename);
    {
        use std::io::Read;
        let mut file=std::fs::File::open(&image_path)?;
        let mut digest=Sha256::new();
        let mut buffer=[0_u8;64*1024];
        loop {
            let length=file.read(&mut buffer)?;
            if length==0 { break; }
            digest.update(&buffer[..length]);
        }
        let actual=format!("{:x}",digest.finalize());
        if sha256.is_some_and(|expected|actual!=expected) { return Err(anyhow!("影像 SHA256 与保存记录不一致")); }
        output.sha256=Some(actual);
    }
    image::open(&image_path)?;
    for path in paths.iter().filter(|path|*path!=&row.filename) {
        match Path::new(path).extension().and_then(|value|value.to_str()) {
            Some("png")=>{ image::open(root.join(path))?; }
            Some("json")=>{ let _: Value=serde_json::from_reader(std::fs::File::open(root.join(path))?)?; }
            _=>{}
        }
    }
    Ok(output)
}

fn item_state(transaction: &Transaction<'_>, job_id: &str, source_id: &str) -> Result<(String,i64)> {
    Ok(transaction.query_row("SELECT state,bytes_written FROM items WHERE job_id=?1 AND source_id=?2", params![job_id,source_id], |row| Ok((row.get(0)?,row.get(1)?)))?)
}

fn contribution(state: &str) -> Result<[i64;7]> {
    let mut result = [0;7];
    let index = match state { "pending"|"interrupted"=>0,"inflight"=>1,"success"=>2,"exists"=>3,"failed"=>4,"no_metadata"=>5,"no_streetview"=>6,
        _=>return Err(anyhow!("影像状态无效：{state}")) };
    result[index]=1;
    Ok(result)
}

fn transition(transaction: &Transaction<'_>, job_id: &str, source_id: &str, state: &str, result: Option<&str>, bytes: u64) -> Result<()> {
    let (previous,previous_bytes) = item_state(transaction,job_id,source_id)?;
    let previous = contribution(&previous)?;
    let next = contribution(state)?;
    let delta: Vec<i64> = next.iter().zip(previous).map(|(next,previous)|next-previous).collect();
    let timestamp = Utc::now().timestamp_millis();
    let bytes = i64::try_from(bytes)?;
    transaction.execute("UPDATE items SET state=?3,result_json=?4,bytes_written=?5,updated_at_millis=?6 WHERE job_id=?1 AND source_id=?2",
        params![job_id,source_id,state,result,bytes,timestamp])?;
    transaction.execute("UPDATE jobs SET pending=pending+?2,inflight=inflight+?3,success=success+?4,exists_count=exists_count+?5,
        failed=failed+?6,no_metadata=no_metadata+?7,no_streetview=no_streetview+?8,bytes_written=bytes_written+?9,revision=revision+1,updated_at_millis=?10 WHERE job_id=?1",
        params![job_id,delta[0],delta[1],delta[2],delta[3],delta[4],delta[5],delta[6],bytes-previous_bytes,timestamp])?;
    Ok(())
}

fn commit_result(transaction: &Transaction<'_>, job_id: &str, config: &JobConfig, row: &ManifestRow, bytes: u64, verified: Option<&VerifiedOutput>) -> Result<()> {
    let state = match row.status.as_str() { "cancelled"=>"interrupted",value=>value };
    contribution(state)?;
    let json = serde_json::to_string(row)?;
    if let Some(output) = verified { store_asset(transaction,config,row,&json,output)?; }
    if !verified.is_some_and(|output|output.complete) {
        transaction.execute("UPDATE output_claims SET state='repair',updated_at_millis=?3 WHERE job_id=?1 AND source_id=?2 AND state='preparing'",
            params![job_id,row.panoid,Utc::now().timestamp_millis()])?;
    }
    transition(transaction,job_id,&row.panoid,state,Some(&json),bytes)?;
    transaction.execute("INSERT INTO output_results(provider,source_id,result_json,updated_at_millis) VALUES(?1,?2,?3,?4)
        ON CONFLICT(provider,source_id) DO UPDATE SET result_json=excluded.result_json,updated_at_millis=excluded.updated_at_millis
        WHERE ?5 OR NOT EXISTS(SELECT 1 FROM assets WHERE provider=?1 AND source_id=?2 AND complete=1)",
        params![config.provider,row.panoid,json,Utc::now().timestamp_millis(),verified.is_some_and(|output|output.complete)])?;
    Ok(())
}

fn coordinates(row: &ManifestRow) -> Result<Option<(f64,f64)>> {
    if row.lat.is_empty() || row.lon.is_empty() { return Ok(None); }
    let latitude = row.lat.parse::<f64>()?;
    let longitude = row.lon.parse::<f64>()?;
    if !latitude.is_finite() || !longitude.is_finite() || !(-90.0..=90.0).contains(&latitude) || !(-180.0..=180.0).contains(&longitude) {
        return Err(anyhow!("下载结果包含无效地理坐标"));
    }
    Ok(Some((latitude,longitude)))
}

fn store_asset(transaction: &Transaction<'_>, config: &JobConfig, row: &ManifestRow, json: &str, output: &VerifiedOutput) -> Result<()> {
    let spec_hash = download_spec_hash(config)?;
    let old = {
        let mut statement = transaction.prepare("SELECT asset_id,provider,source_id,spec_hash FROM assets WHERE filename=?1 OR (provider=?2 AND source_id=?3 AND spec_hash=?4)")?;
        let rows = statement.query_map(params![row.filename,config.provider,row.panoid,spec_hash],|row|Ok((row.get::<_,i64>(0)?,row.get::<_,String>(1)?,row.get::<_,String>(2)?,row.get::<_,String>(3)?)))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        rows
    };
    for (asset_id,provider,source_id,old_spec) in old {
        remove_asset(transaction,asset_id,provider!=config.provider || source_id!=row.panoid || old_spec!=spec_hash)?;
    }
    let coordinate = coordinates(row)?;
    let (latitude,longitude) = coordinate.map(|(lat,lon)|(Some(lat),Some(lon))).unwrap_or((None,None));
    let (lat_cell,lon_cell) = coordinate.map(|(lat,lon)|(Some(((lat+90.0)/0.25).floor().clamp(0.0,719.0) as i64),Some(((lon+180.0)/0.25).floor().clamp(0.0,1439.0) as i64))).unwrap_or((None,None));
    let timestamp = Utc::now().timestamp_millis();
    transaction.execute("INSERT INTO assets(provider,source_id,spec_hash,filename,bytes,width,height,latitude,longitude,lat_cell,lon_cell,artifacts_json,result_json,verified_at_millis,sha256,complete)
        VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16)",
        params![config.provider,row.panoid,spec_hash,row.filename,i64::try_from(output.bytes)?,i64::from(output.width),i64::from(output.height),latitude,longitude,lat_cell,lon_cell,
            serde_json::to_string(&output.artifacts)?,json,timestamp,output.sha256,output.complete])?;
    let claim_state=if output.complete {"committed"} else {"repair"};
    for artifact in &output.artifacts {
        transaction.execute("INSERT INTO output_claims(filename,provider,source_id,spec_hash,job_id,state,updated_at_millis) VALUES(?1,?2,?3,?4,NULL,?5,?6)
            ON CONFLICT(filename) DO UPDATE SET provider=excluded.provider,source_id=excluded.source_id,spec_hash=excluded.spec_hash,state=excluded.state,updated_at_millis=excluded.updated_at_millis",
            params![artifact.path,config.provider,row.panoid,spec_hash,claim_state,timestamp])?;
    }
    if output.complete {
        transaction.execute("DELETE FROM migration_errors WHERE provider=?1 AND source_id=?2 AND spec_hash=?3",params![config.provider,row.panoid,spec_hash])?;
    }
    transaction.execute("UPDATE output_stats SET images=images+1,bytes=bytes+?1,geolocated=geolocated+?2,revision=revision+1,updated_at_millis=?3 WHERE id=1",
        params![i64::try_from(output.bytes)?,i64::from(coordinate.is_some()),timestamp])?;
    if let (Some((lat,lon)),Some(lat_cell),Some(lon_cell))=(coordinate,lat_cell,lon_cell) {
        transaction.execute("INSERT INTO output_cells VALUES(?1,?2,1,?3,?4,?3,?3,?4,?4)
            ON CONFLICT(lat_cell,lon_cell) DO UPDATE SET images=images+1,sum_latitude=sum_latitude+excluded.sum_latitude,sum_longitude=sum_longitude+excluded.sum_longitude,
            min_latitude=MIN(min_latitude,excluded.min_latitude),max_latitude=MAX(max_latitude,excluded.max_latitude),
            min_longitude=MIN(min_longitude,excluded.min_longitude),max_longitude=MAX(max_longitude,excluded.max_longitude)", params![lat_cell,lon_cell,lat,lon])?;
    }
    Ok(())
}

fn remove_asset(transaction: &Transaction<'_>, asset_id: i64, invalidate: bool) -> Result<()> {
    let (bytes,latitude,longitude,lat_cell,lon_cell):(i64,Option<f64>,Option<f64>,Option<i64>,Option<i64>) = transaction.query_row(
        "SELECT bytes,latitude,longitude,lat_cell,lon_cell FROM assets WHERE asset_id=?1", [asset_id],|row|Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?,row.get(4)?)))?;
    let (provider,source_id,spec_hash,result_json):(String,String,String,String)=transaction.query_row(
        "SELECT provider,source_id,spec_hash,result_json FROM assets WHERE asset_id=?1",[asset_id],|row|Ok((row.get(0)?,row.get(1)?,row.get(2)?,row.get(3)?)))?;
    if invalidate {
    let jobs={
        let mut statement=transaction.prepare("SELECT i.job_id FROM items i JOIN jobs j ON j.job_id=i.job_id
            WHERE i.source_id=?1 AND j.provider=?2 AND j.spec_hash=?3 AND i.state IN ('success','exists')")?;
        let values=statement.query_map(params![source_id,provider,spec_hash],|row|row.get::<_,String>(0))?.collect::<rusqlite::Result<Vec<_>>>()?;
        values
    };
    for job_id in jobs {
        transition(transaction,&job_id,&source_id,"pending",None,0)?;
        transaction.execute("UPDATE jobs SET state='interrupted' WHERE job_id=?1 AND state IN ('completed','completed_with_errors')",[job_id])?;
    }
    }
    transaction.execute("DELETE FROM output_results WHERE provider=?1 AND source_id=?2 AND result_json=?3",params![provider,source_id,result_json])?;
    transaction.execute("UPDATE output_claims SET state='repair',updated_at_millis=?4 WHERE provider=?1 AND source_id=?2 AND spec_hash=?3",
        params![provider,source_id,spec_hash,Utc::now().timestamp_millis()])?;
    transaction.execute("DELETE FROM assets WHERE asset_id=?1",[asset_id])?;
    transaction.execute("UPDATE output_stats SET images=images-1,bytes=bytes-?1,geolocated=geolocated-?2,revision=revision+1,updated_at_millis=?3 WHERE id=1",
        params![bytes,i64::from(latitude.is_some()),Utc::now().timestamp_millis()])?;
    if let (Some(lat),Some(lon),Some(lat_cell),Some(lon_cell))=(latitude,longitude,lat_cell,lon_cell) {
        transaction.execute("UPDATE output_cells SET images=images-1,sum_latitude=sum_latitude-?3,sum_longitude=sum_longitude-?4 WHERE lat_cell=?1 AND lon_cell=?2",params![lat_cell,lon_cell,lat,lon])?;
        transaction.execute("DELETE FROM output_cells WHERE lat_cell=?1 AND lon_cell=?2 AND images=0",params![lat_cell,lon_cell])?;
        transaction.execute("UPDATE output_cells SET
            min_latitude=(SELECT latitude FROM assets WHERE lat_cell=?1 AND lon_cell=?2 ORDER BY latitude LIMIT 1),
            max_latitude=(SELECT latitude FROM assets WHERE lat_cell=?1 AND lon_cell=?2 ORDER BY latitude DESC LIMIT 1),
            min_longitude=(SELECT longitude FROM assets WHERE lat_cell=?1 AND lon_cell=?2 ORDER BY longitude LIMIT 1),
            max_longitude=(SELECT longitude FROM assets WHERE lat_cell=?1 AND lon_cell=?2 ORDER BY longitude DESC LIMIT 1)
            WHERE lat_cell=?1 AND lon_cell=?2",params![lat_cell,lon_cell])?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn workspace(name: &str) -> Result<PathBuf> {
        let repository=Path::new(env!("CARGO_MANIFEST_DIR")).parent().ok_or_else(||anyhow!("项目目录不存在"))?;
        let directory=repository.join(".integration").join("download-index-tests").join(format!("{name}-{}",uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&directory)?;
        Ok(directory)
    }

    #[test]
    fn copies_only_matching_verified_index_images() -> Result<()> {
        let source = workspace("acquisition-import")?;
        let output = source.join("Acquisition-test");
        std::fs::create_dir(&output)?;
        let mut config = JobConfig {
            provider: "mapillary".to_string(), naming_template: "{source_id}.jpg".to_string(), ..JobConfig::default()
        };
        config.mapillary.image_subdir = "images/mapillary".to_string();
        let ids = vec!["101".to_string(), "102".to_string(), "103".to_string()];
        let index = DownloadIndex::open(&source)?;
        for id in &ids[..2] {
            let mut row = ManifestRow::status_for_provider("mapillary", id, "success", 0, "");
            row.filename = format!("{id}.jpg");
            image::RgbImage::from_pixel(32, 16, image::Rgb([44, 64, 96])).save(source.join(&row.filename))?;
            assert!(index.import_verified_asset(&row, &config)?.verified);
        }
        drop(index);
        std::fs::File::options().write(true).open(source.join("101.jpg"))?
            .set_modified(std::time::UNIX_EPOCH + Duration::from_secs(1_700_000_000))?;
        std::fs::write(source.join("102.jpg"), b"unreadable image")?;
        let database = std::fs::read(DownloadIndex::path(&source))?;
        let original = std::fs::read(source.join("101.jpg"))?;
        let spec = download_spec_hash(&config)?;
        let mut other = config.clone();
        other.jpeg_quality = if config.jpeg_quality == 80 { 95 } else { 80 };
        assert!(copy_indexed_images(&source, &output, "mapillary", &download_spec_hash(&other)?, &ids)?.is_empty());
        for _ in 0..2 {
            let images = copy_indexed_images(&source, &output, "mapillary", &spec, &ids)?;
            assert_eq!(images.len(), 1);
            assert_eq!(images[0].row.source_id, "101");
            assert_eq!(images[0].row.status, "exists");
            assert_eq!(images[0].sha256, format!("{:x}", Sha256::digest(&original)));
        }
        assert_eq!(std::fs::read(output.join("101.jpg"))?, original);
        assert!(!output.join("102.jpg").exists());
        assert_eq!(std::fs::read(DownloadIndex::path(&source))?, database);
        assert_eq!(std::fs::read(source.join("101.jpg"))?, original);
        Ok(())
    }

    #[test]
    fn download_index_queue_lock_and_saved_plan() -> Result<()> {
        let output=workspace("queue")?;
        let ids=vec!["1003182790398760".to_string(),"1000016098780998".to_string()];
        let config=JobConfig { output_dir:output.to_string_lossy().to_string(),inline_panoids:ids.join("\n"),..JobConfig::default() };
        let index=DownloadIndex::open(&output)?;
        index.create_job("queue",&config,&ids)?;
        assert!(DownloadIndex::open(&output).is_err());
        assert!(index.resume_job("queue",true).is_err());
        index.set_job_state("queue","running")?;
        let inputs=index.pending_page("queue",-1,1)?;
        assert_eq!(inputs.len(),1);
        assert_eq!(inputs[0].source_id,ids[0]);
        index.set_job_state("queue","paused")?;
        index.begin_item("queue",&ids[0])?;
        assert_eq!(index.summary("queue")?.inflight,1);
        assert_eq!(index.summary("queue")?.state,"running");
        let row=ManifestRow::status_for_provider("google",&ids[0],"failed",3,"网络请求中断");
        index.commit_row("queue",&row,0)?;
        assert_eq!(index.summary("queue")?.failed,1);
        drop(index);
        let mut network_changed=config.clone();
        network_changed.workers=8;
        network_changed.proxy_url=Some("http://127.0.0.1:7890".to_string());
        let found=DownloadIndex::find_job(&output,&network_changed,None)?.ok_or_else(||anyhow!("保存的下载任务不存在"))?;
        assert_eq!(found.job_id,"queue");
        let index=DownloadIndex::open(&output)?;
        let resumed=index.resume_job("queue",true)?;
        assert_eq!(resumed.summary.pending,2);
        assert_eq!(resumed.summary.completed,0);
        assert_eq!(index.pending_page("queue",0,128)?[0].source_id,ids[1]);
        let connection=index.connection()?;
        let plan:String=connection.query_row("EXPLAIN QUERY PLAN SELECT ordinal,source_id,metadata_json FROM items
            WHERE job_id='queue' AND state='pending' AND ordinal>0 ORDER BY ordinal LIMIT 128",[],|row|row.get(3))?;
        assert!(plan.contains("items_pending"),"{plan}");
        let plan:String=connection.query_row("EXPLAIN QUERY PLAN SELECT job_id FROM items WHERE source_id=?1 AND state IN ('success','exists')",[&ids[0]],|row|row.get(3))?;
        assert!(plan.contains("items_source"),"{plan}");
        let plan:String=connection.query_row("EXPLAIN QUERY PLAN SELECT filename FROM output_claims WHERE provider='google' AND source_id=?1 AND spec_hash='query-plan'",[&ids[0]],|row|row.get(3))?;
        assert!(plan.contains("output_claims_source"),"{plan}");
        let plan:String=connection.query_row("EXPLAIN QUERY PLAN SELECT filename FROM output_claims WHERE job_id='queue' AND source_id=?1 AND state='preparing'",[&ids[0]],|row|row.get(3))?;
        assert!(plan.contains("output_claims_job"),"{plan}");
        drop(connection);
        let mut changed=config.clone();
        changed.save_depth_maps=true;
        assert!(DownloadIndex::find_job(&output,&changed,Some("queue")).is_err());
        index.save_migration("legacy","running","100",1)?;
        assert_eq!(index.migration("legacy")?.unwrap().cursor,"100");
        assert!(!index.coverage_complete()?);
        index.mark_coverage_complete()?;
        assert!(index.coverage_complete()?);
        Ok(())
    }

    fn real_input() -> Result<(PathBuf,Value)> {
        let repository=Path::new(env!("CARGO_MANIFEST_DIR")).parent().ok_or_else(||anyhow!("项目目录不存在"))?;
        let image=std::env::var_os("PANOON_INDEX_TEST_IMAGE").map(PathBuf::from).unwrap_or_else(||repository.join(
            ".integration/acceptance/mapillary/2048-0x0-q95/1003182790398760.jpg"));
        let metadata=PathBuf::from(format!("{}.metadata.json",image.to_string_lossy()));
        let raw:Value=serde_json::from_reader(std::fs::File::open(metadata)?)?;
        image::open(&image)?;
        Ok((image,raw))
    }

    #[test]
    #[ignore = "需要实际下载的 Mapillary JPEG 及对应 metadata.json"]
    fn download_index_real_image_recovery_reuse_and_verify() -> Result<()> {
        let (source,metadata)=real_input()?;
        let source_id=metadata["id"].as_str().map(str::to_string).or_else(||metadata["id"].as_u64().map(|id|id.to_string()))
            .ok_or_else(||anyhow!("真实元信息缺少影像 ID"))?;
        let output=workspace("real-image")?;
        let mut config=JobConfig { provider:"mapillary".to_string(),output_dir:output.to_string_lossy().to_string(),jpeg_quality:95,..JobConfig::default() };
        config.mapillary.metadata_file=Some("saved-input.json".to_string());
        let ids=vec![source_id.clone()];
        let index=DownloadIndex::open(&output)?;
        index.create_job("real-image",&config,&ids)?;
        assert!(index.set_job_state("real-image","running").is_err());
        index.set_input_metadata("real-image",&source_id,&metadata)?;
        index.set_job_state("real-image","running")?;
        let first=index.pending_page("real-image",-1,1)?;
        assert_eq!(first[0].metadata,Some(metadata.clone()));
        index.begin_item("real-image",&source_id)?;
        let dimensions=image::image_dimensions(&source)?;
        let mut row=ManifestRow::status_for_provider("mapillary",&source_id,"success",0,"");
        row.filename=format!("{source_id}.jpg");
        row.width=dimensions.0.to_string();
        row.height=dimensions.1.to_string();
        let geometry=metadata.get("computed_geometry").or_else(||metadata.get("geometry")).ok_or_else(||anyhow!("真实元信息缺少坐标"))?;
        row.lon=geometry["coordinates"][0].as_f64().ok_or_else(||anyhow!("真实元信息缺少经度"))?.to_string();
        row.lat=geometry["coordinates"][1].as_f64().ok_or_else(||anyhow!("真实元信息缺少纬度"))?.to_string();
        let bytes=std::fs::read(&source)?;
        let checksum=format!("{:x}",Sha256::digest(&bytes));
        index.prepare_output_with_sha256("real-image",&source_id,&row,&[PathBuf::from(&row.filename)],&checksum)?;
        std::fs::copy(&source,output.join(&row.filename))?;
        drop(index);
        let index=DownloadIndex::open(&output)?;
        let recovered=index.recover_inflight("real-image")?;
        assert_eq!((recovered.inspected,recovered.recovered,recovered.pending),(1,1,0));
        assert_eq!(index.summary("real-image")?.success,1);
        assert_eq!(index.summary("real-image")?.bytes_written,bytes.len() as u64);
        let connection=index.connection()?;
        let totals:(i64,i64,i64)=connection.query_row("SELECT images,bytes,geolocated FROM output_stats WHERE id=1",[],|row|Ok((row.get(0)?,row.get(1)?,row.get(2)?)))?;
        assert_eq!(totals,(1,bytes.len() as i64,1));
        let cells:i64=connection.query_row("SELECT SUM(images) FROM output_cells",[],|row|row.get(0))?;
        assert_eq!(cells,1);
        drop(connection);
        index.create_job("reuse",&config,&ids)?;
        index.set_input_metadata("reuse",&source_id,&metadata)?;
        index.set_job_state("reuse","running")?;
        assert_eq!(index.reuse_assets("reuse")?,1);
        assert_eq!(index.summary("reuse")?.exists,1);
        assert_eq!(index.verify_assets()?.valid,1);
        let mut rows=Vec::new();
        index.visit_output_rows(|row|{rows.push(row);Ok(())})?;
        assert_eq!(rows.len(),1);
        std::fs::remove_file(output.join(&row.filename))?;
        assert_eq!(index.resume_job("real-image",true)?.summary.success,1);
        let verification=index.verify_assets()?;
        assert_eq!((verification.checked,verification.invalid),(1,1));
        assert_eq!(index.summary("real-image")?.pending,1);
        assert_eq!(index.summary("reuse")?.pending,1);
        let connection=index.connection()?;
        let remaining:i64=connection.query_row("SELECT images FROM output_stats WHERE id=1",[],|row|row.get(0))?;
        assert_eq!(remaining,0);
        drop(connection);
        index.begin_item("real-image",&source_id)?;
        index.prepare_output_with_sha256("real-image",&source_id,&row,&[PathBuf::from(&row.filename)],&checksum)?;
        std::fs::copy(&source,output.join(&row.filename))?;
        index.commit_row("real-image",&row,bytes.len() as u64)?;
        index.set_job_state("real-image","completed")?;
        index.mark_coverage_complete()?;
        eprintln!("实际影像索引验证目录：{}",output.display());
        Ok(())
    }

    #[test]
    #[ignore = "需要实际下载的 Mapillary JPEG 及对应 metadata.json"]
    fn download_index_real_output_ownership_and_required_file_failure() -> Result<()> {
        let (source,metadata)=real_input()?;
        let source_id=metadata["id"].as_str().map(str::to_string).or_else(||metadata["id"].as_u64().map(|id|id.to_string()))
            .ok_or_else(||anyhow!("真实元信息缺少影像 ID"))?;
        let output=workspace("ownership")?;
        let config=JobConfig { provider:"mapillary".to_string(),output_dir:output.to_string_lossy().to_string(),jpeg_quality:95,..JobConfig::default() };
        let ids=vec![source_id.clone()];
        let index=DownloadIndex::open(&output)?;
        index.create_job("owner",&config,&ids)?;
        index.set_job_state("owner","running")?;
        index.begin_item("owner",&source_id)?;
        let (width,height)=image::image_dimensions(&source)?;
        let mut row=ManifestRow::status_for_provider("mapillary",&source_id,"success",0,"");
        row.filename=format!("{source_id}.jpg");
        row.width=width.to_string();
        row.height=height.to_string();
        let bytes=std::fs::read(&source)?;
        let checksum=format!("{:x}",Sha256::digest(&bytes));
        index.prepare_output_with_sha256("owner",&source_id,&row,&[PathBuf::from(&row.filename)],&checksum)?;
        std::fs::copy(&source,output.join(&row.filename))?;
        assert_eq!(index.commit_row("owner",&row,bytes.len() as u64)?.status,"success");
        index.set_job_state("owner","completed")?;
        let mut changed=config.clone();
        changed.jpeg_quality=90;
        index.create_job("different-spec",&changed,&ids)?;
        index.set_job_state("different-spec","running")?;
        index.begin_item("different-spec",&source_id)?;
        assert!(index.prepare_output_with_sha256("different-spec",&source_id,&row,&[PathBuf::from(&row.filename)],&checksum).is_err());
        assert_eq!(index.summary("owner")?.success,1);
        assert_eq!(std::fs::read(output.join(&row.filename))?,bytes);
        let unknown=output.join("unregistered.jpg");
        std::fs::copy(&source,&unknown)?;
        let mut unknown_row=row.clone();
        unknown_row.filename="unregistered.jpg".to_string();
        assert!(index.prepare_output_with_sha256("different-spec",&source_id,&unknown_row,&[PathBuf::from(&unknown_row.filename)],&checksum).is_err());
        let mut replacing=config.clone();
        replacing.overwrite=true;
        index.create_job("replacement",&replacing,&ids)?;
        index.set_job_state("replacement","running")?;
        index.begin_item("replacement",&source_id)?;
        index.prepare_output_with_sha256("replacement",&source_id,&row,&[PathBuf::from(&row.filename)],&checksum)?;
        assert_eq!(index.summary("owner")?.pending,1);
        std::fs::copy(&source,output.join(&row.filename))?;
        assert_eq!(index.commit_row("replacement",&row,bytes.len() as u64)?.status,"success");
        assert_eq!(index.reuse_assets("owner")?,1);
        assert_eq!(index.summary("owner")?.exists,1);
        let partial_output=output.join("partial");
        let partial_index=DownloadIndex::open(&partial_output)?;
        let mut partial_config=config.clone();
        partial_config.output_dir=partial_output.to_string_lossy().to_string();
        partial_index.create_job("required-metadata",&partial_config,&ids)?;
        partial_index.set_job_state("required-metadata","running")?;
        partial_index.begin_item("required-metadata",&source_id)?;
        let mut metadata_row=row.clone();
        metadata_row.filename="metadata-required.jpg".to_string();
        let paths=[PathBuf::from(&metadata_row.filename),PathBuf::from("metadata-required.jpg.metadata.json")];
        partial_index.prepare_output_with_sha256("required-metadata",&source_id,&metadata_row,&paths,&checksum)?;
        std::fs::copy(&source,partial_output.join(&metadata_row.filename))?;
        let failed=partial_index.commit_row("required-metadata",&metadata_row,bytes.len() as u64)?;
        assert_eq!(failed.status,"failed");
        assert_eq!(partial_index.summary("required-metadata")?.failed,1);
        assert_eq!(partial_index.summary("required-metadata")?.bytes_written,0);
        let connection=partial_index.connection()?;
        let images:i64=connection.query_row("SELECT images FROM output_stats WHERE id=1",[],|row|row.get(0))?;
        let complete:bool=connection.query_row("SELECT complete FROM assets WHERE filename=?1",[&metadata_row.filename],|row|row.get(0))?;
        assert_eq!(images,1);
        assert!(!complete);
        drop(connection);
        partial_index.resume_job("required-metadata",true)?;
        assert_eq!(partial_index.reuse_assets("required-metadata")?,0);
        partial_index.begin_item("required-metadata",&source_id)?;
        partial_index.prepare_output_with_sha256("required-metadata",&source_id,&metadata_row,&paths,&checksum)?;
        Ok(())
    }
}
