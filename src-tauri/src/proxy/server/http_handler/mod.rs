use std::net::SocketAddr;
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::Engine as _;
use bytes::Bytes;
use chrono::Utc;
use http::header::HOST;
use http::{Request, Response, StatusCode};
use hyper::body::Incoming;

use crate::models::{
    BreakpointStage, HeaderPair, RuleActionType, SessionDetail, SessionSummary, SessionTimings,
};
use crate::proxy::filters::{ConnectTunnelDecision, PassthroughReason};
use crate::proxy::network::normalize_client_ip;
use crate::proxy::process::ClientProcessInfo;
use crate::proxy::upstream_client::{
    duration_ms_f64, elapsed_ms, estimate_request_headers_bytes, estimate_response_headers_bytes,
    format_rfc3339_micros, round_ms, timestamp_at_instant, TrackedResponseBody,
};
use crate::scripting::{ScriptRequestOutcome, ScriptResponseOutcome};
use crate::storage::BODY_OFFLOAD_THRESHOLD_BYTES;

use super::mobile_portal::{handle_builtin_portal_request, is_builtin_portal_target};
use super::pipeline_stages::*;
use super::websocket_relay::{handle_websocket_intercept, is_websocket_upgrade_request};
use super::{
    append_via_header, detect_via_loop, encode_inline_or_offload, extract_hyper_headers,
    format_http_version, format_mitm_tls_display, format_raw_http_version, is_loopback_ip,
    is_loopback_or_unspecified_host, parse_host_and_optional_port, plain_response,
    plain_response_with_proxy_error, record_completed_session, record_in_flight_session_with_remap,
    request_targets_loopback_or_unspecified, resolve_protocol_label, should_use_host_mtls_for_peer,
    ClientConnContext, ProxyBoxBody, SharedProxyContext, FLUXPROXY_ERR_PROXY_LOOP_DETECTED,
    MAX_BUFFERED_RESPONSE_BODY_BYTES, MAX_CAPTURED_BODY_BYTES, MAX_CAPTURED_REQUEST_BODY_BYTES,
};
mod body_codec;
mod mock_responses;
mod raw_stream;
mod sse_stream;

#[cfg_attr(not(test), allow(unused_imports))]
pub(in crate::proxy::server) use body_codec::{
    collect_request_body_limited, collect_response_body_limited, collect_response_body_or_spill,
    BoundedSseSink, RequestBodyReadError, ResponseBodyCollectOutcome, ResponseBodyReadError,
};
#[cfg_attr(not(test), allow(unused_imports))]
pub(crate) use body_codec::{
    decode_zstd_bounded, extract_content_encoding_tokens, has_zstd_content_encoding,
    maybe_decompress_content_encodings, maybe_decompress_zstd,
};
use mock_responses::{
    build_and_record_autoresponder_mock_response, build_and_record_python_mock_response,
    AutoResponderMockResponseParams, PythonMockResponseParams,
};
use raw_stream::{build_and_spawn_raw_stream_response, RawBodyStreamParams};
pub use sse_stream::parse_sse_events_from_bytes;
use sse_stream::{build_and_spawn_sse_stream_response, SseStreamResponseParams};

