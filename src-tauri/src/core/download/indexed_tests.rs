use super::*;
use chrono::Datelike;
use rusqlite::{params, Connection, OpenFlags};
use sha2::{Digest, Sha256};

struct RealLegacyProject {
    output: PathBuf,
    config: JobConfig,
    job_id: String,
    rows: Vec<ManifestRow>,
    metadata: Vec<Value>,
    selected: usize,
}

fn real_legacy_project(name: &str, selected: usize) -> Result<RealLegacyProject> {
    let repository=Path::new(env!("CARGO_MANIFEST_DIR")).parent().context("缺少项目目录")?;
    let sources=repository.join(".integration/acceptance/mapillary/2048-0x0-q95");
    let output=repository.join(".integration/download-index-tests").join(format!("{name}-{}",uuid::Uuid::new_v4()));
    std::fs::create_dir_all(&output)?;
    let mut rows=Vec::new();
    let mut metadata=Vec::new();
    for source_id in ["1003182790398760","1000016098780998"] {
        let source=sources.join(format!("{source_id}.jpg"));
        let raw:Value=serde_json::from_reader(std::fs::File::open(sources.join(format!("{source_id}.jpg.metadata.json")))?)?;
        let saved_id=raw["id"].as_str().map(str::to_string).or_else(||raw["id"].as_u64().map(|id|id.to_string()))
            .context("真实元信息缺少影像 ID")?;
        assert_eq!(saved_id,source_id);
        let image=image::open(&source)?;
        let filename=format!("mapillary/2048-0x0-q95/survey_{source_id}.jpg");
        let destination=output.join(&filename);
        std::fs::create_dir_all(destination.parent().context("影像目标缺少父目录")?)?;
        std::fs::copy(&source,&destination)?;
        let mut row=ManifestRow::status_for_provider("mapillary",source_id,"success",0,"");
        row.filename=filename;
        row.width=image.width().to_string();
        row.height=image.height().to_string();
        let geometry=raw.get("computed_geometry").filter(|value|!value.is_null()).or_else(||raw.get("geometry"))
            .context("真实元信息缺少地理坐标")?;
        row.lon=geometry["coordinates"][0].as_f64().context("真实元信息缺少经度")?.to_string();
        row.lat=geometry["coordinates"][1].as_f64().context("真实元信息缺少纬度")?.to_string();
        row.image_type=if raw["is_pano"].as_bool().context("真实元信息缺少影像类型")? {"panorama"} else {"perspective"}.to_string();
        row.sequence_id=raw["sequence"].as_str().context("真实元信息缺少sequence")?.to_string();
        if let Some(captured)=raw["captured_at"].as_i64().and_then(chrono::DateTime::from_timestamp_millis) {
            row.captured_at=captured.to_rfc3339();
            row.year=captured.year().to_string();
            row.month=format!("{:02}",captured.month());
        }
        rows.push(row);
        metadata.push(raw);
    }
    let input=output.join("input.json");
    serde_json::to_writer(std::fs::File::create(&input)?,&metadata)?;
    let mut config=JobConfig {
        provider:"mapillary".to_string(),output_dir:output.to_string_lossy().to_string(),
        inline_panoids:rows[selected].panoid.clone(),naming_template:"survey_{panoid}.jpg".to_string(),
        jpeg_quality:95,workers:1,metadata_retries:1,tile_retries:1,request_timeout_secs:2,
        ..JobConfig::default()
    };
    config.mapillary.metadata_file=Some(input.to_string_lossy().to_string());
    let manifest=write_outputs(&output,&rows)?.0.context("缺少旧下载清单")?;
    let job_id=format!("{name}-original");
    for (position,row) in rows.iter().enumerate() {
        let mut saved_config=config.clone();
        saved_config.inline_panoids=row.panoid.clone();
        let saved_id=if position==selected {job_id.clone()} else {format!("{name}-history-{}",row.panoid)};
        let context=CheckpointContext {
            path:checkpoint_path(&output,&saved_id),job_id:saved_id,
            input_hash:checkpoint_input_hash(&saved_config,&[row.panoid.clone()]),
            config:saved_config,panoids:vec![row.panoid.clone()],created_at_millis:Utc::now().timestamp_millis(),
            last_written_completed:Mutex::new((0,Instant::now())),
        };
        write_download_checkpoint(&context,&[row.clone()],if position==selected {"interrupted"} else {"completed"},
            "done",Some(&manifest),None,None,None)?;
    }
    Ok(RealLegacyProject {output,config,job_id,rows,metadata,selected})
}

