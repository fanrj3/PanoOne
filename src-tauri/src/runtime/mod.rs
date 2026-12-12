pub(crate) mod service_supervisor;
pub(crate) mod controller_port;
pub(crate) mod sidecars;
pub(crate) mod process_lifecycle;
pub(crate) mod maintenance;
#[cfg(feature = "desktop")]
pub(crate) mod shutdown;

/// Win32 flag that keeps background helper processes from opening a console window.
#[cfg(windows)]
pub(crate) const CREATE_NO_WINDOW: u32 = 0x0800_0000;
