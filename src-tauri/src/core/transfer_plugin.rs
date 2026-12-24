use super::transfer_assets::{checked_body, AcquiredPart, AcquiredPayload, AcquiredTransfer};
use super::transfer_execution::{cancelled, wait_or_cancel};
use super::transfer_plan::TransferPlan;
use super::transfer_stage::StageFailure;
use anyhow::{ensure, Context, Result};
use image::{ImageFormat, ImageReader};
use serde::Deserialize;
use serde_json::{Map, Value};
use std::collections::HashSet;
use std::fs::File;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use tokio::io::AsyncReadExt;
use tokio::sync::watch;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PluginAssets {
    directory: PathBuf,
    files: Vec<String>,
    #[serde(default)]
    metadata: Map<String, Value>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PluginError {
    category: String,
    message: String,
    #[serde(default)]
    retryable: bool,
}

impl TransferPlan {
    pub(super) fn plugin_content_type(&self) -> Option<&str> {
        let expected = &self.document()["verify"]["contentType"];
        match expected.as_array() {
            Some(types) if types.len() == 1 => types[0].as_str(),
            _ => expected.as_str(),
        }
    }
}

impl PluginError {
    pub(super) fn failure(self, variables: Map<String, Value>) -> StageFailure {
        StageFailure {
            code: "failed".into(),
            category: self.category,
            message: Some(self.message),
            retryable: self.retryable,
            http_status: None,
            variables,
        }
    }
}

struct StagingDirectory {
    _handle: File,
    #[cfg(windows)]
    path: PathBuf,
}

impl StagingDirectory {
    fn open(output: &Path, directory: &Path) -> Result<Self> {
        let root = output.canonicalize()?;
        ensure!(
            directory.is_absolute()
                && directory
                    .parent()
                    .context("missing staging parent")?
                    .canonicalize()?
                    == root,
            "source.acquire requires a staging directory inside the output directory"
        );
        let name = directory
            .file_name()
            .and_then(|value| value.to_str())
            .context("missing staging directory name")?;
        ensure!(
            name.strip_prefix(".panoone-acquire-")
                .is_some_and(|suffix| {
                    !suffix.is_empty() && suffix.bytes().all(|value| value.is_ascii_alphanumeric())
                }),
            "invalid source.acquire staging directory"
        );
        let path = root.join(name);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            let handle = File::options()
                .read(true)
                .custom_flags(libc::O_DIRECTORY | libc::O_NOFOLLOW)
                .open(path)?;
            Ok(Self { _handle: handle })
        }
        #[cfg(windows)]
        {
            use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
            use windows::Win32::Storage::FileSystem::{
                FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS,
                FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
            };
            // 在读取文件期间保持目录句柄打开，禁止其他进程重命名或替换该目录。
            let handle = File::options()
                .read(true)
                .share_mode(FILE_SHARE_READ.0)
                .custom_flags(FILE_FLAG_BACKUP_SEMANTICS.0 | FILE_FLAG_OPEN_REPARSE_POINT.0)
                .open(&path)?;
            let metadata = handle.metadata()?;
            ensure!(
                metadata.is_dir()
                    && metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT.0 == 0,
                "invalid source.acquire staging directory"
            );
            Ok(Self {
                _handle: handle,
                path,
            })
        }
    }

    #[cfg(unix)]
    fn open_file(&self, name: &str) -> Result<File> {
        use rustix::fs::{openat, Mode, OFlags};
        use std::os::unix::fs::MetadataExt;
        let handle = openat(
            &self._handle,
            name,
            OFlags::RDONLY | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
            Mode::empty(),
        )?;
        let file = File::from(handle);
        let metadata = file.metadata()?;
        ensure!(
            metadata.is_file() && metadata.nlink() == 1,
            "source.acquire requires a regular file without links"
        );
        Ok(file)
    }

    #[cfg(windows)]
    fn open_file(&self, name: &str) -> Result<File> {
        use std::os::windows::{fs::OpenOptionsExt, io::AsRawHandle};
        use windows::Win32::Foundation::HANDLE;
        use windows::Win32::Storage::FileSystem::{
            GetFileInformationByHandle, BY_HANDLE_FILE_INFORMATION, FILE_ATTRIBUTE_REPARSE_POINT,
            FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
        };
        let file = File::options()
            .read(true)
            .share_mode(FILE_SHARE_READ.0)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT.0)
            .open(self.path.join(name))?;
        let mut info = BY_HANDLE_FILE_INFORMATION::default();
        // 调用期间 file 保持有效，info 提供独占的可写存储空间。
        unsafe { GetFileInformationByHandle(HANDLE(file.as_raw_handle()), &mut info)? };
        ensure!(
            file.metadata()?.is_file()
                && info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT.0 == 0
                && info.nNumberOfLinks == 1,
            "source.acquire requires a regular file without links"
        );
        Ok(file)
    }
}

