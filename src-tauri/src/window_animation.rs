use std::time::{Duration, Instant};
use windows::{
    core::Error,
    Win32::{
        Foundation::{HWND, RECT},
        Graphics::Gdi::{GetMonitorInfoW, MonitorFromWindow, MONITORINFO, MONITOR_DEFAULTTONEAREST},
        UI::{
            HiDpi::GetDpiForWindow,
            WindowsAndMessaging::{
                GetClientRect, GetWindowRect, SetWindowPos, SWP_NOACTIVATE, SWP_NOZORDER,
            },
        },
    },
};

const EXPANSION_DURATION: Duration = Duration::from_millis(280);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct WindowFrame {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

impl WindowFrame {
    fn from_rect(rect: RECT) -> Result<Self, String> {
        let width = rect.right.checked_sub(rect.left).ok_or("窗口宽度无效")?;
        let height = rect.bottom.checked_sub(rect.top).ok_or("窗口高度无效")?;
        if width <= 0 || height <= 0 {
            return Err("窗口尺寸必须大于零".into());
        }
        Ok(Self { x: rect.left, y: rect.top, width, height })
    }
}

#[derive(Clone, Copy)]
pub(crate) struct WindowExpansion {
    start: WindowFrame,
    target: WindowFrame,
    work_area: WindowFrame,
    started_at: Instant,
}

impl WindowExpansion {
    pub fn capture(hwnd: HWND, target_width: f64, target_height: f64) -> Result<Self, String> {
        if !target_width.is_finite() || !target_height.is_finite()
            || target_width <= 0.0 || target_height <= 0.0
        {
            return Err("目标窗口尺寸无效".into());
        }
        let start = read_frame(hwnd)?;
        let mut client = RECT::default();
        unsafe { GetClientRect(hwnd, &mut client) }.map_err(|error| error.to_string())?;
        let dpi = unsafe { GetDpiForWindow(hwnd) };
        if dpi == 0 {
            return Err("无法读取窗口 DPI".into());
        }
        let monitor = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) };
        if monitor.0.is_null() {
            return Err("无法取得窗口所在显示器".into());
        }
        let mut info = MONITORINFO { cbSize: std::mem::size_of::<MONITORINFO>() as u32, ..Default::default() };
        if !unsafe { GetMonitorInfoW(monitor, &mut info) }.as_bool() {
            return Err(Error::from_win32().to_string());
        }
        let work_area = WindowFrame::from_rect(info.rcWork)?;
        let scale = f64::from(dpi) / 96.0;
        let width = (target_width * scale).round() as i32 + start.width - (client.right - client.left);
        let height = (target_height * scale).round() as i32 + start.height - (client.bottom - client.top);
        let mut expansion = Self {
            start,
            target: WindowFrame {
                width: width.min(work_area.width),
                height: height.min(work_area.height),
                ..start
            },
            work_area,
            started_at: Instant::now(),
        };
        expansion.target = expansion.centered_frame(expansion.target.width, expansion.target.height);
        Ok(expansion)
    }

    fn centered_frame(&self, width: i32, height: i32) -> WindowFrame {
        let center_x = f64::from(self.start.x) + f64::from(self.start.width) / 2.0;
        let center_y = f64::from(self.start.y) + f64::from(self.start.height) / 2.0;
        let x = (center_x - f64::from(width) / 2.0).round() as i32;
        let y = (center_y - f64::from(height) / 2.0).round() as i32;
        WindowFrame {
            x: x.clamp(self.work_area.x, self.work_area.x + (self.work_area.width - width).max(0)),
            y: y.clamp(self.work_area.y, self.work_area.y + (self.work_area.height - height).max(0)),
            width,
            height,
        }
    }

    pub fn frame_at(&self, elapsed: Duration) -> (WindowFrame, bool) {
        let progress = (elapsed.as_secs_f64() / EXPANSION_DURATION.as_secs_f64()).min(1.0);
        if progress >= 1.0 {
            return (self.target, true);
        }
        let eased = 1.0 - (1.0 - progress).powi(3);
        let width = (f64::from(self.start.width) + f64::from(self.target.width - self.start.width) * eased).round() as i32;
        let height = (f64::from(self.start.height) + f64::from(self.target.height - self.start.height) * eased).round() as i32;
        (self.centered_frame(width, height), false)
    }

    pub fn advance(&self, hwnd: HWND) -> Result<bool, String> {
        let (frame, finished) = self.frame_at(self.started_at.elapsed());
        apply_frame(hwnd, frame)?;
        Ok(finished)
    }
}

pub(crate) fn read_frame(hwnd: HWND) -> Result<WindowFrame, String> {
    let mut rect = RECT::default();
    unsafe { GetWindowRect(hwnd, &mut rect) }.map_err(|error| error.to_string())?;
    WindowFrame::from_rect(rect)
}

pub(crate) fn apply_frame(hwnd: HWND, frame: WindowFrame) -> Result<(), String> {
    if frame.width <= 0 || frame.height <= 0 {
        return Err("窗口尺寸必须大于零".into());
    }
    // 同一次原生调用提交位置与尺寸，并由窗口线程处理重绘消息。
    unsafe {
        SetWindowPos(hwnd, None, frame.x, frame.y, frame.width, frame.height, SWP_NOZORDER | SWP_NOACTIVATE)
    }
    .map_err(|error| error.to_string())?;
    crate::start_window_shape::update(hwnd)
}
