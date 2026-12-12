mod operation;

pub use operation::run_metadata;

pub(crate) struct MetadataRunningGuard<'a>(pub(crate) &'a std::sync::atomic::AtomicBool);

impl Drop for MetadataRunningGuard<'_> {
    fn drop(&mut self) {
        self.0.store(false, std::sync::atomic::Ordering::SeqCst);
    }
}
