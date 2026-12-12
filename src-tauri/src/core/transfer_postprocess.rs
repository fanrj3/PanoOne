//! Built-in asset post-processing before the controller takes ownership.

use super::image_geometry::output_dimensions;
use super::jpeg_metadata::{inject_panorama_metadata, PanoramaMetadataOptions};
use super::transfer_assets::{AcquiredPart, AcquiredPayload, AcquiredTransfer};
use super::transfer_execution::{
    cancelled, wait_or_cancel, StageExecutor, StageResponse, TransportFailure,
};
use super::transfer_plan::TransferPlan;
use super::transfer_stage::{bindings, StageFailure, StageRequest};
use anyhow::{bail, ensure, Context, Result};
use image::{codecs::jpeg::JpegEncoder, imageops, DynamicImage, ImageFormat, ImageReader};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use std::{future::Future, io::Cursor};
use tokio::sync::watch;

#[derive(Debug)]
pub struct ProcessedFile {
    pub part: AcquiredPart,
    pub dimensions: Option<(u32, u32)>,
    pub sha256: Option<String>,
}

#[derive(Debug)]
pub struct ProcessedTransfer {
    pub files: Vec<ProcessedFile>,
    pub variables: Map<String, Value>,
    pub controller_postprocessors: Vec<String>,
}

enum ImageStep {
    Resize {
        within: bool,
        size: Option<(u32, u32)>,
    },
    Encode {
        format: ImageFormat,
        quality: u8,
    },
    Embed {
        source_id: String,
        creator: String,
        image_number: u32,
        options: PanoramaMetadataOptions,
    },
}

const DEFAULT_JPEG_QUALITY: u8 = 80;

fn optional_dimension(value: Value) -> Result<Option<u32>> {
    if value.is_null() || value.as_f64() == Some(0.0) {
        return Ok(None);
    }
    let value = value.as_f64().context("resize dimension must be numeric")?;
    ensure!(
        value > 0.0 && value <= f64::from(u32::MAX) && value.fract() == 0.0,
        "resize dimension must be a positive integer"
    );
    Ok(Some(value as u32))
}

struct Postprocess {
    image_steps: Vec<ImageStep>,
    checksum: bool,
    controller: Vec<String>,
}

impl Postprocess {
    fn evaluate(plan: &TransferPlan, context: &Value) -> Result<Self> {
        let mut result = Self {
            image_steps: Vec::new(),
            checksum: false,
            controller: Vec::new(),
        };
        let Some(steps) = plan.document()["postprocess"].as_array() else {
            return Ok(result);
        };
        for (index, step) in steps.iter().enumerate() {
            let path = format!("/postprocess/{index}");
            let operation = match step["op"].as_str().unwrap() {
                "resize" => {
                    let width =
                        optional_dimension(plan.evaluate(&format!("{path}/width"), context)?)?;
                    let height =
                        optional_dimension(plan.evaluate(&format!("{path}/height"), context)?)?;
                    ImageStep::Resize {
                        within: step["mode"] == "within",
                        size: width.zip(height),
                    }
                }
                "encode" => {
                    let format = if step["format"] == "png" {
                        ImageFormat::Png
                    } else {
                        ImageFormat::Jpeg
                    };
                    let quality = if format == ImageFormat::Jpeg && step.get("quality").is_some() {
                        let value = plan.evaluate(&format!("{path}/quality"), context)?;
                        value
                            .as_f64()
                            .context("JPEG quality must be numeric")?
                            .clamp(50.0, 100.0) as u8
                    } else {
                        DEFAULT_JPEG_QUALITY
                    };
                    ImageStep::Encode { format, quality }
                }
                "embed" => {
                    let options = step
                        .get("options")
                        .map(|_| plan.evaluate(&format!("{path}/options"), context))
                        .transpose()?;
                    ImageStep::Embed {
                        source_id: plan.render(&format!("{path}/sourceId"), context)?,
                        creator: step["creator"].as_str().unwrap().to_owned(),
                        image_number: u32::try_from(step["imageNumber"].as_u64().unwrap_or(0))?,
                        options: options
                            .filter(|value| !value.is_null())
                            .map(serde_json::from_value)
                            .transpose()?
                            .unwrap_or_default(),
                    }
                }
                "checksum" => {
                    result.checksum = true;
                    continue;
                }
                "invoke" => {
                    result
                        .controller
                        .push(step["postprocessor"].as_str().unwrap().to_owned());
                    continue;
                }
                _ => unreachable!(),
            };
            result.image_steps.push(operation);
        }
        Ok(result)
    }
}