fn read_results(output: &Path) -> Result<Vec<ManifestRow>> {
    Ok(csv::Reader::from_path(output.join("download_manifest.csv"))?.deserialize::<ManifestRow>()
        .collect::<std::result::Result<Vec<_>,_>>()?)
}

fn read_index(output: &Path) -> Result<Connection> {
    let connection=Connection::open_with_flags(DownloadIndex::path(output),OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    connection.execute_batch("PRAGMA query_only=ON; PRAGMA temp_store=MEMORY;")?;
    Ok(connection)
}

async fn run_saved_project(project: &RealLegacyProject) -> Result<JobSnapshot> {
    let resumed=prepare_indexed_resume(project.config.clone(),Some(&project.job_id))?;
    assert_eq!(resumed.snapshot.id,project.job_id);
    let snapshot=Arc::new(Mutex::new(resumed.snapshot));
    pipeline::run_download_operation(resumed.config,Vec::new(),Arc::clone(&snapshot),
        Arc::new(AtomicBool::new(false)),Arc::new(DownloadPauseGate::default())).await?;
    let result=snapshot.lock().unwrap().clone();
    assert_eq!(result.id,project.job_id);
    assert_eq!(result.state,"completed");
    assert_eq!((result.total,result.completed,result.exists,result.restored_completed),(1,1,1,1));
    assert_eq!((result.run_completed,result.run_success,result.bytes_written),(0,0,0));
    Ok(result)
}

#[tokio::test]
#[ignore = "使用已下载的真实 JPEG 与元信息验证旧任务迁移"]
async fn download_index_real_legacy_subset_preserves_job_and_history() -> Result<()> {
    let project=real_legacy_project("legacy-subset",0)?;
    let original_files=project.rows.iter().map(|row| {
        let path=project.output.join(&row.filename);
        Ok((path.clone(),std::fs::read(&path)?,std::fs::metadata(&path)?.modified()?))
    }).collect::<Result<Vec<_>>>()?;
    let original:DownloadCheckpoint=serde_json::from_reader(std::fs::File::open(checkpoint_path(&project.output,&project.job_id))?)?;
    assert_eq!(original.schema_version,2);
    assert_eq!(original.completed,vec![project.rows[0].panoid.clone()]);
    assert_eq!(project.metadata.len(),2);
    run_saved_project(&project).await?;
    let mut other_config=project.config.clone();
    other_config.inline_panoids=project.rows[1].panoid.clone();
    let other_id="legacy-subset-another-task";
    let other_snapshot=Arc::new(Mutex::new(JobSnapshot::new(other_id.to_string(),1,other_config.output_dir.clone())));
    pipeline::run_download_operation(other_config,vec![project.rows[1].panoid.clone()],Arc::clone(&other_snapshot),
        Arc::new(AtomicBool::new(false)),Arc::new(DownloadPauseGate::default())).await?;
    {
        let result=other_snapshot.lock().unwrap();
        assert_eq!((result.id.as_str(),result.state.as_str()),(other_id,"completed"));
        assert_eq!((result.exists,result.run_completed,result.bytes_written),(1,0,0));
    }
    for _ in 0..2 { run_saved_project(&project).await?; }
    for (path,bytes,modified) in &original_files {
        assert_eq!(std::fs::read(path)?,*bytes);
        assert_eq!(std::fs::metadata(path)?.modified()?,*modified);
    }
    let connection=read_index(&project.output)?;
    let planned:i64=connection.query_row("SELECT COUNT(*) FROM items WHERE job_id=?1",[&project.job_id],|row|row.get(0))?;
    assert_eq!(planned,1);
    let id:String=connection.query_row("SELECT source_id FROM items WHERE job_id=?1",[&project.job_id],|row|row.get(0))?;
    assert_eq!(id,project.rows[0].panoid);
    let images:i64=connection.query_row("SELECT images FROM output_stats WHERE id=1",[],|row|row.get(0))?;
    assert_eq!(images,2);
    let results=read_results(&project.output)?;
    assert_eq!(results.len(),2);
    for original in &project.rows {
        let saved=results.iter().find(|row|row.panoid==original.panoid).context("输出清单缺少历史影像")?;
        assert_eq!(saved.filename,original.filename);
        assert_eq!(saved.status,"success");
        assert!(project.output.join(&saved.filename).is_file());
    }
    let checkpoint:Value=serde_json::from_reader(std::fs::File::open(checkpoint_path(&project.output,&project.job_id))?)?;
    assert_eq!(checkpoint["schemaVersion"],3);
    assert_eq!(checkpoint["jobId"],project.job_id);
    assert_eq!(checkpoint["counts"]["exists"],1);
    assert_eq!(checkpoint["state"],"completed");
    assert!(Path::new(checkpoint["outputs"]["manifestPath"].as_str().context("缺少清单路径")?).is_file());
    let summary_path=checkpoint["outputs"]["runSummaryPath"].as_str().context("缺少任务摘要路径")?;
    let summary:Value=serde_json::from_reader(std::fs::File::open(summary_path)?)?;
    assert_eq!(summary["schemaVersion"],2);
    assert_eq!(summary["taskId"],project.job_id);
    assert_eq!(summary["counts"]["existing"],1);
    drop(connection);
    let index=DownloadIndex::open(&project.output)?;
    index.mark_coverage_complete()?;
    let verification=index.verify_assets()?;
    assert_eq!((verification.checked,verification.valid,verification.invalid),(2,2,0));
    eprintln!("旧项目子集恢复验证目录：{}",project.output.display());
    Ok(())
}

#[tokio::test]
#[ignore = "使用真实 JPEG 验证失败记录修复与清单保存错误"]
async fn download_index_real_persistence_errors_and_resolved_retries() -> Result<()> {
    let project=real_legacy_project("persistence-retry",0)?;
    let row=&project.rows[project.selected];
    let target=project.output.join(&row.filename);
    let bytes=std::fs::read(&target)?;
    let hash=format!("{:x}",Sha256::digest(&bytes));
    let index=DownloadIndex::open(&project.output)?;
    index.create_job(&project.job_id,&project.config,&[row.panoid.clone()])?;
    index.set_input_metadata(&project.job_id,&row.panoid,&project.metadata[project.selected])?;
    index.set_job_state(&project.job_id,"running")?;
    import_legacy_downloads(&index,&project.job_id,&project.config,&[row.panoid.clone()])?;
    assert_eq!(index.reuse_assets(&project.job_id)?,1);
    let context=CheckpointContext {
        path:checkpoint_path(&project.output,&project.job_id),job_id:project.job_id.clone(),
        config:project.config.clone(),panoids:Vec::new(),input_hash:download_input_identity(&project.config)?,
        created_at_millis:index.job(&project.job_id)?.created_at_millis,
        last_written_completed:Mutex::new((0,Instant::now())),
    };
    std::fs::remove_file(&target)?;
    assert_eq!(index.verify_assets()?.invalid,1);
    index.begin_item(&project.job_id,&row.panoid)?;
    index.prepare_output_with_sha256(&project.job_id,&row.panoid,row,&[PathBuf::from(&row.filename)],&hash)?;
    let failed=index.commit_row(&project.job_id,row,bytes.len() as u64)?;
    assert_eq!(failed.status,"failed");
    assert_eq!(failed.failure_category,"output_validation");
    assert!(!failed.error.is_empty());
    assert_eq!(index.summary(&project.job_id)?.bytes_written,0);
    index.set_job_state(&project.job_id,"interrupted")?;
    let outputs=write_indexed_outputs(&index,&context,"interrupted")?;
    write_indexed_checkpoint(&index,&context,"interrupted","done",Some(&outputs))?;
    let failures:Vec<FailedRetryEntry>=serde_json::from_reader(std::fs::File::open(project.output.join("failed_retries.json"))?)?;
    assert_eq!(failures.len(),1);
    assert_eq!(failures[0].panoid,row.panoid);
    assert_eq!(failures[0].category,"output_validation");

    let resumed=index.resume_job(&project.job_id,true)?;
    assert_eq!((resumed.summary.pending,resumed.summary.failed),(1,0));
    index.begin_item(&project.job_id,&row.panoid)?;
    index.prepare_output_with_sha256(&project.job_id,&row.panoid,row,&[PathBuf::from(&row.filename)],&hash)?;
    std::fs::write(&target,&bytes)?;
    assert_eq!(index.commit_row(&project.job_id,row,bytes.len() as u64)?.status,"success");
    index.set_job_state(&project.job_id,"interrupted")?;
    drop(index);
    let modified=std::fs::metadata(&target)?.modified()?;

    let resumed=prepare_indexed_resume(project.config.clone(),Some(&project.job_id))?;
    let snapshot=Arc::new(Mutex::new(resumed.snapshot));
    pipeline::run_download_operation(resumed.config,Vec::new(),Arc::clone(&snapshot),
        Arc::new(AtomicBool::new(false)),Arc::new(DownloadPauseGate::default())).await?;
    {
        let result=snapshot.lock().unwrap();
        assert_eq!((result.id.as_str(),result.state.as_str()),(project.job_id.as_str(),"completed"));
        assert_eq!((result.completed,result.success,result.failed,result.run_completed),(1,1,0,0));
    }
    let remaining:Vec<FailedRetryEntry>=serde_json::from_reader(std::fs::File::open(project.output.join("failed_retries.json"))?)?;
    assert!(remaining.is_empty());
    assert!(std::fs::read_to_string(project.output.join("failed_panoids.txt"))?.is_empty());

    let manifest=project.output.join("download_manifest.csv");
    std::fs::remove_file(&manifest)?;
    std::fs::create_dir(&manifest)?;
    let resumed=prepare_indexed_resume(project.config.clone(),Some(&project.job_id))?;
    let blocked=Arc::new(Mutex::new(resumed.snapshot));
    let cancel=Arc::new(AtomicBool::new(false));
    let error=pipeline::run_download_operation(resumed.config,Vec::new(),Arc::clone(&blocked),
        Arc::clone(&cancel),Arc::new(DownloadPauseGate::default())).await.expect_err("清单路径已被目录占用");
    pipeline::finish_failed_download(&blocked,&cancel,error);
    {
        let result=blocked.lock().unwrap();
        assert_eq!((result.id.as_str(),result.state.as_str()),(project.job_id.as_str(),"failed"));
        assert!(result.manifest_path.is_none());
        assert!(!result.recent_errors.is_empty());
    }
    let checkpoint:Value=serde_json::from_reader(std::fs::File::open(checkpoint_path(&project.output,&project.job_id))?)?;
    assert_eq!(checkpoint["schemaVersion"],3);
    assert_eq!(checkpoint["state"],"failed");
    assert_eq!(checkpoint["jobId"],project.job_id);
    assert_eq!(DownloadIndex::load_job(&project.output,&project.job_id)?.summary.state,"failed");
    assert_eq!(std::fs::read(&target)?,bytes);
    assert_eq!(std::fs::metadata(&target)?.modified()?,modified);

    std::fs::remove_dir(&manifest)?;
    let resumed=prepare_indexed_resume(project.config.clone(),Some(&project.job_id))?;
    let snapshot=Arc::new(Mutex::new(resumed.snapshot));
    pipeline::run_download_operation(resumed.config,Vec::new(),Arc::clone(&snapshot),
        Arc::new(AtomicBool::new(false)),Arc::new(DownloadPauseGate::default())).await?;
    assert_eq!(snapshot.lock().unwrap().state,"completed");
    let results=read_results(&project.output)?;
    assert_eq!(results.len(),2);
    assert_eq!(results.iter().find(|saved|saved.panoid==row.panoid).context("缺少修复后的结果")?.status,"success");
    assert_eq!(std::fs::read(&target)?,bytes);
    assert_eq!(std::fs::metadata(&target)?.modified()?,modified);
    eprintln!("下载保存错误与修复验证目录：{}",project.output.display());
    Ok(())
}

#[tokio::test]
#[ignore = "使用已下载的真实 JPEG 验证缺失与损坏文件迁移"]
async fn download_index_real_legacy_invalid_history_keeps_valid_selection() -> Result<()> {
    for corrupt in [false,true] {
        let project=real_legacy_project(if corrupt {"legacy-corrupt"} else {"legacy-missing"},0)?;
        let invalid=&project.rows[1];
        let target=project.output.join(&invalid.filename);
        if corrupt {
            std::fs::OpenOptions::new().write(true).open(&target)?.set_len(32)?;
        } else {
            std::fs::remove_file(&target)?;
        }
        run_saved_project(&project).await?;
        let connection=read_index(&project.output)?;
        let images:i64=connection.query_row("SELECT images FROM output_stats WHERE id=1",[],|row|row.get(0))?;
        assert_eq!(images,1);
        let claim:String=connection.query_row("SELECT state FROM output_claims WHERE filename=?1",[&invalid.filename],|row|row.get(0))?;
        assert_eq!(claim,"repair");
        let error:String=connection.query_row("SELECT error FROM migration_errors WHERE provider='mapillary' AND source_id=?1",
            [&invalid.panoid],|row|row.get(0))?;
        assert!(!error.is_empty());
        let migration=format!("legacy:{}",download_spec_hash(&project.config)?);
        let (state,verified):(String,i64)=connection.query_row("SELECT state,verified FROM migrations WHERE name=?1",[migration],|row|Ok((row.get(0)?,row.get(1)?)))?;
        assert_eq!((state.as_str(),verified),("completed",1));
        let results=read_results(&project.output)?;
        assert_eq!(results.len(),2);
        let saved=results.iter().find(|row|row.panoid==invalid.panoid).context("缺少待修复的历史影像记录")?;
        assert_eq!(saved.status,"failed");
        assert!(!saved.error.is_empty());
        assert_eq!(results.iter().find(|row|row.panoid==project.rows[0].panoid).unwrap().status,"success");
        eprintln!("旧项目文件核验验证目录：{}",project.output.display());
    }
    Ok(())
}

#[tokio::test]
#[ignore = "使用已下载的真实 JPEG 验证迁移进度恢复"]
async fn download_index_real_legacy_cursor_resumes_queued_plan() -> Result<()> {
    let project=real_legacy_project("legacy-cursor",1)?;
    let migration=format!("legacy:{}",download_spec_hash(&project.config)?);
    let index=DownloadIndex::open(&project.output)?;
    let selected=&project.rows[project.selected];
    index.create_job(&project.job_id,&project.config,&[selected.panoid.clone()])?;
    index.set_input_metadata(&project.job_id,&selected.panoid,&project.metadata[project.selected])?;
    index.set_job_state(&project.job_id,"queued")?;
    let created=index.job(&project.job_id)?.created_at_millis;
    let first=&project.rows[0];
    index.import_legacy_result(first)?;
    let imported=index.import_verified_asset(first,&project.config)?;
    assert!(imported.verified);
    index.save_migration(&migration,"running","1",1)?;
    drop(index);
    std::fs::remove_file(project.config.mapillary.metadata_file.as_ref().context("缺少真实元信息路径")?)?;
    let before=DownloadIndex::load_job(&project.output,&project.job_id)?;
    assert_eq!(before.summary.state,"queued");
    assert_eq!(before.summary.pending,1);
    run_saved_project(&project).await?;
    let connection=read_index(&project.output)?;
    let (state,verified):(String,i64)=connection.query_row("SELECT state,verified FROM migrations WHERE name=?1",[&migration],|row|Ok((row.get(0)?,row.get(1)?)))?;
    assert_eq!((state.as_str(),verified),("completed",2));
    let created_after:i64=connection.query_row("SELECT created_at_millis FROM jobs WHERE job_id=?1",[&project.job_id],|row|row.get(0))?;
    assert_eq!(created_after,created);
    let selected_count:i64=connection.query_row("SELECT COUNT(*) FROM items WHERE job_id=?1 AND source_id=?2",params![project.job_id,selected.panoid],|row|row.get(0))?;
    assert_eq!(selected_count,1);
    let results=read_results(&project.output)?;
    assert_eq!(results.len(),2);
    assert!(results.iter().all(|row|row.status=="success"));
    let checkpoint:Value=serde_json::from_reader(std::fs::File::open(checkpoint_path(&project.output,&project.job_id))?)?;
    assert_eq!(checkpoint["createdAtMillis"],created);
    eprintln!("旧项目迁移进度恢复验证目录：{}",project.output.display());
    Ok(())
}
