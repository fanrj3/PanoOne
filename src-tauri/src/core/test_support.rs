//! Fixtures shared by the core unit tests: synthetic panorama metadata and
//! temporary output directories/JPEGs.

use super::*;

pub(crate) fn metadata() -> PanoramaMetadata {
    PanoramaMetadata {
        source: SourceMetadata::default(),
        panoid: "XoqMpBltkgKHqLEhej0Rsg".to_string(),
        lat: 35.681236,
        lon: 139.767125,
        heading: 180,
        year: 2024,
        month: 8,
        width: 4096,
        height: 2048,
        depth_map: None,
    }
}

pub(crate) fn temp_dir(name: &str) -> PathBuf {
    let path = std::env::temp_dir().join(format!(
        "panoon-core-test-{}-{}",
        name,
        Utc::now().timestamp_nanos_opt().unwrap_or_default()
    ));
    fs::create_dir_all(&path).unwrap();
    path
}

pub(crate) fn manifest_metadata(panoid: &str, width: u32, height: u32) -> PanoramaMetadata {
    let mut metadata = metadata();
    metadata.panoid = panoid.to_string();
    metadata.width = width;
    metadata.height = height;
    metadata
}

pub(crate) fn write_test_jpeg(path: &Path, width: u32, height: u32, solid: bool) {
    let mut image = RgbImage::new(width, height);
    for y in 0..height {
        for x in 0..width {
            let pixel = if solid {
                image::Rgb([128, 128, 128])
            } else {
                image::Rgb([(x % 251) as u8, (y % 241) as u8, ((x + y) % 239) as u8])
            };
            image.put_pixel(x, y, pixel);
        }
    }
    let mut bytes = Vec::new();
    let mut encoder = JpegEncoder::new_with_quality(&mut bytes, 90);
    encoder
        .encode_image(&DynamicImage::ImageRgb8(image))
        .unwrap();
    fs::write(path, bytes).unwrap();
}
