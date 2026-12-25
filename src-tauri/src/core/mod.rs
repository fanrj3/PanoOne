//! Download core shared by the desktop app, the TUI, and the worker binary.
//!
//! The engine lives in domain modules under [`download`]; [`types`],
//! [`config`], and [`progress`] hold the shared job model. The public
//! surface is re-exported here so `crate::core::X` stays stable.

use std::{
    collections::{HashMap, HashSet, VecDeque},
    env,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::{Duration, Instant},
};

use anyhow::{anyhow, Context, Result};
use chrono::Utc;
use futures::{stream, StreamExt, TryStreamExt};
use image::{imageops, DynamicImage, ImageReader, RgbImage};
#[cfg(test)]
use image::codecs::jpeg::JpegEncoder;
use regex::Regex;
use reqwest::{Client, Proxy};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::sync::{mpsc, Semaphore};
use tokio::time::sleep;
use crate::observability::io as fs;

#[cfg(test)]
mod test_support;

mod config;
mod download;
mod image_geometry;
pub mod jpeg_metadata;
pub(crate) mod mapillary;
mod progress;
pub mod transfer_assets;
pub mod transfer_expression;
pub mod transfer_execution;
pub mod transfer_fetch;
pub mod transfer_http;
pub mod transfer_manifest;
pub mod transfer_output;
pub mod transfer_plan;
pub mod transfer_plugin;
pub mod transfer_postprocess;
pub mod transfer_publication;
pub mod transfer_stage;
mod types;

pub use config::*;
pub use download::*;
pub use jpeg_metadata::PanoramaMetadataOptions;
pub use mapillary::{parse_mapillary_structured_ids, MapillaryOptions};
pub(crate) use progress::*;
pub use types::*;