impl PluginAssets {
    async fn read(
        &self,
        plan: &TransferPlan,
        output: &Path,
        limit: usize,
    ) -> Result<AcquiredPayload> {
        ensure!(
            (1..=64).contains(&self.files.len()),
            "source.acquire requires 1 to 64 files"
        );
        let single = self.files.len() == 1;
        ensure!(
            single || plan.document()["existing"].get("rendered").is_none(),
            "existing.rendered requires a single source.acquire image"
        );
        let image_asset = plan.document()["asset"]["kind"]
            .as_str()
            .is_some_and(|kind| kind == "image" || kind.starts_with("image/"));
        let mut has_image = false;
        let directory = StagingDirectory::open(output, &self.directory)?;
        let mut remaining = limit as u64;
        let mut seen = HashSet::new();
        let mut parts = Vec::with_capacity(self.files.len());
        for name in &self.files {
            ensure!(
                !name.is_empty()
                    && !name.ends_with(['.', ' '])
                    && !name.contains(['/', '\\', ':'])
                    && !name.chars().any(char::is_control)
                    && seen.insert(name.to_lowercase()),
                "invalid or duplicate source.acquire filename"
            );
            let file = directory.open_file(name)?;
            let size = file.metadata()?.len();
            ensure!(
                size > 0 && size <= remaining,
                "invalid source.acquire file size"
            );
            let mut bytes = Vec::new();
            tokio::fs::File::from_std(file)
                .take(size.saturating_add(1))
                .read_to_end(&mut bytes)
                .await?;
            ensure!(
                bytes.len() as u64 == size,
                "source.acquire file changed during reading"
            );
            remaining -= size;
            let format = image::guess_format(&bytes).ok();
            if let Some(format @ (ImageFormat::Jpeg | ImageFormat::Png)) = format {
                ImageReader::with_format(Cursor::new(&bytes), format).into_dimensions()?;
                has_image = true;
            }
            let content_type = format.map(|format| format.to_mime_type()).or_else(|| {
                self.metadata
                    .get("contentType")
                    .filter(|_| single)?
                    .as_str()
            });
            ensure!(
                checked_body(plan, bytes.len(), content_type),
                "source.acquire file failed verification"
            );
            parts.push(AcquiredPart {
                name: (!single).then(|| name.clone()),
                content_type: content_type.map(str::to_owned),
                bytes,
            });
        }
        ensure!(
            !image_asset || has_image,
            "source.acquire did not return a readable JPEG or PNG image"
        );
        if single {
            return Ok(AcquiredPayload::Single(parts.remove(0)));
        }
        Ok(AcquiredPayload::Multi(parts))
    }

