//! JPEG encoding of prepared panoramas.

use super::*;

pub(crate) struct EncodedPanorama {
    pub(crate) bytes: Vec<u8>,
    pub(crate) width: u32,
    pub(crate) height: u32,
}

pub(crate) fn encode_panorama(canvas: RgbImage, jpeg_quality: u8) -> Result<EncodedPanorama> {
    let (width, height) = canvas.dimensions();
    let mut bytes = Vec::new();
    let mut encoder = jpeg_encoder::Encoder::new(&mut bytes, jpeg_quality.clamp(50, 100));
    // Preserve the 4:4:4 chroma resolution used by the previous encoder at every quality.
    encoder.set_sampling_factor(jpeg_encoder::SamplingFactor::F_1_1);
    encoder.encode(
        canvas.as_raw(),
        width.try_into().context("image width exceeds JPEG limits")?,
        height.try_into().context("image height exceeds JPEG limits")?,
        jpeg_encoder::ColorType::Rgb,
    )?;
    Ok(EncodedPanorama { bytes, width, height })
}
