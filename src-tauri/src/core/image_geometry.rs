pub(super) fn output_dimensions(
    width: u32,
    height: u32,
    resize_width: Option<u32>,
    resize_height: Option<u32>,
) -> (u32, u32) {
    let (Some(target_width), Some(target_height)) = (resize_width, resize_height) else {
        return (width, height);
    };
    if target_width == 0 || target_height == 0 || (width <= target_width && height <= target_height)
    {
        return (width, height);
    }
    let ratio = (f64::from(target_width) / f64::from(width))
        .min(f64::from(target_height) / f64::from(height));
    (
        (f64::from(width) * ratio).round().max(1.0) as u32,
        (f64::from(height) * ratio).round().max(1.0) as u32,
    )
}
