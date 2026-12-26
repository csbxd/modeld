use crate::{
    api::{self, App},
    config::{Av1Vbr, BrowserEncoding, Config},
    engine::{Engine, Segment, Source, Stream},
    error::{ApiError, Result},
    native::Cancellation,
    scheduler,
};
use axum::{
    body::{to_bytes, Body},
    http::{Request, StatusCode},
    Router,
};
use modeld_protocol::{Media, MODEL};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Condvar, Mutex,
    },
    time::{Duration, Instant},
};
use tower::ServiceExt;
const TOKEN: &str = "unit-test-token-not-a-live-credential";
#[derive(Default)]
struct Gate {
    open: Mutex<bool>,
    condition: Condvar,
}
impl Gate {
    fn release(&self) {
        *self.open.lock().unwrap() = true;
        self.condition.notify_all();
    }
}
#[derive(Default)]
struct Fake {
    calls: Arc<Mutex<BTreeMap<u64, usize>>>,
    canceled: Arc<AtomicUsize>,
    probe_block: AtomicBool,
    probe_started: AtomicBool,
    canceled_probes: AtomicUsize,
    gate: Option<Arc<Gate>>,
    last_browser: Mutex<Option<BrowserEncoding>>,
}
struct FakeStream {
    browser: Option<BrowserEncoding>,
    media: Media,
    calls: Arc<Mutex<BTreeMap<u64, usize>>>,
    canceled: Arc<AtomicUsize>,
    closed: AtomicBool,
    gate: Option<Arc<Gate>>,
}
impl Engine for Fake {
    fn open(
        self: Arc<Self>,
        request: &Source,
        config: &Config,
        cancellation: Arc<Cancellation>,
    ) -> Result<Arc<dyn Stream>> {
        if self.probe_block.load(Ordering::Acquire) {
            self.probe_started.store(true, Ordering::Release);
            while !cancellation.canceled() {
                std::thread::sleep(Duration::from_millis(1));
            }
            self.canceled_probes.fetch_add(1, Ordering::Relaxed);
            return Err(ApiError::new(499, "canceled", "Probe canceled"));
        }
        *self.last_browser.lock().unwrap() = config.output.browser;
        Ok(Arc::new(FakeStream {
            browser: config.output.browser,
            media: Media {
                width: 320,
                height: 180,
                duration_seconds: 12.,
                source_fps: 30.,
                output_fps: request.output_fps(),
                output_rate: None,
                segment_seconds: 2,
                segment_count: 6,
                tracks: vec![],
            },
            calls: self.calls.clone(),
            canceled: self.canceled.clone(),
            closed: AtomicBool::new(false),
            gate: self.gate.clone(),
        }))
    }
}
impl Stream for FakeStream {
    fn content_type(&self) -> &str {
        match self.browser {
            Some(BrowserEncoding::H264 { .. }) => "video/mp4; codecs=\"avc1.64002A,mp4a.40.2\"",
            Some(BrowserEncoding::Av1(_)) => "video/mp4; codecs=\"av01.0.09M.08,mp4a.40.2\"",
            None => "video/x-matroska",
        }
    }
    fn media(&self) -> &Media {
        &self.media
    }
    fn initialization(&self) -> Arc<Vec<u8>> {
        Arc::new(b"matroska-init".to_vec())
    }
    fn cancel(&self) {
        if !self.closed.swap(true, Ordering::AcqRel) {
            self.canceled.fetch_add(1, Ordering::Relaxed);
        }
        if let Some(gate) = &self.gate {
            gate.release();
        }
    }
    fn render(&self, index: u64) -> Result<Segment> {
        *self.calls.lock().unwrap().entry(index).or_default() += 1;
        if let Some(gate) = &self.gate {
            let mut open = gate.open.lock().unwrap();
            while !*open {
                open = gate.condition.wait(open).unwrap();
            }
        }
        if self.closed.load(Ordering::Acquire) {
            return Err(ApiError::closed());
        }
        Ok(Segment {
            bytes: format!("cluster-{index}").into(),
            frames: self.media.segment_frames(index).unwrap(),
            interpolated: self.media.segment_frames(index).unwrap() / 2,
            render_seconds: 0.01,
        })
    }
}
fn config() -> Config {
    serde_json::from_value(json!({"listen":"127.0.0.1:8765","token_file":"/test-token",
        "inference":{"model_file":"/model.onnx","cache_directory":"/cache"},
        "limits":{"sessions":1,"queued_segments":1,"cached_segments":2}}))
    .unwrap()
}
fn body() -> Value {
    json!({"model":MODEL,"video":{"urls":["http://source.example/video"]}})
}
async fn request(
    router: Router,
    method: &str,
    path: &str,
    body: Option<Value>,
    authenticated: bool,
) -> (StatusCode, Vec<u8>) {
    let mut req = Request::builder().method(method).uri(path);
    if authenticated {
        req = req.header("Authorization", format!("Bearer {TOKEN}"));
    }
    if body.is_some() {
        req = req.header("Content-Type", "application/json");
    }
    let response = router
        .oneshot(
            req.body(body.map_or_else(Body::empty, |v| Body::from(v.to_string())))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status();
    (
        status,
        to_bytes(response.into_body(), 4 * 1024 * 1024)
            .await
            .unwrap()
            .to_vec(),
    )
}
async fn json_request(
    router: Router,
    method: &str,
    path: &str,
    body: Option<Value>,
    authenticated: bool,
) -> (u16, Value) {
    let (status, bytes) = request(router, method, path, body, authenticated).await;
    (
        status.as_u16(),
        if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes).unwrap()
        },
    )
}
async fn wait_until(check: impl Fn() -> bool) {
    let start = Instant::now();
    while !check() {
        assert!(start.elapsed() < Duration::from_secs(2));
        tokio::time::sleep(Duration::from_millis(2)).await;
    }
}
#[tokio::test]
async fn routes_authentication_and_json_contract_are_explicit() {
    let app = App::new(config(), TOKEN.into(), Arc::new(Fake::default()));
    let router = api::router(app.clone());
    assert_eq!(
        json_request(router.clone(), "GET", "/healthz", None, false)
            .await
            .1["protocol"],
        2
    );
    for path in ["/health", "/v1/models", "/v1/sessions"] {
        let (status, value) = json_request(router.clone(), "GET", path, None, true).await;
        assert_eq!(status, 404);
        assert_eq!(value["error"]["code"], "not_found");
    }
    let (status, value) = json_request(router.clone(), "GET", "/api/v2/status", None, false).await;
    assert_eq!(status, 401);
    assert_eq!(value["error"]["code"], "unauthorized");
    let (status, value) = json_request(router.clone(), "GET", "/api/v2/models", None, true).await;
    assert_eq!(status, 200);
    assert_eq!(value["models"][0]["precision"], "fp32");
    let mut bad = body();
    bad["output_mode"] = "video".into();
    let (status, value) =
        json_request(router.clone(), "POST", "/api/v2/sessions", Some(bad), true).await;
    assert_eq!(status, 422);
    assert_eq!(value["error"]["code"], "invalid_request");
    let (status, value) = json_request(router, "POST", "/api/v2/models", None, true).await;
    assert_eq!(status, 405);
    assert_eq!(value["error"]["code"], "method_not_allowed");
}
#[tokio::test]
async fn paused_demand_cache_lifetime_and_media_capability() {
    let fake = Arc::new(Fake::default());
    let app = App::new(config(), TOKEN.into(), fake.clone());
    let router = api::router(app.clone());
    let (status, created) = json_request(
        router.clone(),
        "POST",
        "/api/v2/sessions",
        Some(body()),
        true,
    )
    .await;
    assert_eq!(status, 201);
    let id = created["id"].as_str().unwrap();
    assert_eq!(id.len(), 32);
    let base = format!("/api/v2/sessions/{id}");
    assert_eq!(created["manifest"]["schema"], 2);
    assert_eq!(
        json_request(router.clone(), "GET", &base, None, false)
            .await
            .0,
        401
    );
    assert_eq!(
        json_request(router.clone(), "GET", &format!("{base}/media"), None, false)
            .await
            .0,
        200
    );
    assert_eq!(
        json_request(
            router.clone(),
            "PUT",
            &format!("{base}/lease"),
            Some(json!({"paused":true})),
            true
        )
        .await
        .0,
        200
    );
    for _ in 0..2 {
        let (status, bytes) = request(
            router.clone(),
            "GET",
            &format!("{base}/media/segments/0"),
            None,
            false,
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(bytes, b"cluster-0");
    }
    assert_eq!(*fake.calls.lock().unwrap(), BTreeMap::from([(0, 1)]));
    let (status, bytes) = request(
        router.clone(),
        "GET",
        &format!("{base}/media/init"),
        None,
        false,
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(bytes, b"matroska-init");
    let (_, state) = json_request(router.clone(), "GET", &base, None, true).await;
    assert_eq!(state["progress"]["last_completed"], 0);
    assert_eq!(state["progress"]["output_frames"], 120);
    assert_eq!(state["progress"]["interpolated_frames"], 60);
    assert_eq!(state["progress"]["render_seconds"], 0.01);
    assert_eq!(state["paused"], true);
    assert_eq!(
        json_request(
            router.clone(),
            "GET",
            &format!("{base}/media/segments/0.ts"),
            None,
            false
        )
        .await
        .0,
        422
    );
    assert_eq!(
        json_request(router.clone(), "DELETE", &base, None, true)
            .await
            .0,
        204
    );
    assert_eq!(fake.canceled.load(Ordering::Relaxed), 1);
    assert_eq!(
        json_request(router.clone(), "GET", &format!("{base}/media"), None, false)
            .await
            .0,
        404
    );
    assert_eq!(
        json_request(router, "DELETE", &base, None, true).await.0,
        204
    );
}
#[tokio::test]
async fn queue_limits_deduplicate_pending_work_and_retain_recent_segments() {
    let gate = Arc::new(Gate::default());
    let fake = Arc::new(Fake {
        gate: Some(gate.clone()),
        ..Default::default()
    });
    let app = App::new(config(), TOKEN.into(), fake.clone());
    let router = api::router(app.clone());
    let (_, created) = json_request(
        router.clone(),
        "POST",
        "/api/v2/sessions",
        Some(body()),
        true,
    )
    .await;
    let session = app.sessions.get(created["id"].as_str().unwrap()).unwrap();
    let first = app.scheduler.request(&session, 0).unwrap();
    wait_until(|| fake.calls.lock().unwrap().get(&0) == Some(&1)).await;
    let duplicate = app.scheduler.request(&session, 0).unwrap();
    let second = app.scheduler.request(&session, 1).unwrap();
    assert_eq!(
        app.scheduler.request(&session, 2).unwrap_err().code,
        "queue_full"
    );
    assert_eq!(
        json_request(router, "POST", "/api/v2/sessions", Some(body()), true)
            .await
            .0,
        429
    );
    gate.release();
    scheduler::wait(first).await.unwrap();
    scheduler::wait(duplicate).await.unwrap();
    scheduler::wait(second).await.unwrap();
    assert_eq!(fake.calls.lock().unwrap().get(&0), Some(&1));
    scheduler::wait(app.scheduler.request(&session, 0).unwrap())
        .await
        .unwrap();
    scheduler::wait(app.scheduler.request(&session, 2).unwrap())
        .await
        .unwrap();
    scheduler::wait(app.scheduler.request(&session, 0).unwrap())
        .await
        .unwrap();
    assert_eq!(fake.calls.lock().unwrap().get(&0), Some(&1));
    scheduler::wait(app.scheduler.request(&session, 1).unwrap())
        .await
        .unwrap();
    assert_eq!(fake.calls.lock().unwrap().get(&1), Some(&2));
}
#[tokio::test]
async fn disconnecting_probe_cancels_native_work_and_releases_its_slot() {
    let fake = Arc::new(Fake {
        probe_block: AtomicBool::new(true),
        ..Default::default()
    });
    let app = App::new(config(), TOKEN.into(), fake.clone());
    let router = api::router(app.clone());
    let work = tokio::spawn(json_request(
        router.clone(),
        "POST",
        "/api/v2/sessions",
        Some(body()),
        true,
    ));
    wait_until(|| fake.probe_started.load(Ordering::Acquire)).await;
    assert_eq!(app.sessions.slots.available_permits(), 0);
    work.abort();
    let _ = work.await;
    wait_until(|| {
        fake.canceled_probes.load(Ordering::Acquire) == 1
            && app.sessions.slots.available_permits() == 1
    })
    .await;
    fake.probe_block.store(false, Ordering::Release);
    assert_eq!(
        json_request(router, "POST", "/api/v2/sessions", Some(body()), true)
            .await
            .0,
        201
    );
}
#[tokio::test]
async fn rate_selection_is_scoped_to_each_session() {
    let app = App::new(config(), TOKEN.into(), Arc::new(Fake::default()));
    let router = api::router(app.clone());
    for path in ["/api/v2/sessions", "/api/v2/browser/sessions"] {
        for rate in [json!(0), json!(90), json!(240), json!("120"), json!(59.94)] {
            let mut request = body();
            request["target_fps"] = rate;
            assert_eq!(
                json_request(router.clone(), "POST", path, Some(request), true)
                    .await
                    .0,
                422
            );
        }
        for rate in [Some(120), Some(60), None] {
            let mut request = body();
            if let Some(fps) = rate {
                request["target_fps"] = json!(fps);
            }
            let (status, created) =
                json_request(router.clone(), "POST", path, Some(request), true).await;
            assert_eq!(status, 201);
            let expected = rate.unwrap_or(60);
            assert_eq!(created["manifest"]["media"]["output_fps"], expected);
            let id = created["id"].as_str().unwrap();
            let session = app.sessions.get(id).unwrap();
            assert_eq!(session.stream.media().segment_frames(0), Some(2 * expected));
            app.sessions.remove(id);
        }
    }
}
#[tokio::test]
async fn browser_profile_has_its_own_authenticated_contract() {
    let fake = Arc::new(Fake::default());
    let app = App::new(config(), TOKEN.into(), fake.clone());
    let router = api::router(app.clone());
    assert_eq!(
        json_request(
            router.clone(),
            "GET",
            "/api/v2/browser/capabilities",
            None,
            false
        )
        .await
        .0,
        401
    );
    let (_, capabilities) = json_request(
        router.clone(),
        "GET",
        "/api/v2/browser/capabilities",
        None,
        true,
    )
    .await;
    assert_eq!(capabilities["video_codec"], "h264");
    assert_eq!(capabilities["output_fps_options"], json!([60, 120]));
    assert_eq!(capabilities["video_codecs"], json!(["h264", "av1"]));
    assert_eq!(
        capabilities["av1_vbr"],
        json!({"default_target_bitrate_mbps":12,"target_bitrate_mbps_range":[1,20],
        "default_max_bitrate_mbps":18,"max_bitrate_mbps_range":[1,20]})
    );
    for (codec, key, value) in [
        ("h264", "qp", 41),
        ("h264", "max_bitrate_mbps", 18),
        ("h264", "target_bitrate_mbps", 12),
        ("av1", "qp", 18),
        ("av1", "target_bitrate_mbps", 0),
        ("av1", "target_bitrate_mbps", 19),
        ("av1", "max_bitrate_mbps", 0),
        ("av1", "max_bitrate_mbps", 21),
        ("hevc", "qp", 18),
    ] {
        let mut request = body();
        request["video_codec"] = codec.into();
        request[key] = value.into();
        assert_eq!(
            json_request(
                router.clone(),
                "POST",
                "/api/v2/browser/sessions",
                Some(request),
                true,
            )
            .await
            .0,
            422
        );
    }
    let mut av1 = body();
    av1["video_codec"] = "av1".into();
    let mut limited = av1.clone();
    limited["max_bitrate_mbps"] = 15.into();
    let mut custom = av1.clone();
    custom["target_bitrate_mbps"] = 10.into();
    custom["max_bitrate_mbps"] = 18.into();
    for (request, mime, encoding) in [
        (
            body(),
            "video/mp4; codecs=\"avc1.64002A,mp4a.40.2\"",
            BrowserEncoding::H264 { qp: 18 },
        ),
        (
            av1,
            "video/mp4; codecs=\"av01.0.09M.08,mp4a.40.2\"",
            BrowserEncoding::Av1(Av1Vbr {
                target_bps: 12_000_000,
                max_bps: 18_000_000,
            }),
        ),
        (
            limited,
            "video/mp4; codecs=\"av01.0.09M.08,mp4a.40.2\"",
            BrowserEncoding::Av1(Av1Vbr {
                target_bps: 10_000_000,
                max_bps: 15_000_000,
            }),
        ),
        (
            custom,
            "video/mp4; codecs=\"av01.0.09M.08,mp4a.40.2\"",
            BrowserEncoding::Av1(Av1Vbr {
                target_bps: 10_000_000,
                max_bps: 18_000_000,
            }),
        ),
    ] {
        let explicit_target = request.get("target_bitrate_mbps").is_some();
        let (status, created) = json_request(
            router.clone(),
            "POST",
            "/api/v2/browser/sessions",
            Some(request),
            true,
        )
        .await;
        assert_eq!(status, 201);
        assert_eq!(created["mime_type"], mime);
        assert_eq!(*fake.last_browser.lock().unwrap(), Some(encoding));
        if let (true, BrowserEncoding::Av1(vbr)) = (explicit_target, encoding) {
            assert_eq!(created["av1_vbr"], json!(vbr));
        } else {
            assert!(created.get("av1_vbr").is_none());
        }
        let id = created["id"].as_str().unwrap();
        assert_eq!(
            json_request(
                router.clone(),
                "DELETE",
                &format!("/api/v2/sessions/{id}"),
                None,
                true,
            )
            .await
            .0,
            204
        );
    }
    assert!(
        app.config.output.browser.is_none(),
        "a browser request cannot change the mpv default"
    );
}

#[tokio::test]
async fn fragment_route_is_authenticated_bounded_and_uses_the_browser_scheduler() {
    let fake = Arc::new(Fake::default());
    let app = App::new(config(), TOKEN.into(), fake.clone());
    let router = api::router(app.clone());
    let upload = |opts: Value, data: Vec<u8>, auth: bool| {
        let mut request = Request::builder()
            .method("POST")
            .uri("/api/v2/browser/fragments")
            .header("X-Modeld-Fragment", opts.to_string());
        if auth {
            request = request.header("Authorization", format!("Bearer {TOKEN}"));
        }
        router
            .clone()
            .oneshot(request.body(Body::from(data)).unwrap())
    };
    let mut example = vec![0; 128];
    example[4..8].copy_from_slice(b"ftyp");
    let opts = json!({"target_fps":120,"duration_seconds":5.4,"video_codec":"av1",
                      "target_bitrate_mbps":12,"max_bitrate_mbps":18});
    assert_eq!(
        upload(opts.clone(), example.clone(), false)
            .await
            .unwrap()
            .status(),
        401
    );
    for (key, value) in [
        ("target_fps", json!(90)),
        ("duration_seconds", json!(0)),
        ("duration_seconds", json!(16.2)),
        ("max_bitrate_mbps", json!(7)),
        ("qp", json!(20)),
        ("video", json!({"urls":["https://example.invalid/"]})),
    ] {
        let mut bad = opts.clone();
        bad[key] = value;
        assert_eq!(
            upload(bad, example.clone(), true).await.unwrap().status(),
            422
        );
    }
    assert_eq!(
        upload(opts.clone(), vec![0; 128], true)
            .await
            .unwrap()
            .status(),
        422
    );
    assert_eq!(
        upload(opts.clone(), vec![0; (16 << 20) + 1], true)
            .await
            .unwrap()
            .status(),
        413
    );
    assert_eq!(app.sessions.slots.available_permits(), 1);
    let response = upload(opts.clone(), example.clone(), true).await.unwrap();
    assert_eq!(response.status(), 201);
    let body: Value =
        serde_json::from_slice(&to_bytes(response.into_body(), 4096).await.unwrap()).unwrap();
    assert_eq!(body["manifest"]["media"]["output_fps"], 120);
    assert_eq!(body["av1_vbr"]["target_bps"], 12_000_000);
    assert_eq!(upload(opts, example, true).await.unwrap().status(), 429);
    app.sessions.remove(body["id"].as_str().unwrap());
    assert_eq!(app.sessions.slots.available_permits(), 1);
}
