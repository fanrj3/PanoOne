//! Keep the native start HWND's outline aligned with its CSS clip. A transparent
//! WebView alone still leaves Windows' small rounded nonclient border behind.
use std::sync::Mutex;
use windows::{
    core::Error,
    Win32::{
        Foundation::{HWND, POINT, RECT},
        Graphics::Gdi::{ClientToScreen, CreatePolygonRgn, DeleteObject, SetWindowRgn, WINDING},
        UI::{HiDpi::GetDpiForWindow, WindowsAndMessaging::{GetClientRect, GetWindowRect}},
    },
};

#[derive(Clone, Copy, Debug, PartialEq)]
struct Settings { radius_css: f64, continuous: bool }

#[derive(Clone, Copy, Debug, PartialEq)]
struct Geometry {
    hwnd: isize,
    width: i32,
    height: i32,
    offset_x: i32,
    offset_y: i32,
    radius: f64,
    continuous: bool,
}

struct State { settings: Settings, applied: Option<Geometry>, in_flight: bool, pending: bool }
static STATE: Mutex<State> = Mutex::new(State {
    settings: Settings { radius_css: 32.0, continuous: true },
    applied: None, in_flight: false, pending: false,
});

fn settings(radius: Option<f64>, continuous: Option<bool>, previous: Settings) -> Settings {
    Settings {
        radius_css: radius.filter(|value| value.is_finite() && *value >= 0.0)
            .map(|value| value.min(256.0)).unwrap_or(previous.radius_css),
        continuous: continuous.unwrap_or(previous.continuous),
    }
}

pub(crate) fn configure(hwnd: HWND, radius: Option<f64>, continuous: Option<bool>) -> Result<(), String> {
    {
        let mut state = STATE.lock().unwrap_or_else(|error| error.into_inner());
        state.settings = settings(radius, continuous, state.settings);
    }
    update(hwnd)
}

fn geometry(hwnd: HWND, settings: Settings) -> Result<Geometry, String> {
    let mut client = RECT::default();
    let mut outer = RECT::default();
    let mut origin = POINT::default();
    unsafe { GetClientRect(hwnd, &mut client) }.map_err(|error| error.to_string())?;
    unsafe { GetWindowRect(hwnd, &mut outer) }.map_err(|error| error.to_string())?;
    if !unsafe { ClientToScreen(hwnd, &mut origin) }.as_bool() { return Err(Error::from_win32().to_string()); }
    let dpi = unsafe { GetDpiForWindow(hwnd) };
    if dpi == 0 { return Err("Cannot read start window DPI".into()); }
    let width = client.right - client.left;
    let height = client.bottom - client.top;
    Ok(Geometry {
        hwnd: hwnd.0 as isize, width, height,
        offset_x: origin.x - outer.left, offset_y: origin.y - outer.top,
        radius: physical_radius(settings.radius_css, dpi, width, height),
        continuous: settings.continuous,
    })
}

fn physical_radius(radius_css: f64, dpi: u32, width: i32, height: i32) -> f64 {
    (radius_css * f64::from(dpi) / 96.0).min(f64::from(width.min(height).max(0)) / 2.0)
}

fn inset(radius: f64, exponent: f64, y: f64) -> f64 {
    let distance = ((radius - y.min(radius)) / radius).clamp(0.0, 1.0);
    radius * (1.0 - (1.0 - distance.powf(exponent)).max(0.0).powf(1.0 / exponent))
}

fn row_inset(radius: f64, exponent: f64, row: i32) -> i32 {
    // Use the minimum inset over the complete pixel row. Straight chords at
    // integer y positions can otherwise cut the CSS antialiasing near y=0.
    ((inset(radius, exponent, f64::from(row + 1)).floor() as i32) - 1).max(0)
}

fn polygon(shape: Geometry) -> Vec<POINT> {
    let point = |x: i32, y: i32| POINT { x: shape.offset_x + x, y: shape.offset_y + y };
    if shape.radius < 1.0 {
        return vec![point(0, 0), point(shape.width, 0), point(shape.width, shape.height), point(0, shape.height)];
    }
    // CSS superellipse(K) uses exponent 2^K; K=1 is the round fallback.
    let exponent = 2_f64.powf(if shape.continuous { 1.25 } else { 1.0 });
    let mut quarter = Vec::with_capacity(shape.radius.ceil() as usize * 2);
    for row in 0..shape.radius.ceil() as i32 {
        let x = row_inset(shape.radius, exponent, row);
        // The staircase is a conservative pixel cover of the real curve.
        // It includes AA pixels but never the native nonclient border.
        quarter.push((x, row));
        quarter.push((x, row + 1));
    }
    let mut points = Vec::with_capacity(quarter.len() * 4);
    points.extend(quarter.iter().rev().map(|&(x, y)| point(x, y)));
    points.extend(quarter.iter().map(|&(x, y)| point(shape.width - x, y)));
    points.extend(quarter.iter().rev().map(|&(x, y)| point(shape.width - x, shape.height - y)));
    points.extend(quarter.iter().map(|&(x, y)| point(x, shape.height - y)));
    points
}