    pub(super) async fn receive(
        self,
        plan: &TransferPlan,
        output: &Path,
        limit: usize,
        mut variables: Map<String, Value>,
        mut cancel: watch::Receiver<bool>,
    ) -> Result<AcquiredTransfer, StageFailure> {
        match wait_or_cancel(self.read(plan, output, limit), &mut cancel).await {
            None => Err(cancelled().with_variables(variables)),
            Some(Err(error)) => Err(PluginError {
                category: "invalid_data".into(),
                message: error.to_string(),
                retryable: false,
            }
            .failure(variables)),
            Some(Ok(payload)) => {
                variables.insert("pluginMetadata".into(), Value::Object(self.metadata));
                Ok(AcquiredTransfer { payload, variables })
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::transfer_manifest::ManifestRecord;
    use super::super::transfer_output::OutputIdentity;
    use super::*;
    use std::fs;

    #[tokio::test]
    async fn verifies_staged_files_before_postprocessing() -> Result<()> {
        let project = Path::new(env!("CARGO_MANIFEST_DIR"));
        let root = project
            .join("../.integration")
            .join(format!("acquire-{}", uuid::Uuid::new_v4()));
        let directory = root.join(".panoone-acquire-assets");
        fs::create_dir_all(&directory)?;
        let size = fs::copy(project.join("icons/icon.png"), directory.join("icon.png"))? as usize;
        let plan = TransferPlan::parse(
            br#"{
                "planVersion":1,"asset":{"kind":"image"},"stages":[],
                "fetch":{"strategy":"plugin"},"verify":{"contentType":"image/png"},
                "postprocess":[{"op":"encode","format":"jpeg","quality":"var.pluginMetadata.quality"}]
            }"#,
        )?;
        let mut assets = PluginAssets {
            directory: directory.clone(),
            files: vec!["icon.png".to_owned()],
            metadata: Map::from_iter([("quality".into(), Value::from(90))]),
        };
        assert!(assets.read(&plan, &root, size - 1).await.is_err());
        assert!(assets.read(&plan, project, size).await.is_err());
        for name in [
            "../icon.png",
            "nested/icon.png",
            "nested\\icon.png",
            "icon.png:part",
        ] {
            assets.files[0] = name.to_owned();
            assert!(assets.read(&plan, &root, size).await.is_err());
        }
        assets.files[0] = "icon.png".to_owned();
        let (cancel, signal) = watch::channel(false);
        let png = TransferPlan::parse(
            br#"{
                "planVersion":1,"asset":{"kind":"image"},"stages":[],
                "fetch":{"strategy":"plugin"},"verify":{"contentType":["image/png"]},
                "output":{"template":"'{source_id}.jpg'"},
                "existing":{"rendered":{"sizeCheck":"file.width > 0 && file.height > 0"}}
            }"#,
        )?;
        let record = ManifestRecord {
            identity: OutputIdentity {
                source: "localphotos",
                legacy_provider: None,
                record_id: "icon",
            },
            key: "localphotos/icon",
        };
        let context = serde_json::json!({});
        let original = AcquiredTransfer {
            variables: Map::new(),
            payload: assets.read(&png, &root, size).await?,
        };
        let processed = png.postprocess(original, &context)?;
        let saved = png.publish(&record, &context, &root, processed)?;
        assert_eq!(saved.manifest.legacy.filename, "icon.png");
        let prepared = png.prepare_fetch(&context, Map::new(), &[])?.unwrap();
        let existing = png
            .existing_output(&record, &context, &root, &prepared)?
            .unwrap();
        assert_eq!(existing.manifest.legacy.status, "exists");
        assert_eq!(existing.manifest.legacy.filename, "icon.png");
        fs::remove_file(root.join("icon.png"))?;
        let acquired = assets
            .receive(&plan, &root, size, Map::new(), signal)
            .await
            .unwrap();
        let result = plan.postprocess(acquired, &context)?;
        assert_eq!(result.files.len(), 1);
        assert_eq!(
            result.files[0].part.content_type.as_deref(),
            Some("image/jpeg")
        );
        assert_eq!(
            image::load_from_memory(&result.files[0].part.bytes)?.width(),
            image::open(project.join("icons/icon.png"))?.width()
        );
        drop(cancel);
        fs::remove_file(directory.join("icon.png"))?;
        fs::remove_dir(directory)?;
        fs::remove_dir(root)?;
        Ok(())
    }
}