struct ImageFile {
    part: AcquiredPart,
    pixels: Option<DynamicImage>,
    format: Option<ImageFormat>,
    dimensions: Option<(u32, u32)>,
}

impl ImageFile {
    fn new(part: AcquiredPart) -> Self {
        let format = image::guess_format(&part.bytes).ok();
        Self {
            part,
            pixels: None,
            format,
            dimensions: None,
        }
    }

    fn from_tiles(pixels: DynamicImage) -> Self {
        Self {
            part: AcquiredPart {
                name: None,
                content_type: None,
                bytes: Vec::new(),
            },
            dimensions: Some((pixels.width(), pixels.height())),
            pixels: Some(pixels),
            format: Some(ImageFormat::Png),
        }
    }

    fn decode(&mut self) -> Result<DynamicImage> {
        if let Some(pixels) = self.pixels.take() {
            return Ok(pixels);
        }
        let image = image::load_from_memory(&self.part.bytes)?;
        self.dimensions = Some((image.width(), image.height()));
        Ok(image)
    }

    fn encode(&mut self, format: ImageFormat, quality: u8) -> Result<()> {
        let pixels = self.decode()?;
        let mut output = Cursor::new(Vec::new());
        if format == ImageFormat::Jpeg {
            JpegEncoder::new_with_quality(&mut output, quality).encode_image(&pixels)?;
        } else {
            pixels.write_to(&mut output, format)?;
        }
        self.part.bytes = output.into_inner();
        self.part.content_type = Some(format.to_mime_type().to_owned());
        self.format = Some(format);
        Ok(())
    }

    fn apply(&mut self, step: &ImageStep) -> Result<()> {
        match step {
            ImageStep::Resize {
                size: Some((width, height)),
                within,
            } => {
                let pixels = self.decode()?;
                let actual = (pixels.width(), pixels.height());
                let target = if *within {
                    output_dimensions(actual.0, actual.1, Some(*width), Some(*height))
                } else {
                    (*width, *height)
                };
                if target == actual {
                    if self.part.bytes.is_empty() {
                        self.pixels = Some(pixels);
                    }
                    return Ok(());
                }
                super::config::checked_image_memory_mib(
                    actual.0,
                    actual.1,
                    Some(target.0),
                    Some(target.1),
                    0,
                )?;
                let filter = imageops::FilterType::Lanczos3;
                let resized = if *within {
                    pixels.resize_exact(target.0, target.1, filter)
                } else {
                    DynamicImage::ImageRgba8(imageops::resize(&pixels, target.0, target.1, filter))
                };
                self.part.bytes = Vec::new();
                self.pixels = Some(resized);
                self.dimensions = Some(target);
            }
            ImageStep::Resize { size: None, .. } => {}
            ImageStep::Encode { format, quality } => self.encode(*format, *quality)?,
            ImageStep::Embed {
                source_id,
                creator,
                image_number,
                options,
            } => {
                if options.is_empty() {
                    return Ok(());
                }
                ensure!(
                    self.format == Some(ImageFormat::Jpeg),
                    "GPano/EXIF embedding requires JPEG"
                );
                if self.pixels.is_some() {
                    self.encode(ImageFormat::Jpeg, DEFAULT_JPEG_QUALITY)?;
                }
                let dimensions = match self.dimensions {
                    Some(dimensions) => dimensions,
                    None => {
                        ImageReader::with_format(Cursor::new(&self.part.bytes), ImageFormat::Jpeg)
                            .into_dimensions()?
                    }
                };
                self.dimensions = Some(dimensions);
                if let Some(bytes) = inject_panorama_metadata(
                    &self.part.bytes,
                    source_id,
                    creator,
                    *image_number,
                    dimensions.0,
                    dimensions.1,
                    options,
                ) {
                    self.part.bytes = bytes;
                }
            }
        }
        Ok(())
    }