pub(crate) fn update(hwnd: HWND) -> Result<(), String> {
    loop {
        let requested = STATE.lock().unwrap_or_else(|error| error.into_inner()).settings;
        let shape = geometry(hwnd, requested)?;
        // WebView2 can report its bootstrap client surface as a 16x16 window
        // while the native start window is still being laid out. Applying the
        // clipping region at that point permanently constrains the visible
        // window on some Windows builds. The resize event emitted once the
        // real surface is ready will call update again.
        if shape.width < 64 || shape.height < 64 {
            return Ok(());
        }
        if shape.width <= 0 || shape.height <= 0 { return Ok(()); }
        {
            let mut state = STATE.lock().unwrap_or_else(|error| error.into_inner());
            if state.applied == Some(shape) { return Ok(()); }
            if state.in_flight { state.pending = true; return Ok(()); }
            state.in_flight = true;
        }
        // SetWindowRgn synchronously sends window-position messages. No state
        // lock is held across GDI/Win32, so a reentrant resize cannot deadlock.
        let result = apply(shape);
        let pending = {
            let mut state = STATE.lock().unwrap_or_else(|error| error.into_inner());
            state.in_flight = false;
            if result.is_ok() { state.applied = Some(shape); }
            std::mem::take(&mut state.pending)
        };
        result?;
        if !pending { return Ok(()); }
    }
}

fn apply(shape: Geometry) -> Result<(), String> {
    let region = unsafe { CreatePolygonRgn(&polygon(shape), WINDING) };
    if region.0.is_null() { return Err(Error::from_win32().to_string()); }
    if unsafe { SetWindowRgn(HWND(shape.hwnd as *mut _), Some(region), true) } == 0 {
        let error = Error::from_win32().to_string();
        let _ = unsafe { DeleteObject(region.into()) };
        return Err(error);
    }
    // On success Windows owns the HRGN and releases the previous region.
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shape() -> Geometry { Geometry { hwnd: 0, width: 900, height: 600, offset_x: 8, offset_y: 1, radius: 32.0, continuous: true } }

    #[test]
    fn scales_the_css_radius_in_physical_pixels_and_clamps_small_windows() {
        assert_eq!(physical_radius(32.0, 96, 900, 600), 32.0);
        assert_eq!(physical_radius(32.0, 144, 1350, 900), 48.0);
        assert_eq!(physical_radius(32.0, 192, 1800, 1200), 64.0);
        assert_eq!(physical_radius(32.0, 192, 40, 100), 20.0);
    }

    #[test]
    fn region_stays_inside_the_client_at_the_native_offset() {
        let shape = shape();
        let points = polygon(shape);
        assert_eq!(points.len(), 256);
        assert!(points.iter().all(|p| p.x >= 8 && p.x <= 908 && p.y >= 1 && p.y <= 601));
        assert!(points.iter().any(|p| p.x == 8 && p.y == 33));
        assert!(points.iter().any(|p| p.x == 908 && p.y == 569));
    }

    #[test]
    fn matches_the_css_continuous_curve_and_round_fallback() {
        let continuous = polygon(shape());
        let round = polygon(Geometry { continuous: false, ..shape() });
        let continuous_left = continuous.iter().filter(|p| p.y == 9 && p.x < 40).map(|p| p.x).min().unwrap();
        let round_left = round.iter().filter(|p| p.y == 9 && p.x < 40).map(|p| p.x).min().unwrap();
        assert!(continuous_left < round_left, "superellipse(1.25) has a fuller corner than round");
        assert!(continuous_left >= 8 && round_left >= 8);
    }

    #[test]
    fn pixel_cover_never_cuts_the_css_curve_at_any_quarter_pixel() {
        for radius in [16.0, 32.0, 48.0, 64.0] {
            for exponent in [2.0, 2_f64.powf(1.25)] {
                for step in 0..(radius * 4.0) as i32 {
                    let y = f64::from(step) / 4.0;
                    assert!(f64::from(row_inset(radius, exponent, y.floor() as i32)) <= inset(radius, exponent, y),
                        "native pixel cover cut CSS: radius={radius} y={y}");
                }
            }
        }
    }

    #[test]
    fn token_sync_rejects_nonfinite_radius_and_preserves_optional_fallback() {
        let previous = Settings { radius_css: 32.0, continuous: true };
        assert_eq!(settings(Some(f64::NAN), None, previous), previous);
        assert_eq!(settings(Some(24.0), Some(false), previous), Settings { radius_css: 24.0, continuous: false });
    }
}