#[allow(clippy::too_many_arguments)]
pub(super) async fn handle_intercepted_request(
    req: Request<Incoming>,
    scheme: &str,
    default_authority: Option<&str>,
    alpn: Option<&str>,
    client_addr: SocketAddr,
    client_proc: Option<ClientProcessInfo>,
    client_conn: ClientConnContext,
    ctx: Arc<SharedProxyContext>,
) -> Response<ProxyBoxBody> {
    if !ctx.filters.is_lan_client_allowed(client_addr.ip()) {
        return plain_response(
            StatusCode::FORBIDDEN,
            "Forbidden: client IP is not in the LAN Client Allowlist",
        );
    }

    if client_conn.is_draining_or_aborted() {
        return plain_response(
            StatusCode::SERVICE_UNAVAILABLE,
            "Service Unavailable: FluxProxy is stopping",
        );
    }

    if let Some(loop_reason) = detect_via_loop(req.headers(), &ctx.via_pseudonym()) {
        return plain_response_with_proxy_error(
            StatusCode::LOOP_DETECTED,
            &loop_reason,
            Some(FLUXPROXY_ERR_PROXY_LOOP_DETECTED),
        );
    }

    let start = Instant::now();
    let start_utc = Utc::now();
    let timestamp = start_utc.to_rfc3339();
    let req_begin_at = format_rfc3339_micros(start_utc);
    let session_id = ctx.store.allocate_id();

    let mut scheme_str = scheme.to_string();
    let mut host_header = req
        .headers()
        .get(HOST)
        .and_then(|v| v.to_str().ok())
        .or(default_authority)
        .unwrap_or("localhost")
        .to_string();

    let mut path_and_query = req
        .uri()
        .path_and_query()
        .map(|pq| pq.as_str().to_string())
        .unwrap_or_else(|| "/".to_string());

    let is_direct_origin_http = scheme == "http" && req.uri().scheme().is_none();

    let mut full_url = if req.uri().scheme().is_some() {
        req.uri().to_string()
    } else {
        format!("{scheme_str}://{host_header}{path_and_query}")
    };

    let is_remote_peer = !is_loopback_ip(client_addr.ip());
    if is_remote_peer
        && (req.headers().get(HOST).is_some() || !is_direct_origin_http)
        && request_targets_loopback_or_unspecified(&host_header, &full_url)
    {
        return plain_response(
            StatusCode::FORBIDDEN,
            "Forbidden: remote LAN clients cannot access loopback or unspecified hosts",
        );
    }

    // 0. Built-in Mobile Onboarding Portal & Root CA Certificate Endpoints
    // Triggered on `http(s)://flux.proxy/*` OR direct HTTP browser connections to `<proxy-ip>:<port>/*`
    if is_builtin_portal_target(
        &host_header,
        is_direct_origin_http,
        ctx.active_port.load(Ordering::Relaxed),
    ) {
        return handle_builtin_portal_request(
            req,
            session_id,
            &scheme_str,
            &host_header,
            &path_and_query,
            &full_url,
            alpn,
            start,
            timestamp,
            client_addr,
            client_proc.as_ref(),
            &client_conn,
            &ctx,
        )
        .await;
    }

    // 0a. Bandwidth Throttling: Offline mode blocks outbound HTTP/HTTPS/WS traffic immediately
    if ctx.throttle.is_offline() {
        let msg = "Network Offline (Bandwidth Throttling: Offline)".to_string();
        if client_conn.is_capture_suppressed() {
            return plain_response(StatusCode::SERVICE_UNAVAILABLE, &msg);
        }
        let (client_reused, client_tls_ms) = client_conn.claim_request_seq();
        let client_http_ver = format_raw_http_version(req.version()).to_string();
        let method_preview = req.method().as_str().to_string();
        let req_headers = extract_hyper_headers(req.headers());
        let req_headers_bytes = estimate_request_headers_bytes(
            &method_preview,
            &path_and_query,
            &client_http_ver,
            &req_headers,
        );
        let (err_timings, err_stats) = build_error_timings_and_stats(
            start,
            start_utc,
            &client_conn,
            client_reused,
            client_tls_ms,
            0.0,
            &client_http_ver,
            req_headers_bytes,
            0,
            msg.len(),
            0.0,
            0.0,
            None,
        );
        return record_and_return_error_with_telemetry(
            &ctx,
            session_id,
            &scheme_str,
            &method_preview,
            &host_header,
            &path_and_query,
            &full_url,
            req_headers,
            Bytes::new(),
            start,
            timestamp,
            client_addr,
            client_proc.as_ref(),
            false,
            false,
            StatusCode::SERVICE_UNAVAILABLE,
            None,
            Some(err_timings),
            Some(err_stats),
            msg,
        )
        .await;
    }

    // 0b. Enforce TLS policy against inner Host / HTTP/2 :authority in ALL MITM modes (InterceptAll & TargetedOnly)
    if let Some(tunnel_auth) = default_authority {
        let normalize_auth = |raw: &str| -> (String, u16) {
            let (h, maybe_p) = parse_host_and_optional_port(raw);
            (h.trim_end_matches('.').to_string(), maybe_p.unwrap_or(443))
        };
        let tunnel_norm = normalize_auth(tunnel_auth);
        let host_hdr_raw = req
            .headers()
            .get(HOST)
            .and_then(|v| v.to_str().ok())
            .unwrap_or(tunnel_auth);
        let uri_auth_raw = req.uri().authority().map(|a| a.as_str());

        let mut mismatched_targets: Vec<(String, u16)> = Vec::new();
        let host_norm = normalize_auth(host_hdr_raw);
        if host_norm != tunnel_norm {
            mismatched_targets.push(host_norm);
        }
        if let Some(ua) = uri_auth_raw {
            let uri_norm = normalize_auth(ua);
            if uri_norm != tunnel_norm && !mismatched_targets.contains(&uri_norm) {
                mismatched_targets.push(uri_norm);
            }
        }

        for (cand_host, cand_port) in mismatched_targets {
            if let ConnectTunnelDecision::Passthrough(reason) =
                ctx.filters.evaluate_connect_tunnel(&cand_host, cand_port)
            {
                return match reason {
                    PassthroughReason::NotInTargetAllowlist => plain_response(
                        StatusCode::FORBIDDEN,
                        "Forbidden: Host header or :authority differs from CONNECT authority and is outside TargetedOnly TLS allowlist",
                    ),
                    PassthroughReason::BypassRule(_) | PassthroughReason::NotInHostsWhitelist => {
                        plain_response(
                            StatusCode::MISDIRECTED_REQUEST,
                            "Misdirected Request: Host header or :authority differs from CONNECT authority and requires TLS Passthrough",
                        )
                    }
                };
            }
        }
    }

    // 1. Check for WebSocket Upgrade (`ws://` or decrypted `wss://`)
    if is_websocket_upgrade_request(&req) {
        return handle_websocket_intercept(
            req,
            session_id,
            &scheme_str,
            host_header,
            path_and_query,
            full_url,
            timestamp,
            client_addr,
            client_proc,
            client_conn,
            ctx,
        )
        .await;
    }

    let (client_reused, client_tls_ms) = client_conn.claim_request_seq();
    let mut method_str = req.method().as_str().to_string();
    let req_version = req.version();
    let client_http_ver = format_raw_http_version(req_version).to_string();
    let mut req_headers = extract_hyper_headers(req.headers());
    let initial_req_host_hdr = req_headers
        .iter()
        .find(|h| h.name.eq_ignore_ascii_case("host"))
        .map(|h| h.value.clone());
    let mut req_mutated = apply_request_header_mutations(&ctx, &full_url, &mut req_headers);
    let mut req_headers_bytes =
        estimate_request_headers_bytes(&method_str, &path_and_query, &client_http_ver, &req_headers);

    let req_body_read_start = Instant::now();
    let mut body_bytes = match collect_request_body_limited(
        req.into_body(),
        MAX_CAPTURED_REQUEST_BODY_BYTES,
    )
    .await
    {
        Ok(bytes) => bytes,
        Err(RequestBodyReadError::PayloadTooLarge(limit)) => {
            let msg = format!(
                "Request body exceeds maximum captured payload limit ({limit} bytes)"
            );
            if client_conn.is_capture_suppressed() {
                return plain_response(StatusCode::PAYLOAD_TOO_LARGE, &msg);
            }
            let client_done_req_instant = Instant::now();
            let client_read_ms = duration_ms_f64(
                client_done_req_instant.saturating_duration_since(req_body_read_start),
            );
            let protocol = resolve_protocol_label(&scheme_str, alpn, req_version);
            let resp_headers = vec![HeaderPair::new("Content-Type", "text/plain; charset=utf-8")];
            let (mut err_timings, mut err_stats) = build_error_timings_and_stats(
                start,
                start_utc,
                &client_conn,
                client_reused,
                client_tls_ms,
                client_read_ms,
                &client_http_ver,
                req_headers_bytes,
                0,
                msg.len(),
                0.0,
                0.0,
                None,
            );
            err_stats.response_headers_bytes = Some(estimate_response_headers_bytes(
                StatusCode::PAYLOAD_TOO_LARGE.as_u16(),
                &client_http_ver,
                &resp_headers,
            ));
            err_timings.client_done_request =
                Some(timestamp_at_instant(start, start_utc, client_done_req_instant));
            let mut summary = SessionSummary {
                id: session_id,
                status: StatusCode::PAYLOAD_TOO_LARGE.as_u16(),
                protocol,
                scheme: scheme_str.clone(),
                method: method_str.clone(),
                host: host_header.clone(),
                path: path_and_query.clone(),
                url: full_url.clone(),
                content_type: "text/plain; charset=utf-8".into(),
                body_size: msg.len(),
                duration_ms: start.elapsed().as_millis() as u64,
                timestamp,
                is_mocked: false,
                matched_rule_id: None,
                error: Some(msg.clone()),
                process_name: client_proc.as_ref().map(|p| p.name.clone()),
                process_pid: client_proc.as_ref().map(|p| p.pid),
                tls_bypassed: false,
                headers_mutated: req_mutated,
                breakpoint_paused: None,
                breakpoint_modified: false,
                comment: None,
                marked_color: None,
                client_ip: Some(normalize_client_ip(client_addr)),
                remapped_to: None,
                ttfb_ms: None,
                dns_ms: None,
                connect_ms: None,
                tls_ms: None,
                receive_ms: None,
                request_size: None,
                wire_body_size: None,
                server_ip: None,
                server_conn_reused: None,
                ws_open: None,
            };
            summary.apply_telemetry(Some(&err_timings), Some(&err_stats));
            let detail = SessionDetail {
                summary,
                request_headers: req_headers,
                response_headers: resp_headers,
                request_body_base64: String::new(),
                response_body_base64: base64::engine::general_purpose::STANDARD
                    .encode(msg.as_bytes()),
                request_body_text: None,
                response_body_text: Some(msg.clone()),
                tls_version: None,
                client_addr: client_addr.to_string(),
                websocket_frames: Vec::new(),
                sse_events: Vec::new(),
                body_offloaded: false,
                request_body_offloaded: false,
                timings: Some(err_timings),
                transfer_stats: Some(err_stats),
            };
            record_completed_session(&ctx, detail, None, Some(msg.as_bytes())).await;
            return plain_response(StatusCode::PAYLOAD_TOO_LARGE, &msg);
        }
        Err(RequestBodyReadError::Transport(err)) => {
            let msg = format!("Failed reading client request body: {err}");
            if client_conn.is_capture_suppressed() {
                return plain_response(StatusCode::BAD_GATEWAY, &msg);
            }
            let client_read_ms = elapsed_ms(req_body_read_start);
            let (err_timings, err_stats) = build_error_timings_and_stats(
                start,
                start_utc,
                &client_conn,
                client_reused,
                client_tls_ms,
                client_read_ms,
                &client_http_ver,
                req_headers_bytes,
                0,
                msg.len(),
                0.0,
                0.0,
                None,
            );
            return record_and_return_error_with_telemetry(
                &ctx,
                session_id,
                &scheme_str,
                &method_str,
                &host_header,
                &path_and_query,
                &full_url,
                req_headers,
                Bytes::new(),
                start,
                timestamp,
                client_addr,
                client_proc.as_ref(),
                false,
                false,
                StatusCode::BAD_GATEWAY,
                None,
                Some(err_timings),
                Some(err_stats),
                msg,
            )
            .await;
        }
    };
    let client_done_req_instant = Instant::now();
    let client_done_request_at = timestamp_at_instant(start, start_utc, client_done_req_instant);
    let client_read_ms = duration_ms_f64(
        client_done_req_instant.saturating_duration_since(req_body_read_start),
    );

    let mut bp_modified = false;
    let mut total_bp_pause_ms = 0.0_f64;
    let mut total_script_hook_ms = 0.0_f64;
    let mut autoresponder_delay_ms = 0.0_f64;

    // 1b. Live Breakpoint: Before Request (F11 / `bpu`)
    if ctx
        .breakpoints
        .should_break(BreakpointStage::Request, &method_str, &full_url)
    {
        let mut req_vec = body_bytes.to_vec();
        let bp_input = RequestBreakpointStageInput {
            session_id,
            protocol: resolve_protocol_label(&scheme_str, alpn, req_version),
            timestamp: timestamp.clone(),
            start,
            process_name: client_proc.as_ref().map(|p| p.name.clone()),
            process_pid: client_proc.as_ref().map(|p| p.pid),
            client_ip: Some(normalize_client_ip(client_addr)),
            client_addr: client_addr.to_string(),
            tls_version: format_mitm_tls_display(
                &scheme_str,
                client_conn.client_tls_version.as_deref(),
                Some("Paused"),
                None,
            ),
            summary_body_size: req_vec.len(),
            req_mutated,
        };
        let bp_start = Instant::now();
        let bp_res = run_request_breakpoint_stage(
            &ctx,
            bp_input,
            &mut method_str,
            &mut full_url,
            &mut scheme_str,
            &mut host_header,
            &mut path_and_query,
            &mut req_headers,
            &mut req_vec,
            &mut bp_modified,
        )
        .await;
        total_bp_pause_ms += elapsed_ms(bp_start);
        match bp_res {
            RequestBreakpointOutcome::Continued => {}
            RequestBreakpointOutcome::CancelledByDelete => {
                return plain_response(
                    StatusCode::BAD_GATEWAY,
                    "Session removed while paused at Live Breakpoint",
                );
            }
            RequestBreakpointOutcome::Aborted => {
                let msg = "Aborted at Live Breakpoint (Before Request)".to_string();
                if client_conn.is_capture_suppressed() {
                    return plain_response(StatusCode::BAD_GATEWAY, &msg);
                }
                let (err_timings, err_stats) = build_error_timings_and_stats(
                    start,
                    start_utc,
                    &client_conn,
                    client_reused,
                    client_tls_ms,
                    client_read_ms,
                    &client_http_ver,
                    req_headers_bytes,
                    req_vec.len(),
                    msg.len(),
                    total_bp_pause_ms,
                    total_script_hook_ms,
                    None,
                );
                return record_and_return_error_with_telemetry(
                    &ctx,
                    session_id,
                    &scheme_str,
                    &method_str,
                    &host_header,
                    &path_and_query,
                    &full_url,
                    req_headers,
                    Bytes::from(req_vec),
                    start,
                    timestamp,
                    client_addr,
                    client_proc.as_ref(),
                    false,
                    true,
                    StatusCode::BAD_GATEWAY,
                    None,
                    Some(err_timings),
                    Some(err_stats),
                    msg,
                )
                .await;
            }
        }
        body_bytes = Bytes::from(req_vec);
        req_headers_bytes =
            estimate_request_headers_bytes(&method_str, &path_and_query, &client_http_ver, &req_headers);
    }

    // 1c. Python Scripting Engine: on_request(request)
    if ctx.script_runner.should_run_request() {
        let py_req_start = Instant::now();
        let outcome = ctx
            .script_runner
            .run_on_request(session_id, &method_str, &full_url, &req_headers, &body_bytes)
            .await;
        total_script_hook_ms += elapsed_ms(py_req_start);
        match outcome {
            ScriptRequestOutcome::Unchanged => {}
            ScriptRequestOutcome::Modified(edits) => {
                apply_script_request_edits(
                    edits,
                    &mut method_str,
                    &mut full_url,
                    &mut scheme_str,
                    &mut host_header,
                    &mut path_and_query,
                    &mut req_headers,
                    &mut body_bytes,
                    &mut req_mutated,
                );
                req_headers_bytes = estimate_request_headers_bytes(
                    &method_str,
                    &path_and_query,
                    &client_http_ver,
                    &req_headers,
                );
            }
            ScriptRequestOutcome::MockResponse { edits, mock } => {
                apply_script_request_edits(
                    edits,
                    &mut method_str,
                    &mut full_url,
                    &mut scheme_str,
                    &mut host_header,
                    &mut path_and_query,
                    &mut req_headers,
                    &mut body_bytes,
                    &mut req_mutated,
                );
                req_headers_bytes = estimate_request_headers_bytes(
                    &method_str,
                    &path_and_query,
                    &client_http_ver,
                    &req_headers,
                );

                return build_and_record_python_mock_response(PythonMockResponseParams {
                    ctx: &ctx,
                    session_id,
                    mock,
                    alpn,
                    req_version,
                    scheme_str,
                    method_str,
                    host_header,
                    path_and_query,
                    full_url,
                    req_headers,
                    body_bytes,
                    start,
                    start_utc,
                    timestamp,
                    client_proc: client_proc.as_ref(),
                    req_mutated,
                    bp_modified,
                    client_addr,
                    client_conn: &client_conn,
                    req_begin_at: &req_begin_at,
                    client_done_request_at: &client_done_request_at,
                    client_read_ms,
                    client_tls_ms,
                    total_bp_pause_ms,
                    total_script_hook_ms,
                    client_http_ver: &client_http_ver,
                    req_headers_bytes,
                    client_reused,
                })
                .await;
            }
        }
    }

    // 2. Evaluate AutoResponder Rules (Latency simulation, Mock response, Status override)
    let matched_rule = ctx
        .rules
        .find_matching_rule(&method_str, &full_url, &req_headers);

    if let Some(ref rule) = matched_rule {
        if rule.latency_ms > 0 {
            let delay_start = Instant::now();
            tokio::time::sleep(Duration::from_millis(rule.latency_ms)).await;
            autoresponder_delay_ms = elapsed_ms(delay_start);
        }

        if matches!(rule.action, RuleActionType::MockResponse) {
            return build_and_record_autoresponder_mock_response(
                AutoResponderMockResponseParams {
                    ctx: &ctx,
                    session_id,
                    rule,
                    alpn,
                    req_version,
                    scheme_str,
                    method_str,
                    host_header,
                    path_and_query,
                    full_url,
                    req_headers,
                    body_bytes,
                    start,
                    start_utc,
                    timestamp,
                    client_proc: client_proc.as_ref(),
                    req_mutated,
                    bp_modified,
                    client_addr,
                    client_conn: &client_conn,
                    req_begin_at: &req_begin_at,
                    client_done_request_at: &client_done_request_at,
                    client_read_ms,
                    client_tls_ms,
                    total_bp_pause_ms,
                    total_script_hook_ms,
                    autoresponder_delay_ms,
                    client_http_ver: &client_http_ver,
                    req_headers_bytes,
                    client_reused,
                },
            )
            .await;
        }
    }

    // 3. Forward Request Upstream
    let http_method = match http::Method::from_bytes(method_str.as_bytes()) {
        Ok(m) => m,
        Err(err) => {
            return plain_response(StatusCode::BAD_REQUEST, &format!("Invalid method: {err}"));
        }
    };

    let target_host = url::Url::parse(&full_url)
        .ok()
        .and_then(|u| u.host_str().map(str::to_owned))
        .unwrap_or_else(|| host_header.clone());
    if is_remote_peer
        && ctx
            .host_remap
            .match_host(&target_host)
            .is_some_and(|rule| is_loopback_or_unspecified_host(&rule.target_host))
    {
        return plain_response(
            StatusCode::FORBIDDEN,
            "Forbidden: remote LAN clients cannot use HOSTS Remapping targeting loopback or unspecified hosts",
        );
    }
    let current_req_host_hdr = req_headers
        .iter()
        .find(|h| h.name.eq_ignore_ascii_case("host"))
        .map(|h| h.value.clone());
    let host_explicitly_modified = current_req_host_hdr.is_some()
        && current_req_host_hdr != initial_req_host_hdr;
    let host_for_remap = current_req_host_hdr
        .as_deref()
        .unwrap_or(host_header.as_str());
    let upstream_target =
        prepare_remapped_upstream_target(&ctx, &full_url, host_for_remap, &scheme_str);
    let effective_host_override = if host_explicitly_modified {
        current_req_host_hdr.clone()
    } else {
        upstream_target.host_header_override.clone()
    };

    let (upstream_client, mtls_cn) = if should_use_host_mtls_for_peer(client_addr, &scheme_str) {
        match ctx
            .client_certs
            .get_or_build_upstream_client(
                &target_host,
                Some(ctx.host_remap.clone()),
                Some(ctx.upstream_proxy.clone()),
                Arc::clone(&ctx.connect_timeout_sec),
            )
        {
            Ok(Some((mtls_client, entry))) => (mtls_client, Some(entry.common_name)),
            Ok(None) => (ctx.upstream_http_client_for_peer(is_remote_peer), None),
            Err(err) => {
                let msg = format!("Client certificate (mTLS) error for '{target_host}': {err}");
                tracing::warn!("{msg}");
                if client_conn.is_capture_suppressed() {
                    return plain_response(StatusCode::BAD_GATEWAY, &msg);
                }
                let (err_timings, err_stats) = build_error_timings_and_stats(
                    start,
                    start_utc,
                    &client_conn,
                    client_reused,
                    client_tls_ms,
                    client_read_ms,
                    &client_http_ver,
                    req_headers_bytes,
                    body_bytes.len(),
                    msg.len(),
                    total_bp_pause_ms,
                    total_script_hook_ms,
                    upstream_target.remapped_to.clone(),
                );
                return record_and_return_error_with_telemetry(
                    &ctx,
                    session_id,
                    &scheme_str,
                    &method_str,
                    &host_header,
                    &path_and_query,
                    &full_url,
                    req_headers,
                    body_bytes,
                    start,
                    timestamp,
                    client_addr,
                    client_proc.as_ref(),
                    false,
                    bp_modified,
                    StatusCode::BAD_GATEWAY,
                    upstream_target.remapped_to.clone(),
                    Some(err_timings),
                    Some(err_stats),
                    msg,
                )
                .await;
            }
        }
    } else {
        (ctx.upstream_http_client_for_peer(is_remote_peer), None)
    };

    if !client_conn.is_capture_suppressed() {
        record_in_flight_session_with_remap(
            &ctx,
            session_id,
            timestamp.clone(),
            resolve_protocol_label(&scheme_str, alpn, req_version),
            scheme_str.clone(),
            method_str.clone(),
            host_header.clone(),
            path_and_query.clone(),
            full_url.clone(),
            client_proc.as_ref().map(|p| p.name.clone()),
            client_proc.as_ref().map(|p| p.pid),
            req_mutated,
            bp_modified,
            Some(normalize_client_ip(client_addr)),
            client_addr.to_string(),
            format_mitm_tls_display(
                &scheme_str,
                client_conn.client_tls_version.as_deref(),
                None,
                mtls_cn.as_deref(),
            ),
            req_headers.clone(),
            &body_bytes,
            upstream_target.remapped_to.clone(),
        )
        .await;
    }
    let mut in_flight_guard = super::InFlightSessionGuard::new_with_lifecycle(
        Arc::clone(&ctx),
        session_id,
        start,
        client_conn.lifecycle.clone(),
    );

    // Apply Bandwidth Throttling RTT latency & upload bandwidth pacing before upstream send
    if let Err(err) = ctx.throttle.apply_latency().await {
        in_flight_guard.disarm();
        let msg = err.to_string();
        if client_conn.is_capture_suppressed() {
            return plain_response(StatusCode::SERVICE_UNAVAILABLE, &msg);
        }
        let (err_timings, err_stats) = build_error_timings_and_stats(
            start,
            start_utc,
            &client_conn,
            client_reused,
            client_tls_ms,
            client_read_ms,
            &client_http_ver,
            req_headers_bytes,
            body_bytes.len(),
            msg.len(),
            total_bp_pause_ms,
            total_script_hook_ms,
            upstream_target.remapped_to.clone(),
        );
        return record_and_return_error_with_telemetry(
            &ctx,
            session_id,
            &scheme_str,
            &method_str,
            &host_header,
            &path_and_query,
            &full_url,
            req_headers,
            body_bytes,
            start,
            timestamp,
            client_addr,
            client_proc.as_ref(),
            false,
            bp_modified,
            StatusCode::SERVICE_UNAVAILABLE,
            upstream_target.remapped_to.clone(),
            Some(err_timings),
            Some(err_stats),
            msg,
        )
        .await;
    }
    if !body_bytes.is_empty() {
        if let Err(err) = ctx.throttle.throttle_bytes(body_bytes.len(), false).await {
            in_flight_guard.disarm();
            let msg = err.to_string();
            if client_conn.is_capture_suppressed() {
                return plain_response(StatusCode::SERVICE_UNAVAILABLE, &msg);
            }
            let (err_timings, err_stats) = build_error_timings_and_stats(
                start,
                start_utc,
                &client_conn,
                client_reused,
                client_tls_ms,
                client_read_ms,
                &client_http_ver,
                req_headers_bytes,
                body_bytes.len(),
                msg.len(),
                total_bp_pause_ms,
                total_script_hook_ms,
                upstream_target.remapped_to.clone(),
            );
            return record_and_return_error_with_telemetry(
                &ctx,
                session_id,
                &scheme_str,
                &method_str,
                &host_header,
                &path_and_query,
                &full_url,
                req_headers,
                body_bytes,
                start,
                timestamp,
                client_addr,
                client_proc.as_ref(),
                false,
                bp_modified,
                StatusCode::SERVICE_UNAVAILABLE,
                upstream_target.remapped_to.clone(),
                Some(err_timings),
                Some(err_stats),
                msg,
            )
            .await;
        }
    }

    let mut outbound_headers =
        filter_outbound_request_headers(&req_headers, effective_host_override.is_some());
    append_via_header(&mut outbound_headers, req_version, &ctx.via_pseudonym());
    let response_timeout = ctx.response_header_timeout();

    let exchange = match upstream_client
        .send_with_idempotent_retry(
            http_method,
            &upstream_target.upstream_url,
            &outbound_headers,
            effective_host_override.as_deref(),
            body_bytes.clone(),
            response_timeout,
        )
        .await
    {
        Ok(ex) => ex,
        Err(err) => {
            in_flight_guard.disarm();
            let chain = format_error_chain(&err);
            let proxy_err_code = err.proxy_error_code();
            tracing::warn!(
                "Upstream error for {} {} [{}]: {}",
                method_str,
                full_url,
                proxy_err_code,
                chain
            );
            let msg = match &err {
                crate::proxy::upstream_client::UpstreamClientError::Timeout(_) => {
                    format!("Upstream response timeout: {chain}")
                }
                crate::proxy::upstream_client::UpstreamClientError::Forbidden(reason) => {
                    reason.clone()
                }
                _ => format!("Upstream connection error: {chain}"),
            };
            if client_conn.is_capture_suppressed() {
                return plain_response(err.status_hint(), &msg);
            }
            let (err_timings, err_stats) = build_error_timings_and_stats(
                start,
                start_utc,
                &client_conn,
                client_reused,
                client_tls_ms,
                client_read_ms,
                &client_http_ver,
                req_headers_bytes,
                body_bytes.len(),
                msg.len(),
                total_bp_pause_ms,
                total_script_hook_ms,
                upstream_target.remapped_to.clone(),
            );
            return record_and_return_error_with_telemetry_and_code(
                &ctx,
                session_id,
                &scheme_str,
                &method_str,
                &host_header,
                &path_and_query,
                &full_url,
                req_headers,
                body_bytes,
                start,
                timestamp,
                client_addr,
                client_proc.as_ref(),
                false,
                bp_modified,
                err.status_hint(),
                upstream_target.remapped_to.clone(),
                Some(err_timings),
                Some(err_stats),
                msg,
                Some(proxy_err_code),
            )
            .await;
        }
    };

    let conn_meta = exchange.conn_meta.clone();
    let claimed = exchange.claimed.clone();
    let proxy_begin_request_at = exchange.proxy_begin_request_at.clone();
    let server_got_request_at = exchange.server_got_request_at.clone();
    let got_response_headers_at = exchange.got_response_headers_at.clone();
    let got_response_headers_instant = exchange.got_response_headers_instant;
    let send_request_ms = exchange.send_request_ms;
    let server_wait_ms = exchange.server_wait_ms;
    let upstream_resp = exchange.response;

    let mut final_status = upstream_resp.status().as_u16();
    let mut is_mocked = false;
    let mut matched_rule_id = None;
    apply_autoresponder_status_override(
        matched_rule.as_ref(),
        &mut final_status,
        &mut is_mocked,
        &mut matched_rule_id,
    );

    let upstream_version = upstream_resp.version();
    let server_http_ver = format_raw_http_version(upstream_version).to_string();
    let mut resp_headers = extract_hyper_headers(upstream_resp.headers());
    let raw_response_content_encoding = resp_headers
        .iter()
        .find(|h| h.name.eq_ignore_ascii_case("content-encoding"))
        .map(|h| h.value.clone());
    let resp_headers_bytes =
        estimate_response_headers_bytes(final_status, &server_http_ver, &resp_headers);
    let mut resp_mutated = apply_response_header_mutations(&ctx, &full_url, &mut resp_headers);
    let mut content_type = resp_headers
        .iter()
        .find(|h| h.name.eq_ignore_ascii_case("content-type"))
        .map(|h| h.value.clone())
        .unwrap_or_else(|| "application/octet-stream".to_string());

    let protocol_label = if alpn.is_some() {
        resolve_protocol_label(&scheme_str, alpn, req_version)
    } else {
        format_http_version(&scheme_str, upstream_version)
    };

    let mut base_timings = SessionTimings {
        client_connected: Some(client_conn.connected_at.clone()),
        client_begin_request: Some(req_begin_at.clone()),
        got_request_headers: Some(req_begin_at.clone()),
        client_done_request: Some(client_done_request_at.clone()),
        proxy_begin_request: Some(proxy_begin_request_at),
        server_connected: claimed.as_ref().and_then(|c| c.server_connected_at.clone()),
        server_got_request: Some(server_got_request_at),
        server_begin_response: Some(got_response_headers_at.clone()),
        got_response_headers: Some(got_response_headers_at.clone()),
        client_read_ms: Some(client_read_ms),
        client_tls_handshake_ms: client_tls_ms,
        dns_ms: Some(claimed.as_ref().map_or(0.0, |c| c.dns_ms)),
        tcp_connect_ms: Some(claimed.as_ref().map_or(0.0, |c| c.tcp_connect_ms)),
        tls_handshake_ms: claimed.as_ref().and_then(|c| c.tls_handshake_ms),
        send_request_ms: Some(send_request_ms),
        server_wait_ms: Some(server_wait_ms),
        breakpoint_pause_ms: (total_bp_pause_ms > 0.0).then(|| round_ms(total_bp_pause_ms)),
        script_hook_ms: (total_script_hook_ms > 0.0).then(|| round_ms(total_script_hook_ms)),
        autoresponder_delay_ms: (autoresponder_delay_ms > 0.0)
            .then(|| round_ms(autoresponder_delay_ms)),
        ..Default::default()
    };
    let mut base_stats = build_upstream_transfer_stats(UpstreamTransferStatsInput {
        req_headers_bytes,
        req_body_len: body_bytes.len(),
        resp_headers_bytes,
        resp_body_len: None,
        resp_wire_body_len: None,
        raw_response_content_encoding,
        client_conn_id: Some(client_conn.conn_id),
        client_reused,
        client_http_ver: client_http_ver.clone(),
        client_tls_version: client_conn.client_tls_version.clone(),
        client_tls_cipher: client_conn.client_tls_cipher.clone(),
        client_alpn: client_conn.client_alpn.clone(),
        server_http_ver,
        conn_meta: conn_meta.as_deref(),
        claimed: claimed.as_ref(),
        mtls_cn: mtls_cn.clone(),
        request_remapped_to: upstream_target.remapped_to.clone(),
    });

    let upstream_resp_body = upstream_resp.into_body();

    let is_head_request = method_str.eq_ignore_ascii_case("HEAD");
    let is_sse_stream = content_type
        .to_ascii_lowercase()
        .starts_with("text/event-stream");
    let should_break_resp =
        ctx.breakpoints
            .should_break(BreakpointStage::Response, &method_str, &full_url);

    // 4a. Real-time Server-Sent Events (`text/event-stream`) zero-buffering pass-through & chunk capture
    if is_sse_stream && !should_break_resp && !is_head_request {
        in_flight_guard.disarm();
        return build_and_spawn_sse_stream_response(SseStreamResponseParams {
            ctx,
            session_id,
            final_status,
            protocol_label,
            scheme_str,
            method_str,
            host_header,
            path_and_query,
            full_url,
            content_type,
            timestamp,
            start,
            start_utc,
            got_response_headers_at,
            got_response_headers_instant,
            client_addr,
            client_proc,
            client_conn,
            mtls_cn,
            req_headers,
            body_bytes,
            req_mutated,
            resp_mutated,
            bp_modified,
            is_mocked,
            matched_rule_id,
            remapped_to: upstream_target.remapped_to,
            base_timings,
            base_stats,
            resp_headers,
            upstream_resp_body,
        })
        .await;
    }

    // 4b. Zero-buffering Streaming for Media (`video/*`, `audio/*`), `206 Partial Content`,
    // and large responses (> 2 MiB) when neither Breakpoint After Response nor Zstd buffering is required
    let resp_has_zstd = has_zstd_content_encoding(&resp_headers);
    let ct_lower = content_type.to_ascii_lowercase();
    let is_media_or_partial =
        final_status == 206 || ct_lower.starts_with("video/") || ct_lower.starts_with("audio/");
    let is_streaming_response = is_sse_stream || is_media_or_partial;
    let has_response_script = !is_streaming_response && ctx.script_runner.should_run_response();
    let resp_content_length = resp_headers
        .iter()
        .find(|h| h.name.eq_ignore_ascii_case("content-length"))
        .and_then(|h| h.value.trim().parse::<usize>().ok());
    let is_large_stream_body = resp_content_length
        .map(|len| len > BODY_OFFLOAD_THRESHOLD_BYTES)
        .unwrap_or(false);
    let capture_text_preview = !is_media_or_partial
        && (ct_lower.starts_with("text/") || ct_lower.starts_with("application/"));

    if !is_head_request
        && !should_break_resp
        && !is_sse_stream
        && !resp_has_zstd
        && (is_media_or_partial || is_large_stream_body)
    {
        if is_large_stream_body && !is_media_or_partial && has_response_script {
            ctx.script_runner.emit_console_log(
                "warn",
                Some("on_response"),
                Some(session_id),
                format!(
                    "Skipping on_response: response Content-Length ({} bytes) exceeds {} byte (2 MiB) wire threshold; streaming directly (fail-open).",
                    resp_content_length.unwrap_or(0),
                    BODY_OFFLOAD_THRESHOLD_BYTES
                ),
            );
        }
        in_flight_guard.disarm();
        return build_and_spawn_raw_stream_response(RawBodyStreamParams {
            ctx,
            session_id,
            final_status,
            protocol_label,
            scheme_str,
            method_str,
            host_header,
            path_and_query,
            full_url,
            content_type,
            timestamp,
            start,
            start_utc,
            got_response_headers_at,
            got_response_headers_instant,
            client_addr,
            client_proc,
            client_conn,
            mtls_cn,
            req_headers,
            req_body_bytes: body_bytes,
            req_mutated,
            resp_mutated,
            bp_modified,
            is_mocked,
            matched_rule_id,
            remapped_to: upstream_target.remapped_to,
            base_timings,
            base_stats,
            resp_headers,
            capture_text_preview,
            prefix_chunks: Vec::new(),
            upstream_resp_body,
        })
        .await;
    }

    // 4c. Standard Buffered Upstream Response (+ Seamless Stream Spill at >2 MiB for Chunked)
    let has_override_status = matched_rule
        .as_ref()
        .is_some_and(|r| matches!(r.action, RuleActionType::OverrideStatus));
    let can_spill_to_stream = !is_head_request
        && !should_break_resp
        && !has_override_status
        && resp_content_length.is_none();
    let spill_threshold = can_spill_to_stream.then_some(BODY_OFFLOAD_THRESHOLD_BYTES);

    let (raw_resp_bytes, resp_trailers) = match collect_response_body_or_spill(
        upstream_resp_body,
        &ctx.throttle,
        MAX_BUFFERED_RESPONSE_BODY_BYTES,
        spill_threshold,
    )
    .await
    {
        Ok(ResponseBodyCollectOutcome::Complete { bytes, trailers }) => (bytes, trailers),
        Ok(ResponseBodyCollectOutcome::Spilled {
            prefix, remaining, ..
        }) => {
            if has_response_script {
                ctx.script_runner.emit_console_log(
                    "warn",
                    Some("on_response"),
                    Some(session_id),
                    format!(
                        "Skipping on_response: chunked response wire size exceeded {} byte (2 MiB) threshold; switched to streaming (fail-open).",
                        BODY_OFFLOAD_THRESHOLD_BYTES
                    ),
                );
            }
            in_flight_guard.disarm();
            return build_and_spawn_raw_stream_response(RawBodyStreamParams {
                ctx,
                session_id,
                final_status,
                protocol_label,
                scheme_str,
                method_str,
                host_header,
                path_and_query,
                full_url,
                content_type,
                timestamp,
                start,
                start_utc,
                got_response_headers_at,
                got_response_headers_instant,
                client_addr,
                client_proc,
                client_conn,
                mtls_cn,
                req_headers,
                req_body_bytes: body_bytes,
                req_mutated,
                resp_mutated,
                bp_modified,
                is_mocked,
                matched_rule_id,
                remapped_to: upstream_target.remapped_to,
                base_timings,
                base_stats,
                resp_headers,
                capture_text_preview,
                prefix_chunks: prefix,
                upstream_resp_body: remaining,
            })
            .await;
        }
        Err(err) => {
            let (err_status, bytes_read, err_msg) = match err {
                ResponseBodyReadError::PayloadTooLarge { limit, bytes_read } => (
                    StatusCode::BAD_GATEWAY,
                    bytes_read,
                    format!("Upstream response body exceeds maximum buffered limit ({limit} bytes)"),
                ),
                ResponseBodyReadError::Throttle {
                    message,
                    bytes_read,
                } => (StatusCode::SERVICE_UNAVAILABLE, bytes_read, message),
                ResponseBodyReadError::Transport {
                    message,
                    bytes_read,
                } => (
                    StatusCode::BAD_GATEWAY,
                    bytes_read,
                    format!("Failed reading upstream response body: {message}"),
                ),
            };
            in_flight_guard.disarm();
            if client_conn.is_capture_suppressed() {
                return plain_response(err_status, &err_msg);
            }
            let now = Instant::now();
            let now_at = timestamp_at_instant(start, start_utc, now);
            base_timings.server_done_response = Some(now_at.clone());
            base_timings.client_begin_response = Some(now_at.clone());
            base_timings.client_done_response = Some(now_at);
            base_timings.content_download_ms = Some(duration_ms_f64(
                now.saturating_duration_since(got_response_headers_instant),
            ));
            compute_timings_summary(
                &mut base_timings,
                duration_ms_f64(now.saturating_duration_since(start)),
            );
            base_stats.response_wire_body_bytes = Some(bytes_read);
            base_stats.response_body_bytes = Some(err_msg.len());
            return record_and_return_error_with_telemetry(
                &ctx,
                session_id,
                &scheme_str,
                &method_str,
                &host_header,
                &path_and_query,
                &full_url,
                req_headers,
                body_bytes,
                start,
                timestamp,
                client_addr,
                client_proc.as_ref(),
                false,
                bp_modified,
                err_status,
                upstream_target.remapped_to.clone(),
                Some(base_timings),
                Some(base_stats),
                err_msg,
            )
            .await;
        }
    };

    let server_done_instant = Instant::now();
    let server_done_at = timestamp_at_instant(start, start_utc, server_done_instant);
    let content_download_ms = duration_ms_f64(
        server_done_instant.saturating_duration_since(got_response_headers_instant),
    );
    let response_wire_len = raw_resp_bytes.len();
    base_timings.server_done_response = Some(server_done_at);
    base_timings.content_download_ms = Some(content_download_ms);
    base_stats.response_wire_body_bytes = Some(response_wire_len);

    let (mut resp_bytes, decoded_any_encoding, mut remaining_content_encodings) =
        if is_head_request {
            (
                raw_resp_bytes,
                false,
                extract_content_encoding_tokens(&resp_headers),
            )
        } else {
            let decoded = maybe_decompress_content_encodings(&resp_headers, raw_resp_bytes).await;
            (
                decoded.body,
                decoded.decoded_any,
                decoded.remaining_encodings,
            )
        };
    let mut resp_body_modified = false;
    let mut resp_headers_replaced_by_bp = false;

    // 4c-script. Python Scripting Engine: on_response(response)
    // Explicitly skipped for SSE (`text/event-stream`), media (`video/*`, `audio/*`),
    // `206 Partial Content` streams, and responses exceeding the 2 MiB wire threshold
    // (plus 4 MiB post-decompression ceiling enforced by `run_on_response`).
    if has_response_script {
        if response_wire_len > BODY_OFFLOAD_THRESHOLD_BYTES {
            ctx.script_runner.emit_console_log(
                "warn",
                Some("on_response"),
                Some(session_id),
                format!(
                    "Skipping on_response: response wire size ({response_wire_len} bytes) exceeds {BODY_OFFLOAD_THRESHOLD_BYTES} byte (2 MiB) threshold (fail-open)."
                ),
            );
        } else {
            let py_resp_start = Instant::now();
            let outcome = ctx
                .script_runner
                .run_on_response(
                    session_id,
                    &method_str,
                    &full_url,
                    final_status,
                    &resp_headers,
                    &resp_bytes,
                )
                .await;
            total_script_hook_ms += elapsed_ms(py_resp_start);
            if let ScriptResponseOutcome::Modified(edits) = outcome {
                let applied = apply_script_response_edits(
                    &ctx,
                    edits,
                    &mut final_status,
                    &mut resp_headers,
                    &mut content_type,
                    &mut resp_mutated,
                );
                if applied.touched_content_encoding && !resp_body_modified {
                    remaining_content_encodings = extract_content_encoding_tokens(&resp_headers);
                }
                if let Some(next_body) = applied.new_body {
                    resp_bytes = Bytes::from(next_body);
                    remaining_content_encodings.clear();
                    resp_body_modified = true;
                }
            }
        }
    }

    // 4c. Live Breakpoint: After Response (Alt+F11 / `bpafter`)
    if should_break_resp {
        let mut resp_vec = resp_bytes.to_vec();
        let bp_resp_start = Instant::now();
        let bp_outcome = run_response_breakpoint_stage(
            &ctx,
            ResponseBreakpointStageInput {
                session_id,
                protocol: protocol_label.clone(),
                scheme: scheme_str.clone(),
                method: method_str.clone(),
                host: host_header.clone(),
                path: path_and_query.clone(),
                url: full_url.clone(),
                content_type: content_type.clone(),
                timestamp: timestamp.clone(),
                start,
                process_name: client_proc.as_ref().map(|p| p.name.clone()),
                process_pid: client_proc.as_ref().map(|p| p.pid),
                client_ip: Some(normalize_client_ip(client_addr)),
                client_addr: client_addr.to_string(),
                tls_version: format_mitm_tls_display(
                    &scheme_str,
                    client_conn.client_tls_version.as_deref(),
                    Some("Paused"),
                    mtls_cn.as_deref(),
                ),
                is_mocked,
                matched_rule_id: matched_rule_id.clone(),
                req_headers: req_headers.clone(),
                req_bytes: body_bytes.to_vec(),
                req_mutated,
                insert_paused_summary: true,
            },
            &mut final_status,
            &mut resp_headers,
            &mut resp_vec,
            &mut resp_mutated,
            &mut bp_modified,
        )
        .await;
        total_bp_pause_ms += elapsed_ms(bp_resp_start);
        if bp_outcome.cancelled_by_delete {
            in_flight_guard.disarm();
            return plain_response(
                StatusCode::BAD_GATEWAY,
                "Session removed while paused at Live Breakpoint",
            );
        }
        if bp_outcome.aborted {
            let msg = "Aborted at Live Breakpoint (After Response)".to_string();
            in_flight_guard.disarm();
            if client_conn.is_capture_suppressed() {
                return plain_response(StatusCode::BAD_GATEWAY, &msg);
            }
            base_timings.breakpoint_pause_ms =
                (total_bp_pause_ms > 0.0).then(|| round_ms(total_bp_pause_ms));
            base_timings.script_hook_ms =
                (total_script_hook_ms > 0.0).then(|| round_ms(total_script_hook_ms));
            let now = Instant::now();
            let now_at = timestamp_at_instant(start, start_utc, now);
            base_timings.client_begin_response = Some(now_at.clone());
            base_timings.client_done_response = Some(now_at);
            compute_timings_summary(
                &mut base_timings,
                duration_ms_f64(now.saturating_duration_since(start)),
            );
            base_stats.response_body_bytes = Some(msg.len());
            return record_and_return_error_with_telemetry(
                &ctx,
                session_id,
                &scheme_str,
                &method_str,
                &host_header,
                &path_and_query,
                &full_url,
                req_headers,
                body_bytes,
                start,
                timestamp,
                client_addr,
                client_proc.as_ref(),
                false,
                true,
                StatusCode::BAD_GATEWAY,
                upstream_target.remapped_to.clone(),
                Some(base_timings),
                Some(base_stats),
                msg,
            )
            .await;
        }
        if bp_outcome.headers_changed {
            if let Some(ct_hdr) = resp_headers
                .iter()
                .find(|h| h.name.eq_ignore_ascii_case("content-type"))
            {
                content_type = ct_hdr.value.clone();
            }
            if !decoded_any_encoding && !resp_body_modified {
                remaining_content_encodings = extract_content_encoding_tokens(&resp_headers);
            } else {
                remaining_content_encodings.clear();
            }
            resp_headers_replaced_by_bp = true;
        }
        if bp_outcome.body_changed {
            resp_bytes = Bytes::from(resp_vec);
            remaining_content_encodings.clear();
            resp_body_modified = true;
        }
    }

    let client_begin_resp_instant = Instant::now();
    let client_begin_resp_at = timestamp_at_instant(start, start_utc, client_begin_resp_instant);
    let initial_overall_ms =
        duration_ms_f64(client_begin_resp_instant.saturating_duration_since(start));
    let duration_ms = initial_overall_ms.round() as u64;
    let sse_events = if content_type
        .to_ascii_lowercase()
        .starts_with("text/event-stream")
    {
        parse_sse_events_from_bytes(&resp_bytes, duration_ms)
    } else {
        Vec::new()
    };

    base_timings.breakpoint_pause_ms =
        (total_bp_pause_ms > 0.0).then(|| round_ms(total_bp_pause_ms));
    base_timings.script_hook_ms =
        (total_script_hook_ms > 0.0).then(|| round_ms(total_script_hook_ms));
    base_timings.client_begin_response = Some(client_begin_resp_at.clone());
    base_timings.client_done_response = Some(client_begin_resp_at);
    base_timings.client_send_ms = Some(0.0);
    compute_timings_summary(&mut base_timings, initial_overall_ms);
    base_stats.response_body_bytes = Some(resp_bytes.len());

    let mut summary = SessionSummary {
        id: session_id,
        status: final_status,
        protocol: protocol_label,
        scheme: scheme_str.clone(),
        method: method_str,
        host: host_header,
        path: path_and_query,
        url: full_url,
        content_type,
        body_size: resp_bytes.len(),
        duration_ms,
        timestamp,
        is_mocked,
        matched_rule_id,
        error: None,
        process_name: client_proc.as_ref().map(|p| p.name.clone()),
        process_pid: client_proc.as_ref().map(|p| p.pid),
        tls_bypassed: false,
        headers_mutated: req_mutated || resp_mutated,
        breakpoint_paused: None,
        breakpoint_modified: bp_modified,
        comment: None,
        marked_color: None,
        client_ip: Some(normalize_client_ip(client_addr)),
        remapped_to: upstream_target.remapped_to.clone(),
        ttfb_ms: None,
        dns_ms: None,
        connect_ms: None,
        tls_ms: None,
        receive_ms: None,
        request_size: None,
        wire_body_size: None,
        server_ip: None,
        server_conn_reused: None,
        ws_open: None,
    };
    summary.apply_telemetry(Some(&base_timings), Some(&base_stats));

    let capped_req = &body_bytes[..body_bytes.len().min(MAX_CAPTURED_BODY_BYTES)];
    let capped_resp = &resp_bytes[..resp_bytes.len().min(MAX_CAPTURED_BODY_BYTES)];
    let (req_b64, req_txt, req_offloaded) = encode_inline_or_offload(capped_req);
    let (resp_b64, resp_txt, resp_offloaded) = encode_inline_or_offload(capped_resp);

    let detail = SessionDetail {
        summary,
        request_headers: req_headers,
        response_headers: resp_headers.clone(),
        request_body_base64: req_b64,
        response_body_base64: resp_b64,
        request_body_text: req_txt,
        response_body_text: resp_txt,
        tls_version: format_mitm_tls_display(
            &scheme_str,
            client_conn.client_tls_version.as_deref(),
            None,
            mtls_cn.as_deref(),
        ),
        client_addr: client_addr.to_string(),
        websocket_frames: Vec::new(),
        sse_events,
        body_offloaded: resp_offloaded,
        request_body_offloaded: req_offloaded,
        timings: Some(base_timings),
        transfer_stats: Some(base_stats),
    };

    in_flight_guard.disarm();
    if !client_conn.is_capture_suppressed() {
        record_completed_session(&ctx, detail, Some(capped_req), Some(capped_resp)).await;
    }

    let has_trailers = resp_trailers.as_ref().is_some_and(|t| !t.is_empty());
    let strip_alt_svc = ctx.filters.is_strip_alt_svc_enabled();
    let preserve_head_content_length =
        is_head_request && resp_bytes.is_empty() && !resp_body_modified && !has_trailers;
    let preserve_original_content_length = !has_trailers
        && (preserve_head_content_length
            || (!decoded_any_encoding
                && !remaining_content_encodings.is_empty()
                && !resp_body_modified
                && !resp_headers_replaced_by_bp));
    let mut builder =
        Response::builder().status(StatusCode::from_u16(final_status).unwrap_or(StatusCode::OK));
    for h in &resp_headers {
        let trimmed = h.name.trim();
        // `maybe_decompress_content_encodings` peels supported encodings (`zstd`, `br`, `gzip`, `deflate`).
        // Re-emit only encodings that were not decoded, and preserve upstream `Content-Length` for
        // empty `HEAD` responses (and unmodified undecoded responses).
        // Also strip HTTP/3 QUIC discovery headers (`alt-svc`, `alternate-protocol`) when enabled.
        let keep_cl = !has_trailers
            && trimmed.eq_ignore_ascii_case("content-length")
            && (preserve_head_content_length
                || (preserve_original_content_length
                    && h.value.trim().parse::<usize>().ok() == Some(resp_bytes.len())));
        if should_forward_response_header(trimmed, strip_alt_svc, true, !keep_cl) {
            if let (Ok(hn), Ok(hv)) = (
                http::HeaderName::from_bytes(trimmed.as_bytes()),
                h.to_hyper_header_value(),
            ) {
                builder = builder.header(hn, hv);
            }
        }
    }
    if has_trailers
        && req_version != http::Version::HTTP_2
        && !resp_headers
            .iter()
            .any(|h| h.name.trim().eq_ignore_ascii_case("trailer"))
    {
        if let Some(ref trailer_map) = resp_trailers {
            let mut trailer_names: Vec<String> = Vec::new();
            for name in trailer_map.keys() {
                let s = name.as_str();
                if !trailer_names.iter().any(|existing| existing.eq_ignore_ascii_case(s)) {
                    trailer_names.push(s.to_string());
                }
            }
            if !trailer_names.is_empty() {
                builder = builder.header("Trailer", trailer_names.join(", "));
            }
        }
    }
    if !remaining_content_encodings.is_empty() {
        builder = builder.header("Content-Encoding", remaining_content_encodings.join(", "));
    }

    let ctx_for_send = Arc::clone(&ctx);
    let send_lifecycle = client_conn.lifecycle.clone();
    let tracked_body = TrackedResponseBody::new(
        boxed_body_with_trailers(resp_bytes, resp_trailers),
        move |_bytes_sent, done_instant| {
        if send_lifecycle.is_capture_suppressed() {
            return;
        }
        let done_at = timestamp_at_instant(start, start_utc, done_instant);
        let client_send_ms = duration_ms_f64(
            done_instant.saturating_duration_since(client_begin_resp_instant),
        );
        let overall_ms = duration_ms_f64(done_instant.saturating_duration_since(start));
        if let Some((updated_summary, duration_changed)) =
            ctx_for_send.store.update_client_send_timing(
                session_id,
                done_at,
                client_send_ms,
                overall_ms,
            )
        {
            if duration_changed {
                let _ = ctx_for_send.event_tx.send(updated_summary);
            }
        }
    });

    builder
        .body(http_body_util::BodyExt::boxed(tracked_body))
        .unwrap_or_else(|_| plain_response(StatusCode::BAD_GATEWAY, "Failed building proxy response"))
}