    fn finish(mut self, steps: &[ImageStep], checksum: bool) -> Result<ProcessedFile> {
        for step in steps {
            self.apply(step)?;
        }
        if self.pixels.is_some() {
            self.encode(
                self.format.context("missing image format for output")?,
                DEFAULT_JPEG_QUALITY,
            )?;
        }
        if let Some(format @ (ImageFormat::Jpeg | ImageFormat::Png)) = self.format {
            if self.dimensions.is_none() {
                self.dimensions = ImageReader::with_format(Cursor::new(&self.part.bytes), format)
                    .into_dimensions()
                    .ok();
            }
        }
        let digest = checksum.then(|| format!("{:x}", Sha256::digest(&self.part.bytes)));
        Ok(ProcessedFile {
            part: self.part,
            dimensions: self.dimensions,
            sha256: digest,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Rgb, RgbImage};
    use serde_json::json;

    #[tokio::test]
    async fn executes_tile_postprocessing_with_legacy_panorama_pixels_and_metadata() {
        let plan = TransferPlan::parse(
            br#"{
          "planVersion":1,"asset":{"kind":"image"},"stages":[],
          "fetch":{"strategy":"tiles","urlTemplate":"https://assets.example.test/{x}/{y}",
            "tileWidth":8,"tileHeight":4,"cols":"1","rows":"1","missingTile":"fail"},
          "postprocess":[
            {"op":"resize","mode":"panorama","width":"settings.width","height":"settings.height"},
            {"op":"encode","format":"jpeg","quality":"settings.quality"},
            {"op":"embed","profile":"gpano-exif","sourceId":"{record.id}","creator":"Archive",
             "options":"settings.options"},
            {"op":"checksum"}]
        }"#,
        )
        .unwrap();
        let pixels = RgbImage::from_fn(8, 4, |x, y| Rgb([x as u8 * 12, y as u8 * 24, 90]));
        let mut tile = Cursor::new(Vec::new());
        DynamicImage::ImageRgb8(pixels.clone())
            .write_to(&mut tile, ImageFormat::Png)
            .unwrap();
        let (_sender, cancel) = watch::channel(false);
        let result = StageExecutor::new(Default::default())
            .execute(
                &plan,
                &json!({"record":{"id":"a"},"settings":{
                    "width":5, "height":3, "quality":90, "options":{"panoId":false}
                }}),
                &["assets.example.test".into()],
                cancel,
                |_| {
                    std::future::ready(Ok(StageResponse {
                        status: 200,
                        bytes: tile.get_ref().clone(),
                        content_type: Some("image/png".into()),
                        retry_after: None,
                    }))
                },
            )
            .await
            .unwrap()
            .unwrap();
        let output = &result.files[0];
        assert_eq!(output.dimensions, Some((5, 3)));
        assert_eq!(output.part.content_type.as_deref(), Some("image/jpeg"));
        let legacy_pixels = DynamicImage::ImageRgba8(imageops::resize(
            &DynamicImage::ImageRgb8(pixels),
            5,
            3,
            imageops::FilterType::Lanczos3,
        ));
        let mut legacy = Vec::new();
        JpegEncoder::new_with_quality(&mut legacy, 90)
            .encode_image(&legacy_pixels)
            .unwrap();
        let options = PanoramaMetadataOptions {
            pano_id: false,
            ..PanoramaMetadataOptions::default()
        };
        let expected =
            inject_panorama_metadata(&legacy, "a", "Archive", 0, 5, 3, &options).unwrap();
        assert_eq!(
            output.sha256.as_deref(),
            Some(format!("{:x}", Sha256::digest(&expected)).as_str())
        );
        assert_eq!(output.part.bytes, expected);
    }

    #[test]
    fn keeps_sidecar_bytes_and_returns_controller_steps() {
        let plan = TransferPlan::parse(br#"{
          "planVersion":1,"asset":{"kind":"depth"},"stages":[],
          "fetch":{"strategy":"multi","parts":[{"name":"depth.raw","url":"https://assets.example.test/depth"}]},
          "postprocess":[{"op":"checksum"},{"op":"invoke","postprocessor":"test.depth:decode","where":"controller"}]
        }"#).unwrap();
        let raw = AcquiredPart {
            name: Some("depth.raw".into()),
            content_type: None,
            bytes: b"abc".to_vec(),
        };
        let result = plan
            .postprocess(
                AcquiredTransfer {
                    payload: AcquiredPayload::Multi(vec![raw]),
                    variables: Map::new(),
                },
                &json!({}),
            )
            .unwrap();
        assert_eq!(result.controller_postprocessors, ["test.depth:decode"]);
        assert_eq!(result.files[0].part.bytes, b"abc");
        assert_eq!(
            result.files[0].sha256.as_deref(),
            Some("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad")
        );
    }
}

impl TransferPlan {
    pub fn postprocess(
        &self,
        acquired: AcquiredTransfer,
        context: &Value,
    ) -> Result<ProcessedTransfer> {
        let steps = Postprocess::evaluate(self, &bindings(context, &acquired.variables, None))?;
        steps.run(acquired)
    }
}

impl Postprocess {
    fn run(self, acquired: AcquiredTransfer) -> Result<ProcessedTransfer> {
        let AcquiredTransfer { payload, variables } = acquired;
        let files = match payload {
            AcquiredPayload::Single(part) => {
                vec![ImageFile::new(part).finish(&self.image_steps, self.checksum)?]
            }
            AcquiredPayload::Tiles(tiles) => {
                let _memory = tiles._memory_permit;
                vec![ImageFile::from_tiles(DynamicImage::ImageRgb8(tiles.image))
                    .finish(&self.image_steps, self.checksum)?]
            }
            AcquiredPayload::Multi(parts) => parts
                .into_iter()
                .map(|part| {
                    let file = ImageFile::new(part);
                    let image_steps = if file
                        .part
                        .content_type
                        .as_deref()
                        .is_some_and(|mime| mime.starts_with("image/"))
                        || file.format.is_some()
                    {
                        self.image_steps.as_slice()
                    } else {
                        &[]
                    };
                    file.finish(image_steps, self.checksum)
                })
                .collect::<Result<Vec<_>>>()?,
            AcquiredPayload::Plugin => {
                bail!("source.acquire must supply an asset before post-processing")
            }
        };
        Ok(ProcessedTransfer {
            files,
            variables,
            controller_postprocessors: self.controller,
        })
    }
}

impl StageExecutor {
    /// Acquire an asset and run its built-in steps on a blocking thread.
    pub async fn execute<F, Reply>(
        &self,
        plan: &TransferPlan,
        context: &Value,
        hosts: &[String],
        cancel: watch::Receiver<bool>,
        transport: F,
    ) -> Result<Result<ProcessedTransfer, StageFailure>>
    where
        F: Fn(StageRequest) -> Reply,
        Reply: Future<Output = Result<StageResponse, TransportFailure>>,
    {
        self.execute_with_resume(plan, context, hosts, cancel, None, transport)
            .await
    }

