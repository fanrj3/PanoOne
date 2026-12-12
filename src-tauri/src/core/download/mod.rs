//! Download engine for the sources that still download in process (Mapillary):
//! HTTP clients, output persistence, checkpointing, and run orchestration.
//! GSV downloads run as Kernel acquisition tasks since M5.

use super::*;

mod checkpoint;
mod client;
mod index;
mod indexed;
#[cfg(test)]
mod indexed_tests;
mod metadata;
mod output;
mod pause;
mod pipeline;

pub use checkpoint::*;
pub use client::*;
pub use index::*;
pub use indexed::prepare_indexed_resume;
pub use indexed::IndexedResume;
use indexed::*;
pub(crate) use metadata::*;
pub use output::*;
pub use pause::DownloadPauseGate;
use pause::DownloadPausePermit;
pub use pipeline::*;
