use crate::{
    config::{
        Av1Vbr, BrowserCodec, BrowserEncoding, Config, AV1_DEFAULT_MAX_MBPS,
        AV1_DEFAULT_TARGET_MBPS, AV1_MAX_MBPS, H264_MAX_QP,
    },
    engine::Engine,
    error::{ApiError, Result},
    native::Cancellation,
    scheduler::{self, Scheduler},
    session::{Session, Sessions},
};
use axum::{
    body::Body,
    extract::{rejection::JsonRejection, DefaultBodyLimit, Path, Request, State},
    http::StatusCode,
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::{get, put},
    Json, Router,
};
use modeld_protocol::{
    CreateSession, Input, Lease, SessionCreated, Tracks, FPS, MODEL, OUTPUT_FPS, VERSION,
};
use serde::Deserialize;
use std::{
    sync::Arc,
    time::{Duration, Instant},
};
use subtle::ConstantTimeEq;

pub struct App {
    pub config: Config,
    token: Vec<u8>,
    pub engine: Arc<dyn Engine>,
    pub sessions: Sessions,
    pub scheduler: Arc<Scheduler>,
}
impl App {
    pub fn new(config: Config, token: String, engine: Arc<dyn Engine>) -> Arc<Self> {
        Arc::new(Self {
            token: format!("Bearer {token}").into_bytes(),
            engine,
            sessions: Sessions::new(config.limits.sessions),
            scheduler: Scheduler::new(config.limits.queued_segments, config.limits.cached_segments),
            config,
        })
    }
}
async fn authorize(State(app): State<Arc<App>>, request: Request, next: Next) -> Response {
    let value = request
        .headers()
        .get("authorization")
        .map(|v| v.as_bytes())
        .unwrap_or_default();
    if !bool::from(value.ct_eq(&app.token)) {
        return ApiError::new(401, "unauthorized", "Bearer token required").into_response();
    }
    next.run(request).await
}
fn body<T>(value: std::result::Result<Json<T>, JsonRejection>) -> Result<T> {
    value
        .map(|Json(v)| v)
        .map_err(|e| ApiError::new(e.status().as_u16(), "invalid_request", e.body_text()))
}
fn random_id() -> Result<String> {
    let mut bytes = [0u8; 16];
    getrandom::fill(&mut bytes)
        .map_err(|_| ApiError::new(500, "random_failed", "Secure random generation failed"))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}
