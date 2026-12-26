use crate::{config::Config, error::Result, native::Cancellation};
use axum::body::Bytes;
use modeld_protocol::{CreateSession, Media};
use std::sync::Arc;

#[derive(Debug)]
pub struct Segment {
    // HTTP responses and cache hits share this immutable allocation.
    pub bytes: Bytes,
    pub frames: u32,
    pub interpolated: u32,
    pub render_seconds: f64,
}
pub enum Source {
    Remote(CreateSession),
    // A self-contained, bounded video-only keyframe range already buffered
    // by the browser. It carries no page address, cookies or network headers.
    Fragment {
        bytes: Bytes,
        duration_seconds: f64,
        target_fps: u32,
    },
}
impl Source {
    pub fn output_fps(&self) -> u32 {
        match self {
            Self::Remote(req) => req.target_fps.unwrap_or(modeld_protocol::FPS),
            Self::Fragment { target_fps, .. } => *target_fps,
        }
    }
}
pub trait Stream: Send + Sync {
    fn content_type(&self) -> &str {
        "video/x-matroska"
    }
    fn media(&self) -> &Media;
    fn initialization(&self) -> Arc<Vec<u8>>;
    fn render(&self, index: u64) -> Result<Segment>;
    fn cancel(&self);
}
pub trait Engine: Send + Sync {
    fn open(
        self: Arc<Self>,
        request: &Source,
        config: &Config,
        cancellation: Arc<Cancellation>,
    ) -> Result<Arc<dyn Stream>>;
}