    pub(super) async fn execute_with_resume<F, Reply>(
        &self,
        plan: &TransferPlan,
        context: &Value,
        hosts: &[String],
        cancel: watch::Receiver<bool>,
        resume_variant: Option<&str>,
        transport: F,
    ) -> Result<Result<ProcessedTransfer, StageFailure>>
    where
        F: Fn(StageRequest) -> Reply,
        Reply: Future<Output = Result<StageResponse, TransportFailure>>,
    {
        let acquired = match self
            .acquire_with_resume(
                plan,
                context,
                hosts,
                cancel.clone(),
                resume_variant,
                transport,
            )
            .await?
        {
            Ok(acquired) => acquired,
            Err(failure) => return Ok(Err(failure)),
        };
        plan.postprocess_async(acquired, context, cancel).await
    }
}

impl TransferPlan {
    pub(super) async fn postprocess_async(
        &self,
        acquired: AcquiredTransfer,
        context: &Value,
        mut cancel: watch::Receiver<bool>,
    ) -> Result<Result<ProcessedTransfer, StageFailure>> {
        let steps = Postprocess::evaluate(self, &bindings(context, &acquired.variables, None))?;
        let processing =
            async move { tokio::task::spawn_blocking(move || steps.run(acquired)).await };
        match wait_or_cancel(processing, &mut cancel).await {
            Some(result) => result
                .context("transfer post-processing task failed")?
                .map(Ok),
            None => Ok(Err(cancelled())),
        }
    }
}