async fn health(State(app): State<Arc<App>>) -> Result<Json<serde_json::Value>> {
    if !app.scheduler.status().ready {
        return Err(ApiError::new(
            503,
            "scheduler_stopped",
            "GPU scheduler stopped",
        ));
    }
    Ok(Json(
        serde_json::json!({"status":"ready","version":env!("CARGO_PKG_VERSION"),"protocol":VERSION}),
    ))
}
async fn models() -> Json<serde_json::Value> {
    Json(modeld_protocol::models())
}
async fn status(State(app): State<Arc<App>>) -> Json<serde_json::Value> {
    Json(
        serde_json::json!({"version":env!("CARGO_PKG_VERSION"),"protocol":VERSION,
        "scheduler":app.scheduler.status(),"sessions":{
            "limit":app.config.limits.sessions,
            "occupied":app.config.limits.sessions-app.sessions.slots.available_permits(),
            "published":app.sessions.list().len()}}),
    )
}
async fn list(State(app): State<Arc<App>>) -> Json<serde_json::Value> {
    Json(serde_json::json!({"sessions":app.sessions.list()}))
}
async fn inspect(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
) -> Result<Json<serde_json::Value>> {
    Ok(Json(app.sessions.get(&id)?.status()))
}
struct Probe(Option<Arc<Cancellation>>);
impl Drop for Probe {
    fn drop(&mut self) {
        if let Some(c) = &self.0 {
            c.cancel();
        }
    }
}
async fn create(
    State(app): State<Arc<App>>,
    request: std::result::Result<Json<CreateSession>, JsonRejection>,
) -> Result<(StatusCode, Json<SessionCreated>)> {
    open_session(app, body(request)?, None).await
}
async fn open_session(
    app: Arc<App>,
    request: CreateSession,
    browser: Option<BrowserEncoding>,
) -> Result<(StatusCode, Json<SessionCreated>)> {
    if request.model != MODEL {
        return Err(ApiError::new(404, "unknown_model", "Unknown model"));
    }
    request.validate().map_err(ApiError::invalid)?;
    app.sessions.reap();
    let permit = app
        .sessions
        .slots
        .clone()
        .try_acquire_owned()
        .map_err(|_| ApiError::new(429, "session_limit", "All session slots are occupied"))?;
    let cancellation = Cancellation::new()?;
    let mut guard = Probe(Some(cancellation.clone()));
    let engine = app.engine.clone();
    let mut config = app.config.clone();
    config.output.browser = browser;
    let timeout = config.limits.source_timeout_seconds as u64 + 2;
    let started = Instant::now();
    let work = tokio::task::spawn_blocking(move || {
        engine
            .open(&request, &config, cancellation)
            .map(|stream| (stream, permit))
    });
    let (stream, permit) = tokio::time::timeout(Duration::from_secs(timeout), work)
        .await
        .map_err(|_| ApiError::new(504, "source_timeout", "Source probe exceeded its deadline"))?
        .map_err(|_| ApiError::new(500, "probe_failed", "Source probe worker failed"))??;
    let id = random_id()?;
    let session = Session::new(id.clone(), stream, permit, app.config.limits.lease_seconds);
    let response = SessionCreated {
        id,
        lease_seconds: app.config.limits.lease_seconds,
        manifest: session.manifest(),
    };
    app.sessions.insert(session);
    guard.0 = None;
    eprintln!(
        "{}",
        serde_json::json!({"event":"session.created",
        "elapsed_ms":started.elapsed().as_millis(),"width":response.manifest.media.width,
        "height":response.manifest.media.height,"source_fps":response.manifest.media.source_fps,
        "output_fps":response.manifest.media.output_fps})
    );
    Ok((StatusCode::CREATED, Json(response)))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BrowserRequest {
    model: String,
    #[serde(default)]
    target_fps: Option<u32>,
    video: Input,
    #[serde(default)]
    audio: Option<Input>,
    #[serde(default)]
    qp: Option<u32>,
    #[serde(default)]
    target_bitrate_mbps: Option<u32>,
    #[serde(default)]
    max_bitrate_mbps: Option<u32>,
    #[serde(default)]
    video_codec: BrowserCodec,
}
async fn browser_capabilities() -> Json<serde_json::Value> {
    Json(
        serde_json::json!({"schema":1,"model":MODEL,"output_fps":FPS,"output_fps_options":OUTPUT_FPS,
        "container":"fragmented_mp4",
        "video_codec":"h264","video_codecs":BrowserCodec::ALL,"audio_codec":"aac_lc","precision":"fp32",
        "qp_min":0,"qp_max":H264_MAX_QP,"av1_vbr":{
            "default_target_bitrate_mbps":AV1_DEFAULT_TARGET_MBPS,
            "default_max_bitrate_mbps":AV1_DEFAULT_MAX_MBPS,
            "target_bitrate_mbps_range":[1,AV1_MAX_MBPS],
            "max_bitrate_mbps_range":[1,AV1_MAX_MBPS]}}),
    )
}
async fn browser_create(
    State(app): State<Arc<App>>,
    request: std::result::Result<Json<BrowserRequest>, JsonRejection>,
) -> Result<(StatusCode, Json<serde_json::Value>)> {
    let request = body(request)?;
    let output = match request.video_codec {
        BrowserCodec::H264 => {
            if request.target_bitrate_mbps.is_some() || request.max_bitrate_mbps.is_some() {
                return Err(ApiError::invalid("Bitrate settings require AV1"));
            }
            let qp = request.qp.unwrap_or(app.config.output.qp);
            if qp > H264_MAX_QP {
                return Err(ApiError::invalid(format!(
                    "QP must be between 0 and {H264_MAX_QP}"
                )));
            }
            BrowserEncoding::H264 { qp }
        }
        BrowserCodec::Av1 => {
            if request.qp.is_some() {
                return Err(ApiError::invalid("Use bitrate settings for AV1 VBR"));
            }
            let target = request.target_bitrate_mbps.or_else(|| {
                request
                    .max_bitrate_mbps
                    .is_none()
                    .then_some(AV1_DEFAULT_TARGET_MBPS)
            });
            BrowserEncoding::Av1(Av1Vbr::from_mbps(
                target,
                request.max_bitrate_mbps.unwrap_or(AV1_DEFAULT_MAX_MBPS),
            )?)
        }
    };
    let source = CreateSession {
        model: request.model,
        target_fps: request.target_fps,
        video: request.video,
        audio: request.audio,
        tracks: Tracks {
            audio: true,
            subtitles: false,
        },
    };
    let (code, Json(created)) = open_session(app.clone(), source, Some(output)).await?;
    let stream = app.sessions.get(&created.id)?;
    let mut value = serde_json::to_value(&created)
        .map_err(|_| ApiError::new(500, "invalid_response", "Cannot encode session"))?;
    value["mime_type"] = serde_json::json!(stream.stream.content_type());
    if let (Some(_), BrowserEncoding::Av1(vbr)) = (request.target_bitrate_mbps, output) {
        value["av1_vbr"] = serde_json::json!(vbr);
    }
    Ok((code, Json(value)))
}
async fn close(State(app): State<Arc<App>>, Path(id): Path<String>) -> StatusCode {
    app.sessions.remove(&id);
    StatusCode::NO_CONTENT
}
async fn lease(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
    value: std::result::Result<Json<Lease>, JsonRejection>,
) -> Result<Json<serde_json::Value>> {
    let value = body(value)?;
    app.sessions.get(&id)?.renew(value.paused);
    Ok(Json(
        serde_json::json!({"lease_seconds":app.config.limits.lease_seconds,"paused":value.paused}),
    ))
}
async fn manifest(
    State(app): State<Arc<App>>,
    Path(id): Path<String>,
) -> Result<Json<modeld_protocol::Manifest>> {
    let s = app.sessions.get(&id)?;
    s.touch();
    Ok(Json(s.manifest()))
}
async fn initialization(State(app): State<Arc<App>>, Path(id): Path<String>) -> Result<Response> {
    let s = app.sessions.get(&id)?;
    s.touch();
    Ok(Response::builder()
        .header("content-type", s.stream.content_type())
        .header("cache-control", "private, max-age=3600")
        .body(Body::from(s.stream.initialization().as_ref().clone()))
        .unwrap())
}
async fn segment(
    State(app): State<Arc<App>>,
    Path((id, index)): Path<(String, String)>,
) -> Result<Response> {
    let index = index
        .parse::<u64>()
        .map_err(|_| ApiError::invalid("Segment index must be an unsigned integer"))?;
    let s = app.sessions.get(&id)?;
    let result = scheduler::wait(app.scheduler.request(&s, index)?).await?;
    // Demand reads complete while user-paused; pause only suppresses extra work.
    if !s.paused() {
        let _ = app.scheduler.request(&s, index.saturating_add(1));
    }
    Ok(Response::builder()
        .header("content-type", s.stream.content_type())
        .header("cache-control", "private, max-age=60")
        .header("x-modeld-frames", result.frames.to_string())
        .header("x-modeld-interpolated", result.interpolated.to_string())
        .header(
            "x-modeld-render-seconds",
            format!("{:.6}", result.render_seconds),
        )
        .body(Body::from(result.bytes.clone()))
        .unwrap())
}
pub fn router(app: Arc<App>) -> Router {
    let control = Router::new()
        .route("/api/v2/models", get(models))
        .route("/api/v2/browser/capabilities", get(browser_capabilities))
        .route(
            "/api/v2/browser/sessions",
            axum::routing::post(browser_create),
        )
        .route("/api/v2/status", get(status))
        .route("/api/v2/sessions", get(list).post(create))
        .route("/api/v2/sessions/{id}", get(inspect).delete(close))
        .route("/api/v2/sessions/{id}/lease", put(lease))
        .route_layer(middleware::from_fn_with_state(app.clone(), authorize));
    Router::new()
        .route("/healthz", get(health))
        .merge(control)
        .route("/api/v2/sessions/{id}/media", get(manifest))
        .route("/api/v2/sessions/{id}/media/init", get(initialization))
        .route("/api/v2/sessions/{id}/media/segments/{index}", get(segment))
        .fallback(|| async { ApiError::missing() })
        .method_not_allowed_fallback(|| async {
            ApiError::new(405, "method_not_allowed", "Method not allowed")
        })
        .layer(DefaultBodyLimit::max(65536))
        .with_state(app)
}
