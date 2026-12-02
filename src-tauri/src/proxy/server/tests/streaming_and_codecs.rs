use super::*;

#[tokio::test]
async fn transparently_decompresses_zstd_upstream_responses_for_client_and_traffic_store() {
    let json_plain = r#"{"service":"FluxProxy","codec":"zstd","ok":true}"#;
    let html_plain = "<!DOCTYPE html><html><body><h1>Zstd OK</h1></body></html>";
    let large_plain = "FluxProxyZstdLargePayload-".repeat(12_000); // > 256 KiB
    assert!(large_plain.len() > ZSTD_SPAWN_BLOCKING_THRESHOLD_BYTES);
    let sse_plain = "id: z1\nevent: delta\ndata: {\"ok\":true}\n\ndata: [DONE]\n\n";
    let corrupt_payload = b"NOT_A_VALID_ZSTD_FRAME";

    let json_zstd = zstd::encode_all(json_plain.as_bytes(), 3).unwrap();
    let html_br = {
        use std::io::Write;
        let mut buf = Vec::new();
        let mut compressor = brotli::CompressorWriter::new(&mut buf, 4096, 4, 22);
        compressor.write_all(html_plain.as_bytes()).unwrap();
        drop(compressor);
        buf
    };
    let html_zstd = zstd::encode_all(html_br.as_slice(), 3).unwrap();
    let large_zstd = zstd::encode_all(large_plain.as_bytes(), 3).unwrap();
    let sse_zstd = zstd::encode_all(sse_plain.as_bytes(), 3).unwrap();

    let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_addr = upstream_listener.local_addr().unwrap();

    tokio::spawn(async move {
        loop {
            let Ok((tcp_stream, _)) = upstream_listener.accept().await else {
                break;
            };
            let json_zstd = json_zstd.clone();
            let html_zstd = html_zstd.clone();
            let large_zstd = large_zstd.clone();
            let sse_zstd = sse_zstd.clone();
            tokio::spawn(async move {
                let io = TokioIo::new(tcp_stream);
                let svc = service_fn(move |req: Request<Incoming>| {
                    let json_zstd = json_zstd.clone();
                    let html_zstd = html_zstd.clone();
                    let large_zstd = large_zstd.clone();
                    let sse_zstd = sse_zstd.clone();
                    async move {
                        let resp = match req.uri().path() {
                            "/zstd-json" => Response::builder()
                                .status(StatusCode::OK)
                                .header(CONTENT_TYPE, "application/json; charset=utf-8")
                                .header("Content-Encoding", "zstd")
                                .body(Full::new(Bytes::from(json_zstd)))
                                .unwrap(),
                            "/zstd-html" => Response::builder()
                                .status(StatusCode::OK)
                                .header(CONTENT_TYPE, "text/html; charset=utf-8")
                                .header("Content-Encoding", "br, ZSTD")
                                .body(Full::new(Bytes::from(html_zstd)))
                                .unwrap(),
                            "/zstd-large" => Response::builder()
                                .status(StatusCode::OK)
                                .header(CONTENT_TYPE, "text/plain; charset=utf-8")
                                .header("Content-Encoding", "zstd")
                                .body(Full::new(Bytes::from(large_zstd)))
                                .unwrap(),
                            "/zstd-sse" => Response::builder()
                                .status(StatusCode::OK)
                                .header(CONTENT_TYPE, "text/event-stream; charset=utf-8")
                                .header("Content-Encoding", "zstd")
                                .body(Full::new(Bytes::from(sse_zstd)))
                                .unwrap(),
                            "/zstd-corrupt" => Response::builder()
                                .status(StatusCode::OK)
                                .header(CONTENT_TYPE, "application/octet-stream")
                                .header("Content-Encoding", "zstd")
                                .body(Full::new(Bytes::from_static(corrupt_payload)))
                                .unwrap(),
                            _ => Response::builder()
                                .status(StatusCode::NOT_FOUND)
                                .body(Full::new(Bytes::new()))
                                .unwrap(),
                        };
                        Ok::<_, Infallible>(resp)
                    }
                });
                let _ = AutoConnBuilder::new(TokioExecutor::new())
                    .serve_connection_with_upgrades(io, svc)
                    .await;
            });
        }
    });

    let tmp_dir =
        std::env::temp_dir().join(format!("fluxproxy-test-zstd-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&tmp_dir);
    let ca = Arc::new(CertificateAuthority::init_or_load(&tmp_dir).unwrap());
    let rules = Arc::new(RuleEngine::new());
    let filters = Arc::new(ProxyFilterEngine::new());
    let breakpoints = Arc::new(BreakpointEngine::new(None));
    let store = Arc::new(TrafficStore::new(tmp_dir.join("zstd.sqlite")).unwrap());
    let (event_tx, _event_rx) = session_event_channel(DEFAULT_EVENT_CHANNEL_CAPACITY);
    let (removed_tx, _removed_rx) = removed_ids_channel(DEFAULT_REMOVED_CHANNEL_CAPACITY);

    let proxy_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy_addr = proxy_listener.local_addr().unwrap();
    let ctx = Arc::new(SharedProxyContext {
        ca,
        rules,
        filters,
        breakpoints,
        host_remap: Arc::new(HostRemapRegistry::new()),
        upstream_proxy: Arc::new(UpstreamProxyManager::new()),
        throttle: Arc::new(ThrottleEngine::new()),
        store: store.clone(),
        upstream_http_client: test_upstream_http_client(None),
        remote_upstream_http_client: test_remote_upstream_http_client(None),
        shared_http1_tls_config: shared_http1_tls_config().unwrap(),
        client_certs: Arc::new(ClientCertificateStore::in_memory()),
        script_runner: Arc::new(PythonScriptRunner::new(None)),
        active_ws_channels: Arc::new(DashMap::new()),
        event_tx,
        removed_tx,
        active_port: AtomicU16::new(proxy_addr.port()),
        connect_timeout_sec: Arc::new(std::sync::atomic::AtomicU64::new(DEFAULT_UPSTREAM_TIMEOUT_SEC)),
        response_header_timeout_sec: Arc::new(std::sync::atomic::AtomicU64::new(
            crate::models::DEFAULT_RESPONSE_HEADER_TIMEOUT_SEC,
        )),
        composer_timeout_sec: Arc::new(std::sync::atomic::AtomicU64::new(
            crate::models::DEFAULT_COMPOSER_TIMEOUT_SEC,
        )),
        app_handle: None,
        stats_dirty: Arc::new(AtomicBool::new(false)),
    });

    let proxy_ctx = ctx.clone();
    tokio::spawn(async move {
        loop {
            let Ok((tcp_stream, client_addr)) = proxy_listener.accept().await else {
                break;
            };
            let c = proxy_ctx.clone();
            tokio::spawn(async move {
                let io = TokioIo::new(tcp_stream);
                let service = service_fn(move |req: Request<Incoming>| {
                    let inner_c = c.clone();
                    async move {
                        Ok::<_, Infallible>(
                            handle_outer_proxy_request(req, client_addr, None, ClientConnContext::new(), inner_c).await,
                        )
                    }
                });
                let _ = AutoConnBuilder::new(TokioExecutor::new())
                    .serve_connection_with_upgrades(io, service)
                    .await;
            });
        }
    });

    let client = reqwest::Client::builder()
        .proxy(reqwest::Proxy::http(format!("http://{proxy_addr}")).unwrap())
        .build()
        .unwrap();

    // 1. JSON with `Content-Encoding: zstd`
    let json_resp = client
        .get(format!("http://127.0.0.1:{}/zstd-json", upstream_addr.port()))
        .send()
        .await
        .unwrap();
    assert_eq!(json_resp.status(), StatusCode::OK);
    assert!(json_resp.headers().get("content-encoding").is_none());
    assert_eq!(json_resp.text().await.unwrap(), json_plain);

    // 2. HTML with `Content-Encoding: br, ZSTD`
    let html_resp = client
        .get(format!("http://127.0.0.1:{}/zstd-html", upstream_addr.port()))
        .send()
        .await
        .unwrap();
    assert_eq!(html_resp.status(), StatusCode::OK);
    assert!(html_resp.headers().get("content-encoding").is_none());
    assert_eq!(html_resp.text().await.unwrap(), html_plain);

    // 3. Large (> 256 KB) payload via `spawn_blocking`
    let large_resp = client
        .get(format!("http://127.0.0.1:{}/zstd-large", upstream_addr.port()))
        .send()
        .await
        .unwrap();
    assert_eq!(large_resp.status(), StatusCode::OK);
    assert!(large_resp.headers().get("content-encoding").is_none());
    assert_eq!(large_resp.text().await.unwrap(), large_plain);

    // 4. SSE stream with `Content-Encoding: zstd`
    let sse_resp = client
        .get(format!("http://127.0.0.1:{}/zstd-sse", upstream_addr.port()))
        .send()
        .await
        .unwrap();
    assert_eq!(sse_resp.status(), StatusCode::OK);
    assert!(sse_resp.headers().get("content-encoding").is_none());
    assert_eq!(sse_resp.text().await.unwrap(), sse_plain);

    // 5. Corrupt zstd frame preserves `Content-Encoding: zstd` and returns original bytes
    let corrupt_resp = client
        .get(format!("http://127.0.0.1:{}/zstd-corrupt", upstream_addr.port()))
        .send()
        .await
        .unwrap();
    assert_eq!(corrupt_resp.status(), StatusCode::OK);
    assert_eq!(
        corrupt_resp
            .headers()
            .get("content-encoding")
            .and_then(|v| v.to_str().ok()),
        Some("zstd")
    );
    assert_eq!(corrupt_resp.bytes().await.unwrap().as_ref(), corrupt_payload);

    tokio::time::sleep(Duration::from_millis(40)).await;
    let summaries = store.list_summaries();
    let json_summary = summaries
        .iter()
        .find(|s| s.path == "/zstd-json")
        .expect("missing /zstd-json session");
    let json_detail = store.get(json_summary.id).unwrap();
    assert_eq!(json_detail.response_body_text.as_deref(), Some(json_plain));
    assert_eq!(json_detail.summary.body_size, json_plain.len());

    let html_summary = summaries
        .iter()
        .find(|s| s.path == "/zstd-html")
        .expect("missing /zstd-html session");
    let html_detail = store.get(html_summary.id).unwrap();
    assert_eq!(html_detail.response_body_text.as_deref(), Some(html_plain));
    assert_eq!(html_detail.summary.body_size, html_plain.len());

    let large_summary = summaries
        .iter()
        .find(|s| s.path == "/zstd-large")
        .expect("missing /zstd-large session");
    let large_detail = store.get(large_summary.id).unwrap();
    assert_eq!(large_detail.response_body_text.as_deref(), Some(large_plain.as_str()));
    assert_eq!(large_detail.summary.body_size, large_plain.len());

    let sse_summary = summaries
        .iter()
        .find(|s| s.path == "/zstd-sse")
        .expect("missing /zstd-sse session");
    let sse_detail = store.get(sse_summary.id).unwrap();
    assert_eq!(sse_detail.response_body_text.as_deref(), Some(sse_plain));
    assert_eq!(sse_detail.sse_events.len(), 2);
    assert_eq!(sse_detail.sse_events[0].event, "delta");
    assert_eq!(sse_detail.sse_events[1].data, "[DONE]");

    let corrupt_summary = summaries
        .iter()
        .find(|s| s.path == "/zstd-corrupt")
        .expect("missing /zstd-corrupt session");
    let corrupt_detail = store.get(corrupt_summary.id).unwrap();
    assert_eq!(corrupt_detail.summary.body_size, corrupt_payload.len());

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[tokio::test]
async fn streams_video_partial_content_without_full_buffering() {
    let release_second_chunk = Arc::new(tokio::sync::Notify::new());
    let release_clone = release_second_chunk.clone();

    // 1. Mock upstream video server (request 1: 206 Partial Content chunked across a barrier;
    // request 2: truncated 206 video stream to verify mid-stream error recording).
    let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_addr = upstream_listener.local_addr().unwrap();

    tokio::spawn(async move {
        // Request 1: zero-buffering 206 Partial Content
        if let Ok((mut sock, _)) = upstream_listener.accept().await {
            let mut req_buf = [0u8; 2048];
            let _ = sock.read(&mut req_buf).await;
            let headers = b"HTTP/1.1 206 Partial Content\r\n\
                            Content-Type: video/mp4\r\n\
                            Content-Range: bytes 0-32767/1048576\r\n\
                            Content-Length: 32768\r\n\
                            Connection: close\r\n\r\n";
            sock.write_all(headers).await.unwrap();
            sock.write_all(&vec![b'A'; 16_384]).await.unwrap();
            sock.flush().await.unwrap();

            release_clone.notified().await;

            sock.write_all(&vec![b'B'; 16_384]).await.unwrap();
            sock.flush().await.unwrap();
            let _ = sock.shutdown().await;
        }

        // Request 2: mid-stream abrupt EOF before declared Content-Length (65536)
        if let Ok((mut sock, _)) = upstream_listener.accept().await {
            let mut req_buf = [0u8; 2048];
            let _ = sock.read(&mut req_buf).await;
            let headers = b"HTTP/1.1 206 Partial Content\r\n\
                            Content-Type: video/mp4\r\n\
                            Content-Range: bytes 0-65535/1048576\r\n\
                            Content-Length: 65536\r\n\
                            Connection: close\r\n\r\n";
            sock.write_all(headers).await.unwrap();
            sock.write_all(&vec![b'C'; 4_096]).await.unwrap();
            sock.flush().await.unwrap();
            drop(sock);
        }
    });

    let tmp_dir = std::env::temp_dir().join(format!(
        "fluxproxy-test-video-stream-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&tmp_dir);
    std::fs::create_dir_all(&tmp_dir).unwrap();

    let ca = Arc::new(CertificateAuthority::init_or_load(&tmp_dir).unwrap());
    let rules = Arc::new(RuleEngine::new());
    let filters = Arc::new(ProxyFilterEngine::new());
    let breakpoints = Arc::new(BreakpointEngine::new(None));
    let store = Arc::new(TrafficStore::new(tmp_dir.join("video-stream.sqlite")).unwrap());
    let (event_tx, _event_rx) = session_event_channel(DEFAULT_EVENT_CHANNEL_CAPACITY);
    let (removed_tx, _removed_rx) = removed_ids_channel(DEFAULT_REMOVED_CHANNEL_CAPACITY);
    let ctx = Arc::new(SharedProxyContext {
        ca,
        rules,
        filters,
        breakpoints,
        host_remap: Arc::new(HostRemapRegistry::new()),
        upstream_proxy: Arc::new(UpstreamProxyManager::new()),
        throttle: Arc::new(ThrottleEngine::new()),
        store: store.clone(),
        upstream_http_client: test_upstream_http_client(None),
        remote_upstream_http_client: test_remote_upstream_http_client(None),
        shared_http1_tls_config: shared_http1_tls_config().unwrap(),
        client_certs: Arc::new(ClientCertificateStore::in_memory()),
        script_runner: Arc::new(PythonScriptRunner::new(None)),
        active_ws_channels: Arc::new(DashMap::new()),
        event_tx,
        removed_tx,
        active_port: AtomicU16::new(0),
        connect_timeout_sec: Arc::new(std::sync::atomic::AtomicU64::new(DEFAULT_UPSTREAM_TIMEOUT_SEC)),
        response_header_timeout_sec: Arc::new(std::sync::atomic::AtomicU64::new(
            crate::models::DEFAULT_RESPONSE_HEADER_TIMEOUT_SEC,
        )),
        composer_timeout_sec: Arc::new(std::sync::atomic::AtomicU64::new(
            crate::models::DEFAULT_COMPOSER_TIMEOUT_SEC,
        )),
        app_handle: None,
        stats_dirty: Arc::new(AtomicBool::new(false)),
    });

    let proxy_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy_addr = proxy_listener.local_addr().unwrap();
    let proxy_ctx = ctx.clone();

    tokio::spawn(async move {
        loop {
            let Ok((tcp_stream, client_addr)) = proxy_listener.accept().await else {
                break;
            };
            let c = proxy_ctx.clone();
            tokio::spawn(async move {
                let io = TokioIo::new(tcp_stream);
                let service = service_fn(move |req: Request<Incoming>| {
                    let inner_c = c.clone();
                    async move {
                        Ok::<_, Infallible>(
                            handle_outer_proxy_request(req, client_addr, None, ClientConnContext::new(), inner_c).await,
                        )
                    }
                });
                let _ = AutoConnBuilder::new(TokioExecutor::new())
                    .serve_connection_with_upgrades(io, service)
                    .await;
            });
        }
    });

    let client = reqwest::Client::builder()
        .proxy(reqwest::Proxy::http(format!("http://{proxy_addr}")).unwrap())
        .build()
        .unwrap();

    // Start request #1: client MUST receive 206 + first chunk BEFORE chunk #2 is released!
    let mut resp = tokio::time::timeout(
        Duration::from_secs(3),
        client
            .get(format!("http://{upstream_addr}/video.mp4"))
            .header("Range", "bytes=0-32767")
            .send(),
    )
    .await
    .expect("proxied 206 headers must arrive without buffering full video")
    .unwrap();

    assert_eq!(resp.status().as_u16(), 206);
    assert_eq!(
        resp.headers()
            .get("content-type")
            .and_then(|v| v.to_str().ok()),
        Some("video/mp4")
    );
    assert_eq!(
        resp.headers()
            .get("content-range")
            .and_then(|v| v.to_str().ok()),
        Some("bytes 0-32767/1048576")
    );
    assert_eq!(
        resp.headers()
            .get("content-length")
            .and_then(|v| v.to_str().ok()),
        Some("32768")
    );

    let mut received = Vec::new();
    while received.len() < 16_384 {
        let chunk = tokio::time::timeout(Duration::from_secs(3), resp.chunk())
            .await
            .expect("first chunk must arrive while upstream still holds second chunk")
            .unwrap()
            .expect("expected first chunk bytes");
        received.extend_from_slice(&chunk);
    }
    assert!(received[..16_384].iter().all(|&b| b == b'A'));

    // Two-phase check mid-stream: TrafficStore already has status 206 while stream is open
    let mid_detail = store.get(1).expect("session 1 should be committed in phase 1");
    assert_eq!(mid_detail.summary.status, 206);
    assert!(mid_detail.response_body_base64.is_empty());

    // Release second chunk and read to EOF
    release_second_chunk.notify_one();
    while let Some(chunk) = resp.chunk().await.unwrap() {
        received.extend_from_slice(&chunk);
    }
    assert_eq!(received.len(), 32_768);
    assert!(received[16_384..].iter().all(|&b| b == b'B'));

    // Poll until stream task finishes updating final byte count & check binary video was NOT buffered
    let mut final_detail = None;
    for _ in 0..40 {
        if let Some(d) = store.get(1) {
            if d.summary.body_size == 32_768 {
                final_detail = Some(d);
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let final_detail = final_detail.expect("TrafficStore should record 32768 streamed bytes");
    assert_eq!(final_detail.summary.status, 206);
    assert!(final_detail.summary.error.is_none());
    assert!(
        final_detail.response_body_base64.is_empty(),
        "binary video/206 response must not be accumulated into response_body_base64"
    );
    assert!(final_detail.response_body_text.is_none());
    assert!(!final_detail.body_offloaded);

    // Request #2: verify mid-stream truncation error is recorded on session #2
    let mut err_resp = client
        .get(format!("http://{upstream_addr}/broken-video.mp4"))
        .header("Range", "bytes=0-65535")
        .send()
        .await
        .unwrap();
    assert_eq!(err_resp.status().as_u16(), 206);
    while let Ok(Some(_)) = err_resp.chunk().await {}

    let mut broken_detail = None;
    for _ in 0..40 {
        if let Some(d) = store.get(2) {
            if d.summary.error.is_some() {
                broken_detail = Some(d);
                break;
            }
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    let broken_detail = broken_detail.expect("session 2 should record mid-stream error");
    assert!(
        broken_detail
            .summary
            .error
            .as_deref()
            .unwrap_or("")
            .contains("Upstream response stream error"),
        "unexpected stream error text: {:?}",
        broken_detail.summary.error
    );

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[tokio::test]
async fn collect_request_body_limited_enforces_limit_and_returns_payload_too_large() {
    let within = collect_request_body_limited(Full::new(Bytes::from_static(b"hello")), 5)
        .await
        .expect("body equal to limit must succeed");
    assert_eq!(within.as_ref(), b"hello");

    let exceeded = collect_request_body_limited(Full::new(Bytes::from_static(b"hello!")), 5).await;
    match exceeded {
        Err(RequestBodyReadError::PayloadTooLarge(limit)) => assert_eq!(limit, 5),
        other => panic!("expected PayloadTooLarge(5), got {other:?}"),
    }

    // Also test via multi-frame chunked StreamBody crossing the limit
    let chunks = futures_util::stream::iter(vec![
        Ok::<_, Infallible>(Frame::data(Bytes::from_static(b"abc"))),
        Ok::<_, Infallible>(Frame::data(Bytes::from_static(b"def"))),
        Ok::<_, Infallible>(Frame::data(Bytes::from_static(b"ghi"))),
    ]);
    let streamed_exceeded = collect_request_body_limited(StreamBody::new(chunks), 8).await;
    match streamed_exceeded {
        Err(RequestBodyReadError::PayloadTooLarge(limit)) => assert_eq!(limit, 8),
        other => panic!("expected PayloadTooLarge(8) on streamed body, got {other:?}"),
    }
}

#[tokio::test]
async fn python_script_hooks_run_after_zstd_and_skip_sse_and_video_streams() {
    let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_addr = upstream_listener.local_addr().unwrap();

    let zstd_json = zstd::encode_all(br#"{"msg":"hello-zstd"}"#.as_slice(), 1).unwrap();
    let received_req_header = Arc::new(std::sync::Mutex::new(None::<String>));
    let received_req_header_clone = received_req_header.clone();

    tokio::spawn(async move {
        for _ in 0..3 {
            let Ok((mut sock, _)) = upstream_listener.accept().await else {
                break;
            };
            let mut buf = [0u8; 4096];
            let n = sock.read(&mut buf).await.unwrap_or(0);
            let req_str = String::from_utf8_lossy(&buf[..n]).to_string();
            let lower = req_str.to_ascii_lowercase();

            if req_str.contains("/zstd-api") {
                for line in req_str.lines() {
                    if line.to_ascii_lowercase().starts_with("x-from-pyreq:") {
                        if let Ok(mut g) = received_req_header_clone.lock() {
                            *g = Some(line.split_once(':').map(|x| x.1.trim().to_string()).unwrap_or_default());
                        }
                    }
                }
                let head = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Encoding: zstd\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    zstd_json.len()
                );
                sock.write_all(head.as_bytes()).await.unwrap();
                sock.write_all(&zstd_json).await.unwrap();
            } else if req_str.contains("/sse-stream") {
                let body = b"data: {\"ping\":1}\n\n";
                let head = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                sock.write_all(head.as_bytes()).await.unwrap();
                sock.write_all(body).await.unwrap();
            } else if lower.contains("/clip.mp4") {
                let body = vec![b'V'; 1024];
                let head = format!(
                    "HTTP/1.1 206 Partial Content\r\nContent-Type: video/mp4\r\nContent-Range: bytes 0-1023/4096\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                    body.len()
                );
                sock.write_all(head.as_bytes()).await.unwrap();
                sock.write_all(&body).await.unwrap();
            }
            let _ = sock.shutdown().await;
        }
    });

    let tmp_dir = std::env::temp_dir().join(format!(
        "fluxproxy-test-py-hooks-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&tmp_dir);
    std::fs::create_dir_all(&tmp_dir).unwrap();

    let ca = Arc::new(CertificateAuthority::init_or_load(&tmp_dir).unwrap());
    let rules = Arc::new(RuleEngine::new());
    let filters = Arc::new(ProxyFilterEngine::new());
    let breakpoints = Arc::new(BreakpointEngine::new(None));
    let store = Arc::new(TrafficStore::new(tmp_dir.join("py-hooks.sqlite")).unwrap());
    let script_runner = Arc::new(PythonScriptRunner::new(None));
    if !script_runner.get_status().await.available {
        let _ = std::fs::remove_dir_all(&tmp_dir);
        return;
    }

    let py_code = r#"
import json

def on_request(request):
    request["headers"]["X-From-PyReq"] = "signed-v1"

def on_response(response, request):
    response["headers"]["X-From-PyResp"] = "decompressed"
    data = json.loads(response["body"])
    data["via_python"] = True
    response["body"] = json.dumps(data)
"#;
    let status = script_runner.set_script(py_code.to_string(), true).await.unwrap();
    assert!(status.enabled && status.has_on_request && status.has_on_response);

    let (event_tx, _event_rx) = session_event_channel(DEFAULT_EVENT_CHANNEL_CAPACITY);
    let (removed_tx, _removed_rx) = removed_ids_channel(DEFAULT_REMOVED_CHANNEL_CAPACITY);
    let ctx = Arc::new(SharedProxyContext {
        ca,
        rules,
        filters,
        breakpoints,
        host_remap: Arc::new(HostRemapRegistry::new()),
        upstream_proxy: Arc::new(UpstreamProxyManager::new()),
        throttle: Arc::new(ThrottleEngine::new()),
        store: store.clone(),
        upstream_http_client: test_upstream_http_client(None),
        remote_upstream_http_client: test_remote_upstream_http_client(None),
        shared_http1_tls_config: shared_http1_tls_config().unwrap(),
        client_certs: Arc::new(ClientCertificateStore::in_memory()),
        script_runner: script_runner.clone(),
        active_ws_channels: Arc::new(DashMap::new()),
        event_tx,
        removed_tx,
        active_port: AtomicU16::new(0),
        connect_timeout_sec: Arc::new(std::sync::atomic::AtomicU64::new(DEFAULT_UPSTREAM_TIMEOUT_SEC)),
        response_header_timeout_sec: Arc::new(std::sync::atomic::AtomicU64::new(
            crate::models::DEFAULT_RESPONSE_HEADER_TIMEOUT_SEC,
        )),
        composer_timeout_sec: Arc::new(std::sync::atomic::AtomicU64::new(
            crate::models::DEFAULT_COMPOSER_TIMEOUT_SEC,
        )),
        app_handle: None,
        stats_dirty: Arc::new(AtomicBool::new(false)),
    });

    let proxy_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy_addr = proxy_listener.local_addr().unwrap();
    let proxy_ctx = ctx.clone();

    tokio::spawn(async move {
        loop {
            let Ok((tcp_stream, client_addr)) = proxy_listener.accept().await else {
                break;
            };
            let c = proxy_ctx.clone();
            tokio::spawn(async move {
                let io = TokioIo::new(tcp_stream);
                let service = service_fn(move |req: Request<Incoming>| {
                    let inner_c = c.clone();
                    async move {
                        Ok::<_, Infallible>(
                            handle_outer_proxy_request(req, client_addr, None, ClientConnContext::new(), inner_c).await,
                        )
                    }
                });
                let _ = AutoConnBuilder::new(TokioExecutor::new())
                    .serve_connection_with_upgrades(io, service)
                    .await;
            });
        }
    });

    let client = reqwest::Client::builder()
        .proxy(reqwest::Proxy::http(format!("http://{proxy_addr}")).unwrap())
        .build()
        .unwrap();

    // 1. Standard zstd response -> on_request + on_response (after zstd decompression) must run
    let resp_zstd = client
        .get(format!("http://{upstream_addr}/zstd-api"))
        .send()
        .await
        .unwrap();
    assert_eq!(resp_zstd.status().as_u16(), 200);
    assert_eq!(
        resp_zstd.headers().get("x-from-pyresp").and_then(|v| v.to_str().ok()),
        Some("decompressed")
    );
    let zstd_body_text = resp_zstd.text().await.unwrap();
    assert!(zstd_body_text.contains("\"msg\": \"hello-zstd\""));
    assert!(zstd_body_text.contains("\"via_python\": true"));
    assert_eq!(
        received_req_header.lock().unwrap().as_deref(),
        Some("signed-v1")
    );

    // 2. SSE response -> on_request runs (1 more invocation), on_response MUST be skipped
    let resp_sse = client
        .get(format!("http://{upstream_addr}/sse-stream"))
        .send()
        .await
        .unwrap();
    assert_eq!(resp_sse.status().as_u16(), 200);
    assert!(resp_sse.headers().get("x-from-pyresp").is_none());
    let sse_body = resp_sse.text().await.unwrap();
    assert!(sse_body.contains("data: {\"ping\":1}"));

    // 3. 206 video/mp4 response -> on_request runs (1 more invocation), on_response MUST be skipped
    let resp_video = client
        .get(format!("http://{upstream_addr}/clip.mp4"))
        .header("Range", "bytes=0-1023")
        .send()
        .await
        .unwrap();
    assert_eq!(resp_video.status().as_u16(), 206);
    assert!(resp_video.headers().get("x-from-pyresp").is_none());
    let video_bytes = resp_video.bytes().await.unwrap();
    assert_eq!(video_bytes.len(), 1024);

    // Invocations: #1 (on_req + on_resp = 2), #2 SSE (on_req only = 1), #3 206 video (on_req only = 1) => 4 total
    let final_status = script_runner.get_status().await;
    assert_eq!(final_status.invocations_count, 4);

    script_runner.shutdown_sync();
    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[test]
fn sec05_decode_zstd_bounded_enforces_limit_and_decodes_within_limit() {
    let plain = vec![b'A'; 4096];
    let compressed = zstd::encode_all(plain.as_slice(), 1).unwrap();

    let ok = decode_zstd_bounded(&compressed, 4096).expect("within exact limit");
    assert_eq!(ok.len(), 4096);

    let err = decode_zstd_bounded(&compressed, 2048).expect_err("must reject oversized output");
    assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);
}

#[tokio::test]
async fn head_preserves_content_length_and_layered_or_unknown_content_encoding_preserved() {
    use std::io::Write;

    let plain_layered = "MultiLayerEncodedBody-1234567890";
    let gzipped = {
        let mut enc = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
        enc.write_all(plain_layered.as_bytes()).unwrap();
        enc.finish().unwrap()
    };
    let gzip_then_zstd = zstd::encode_all(gzipped.as_slice(), 3).unwrap();
    let unknown_inner = b"OPAQUE_CUSTOM_STREAM";
    let custom_then_zstd = zstd::encode_all(unknown_inner.as_slice(), 3).unwrap();
    let raw_custom = b"RAW_UNKNOWN_ENCODING_BYTES";

    let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_addr = upstream_listener.local_addr().unwrap();

    tokio::spawn(async move {
        loop {
            let Ok((mut sock, _)) = upstream_listener.accept().await else {
                break;
            };
            let gzip_then_zstd = gzip_then_zstd.clone();
            let custom_then_zstd = custom_then_zstd.clone();
            tokio::spawn(async move {
                let mut buf = [0u8; 4096];
                let n = sock.read(&mut buf).await.unwrap_or(0);
                let req_str = String::from_utf8_lossy(&buf[..n]);
                if req_str.starts_with("HEAD ") {
                    let head = "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Length: 4096\r\nConnection: close\r\n\r\n";
                    sock.write_all(head.as_bytes()).await.unwrap();
                } else if req_str.contains("/multi-gzip-zstd") {
                    let head = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Encoding: gzip, zstd\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        gzip_then_zstd.len()
                    );
                    sock.write_all(head.as_bytes()).await.unwrap();
                    sock.write_all(&gzip_then_zstd).await.unwrap();
                } else if req_str.contains("/partial-custom-zstd") {
                    let head = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Encoding: x-custom, zstd\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        custom_then_zstd.len()
                    );
                    sock.write_all(head.as_bytes()).await.unwrap();
                    sock.write_all(&custom_then_zstd).await.unwrap();
                } else if req_str.contains("/unknown-enc") {
                    let head = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: application/octet-stream\r\nContent-Encoding: x-custom-enc\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        raw_custom.len()
                    );
                    sock.write_all(head.as_bytes()).await.unwrap();
                    sock.write_all(raw_custom).await.unwrap();
                }
                let _ = sock.shutdown().await;
            });
        }
    });

    let tmp_dir = std::env::temp_dir().join(format!(
        "fluxproxy-test-head-ce-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&tmp_dir);
    std::fs::create_dir_all(&tmp_dir).unwrap();

    let ca = Arc::new(CertificateAuthority::init_or_load(&tmp_dir).unwrap());
    let rules = Arc::new(RuleEngine::new());
    let filters = Arc::new(ProxyFilterEngine::new());
    let breakpoints = Arc::new(BreakpointEngine::new(None));
    let store = Arc::new(TrafficStore::new(tmp_dir.join("head-ce.sqlite")).unwrap());
    let (event_tx, _event_rx) = session_event_channel(DEFAULT_EVENT_CHANNEL_CAPACITY);
    let (removed_tx, _removed_rx) = removed_ids_channel(DEFAULT_REMOVED_CHANNEL_CAPACITY);

    let ctx = Arc::new(SharedProxyContext {
        ca,
        rules,
        filters,
        breakpoints,
        host_remap: Arc::new(HostRemapRegistry::new()),
        upstream_proxy: Arc::new(UpstreamProxyManager::new()),
        throttle: Arc::new(ThrottleEngine::new()),
        store,
        upstream_http_client: test_upstream_http_client(None),
        remote_upstream_http_client: test_remote_upstream_http_client(None),
        shared_http1_tls_config: shared_http1_tls_config().unwrap(),
        client_certs: Arc::new(ClientCertificateStore::in_memory()),
        script_runner: Arc::new(PythonScriptRunner::new(None)),
        active_ws_channels: Arc::new(DashMap::new()),
        event_tx,
        removed_tx,
        active_port: AtomicU16::new(0),
        connect_timeout_sec: Arc::new(std::sync::atomic::AtomicU64::new(DEFAULT_UPSTREAM_TIMEOUT_SEC)),
        response_header_timeout_sec: Arc::new(std::sync::atomic::AtomicU64::new(
            crate::models::DEFAULT_RESPONSE_HEADER_TIMEOUT_SEC,
        )),
        composer_timeout_sec: Arc::new(std::sync::atomic::AtomicU64::new(
            crate::models::DEFAULT_COMPOSER_TIMEOUT_SEC,
        )),
        app_handle: None,
        stats_dirty: Arc::new(AtomicBool::new(false)),
    });

    let proxy_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy_addr = proxy_listener.local_addr().unwrap();
    let proxy_ctx = ctx.clone();

    tokio::spawn(async move {
        loop {
            let Ok((tcp_stream, client_addr)) = proxy_listener.accept().await else {
                break;
            };
            let c = proxy_ctx.clone();
            tokio::spawn(async move {
                let io = TokioIo::new(tcp_stream);
                let service = service_fn(move |req: Request<Incoming>| {
                    let inner_c = c.clone();
                    async move {
                        Ok::<_, Infallible>(
                            handle_outer_proxy_request(req, client_addr, None, ClientConnContext::new(), inner_c).await,
                        )
                    }
                });
                let _ = AutoConnBuilder::new(TokioExecutor::new())
                    .serve_connection_with_upgrades(io, service)
                    .await;
            });
        }
    });

    let client = reqwest::Client::builder()
        .proxy(reqwest::Proxy::http(format!("http://{proxy_addr}")).unwrap())
        .build()
        .unwrap();

    // 1. HEAD preserves original Content-Length: 4096
    let head_resp = client
        .head(format!("http://{upstream_addr}/file.bin"))
        .send()
        .await
        .unwrap();
    assert_eq!(head_resp.status(), StatusCode::OK);
    assert_eq!(
        head_resp
            .headers()
            .get("content-length")
            .and_then(|v| v.to_str().ok()),
        Some("4096")
    );

    // 2. Multi-layer gzip, zstd -> both layers decoded, Content-Encoding removed
    let multi_resp = client
        .get(format!("http://{upstream_addr}/multi-gzip-zstd"))
        .send()
        .await
        .unwrap();
    assert!(multi_resp.headers().get("content-encoding").is_none());
    assert_eq!(multi_resp.text().await.unwrap(), plain_layered);

    // 3. Partial x-custom, zstd -> zstd peeled, x-custom preserved
    let partial_resp = client
        .get(format!("http://{upstream_addr}/partial-custom-zstd"))
        .send()
        .await
        .unwrap();
    assert_eq!(
        partial_resp
            .headers()
            .get("content-encoding")
            .and_then(|v| v.to_str().ok()),
        Some("x-custom")
    );
    assert_eq!(partial_resp.bytes().await.unwrap().as_ref(), unknown_inner);

    // 4. Unknown Content-Encoding preserved verbatim with original bytes
    let unknown_resp = client
        .get(format!("http://{upstream_addr}/unknown-enc"))
        .send()
        .await
        .unwrap();
    assert_eq!(
        unknown_resp
            .headers()
            .get("content-encoding")
            .and_then(|v| v.to_str().ok()),
        Some("x-custom-enc")
    );
    assert_eq!(unknown_resp.bytes().await.unwrap().as_ref(), raw_custom);

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[tokio::test]
async fn collect_response_body_limited_and_http_handler_enforce_64mib_cap() {
    use crate::models::{ThrottleConfig, ThrottlePreset};
    use super::http_handler::{collect_response_body_limited, ResponseBodyReadError};

    // 1. Unit check on collect_response_body_limited (both unthrottled and throttled paths)
    let make_chunks = || {
        vec![
            Ok::<_, Infallible>(Frame::data(Bytes::from(vec![b'A'; 600]))),
            Ok(Frame::data(Bytes::from(vec![b'B'; 600]))),
        ]
    };
    let throttle = ThrottleEngine::new();
    let body_unthrottled = StreamBody::new(futures_util::stream::iter(make_chunks()));
    let err1 = collect_response_body_limited(body_unthrottled, &throttle, 1024)
        .await
        .unwrap_err();
    assert!(matches!(
        err1,
        ResponseBodyReadError::PayloadTooLarge { limit: 1024, .. }
    ));

    throttle.set_config(ThrottleConfig {
        preset: ThrottlePreset::Custom,
        download_kbps: 1_000_000,
        upload_kbps: 1_000_000,
        latency_ms: 0,
    });
    let body_throttled = StreamBody::new(futures_util::stream::iter(make_chunks()));
    let err2 = collect_response_body_limited(body_throttled, &throttle, 1024)
        .await
        .unwrap_err();
    assert!(matches!(
        err2,
        ResponseBodyReadError::PayloadTooLarge { limit: 1024, .. }
    ));

    // 2. Full proxy HTTP chunked response exceeding MAX_BUFFERED_RESPONSE_BODY_BYTES (64 MiB) returns 502 cleanly
    static CHUNK_64K: [u8; 64 * 1024] = [b'Z'; 64 * 1024];
    let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_addr = upstream_listener.local_addr().unwrap();
    tokio::spawn(async move {
        if let Ok((stream, _)) = upstream_listener.accept().await {
            let io = TokioIo::new(stream);
            let svc = service_fn(|_req: Request<Incoming>| async move {
                let s = futures_util::stream::iter((0..1026).map(|_| {
                    Ok::<_, Infallible>(Frame::data(Bytes::from_static(&CHUNK_64K)))
                }));
                Ok::<_, Infallible>(
                    Response::builder()
                        .status(StatusCode::OK)
                        .header(CONTENT_TYPE, "application/json")
                        .body(StreamBody::new(s))
                        .unwrap(),
                )
            });
            let _ = AutoConnBuilder::new(TokioExecutor::new())
                .serve_connection(io, svc)
                .await;
        }
    });

    let tmp_dir = std::env::temp_dir().join(format!(
        "fluxproxy-test-oom-cap-{}",
        std::process::id()
    ));
    let _ = std::fs::remove_dir_all(&tmp_dir);
    std::fs::create_dir_all(&tmp_dir).unwrap();

    let ca = Arc::new(CertificateAuthority::init_or_load(&tmp_dir).unwrap());
    let rules = Arc::new(RuleEngine::new());
    // Stage 44 BUG-05 spills unhooked chunked responses >2 MiB to streaming; attach an
    // OverrideStatus rule so this test exercises the 64 MiB buffered OOM cap path.
    rules.set_rules(vec![crate::models::AutoResponderRule {
        id: "oom-cap-buffered".into(),
        enabled: true,
        name: "Require Buffered Mode for 64 MiB Cap".into(),
        match_target: crate::models::RuleMatchTarget::UrlContains,
        pattern: "/huge-chunked".into(),
        method_filter: None,
        header_name: None,
        action: RuleActionType::OverrideStatus,
        status_code: 201,
        latency_ms: 0,
        response_headers: Vec::new(),
        response_body: String::new(),
    }]);
    let filters = Arc::new(ProxyFilterEngine::new());
    let breakpoints = Arc::new(BreakpointEngine::new(None));
    let store = Arc::new(TrafficStore::new(tmp_dir.join("oom-cap.sqlite")).unwrap());
    let (event_tx, _event_rx) = session_event_channel(DEFAULT_EVENT_CHANNEL_CAPACITY);
    let (removed_tx, _removed_rx) = removed_ids_channel(DEFAULT_REMOVED_CHANNEL_CAPACITY);

    let ctx = Arc::new(SharedProxyContext {
        ca,
        rules,
        filters,
        breakpoints,
        host_remap: Arc::new(HostRemapRegistry::new()),
        upstream_proxy: Arc::new(UpstreamProxyManager::new()),
        throttle: Arc::new(ThrottleEngine::new()),
        store: store.clone(),
        upstream_http_client: test_upstream_http_client(None),
        remote_upstream_http_client: test_remote_upstream_http_client(None),
        shared_http1_tls_config: shared_http1_tls_config().unwrap(),
        client_certs: Arc::new(ClientCertificateStore::in_memory()),
        script_runner: Arc::new(PythonScriptRunner::new(None)),
        active_ws_channels: Arc::new(DashMap::new()),
        event_tx,
        removed_tx,
        active_port: AtomicU16::new(0),
        connect_timeout_sec: Arc::new(std::sync::atomic::AtomicU64::new(DEFAULT_UPSTREAM_TIMEOUT_SEC)),
        response_header_timeout_sec: Arc::new(std::sync::atomic::AtomicU64::new(
            crate::models::DEFAULT_RESPONSE_HEADER_TIMEOUT_SEC,
        )),
        composer_timeout_sec: Arc::new(std::sync::atomic::AtomicU64::new(
            crate::models::DEFAULT_COMPOSER_TIMEOUT_SEC,
        )),
        app_handle: None,
        stats_dirty: Arc::new(AtomicBool::new(false)),
    });

    let proxy_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let proxy_addr = proxy_listener.local_addr().unwrap();
    let proxy_ctx = ctx.clone();
    tokio::spawn(async move {
        if let Ok((tcp_stream, client_addr)) = proxy_listener.accept().await {
            let io = TokioIo::new(tcp_stream);
            let service = service_fn(move |req: Request<Incoming>| {
                let inner_c = proxy_ctx.clone();
                async move {
                    Ok::<_, Infallible>(
                        handle_outer_proxy_request(
                            req,
                            client_addr,
                            None,
                            ClientConnContext::new(),
                            inner_c,
                        )
                        .await,
                    )
                }
            });
            let _ = AutoConnBuilder::new(TokioExecutor::new())
                .serve_connection_with_upgrades(io, service)
                .await;
        }
    });

    let client = reqwest::Client::builder()
        .proxy(reqwest::Proxy::http(format!("http://{proxy_addr}")).unwrap())
        .build()
        .unwrap();
    let resp = client
        .get(format!("http://{upstream_addr}/huge-chunked"))
        .send()
        .await
        .unwrap();
    assert_eq!(resp.status(), StatusCode::BAD_GATEWAY);
    let err_body = resp.text().await.unwrap();
    assert!(err_body.contains("exceeds maximum buffered limit"));

    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[tokio::test]
async fn bug02_mid_stream_upstream_error_aborts_http1_and_resets_http2_stream() {
    let raw_upstream = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_addr = raw_upstream.local_addr().unwrap();

    tokio::spawn(async move {
        while let Ok((mut sock, _)) = raw_upstream.accept().await {
            tokio::spawn(async move {
                let mut req_buf = [0u8; 4096];
                let n = sock.read(&mut req_buf).await.unwrap_or(0);
                if n == 0 {
                    return;
                }
                let req_text = String::from_utf8_lossy(&req_buf[..n]);
                let ct = if req_text.contains("/sse-abort") {
                    "text/event-stream"
                } else {
                    "video/mp4"
                };
                let head = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: {ct}\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n"
                );
                let _ = sock.write_all(head.as_bytes()).await;
                let _ = sock.flush().await;
                tokio::time::sleep(Duration::from_millis(25)).await;
                // Truncate chunked response mid-stream (no terminating `0\r\n\r\n`)
                drop(sock);
            });
        }
    });

    let (controller, _rules, _filters, store, tmp_dir) = make_stage44_controller("bug02_abort");
    let status = controller.start("127.0.0.1".into(), 0).await.unwrap();
    let proxy_addr: std::net::SocketAddr = format!("127.0.0.1:{}", status.port).parse().unwrap();

    // 1. HTTP/1.1 raw-stream (`video/mp4`) and SSE (`text/event-stream`) must fail on client read instead of returning clean EOF
    let h1_client = reqwest::Client::builder()
        .proxy(reqwest::Proxy::http(format!("http://{proxy_addr}")).unwrap())
        .build()
        .unwrap();

    for path in ["/video-abort", "/sse-abort"] {
        let resp = h1_client
            .get(format!("http://{upstream_addr}{path}"))
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let body_err = resp.bytes().await;
        assert!(
            body_err.is_err(),
            "HTTP/1.1 client reading truncated upstream on {path} must observe stream error, got {body_err:?}"
        );
    }

    // 2. HTTP/2 client (`h2c` prior knowledge) must observe an RST_STREAM / body error instead of clean END_STREAM
    let tcp = TcpStream::connect(proxy_addr).await.unwrap();
    let (mut sender, conn) = hyper::client::conn::http2::Builder::new(TokioExecutor::new())
        .handshake::<_, http_body_util::Empty<Bytes>>(TokioIo::new(tcp))
        .await
        .unwrap();
    tokio::spawn(async move {
        let _ = conn.await;
    });

    let h2_req = Request::builder()
        .method(hyper::Method::GET)
        .uri(format!("http://{upstream_addr}/video-abort-h2"))
        .header("host", upstream_addr.to_string())
        .body(http_body_util::Empty::<Bytes>::new())
        .unwrap();
    let h2_resp = sender.send_request(h2_req).await.unwrap();
    assert_eq!(h2_resp.status(), StatusCode::OK);
    let h2_collect = h2_resp.into_body().collect().await;
    assert!(
        h2_collect.is_err(),
        "HTTP/2 client reading truncated upstream must observe RST_STREAM error, got {h2_collect:?}"
    );

    tokio::time::sleep(Duration::from_millis(60)).await;
    let summaries = store.list_summaries();
    assert_eq!(summaries.len(), 3);
    assert!(
        summaries.iter().all(|s| s.error.is_some()),
        "all truncated sessions must record summary.error, got: {summaries:?}"
    );

    controller.shutdown_sync();
    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[tokio::test]
async fn bug02_forwards_http2_and_grpc_trailers_across_buffered_and_streaming_paths() {
    let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_addr = upstream_listener.local_addr().unwrap();

    tokio::spawn(async move {
        while let Ok((stream, _)) = upstream_listener.accept().await {
            tokio::spawn(async move {
                let io = TokioIo::new(stream);
                let svc = service_fn(|req: Request<Incoming>| async move {
                    let path = req.uri().path().to_string();
                    let (content_type, payload, trailer_msg) = match path.as_str() {
                        "/grpc-unary" => (
                            "application/grpc",
                            Bytes::from_static(b"\x00\x00\x00\x00\x05hello"),
                            "unary-ok",
                        ),
                        "/grpc-stream" => (
                            "video/mp4",
                            Bytes::from_static(b"stream-frame-1|stream-frame-2"),
                            "stream-ok",
                        ),
                        _ => (
                            "text/event-stream",
                            Bytes::from_static(b"data: hello\n\n"),
                            "sse-ok",
                        ),
                    };

                    let mut trailers = http::HeaderMap::new();
                    trailers.insert("grpc-status", http::HeaderValue::from_static("0"));
                    trailers.insert(
                        "grpc-message",
                        http::HeaderValue::from_str(trailer_msg).unwrap(),
                    );

                    let frames = vec![
                        Ok::<_, std::convert::Infallible>(Frame::data(payload)),
                        Ok(Frame::trailers(trailers)),
                    ];
                    Ok::<_, std::convert::Infallible>(
                        Response::builder()
                            .status(StatusCode::OK)
                            .header(CONTENT_TYPE, content_type)
                            .header("trailer", "grpc-status, grpc-message")
                            .body(StreamBody::new(futures_util::stream::iter(frames)))
                            .unwrap(),
                    )
                });
                let _ = AutoConnBuilder::new(TokioExecutor::new())
                    .serve_connection(io, svc)
                    .await;
            });
        }
    });

    let (controller, _rules, _filters, _store, tmp_dir) = make_stage44_controller("bug02_trailers");
    let status = controller.start("127.0.0.1".into(), 0).await.unwrap();
    let proxy_addr: std::net::SocketAddr = format!("127.0.0.1:{}", status.port).parse().unwrap();

    // 1. HTTP/2 client verifies trailers across buffered (`application/grpc`), raw-stream (`video/mp4`), and SSE paths
    let tcp = TcpStream::connect(proxy_addr).await.unwrap();
    let (mut sender, conn) = hyper::client::conn::http2::Builder::new(TokioExecutor::new())
        .handshake::<_, http_body_util::Empty<Bytes>>(TokioIo::new(tcp))
        .await
        .unwrap();
    tokio::spawn(async move {
        let _ = conn.await;
    });

    for (path, expected_body, expected_msg) in [
        (
            "/grpc-unary",
            b"\x00\x00\x00\x00\x05hello".as_slice(),
            "unary-ok",
        ),
        (
            "/grpc-stream",
            b"stream-frame-1|stream-frame-2".as_slice(),
            "stream-ok",
        ),
        ("/sse-trailers", b"data: hello\n\n".as_slice(), "sse-ok"),
    ] {
        let req = Request::builder()
            .method(hyper::Method::POST)
            .uri(format!("http://{upstream_addr}{path}"))
            .header("host", upstream_addr.to_string())
            .header("te", "trailers")
            .body(http_body_util::Empty::<Bytes>::new())
            .unwrap();
        let resp = sender.send_request(req).await.unwrap();
        assert_eq!(resp.version(), http::Version::HTTP_2);
        assert_eq!(resp.status(), StatusCode::OK);
        let collected = resp.into_body().collect().await.unwrap();
        let trailers = collected
            .trailers()
            .unwrap_or_else(|| panic!("expected trailers on HTTP/2 path {path}"));
        assert_eq!(
            trailers.get("grpc-status").and_then(|v| v.to_str().ok()),
            Some("0"),
            "missing grpc-status trailer on {path}"
        );
        assert_eq!(
            trailers.get("grpc-message").and_then(|v| v.to_str().ok()),
            Some(expected_msg),
            "missing grpc-message trailer on {path}"
        );
        assert_eq!(collected.to_bytes().as_ref(), expected_body);
    }

    // 2. HTTP/1.1 client also receives chunked trailers on streaming responses
    let h1_tcp = TcpStream::connect(proxy_addr).await.unwrap();
    let (mut h1_sender, h1_conn) = hyper::client::conn::http1::Builder::new()
        .handshake::<_, http_body_util::Empty<Bytes>>(TokioIo::new(h1_tcp))
        .await
        .unwrap();
    tokio::spawn(async move {
        let _ = h1_conn.await;
    });
    let h1_req = Request::builder()
        .method(hyper::Method::GET)
        .uri(format!("http://{upstream_addr}/grpc-stream"))
        .header("host", upstream_addr.to_string())
        .header("te", "trailers")
        .body(http_body_util::Empty::<Bytes>::new())
        .unwrap();
    let h1_resp = h1_sender.send_request(h1_req).await.unwrap();
    assert_eq!(h1_resp.status(), StatusCode::OK);
    let h1_collected = h1_resp.into_body().collect().await.unwrap();
    let h1_trailers = h1_collected
        .trailers()
        .expect("expected chunked trailers on HTTP/1.1 stream");
    assert_eq!(
        h1_trailers.get("grpc-status").and_then(|v| v.to_str().ok()),
        Some("0")
    );
    assert_eq!(
        h1_trailers.get("grpc-message").and_then(|v| v.to_str().ok()),
        Some("stream-ok")
    );
    assert_eq!(
        h1_collected.to_bytes().as_ref(),
        b"stream-frame-1|stream-frame-2"
    );

    controller.shutdown_sync();
    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[tokio::test]
async fn bug01_clear_during_streaming_response_does_not_resurrect_session_with_missing_offloaded_request() {
    use tokio::sync::oneshot;

    let (chunk1_sent_tx, chunk1_sent_rx) = oneshot::channel::<()>();
    let (release_chunk2_tx, release_chunk2_rx) = oneshot::channel::<()>();
    let chunk1_tx_cell = Arc::new(std::sync::Mutex::new(Some(chunk1_sent_tx)));
    let chunk2_rx_cell = Arc::new(std::sync::Mutex::new(Some(release_chunk2_rx)));

    let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_addr = upstream_listener.local_addr().unwrap();

    tokio::spawn(async move {
        if let Ok((stream, _)) = upstream_listener.accept().await {
            let io = TokioIo::new(stream);
            let svc = service_fn(move |req: Request<Incoming>| {
                let c1_tx = Arc::clone(&chunk1_tx_cell);
                let c2_rx = Arc::clone(&chunk2_rx_cell);
                async move {
                    let _ = req.into_body().collect().await;
                    let tx = c1_tx.lock().unwrap().take();
                    let rx = c2_rx.lock().unwrap().take();
                    let body_stream = async_stream_chunks(tx, rx);
                    Ok::<_, std::convert::Infallible>(
                        Response::builder()
                            .status(StatusCode::OK)
                            .header(CONTENT_TYPE, "video/mp4")
                            .body(StreamBody::new(body_stream))
                            .unwrap(),
                    )
                }
            });
            let _ = AutoConnBuilder::new(TokioExecutor::new())
                .serve_connection(io, svc)
                .await;
        }
    });

    fn async_stream_chunks(
        chunk1_tx: Option<oneshot::Sender<()>>,
        release_rx: Option<oneshot::Receiver<()>>,
    ) -> futures_util::stream::BoxStream<
        'static,
        Result<Frame<Bytes>, std::convert::Infallible>,
    > {
        Box::pin(futures_util::stream::unfold(
            (0u8, chunk1_tx, release_rx),
            |(step, mut c1_tx, mut r_rx)| async move {
                match step {
                    0 => {
                        if let Some(tx) = c1_tx.take() {
                            let _ = tx.send(());
                        }
                        Some((
                            Ok(Frame::data(Bytes::from_static(b"video-chunk-1-"))),
                            (1, c1_tx, r_rx),
                        ))
                    }
                    1 => {
                        if let Some(rx) = r_rx.take() {
                            let _ = rx.await;
                        }
                        Some((
                            Ok(Frame::data(Bytes::from_static(b"video-chunk-2"))),
                            (2, c1_tx, r_rx),
                        ))
                    }
                    _ => None,
                }
            },
        ))
    }

    let (controller, _rules, _filters, store, tmp_dir) = make_stage44_controller("bug01_clear");
    let status = controller.start("127.0.0.1".into(), 0).await.unwrap();
    let proxy_addr = format!("127.0.0.1:{}", status.port);

    let heavy_req_body = vec![b'R'; BODY_OFFLOAD_THRESHOLD_BYTES + 16 * 1024];
    let heavy_req_len = heavy_req_body.len();

    let client = reqwest::Client::builder()
        .proxy(reqwest::Proxy::http(format!("http://{proxy_addr}")).unwrap())
        .build()
        .unwrap();

    let req_task = tokio::spawn(async move {
        client
            .post(format!("http://{upstream_addr}/stream.mp4"))
            .body(heavy_req_body)
            .send()
            .await
            .unwrap()
            .bytes()
            .await
            .unwrap()
    });

    // Wait until Phase 1 of `build_and_spawn_raw_stream_response` has recorded status=200 (after
    // `record_in_flight_session_with_remap` status=0) and chunk 1 is dispatched
    chunk1_sent_rx.await.unwrap();
    let session_id = {
        let mut found = None;
        for _ in 0..80 {
            let summaries = store.list_summaries();
            if let Some(s) = summaries.iter().find(|s| s.status == 200) {
                found = Some(s.id);
                break;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        found.expect("Phase 1 streaming session (status=200) must be visible in store")
    };

    let phase1_detail = store.get_async(session_id).await.expect("Phase 1 detail");
    assert!(phase1_detail.request_body_offloaded);
    let loaded_req = store
        .load_session_body_async(session_id, false)
        .await
        .expect("offloaded request body readable before Clear");
    assert_eq!(loaded_req.body_size, heavy_req_len);

    // Trigger Clear mid-stream (deletes RAM entry and offloaded (id, 0) blob, bumps clear_epoch)
    let epoch_before = store.clear_epoch();
    store.clear_async().await;
    assert_eq!(store.len(), 0);
    assert_eq!(store.clear_epoch(), epoch_before + 1);

    // Let upstream finish streaming chunk 2 and close response
    let _ = release_chunk2_tx.send(());
    let resp_bytes = req_task.await.unwrap();
    assert_eq!(resp_bytes.as_ref(), b"video-chunk-1-video-chunk-2");

    tokio::time::sleep(Duration::from_millis(80)).await;
    assert_eq!(
        store.len(),
        0,
        "Phase 2 stream finalization must NOT resurrect a session cleared mid-stream"
    );
    assert!(store.get_async(session_id).await.is_none());

    // Defense-in-depth check on TrafficStore directly: missing (id, 0) blob clears `request_body_offloaded`
    let orphan_id = store.allocate_id();
    let mut orphan_detail = phase1_detail.clone();
    orphan_detail.summary.id = orphan_id;
    orphan_detail.request_body_offloaded = true;
    orphan_detail.request_body_base64.clear();
    orphan_detail.request_body_text = None;
    store.insert_with_bodies_async(orphan_detail, None, None).await;
    let checked = store.get_async(orphan_id).await.expect("orphan detail inserted");
    assert!(
        !checked.request_body_offloaded,
        "request_body_offloaded must be cleared when offloaded blob (id, 0) does not exist"
    );

    controller.shutdown_sync();
    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[tokio::test]
async fn bug04_on_response_unified_2mib_wire_threshold_and_4mib_decompressed_cap() {
    use std::convert::Infallible;

    let large_len = BODY_OFFLOAD_THRESHOLD_BYTES + 32 * 1024;
    let chunk_64k = Bytes::from(vec![b'L'; 64 * 1024]);
    let upstream_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let upstream_addr = upstream_listener.local_addr().unwrap();

    tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = upstream_listener.accept().await else {
                break;
            };
            let chunk_64k = chunk_64k.clone();
            tokio::spawn(async move {
                let io = TokioIo::new(stream);
                let svc = service_fn(move |req: Request<Incoming>| {
                    let chunk_64k = chunk_64k.clone();
                    async move {
                        match req.uri().path() {
                            "/chunked-over-2mib" => {
                                let mut remaining = large_len;
                                let mut chunks = Vec::new();
                                while remaining > 0 {
                                    let take = remaining.min(chunk_64k.len());
                                    chunks.push(Ok::<_, ProxyBodyError>(Frame::data(
                                        chunk_64k.slice(..take),
                                    )));
                                    remaining -= take;
                                }
                                Ok::<_, Infallible>(
                                    Response::builder()
                                        .status(StatusCode::OK)
                                        .header(CONTENT_TYPE, "application/octet-stream")
                                        .body(http_body_util::BodyExt::boxed(StreamBody::new(
                                            futures_util::stream::iter(chunks),
                                        )))
                                        .unwrap(),
                                )
                            }
                            "/cl-over-2mib" => {
                                let body = vec![b'C'; large_len];
                                Ok::<_, Infallible>(
                                    Response::builder()
                                        .status(StatusCode::OK)
                                        .header(CONTENT_TYPE, "application/octet-stream")
                                        .header(http::header::CONTENT_LENGTH, large_len.to_string())
                                        .body(boxed_full(Bytes::from(body)))
                                        .unwrap(),
                                )
                            }
                            "/zstd-within-4mib" => {
                                let z = zstd::encode_all(vec![b'Z'; 4_000_000].as_slice(), 3)
                                    .unwrap();
                                assert!(z.len() < BODY_OFFLOAD_THRESHOLD_BYTES);
                                Ok::<_, Infallible>(
                                    Response::builder()
                                        .status(StatusCode::OK)
                                        .header(CONTENT_TYPE, "text/plain")
                                        .header("Content-Encoding", "zstd")
                                        .body(boxed_full(Bytes::from(z)))
                                        .unwrap(),
                                )
                            }
                            "/zstd-over-4mib" => {
                                let z = zstd::encode_all(
                                    vec![b'Y'; 4 * 1024 * 1024 + 4096].as_slice(),
                                    3,
                                )
                                .unwrap();
                                assert!(z.len() < BODY_OFFLOAD_THRESHOLD_BYTES);
                                Ok::<_, Infallible>(
                                    Response::builder()
                                        .status(StatusCode::OK)
                                        .header(CONTENT_TYPE, "text/plain")
                                        .header("Content-Encoding", "zstd")
                                        .body(boxed_full(Bytes::from(z)))
                                        .unwrap(),
                                )
                            }
                            _ => Ok::<_, Infallible>(plain_response(StatusCode::NOT_FOUND, "missing")),
                        }
                    }
                });
                let _ = AutoConnBuilder::new(TokioExecutor::new())
                    .serve_connection(io, svc)
                    .await;
            });
        }
    });

    let (controller, _rules, _filters, _store, tmp_dir) = make_stage44_controller("bug04_2mib");
    controller
        .context
        .script_runner
        .force_enable_response_hook_for_test();
    let status = controller.start("127.0.0.1".into(), 0).await.unwrap();
    let client = reqwest::Client::builder()
        .proxy(reqwest::Proxy::http(format!("http://127.0.0.1:{}", status.port)).unwrap())
        .no_gzip()
        .no_brotli()
        .no_deflate()
        .no_zstd()
        .build()
        .unwrap();

    // 1. Chunked > 2 MiB spills seamlessly & emits warn log
    let chunked_resp = client
        .get(format!("http://{upstream_addr}/chunked-over-2mib"))
        .send()
        .await
        .unwrap();
    assert_eq!(chunked_resp.status(), StatusCode::OK);
    let chunked_bytes = chunked_resp.bytes().await.unwrap();
    assert_eq!(chunked_bytes.len(), large_len);

    // 2. Content-Length > 2 MiB streams directly & emits warn log
    let cl_resp = client
        .get(format!("http://{upstream_addr}/cl-over-2mib"))
        .send()
        .await
        .unwrap();
    assert_eq!(cl_resp.status(), StatusCode::OK);
    let cl_bytes = cl_resp.bytes().await.unwrap();
    assert_eq!(cl_bytes.len(), large_len);

    let warn_logs = controller.context.script_runner.take_test_logs();
    assert_eq!(
        warn_logs
            .iter()
            .filter(|l| l.level == "warn"
                && l.hook.as_deref() == Some("on_response")
                && l.message.contains("2 MiB"))
            .count(),
        2,
        "expected 2 warn logs when > 2 MiB chunked and Content-Length responses bypass on_response, got: {warn_logs:?}"
    );

    // 3. If Python is available, test compressed <= 2 MiB wire expanding <= 4 MiB vs > 4 MiB
    if controller.context.script_runner.get_status().await.available {
        let py_code = r#"
def on_response(response, request):
    response["headers"]["X-Py-Resp-Hit"] = "1"
"#;
        controller
            .context
            .script_runner
            .set_script(py_code.to_string(), true)
            .await
            .unwrap();
        let _ = controller.context.script_runner.take_test_logs();

        let within = client
            .get(format!("http://{upstream_addr}/zstd-within-4mib"))
            .send()
            .await
            .unwrap();
        assert_eq!(within.status(), StatusCode::OK);
        assert_eq!(
            within
                .headers()
                .get("x-py-resp-hit")
                .and_then(|v| v.to_str().ok()),
            Some("1"),
            "compressed response <= 2 MiB wire expanding <= 4 MiB must invoke on_response"
        );

        let over_4mib = client
            .get(format!("http://{upstream_addr}/zstd-over-4mib"))
            .send()
            .await
            .unwrap();
        assert_eq!(over_4mib.status(), StatusCode::OK);
        assert!(
            over_4mib.headers().get("x-py-resp-hit").is_none(),
            "compressed response expanding > 4 MiB must skip on_response"
        );
    }

    controller.shutdown_sync();
    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[tokio::test]
async fn bug04_autoresponder_and_python_mock_strip_body_for_head_204_304() {
    // 1. Direct invariant check on `normalize_mock_response_body_and_headers`
    let mut head_headers = vec![HeaderPair::new("X-Mock", "1")];
    let mut head_body = b"hello world".to_vec();
    normalize_mock_response_body_and_headers("HEAD", 200, &mut head_headers, &mut head_body);
    assert!(head_body.is_empty());
    assert!(head_headers
        .iter()
        .any(|h| h.name.eq_ignore_ascii_case("content-length") && h.value == "11"));

    let mut head_explicit_cl = vec![HeaderPair::new("Content-Length", "999")];
    let mut head_explicit_body = b"abc".to_vec();
    normalize_mock_response_body_and_headers("HEAD", 200, &mut head_explicit_cl, &mut head_explicit_body);
    assert!(head_explicit_body.is_empty());
    assert!(head_explicit_cl
        .iter()
        .any(|h| h.name.eq_ignore_ascii_case("content-length") && h.value == "999"));

    for status_code in [204u16, 304u16] {
        let mut h = vec![
            HeaderPair::new("Content-Length", "6"),
            HeaderPair::new("X-Mock", "yes"),
        ];
        let mut b = b"secret".to_vec();
        normalize_mock_response_body_and_headers("GET", status_code, &mut h, &mut b);
        assert!(b.is_empty(), "status {status_code} must strip body");
        assert!(
            !h.iter().any(|hdr| hdr.name.eq_ignore_ascii_case("content-length")),
            "status {status_code} must omit Content-Length"
        );
    }

    // 2. End-to-end AutoResponder wire check for HEAD & 204
    let (controller, rules, _filters, _store, tmp_dir) = make_stage44_controller("bug04_mocks");
    rules.set_rules(vec![
        crate::models::AutoResponderRule {
            id: "mock-head".into(),
            enabled: true,
            name: "Mock HEAD".into(),
            match_target: crate::models::RuleMatchTarget::UrlContains,
            pattern: "/mock-head".into(),
            method_filter: None,
            header_name: None,
            action: RuleActionType::MockResponse,
            status_code: 200,
            latency_ms: 0,
            response_headers: vec![HeaderPair::new("Content-Type", "text/plain")],
            response_body: "head-body".into(),
        },
        crate::models::AutoResponderRule {
            id: "mock-204".into(),
            enabled: true,
            name: "Mock 204".into(),
            match_target: crate::models::RuleMatchTarget::UrlContains,
            pattern: "/mock-204".into(),
            method_filter: None,
            header_name: None,
            action: RuleActionType::MockResponse,
            status_code: 204,
            latency_ms: 0,
            response_headers: vec![HeaderPair::new("Content-Length", "12")],
            response_body: "should-clear".into(),
        },
        crate::models::AutoResponderRule {
            id: "mock-304".into(),
            enabled: true,
            name: "Mock 304".into(),
            match_target: crate::models::RuleMatchTarget::UrlContains,
            pattern: "/mock-304".into(),
            method_filter: None,
            header_name: None,
            action: RuleActionType::MockResponse,
            status_code: 304,
            latency_ms: 0,
            response_headers: vec![HeaderPair::new("Content-Length", "12")],
            response_body: "should-clear".into(),
        },
    ]);
    let status = controller.start("127.0.0.1".into(), 0).await.unwrap();

    // HEAD request on raw TcpStream (so hyper/reqwest client won't mask wire framing)
    {
        let mut sock = TcpStream::connect(("127.0.0.1", status.port)).await.unwrap();
        sock.write_all(
            b"HEAD http://mock.example/mock-head HTTP/1.1\r\nHost: mock.example\r\nConnection: close\r\n\r\n",
        )
        .await
        .unwrap();
        let mut raw = Vec::new();
        sock.read_to_end(&mut raw).await.unwrap();
        let raw_str = String::from_utf8_lossy(&raw);
        let (head, body) = raw_str.split_once("\r\n\r\n").expect("HTTP head separator");
        assert!(head.starts_with("HTTP/1.1 200"));
        assert!(head.to_ascii_lowercase().contains("content-length: 9"));
        assert!(body.is_empty(), "HEAD wire response must send zero body bytes, got: {body:?}");
    }

    for (path, code) in [("/mock-204", "204"), ("/mock-304", "304")] {
        let mut sock = TcpStream::connect(("127.0.0.1", status.port)).await.unwrap();
        let req = format!(
            "GET http://mock.example{path} HTTP/1.1\r\nHost: mock.example\r\nConnection: close\r\n\r\n"
        );
        sock.write_all(req.as_bytes()).await.unwrap();
        let mut raw = Vec::new();
        sock.read_to_end(&mut raw).await.unwrap();
        let raw_str = String::from_utf8_lossy(&raw);
        let (head, body) = raw_str.split_once("\r\n\r\n").expect("HTTP head separator");
        assert!(head.starts_with(&format!("HTTP/1.1 {code}")), "got: {head}");
        assert!(
            !head.to_ascii_lowercase().contains("content-length:"),
            "{code} response must omit Content-Length: {head}"
        );
        assert!(body.is_empty(), "{code} wire response must send zero body bytes");
    }

    controller.shutdown_sync();
    let _ = std::fs::remove_dir_all(&tmp_dir);
}

#[tokio::test]
async fn bug04_websocket_upgrade_gate_and_empty_body_zstd_parity() {
    use super::super::websocket_relay::is_websocket_upgrade_request;

    let valid_ws = Request::builder()
        .method(hyper::Method::GET)
        .version(http::Version::HTTP_11)
        .uri("/chat")
        .header("Upgrade", "websocket")
        .header("Connection", "keep-alive, Upgrade")
        .body(())
        .unwrap();
    assert!(is_websocket_upgrade_request(&valid_ws));

    let post_ws = Request::builder()
        .method(hyper::Method::POST)
        .version(http::Version::HTTP_11)
        .uri("/chat")
        .header("Upgrade", "websocket")
        .header("Connection", "Upgrade")
        .body(())
        .unwrap();
    assert!(!is_websocket_upgrade_request(&post_ws));

    let h2_ws = Request::builder()
        .method(hyper::Method::GET)
        .version(http::Version::HTTP_2)
        .uri("/chat")
        .header("Upgrade", "websocket")
        .header("Connection", "Upgrade")
        .body(())
        .unwrap();
    assert!(!is_websocket_upgrade_request(&h2_ws));

    let h10_ws = Request::builder()
        .method(hyper::Method::GET)
        .version(http::Version::HTTP_10)
        .uri("/chat")
        .header("Upgrade", "websocket")
        .header("Connection", "Upgrade")
        .body(())
        .unwrap();
    assert!(!is_websocket_upgrade_request(&h10_ws));

    let no_conn = Request::builder()
        .method(hyper::Method::GET)
        .version(http::Version::HTTP_11)
        .uri("/chat")
        .header("Upgrade", "websocket")
        .body(())
        .unwrap();
    assert!(!is_websocket_upgrade_request(&no_conn));

    let no_upgrade = Request::builder()
        .method(hyper::Method::GET)
        .version(http::Version::HTTP_11)
        .uri("/chat")
        .header("Connection", "Upgrade")
        .body(())
        .unwrap();
    assert!(!is_websocket_upgrade_request(&no_upgrade));

    // Empty-body decompression parity across zstd, x-zstd, gzip, deflate, br, and identity
    for enc in ["zstd", "x-zstd", "gzip", "deflate", "br"] {
        let headers = vec![HeaderPair::new("Content-Encoding", enc)];
        let res = maybe_decompress_content_encodings(&headers, Bytes::new()).await;
        assert!(!res.decoded_any, "{enc} empty body must set decoded_any = false");
        assert!(res.body.is_empty());
        assert_eq!(res.remaining_encodings, vec![enc.to_string()]);
    }

    let zstd_headers = vec![HeaderPair::new("Content-Encoding", "zstd")];
    let (zbody, zdecoded) = maybe_decompress_zstd(&zstd_headers, Bytes::new()).await;
    assert!(zbody.is_empty());
    assert!(!zdecoded, "maybe_decompress_zstd empty body must return false");

    let id_headers = vec![HeaderPair::new("Content-Encoding", "identity")];
    let id_res = maybe_decompress_content_encodings(&id_headers, Bytes::new()).await;
    assert!(!id_res.decoded_any);
    assert!(id_res.remaining_encodings.is_empty());
}

