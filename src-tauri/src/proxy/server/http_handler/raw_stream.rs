use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::Engine as _;

use bytes::Bytes;
use chrono::{DateTime, Utc};
use http::{Response, StatusCode};
use http_body_util::{BodyExt, StreamBody};
use hyper::body::{Frame, Incoming};
use tokio::sync::mpsc;

use crate::models::{HeaderPair, SessionDetail, SessionSummary, SessionTimings, SessionTransferStats};
use crate::proxy::filters::ConnectTunnelDecision;
use crate::proxy::network::normalize_client_ip;
use crate::proxy::process::ClientProcessInfo;
use crate::proxy::throttle::BandwidthPacer;
use crate::proxy::upstream_client::{duration_ms_f64, elapsed_ms, timestamp_at_instant};

use super::super::pipeline_stages::*;
use super::super::{
    encode_inline_or_offload, format_mitm_tls_display, parse_host_and_optional_port,
    plain_response, ClientConnContext, ProxyBodyError, ProxyBoxBody, SharedProxyContext,
    MAX_CAPTURED_BODY_BYTES, STREAM_TEXT_PREVIEW_MAX_BYTES,
};
use super::body_codec::{
    decode_stream_preview_best_effort, extract_content_encoding_tokens, utf8_prefix_lossless,
};

pub(super) struct RawBodyStreamParams {
    pub(super) ctx: Arc<SharedProxyContext>,
    pub(super) session_id: u64,
    pub(super) final_status: u16,
    pub(super) protocol_label: String,
    pub(super) scheme_str: String,
    pub(super) method_str: String,
    pub(super) host_header: String,
    pub(super) path_and_query: String,
    pub(super) full_url: String,
    pub(super) content_type: String,
    pub(super) timestamp: String,
    pub(super) start: Instant,
    pub(super) start_utc: DateTime<Utc>,
    pub(super) got_response_headers_at: String,
    pub(super) got_response_headers_instant: Instant,
    pub(super) client_addr: SocketAddr,
    pub(super) client_proc: Option<ClientProcessInfo>,
    pub(super) client_conn: ClientConnContext,
    pub(super) mtls_cn: Option<String>,
    pub(super) req_headers: Vec<HeaderPair>,
    pub(super) req_body_bytes: Bytes,
    pub(super) req_mutated: bool,
    pub(super) resp_mutated: bool,
    pub(super) bp_modified: bool,
    pub(super) is_mocked: bool,
    pub(super) matched_rule_id: Option<String>,
    pub(super) remapped_to: Option<String>,
    pub(super) base_timings: SessionTimings,
    pub(super) base_stats: SessionTransferStats,
    pub(super) resp_headers: Vec<HeaderPair>,
    pub(super) capture_text_preview: bool,
    pub(super) prefix_chunks: Vec<Bytes>,
    pub(super) upstream_resp_body: Incoming,
}

pub(super) async fn build_and_spawn_raw_stream_response(
    params: RawBodyStreamParams,
) -> Response<ProxyBoxBody> {
    let RawBodyStreamParams {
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
        req_body_bytes,
        req_mutated,
        resp_mutated,
        bp_modified,
        is_mocked,
        matched_rule_id,
        remapped_to,
        mut base_timings,
        mut base_stats,
        resp_headers,
        capture_text_preview,
        prefix_chunks,
        mut upstream_resp_body,
    } = params;

    base_stats.is_streaming = Some(true);
    base_stats.response_body_bytes = Some(0);
    base_stats.response_wire_body_bytes = Some(0);
    base_timings.client_begin_response = Some(got_response_headers_at);
    compute_timings_summary(&mut base_timings, elapsed_ms(start));

    let capped_req = &req_body_bytes[..req_body_bytes.len().min(MAX_CAPTURED_BODY_BYTES)];
    let (req_b64, req_txt, req_offloaded) = encode_inline_or_offload(capped_req);
    let mut initial_summary = SessionSummary {
        id: session_id,
        status: final_status,
        protocol: protocol_label,
        scheme: scheme_str.clone(),
        method: method_str,
        host: host_header.clone(),
        path: path_and_query,
        url: full_url,
        content_type,
        body_size: 0,
        duration_ms: start.elapsed().as_millis() as u64,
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
        remapped_to,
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
    initial_summary.apply_telemetry(Some(&base_timings), Some(&base_stats));

    let initial_detail = SessionDetail {
        summary: initial_summary,
        request_headers: req_headers,
        response_headers: resp_headers.clone(),
        request_body_base64: req_b64,
        response_body_base64: String::new(),
        request_body_text: req_txt,
        response_body_text: None,
        tls_version: format_mitm_tls_display(
            &scheme_str,
            client_conn.client_tls_version.as_deref(),
            Some("Stream"),
            mtls_cn.as_deref(),
        ),
        client_addr: client_addr.to_string(),
        websocket_frames: Vec::new(),
        sse_events: Vec::new(),
        body_offloaded: false,
        request_body_offloaded: req_offloaded,
        timings: Some(base_timings),
        transfer_stats: Some(base_stats),
    };

    let (initial_recorded, initial_clear_epoch) = if !client_conn.is_capture_suppressed() {
        record_completed_session_with_epoch(&ctx, initial_detail.clone(), Some(capped_req), None)
            .await
    } else {
        (false, ctx.store.clear_epoch())
    };
    let req_body_for_deferred_end = if initial_recorded {
        None
    } else {
        Some(req_body_bytes.slice(..req_body_bytes.len().min(MAX_CAPTURED_BODY_BYTES)))
    };

    let stream_content_encodings = extract_content_encoding_tokens(&resp_headers);
    let stream_lifecycle = client_conn.lifecycle.clone();
    let (stream_host, stream_opt_port) = parse_host_and_optional_port(&host_header);
    let stream_port = stream_opt_port.unwrap_or_else(|| default_port_for_scheme(&scheme_str));
    let stream_is_https = scheme_str.eq_ignore_ascii_case("https");
    let (chunk_tx, chunk_rx) = mpsc::channel::<Result<Frame<Bytes>, ProxyBodyError>>(32);
    let stream_ctx = ctx.clone();

    tokio::spawn(async move {
        let mut total_bytes: usize = 0;
        let mut preview_accum: Vec<u8> = Vec::new();
        let mut stream_error: Option<String> = None;
        let mut last_emit = Instant::now() - Duration::from_secs(1);
        let mut download_pacer = BandwidthPacer::new();
        let mut abort_sig = stream_lifecycle.clone();
        let mut drain_expire_sig = stream_lifecycle.clone();
        let mut config_rx = stream_ctx.filters.subscribe_config_updates();
        let mut config_closed = false;
        let mut aborted_early = false;

        for chunk in prefix_chunks {
            if abort_sig.is_aborted() {
                let _ = chunk_tx.try_send(Err(std::io::Error::new(
                    std::io::ErrorKind::ConnectionAborted,
                    "Proxy aborted response stream",
                )));
                aborted_early = true;
                break;
            }
            total_bytes = total_bytes.saturating_add(chunk.len());
            if capture_text_preview && preview_accum.len() < STREAM_TEXT_PREVIEW_MAX_BYTES {
                let room = STREAM_TEXT_PREVIEW_MAX_BYTES - preview_accum.len();
                preview_accum.extend_from_slice(&chunk[..chunk.len().min(room)]);
            }
            tokio::select! {
                biased;
                _ = abort_sig.wait_abort() => {
                    let _ = chunk_tx.try_send(Err(std::io::Error::new(
                        std::io::ErrorKind::ConnectionAborted,
                        "Proxy aborted response stream",
                    )));
                    aborted_early = true;
                    break;
                }
                _ = drain_expire_sig.wait_drain_expired() => {
                    let _ = chunk_tx.try_send(Err(std::io::Error::new(
                        std::io::ErrorKind::ConnectionAborted,
                        "Proxy drain deadline expired for response stream",
                    )));
                    aborted_early = true;
                    break;
                }
                res = chunk_tx.send(Ok(Frame::data(chunk))) => {
                    if res.is_err() {
                        aborted_early = true;
                        break;
                    }
                }
            }
        }

        if !aborted_early {
            loop {
                let next_frame = tokio::select! {
                    biased;
                    _ = abort_sig.wait_abort() => {
                        let _ = chunk_tx.try_send(Err(std::io::Error::new(
                            std::io::ErrorKind::ConnectionAborted,
                            "Proxy aborted response stream",
                        )));
                        break;
                    }
                    _ = drain_expire_sig.wait_drain_expired() => {
                        let _ = chunk_tx.try_send(Err(std::io::Error::new(
                            std::io::ErrorKind::ConnectionAborted,
                            "Proxy drain deadline expired for response stream",
                        )));
                        break;
                    }
                    changed = config_rx.changed(), if !config_closed => {
                        if changed.is_err() {
                            config_closed = true;
                            continue;
                        }
                        if !stream_ctx.filters.is_lan_client_allowed(client_addr.ip())
                            || (stream_is_https
                                && matches!(
                                    stream_ctx.filters.evaluate_connect_tunnel(&stream_host, stream_port),
                                    ConnectTunnelDecision::Passthrough(_)
                                ))
                        {
                            let _ = chunk_tx.try_send(Err(std::io::Error::new(
                                std::io::ErrorKind::ConnectionAborted,
                                "Proxy terminated response stream after filter policy change",
                            )));
                            break;
                        }
                        continue;
                    }
                    res = upstream_resp_body.frame() => res,
                };
                match next_frame {
                    Some(Ok(frame)) => match frame.into_data() {
                        Ok(chunk) => {
                            if chunk.is_empty() {
                                continue;
                            }
                            if let Err(err) =
                                download_pacer.pace(&stream_ctx.throttle, chunk.len(), true).await
                            {
                                let msg = err.to_string();
                                stream_error = Some(msg.clone());
                                let send_err = std::io::Error::other(msg);
                                tokio::select! {
                                    biased;
                                    _ = abort_sig.wait_abort() => {}
                                    _ = drain_expire_sig.wait_drain_expired() => {}
                                    _ = chunk_tx.send(Err(send_err)) => {}
                                }
                                break;
                            }
                            total_bytes = total_bytes.saturating_add(chunk.len());

                            if capture_text_preview
                                && preview_accum.len() < STREAM_TEXT_PREVIEW_MAX_BYTES
                            {
                                let room = STREAM_TEXT_PREVIEW_MAX_BYTES - preview_accum.len();
                                preview_accum.extend_from_slice(&chunk[..chunk.len().min(room)]);
                            }

                            let send_ok = tokio::select! {
                                biased;
                                _ = abort_sig.wait_abort() => false,
                                _ = drain_expire_sig.wait_drain_expired() => false,
                                res = chunk_tx.send(Ok(Frame::data(chunk))) => res.is_ok(),
                            };
                            if !send_ok {
                                break;
                            }

                            if !stream_lifecycle.is_capture_suppressed()
                                && last_emit.elapsed() >= Duration::from_millis(150)
                            {
                                last_emit = Instant::now();
                                let cur_elapsed = start.elapsed().as_millis() as u64;
                                if let Some(updated_summary) =
                                    stream_ctx.store.update_streaming_progress(
                                        session_id,
                                        total_bytes,
                                        cur_elapsed,
                                    )
                                {
                                    let _ = stream_ctx.event_tx.send(updated_summary);
                                }
                            }
                        }
                        Err(frame) => {
                            if let Ok(trailers) = frame.into_trailers() {
                                if !trailers.is_empty() {
                                    let send_ok = tokio::select! {
                                        biased;
                                        _ = abort_sig.wait_abort() => false,
                                        _ = drain_expire_sig.wait_drain_expired() => false,
                                        res = chunk_tx.send(Ok(Frame::trailers(trailers))) => res.is_ok(),
                                    };
                                    if !send_ok {
                                        break;
                                    }
                                }
                            }
                        }
                    },
                    None => break,
                    Some(Err(err)) => {
                        let chain = format_error_chain(&err);
                        tracing::warn!(
                            "Upstream stream chunk error for session #{session_id} after {total_bytes} bytes: {chain}"
                        );
                        let err_msg = format!("Upstream response stream error: {chain}");
                        stream_error = Some(err_msg.clone());
                        let send_err = std::io::Error::other(err_msg);
                        tokio::select! {
                            biased;
                            _ = abort_sig.wait_abort() => {}
                            _ = drain_expire_sig.wait_drain_expired() => {}
                            _ = chunk_tx.send(Err(send_err)) => {}
                        }
                        break;
                    }
                }
            }
        }

        drop(chunk_tx);

        if stream_lifecycle.is_capture_suppressed() {
            return;
        }
        if stream_ctx.store.clear_epoch() != initial_clear_epoch {
            return;
        }
        let existing_detail = stream_ctx.store.get_async(session_id).await;
        if initial_recorded && existing_detail.is_none() {
            return;
        }

        let done_instant = Instant::now();
        let done_at = timestamp_at_instant(start, start_utc, done_instant);
        let final_duration_ms = start.elapsed().as_millis() as u64;
        let download_ms = duration_ms_f64(
            done_instant.saturating_duration_since(got_response_headers_instant),
        );
        let overall_ms = duration_ms_f64(done_instant.saturating_duration_since(start));

        let mut final_detail = existing_detail.unwrap_or(initial_detail);
        final_detail.summary.body_size = total_bytes;
        final_detail.summary.duration_ms = final_duration_ms;
        if let Some(ref err_msg) = stream_error {
            final_detail.summary.error = Some(err_msg.clone());
        }
        if capture_text_preview && !preview_accum.is_empty() {
            let preview_bytes = decode_stream_preview_best_effort(
                &stream_content_encodings,
                &preview_accum,
                STREAM_TEXT_PREVIEW_MAX_BYTES,
            );
            final_detail.response_body_base64 =
                base64::engine::general_purpose::STANDARD.encode(&preview_bytes);
            final_detail.response_body_text = utf8_prefix_lossless(&preview_bytes);
        } else {
            final_detail.response_body_base64.clear();
            final_detail.response_body_text = None;
        }
        {
            let timings = final_detail.timings.get_or_insert_with(Default::default);
            timings.server_done_response = Some(done_at.clone());
            timings.client_done_response = Some(done_at);
            timings.content_download_ms = Some(download_ms);
            compute_timings_summary(timings, overall_ms);

            let stats = final_detail
                .transfer_stats
                .get_or_insert_with(Default::default);
            stats.response_body_bytes = Some(total_bytes);
            stats.response_wire_body_bytes = Some(total_bytes);

            let t_clone = final_detail.timings.clone();
            let s_clone = final_detail.transfer_stats.clone();
            final_detail
                .summary
                .apply_telemetry(t_clone.as_ref(), s_clone.as_ref());
        }

        if initial_recorded || stream_error.is_some() || total_bytes > 0 {
            let _ = record_completed_streaming_session(
                &stream_ctx,
                final_detail,
                req_body_for_deferred_end.as_deref(),
                initial_clear_epoch,
                initial_recorded,
            )
            .await;
        }
    });

    let stream = futures_util::stream::unfold(chunk_rx, |mut rx| async move {
        rx.recv().await.map(|frame| (frame, rx))
    });
    let strip_alt_svc = ctx.filters.is_strip_alt_svc_enabled();
    let builder = append_filtered_response_headers(
        Response::builder().status(StatusCode::from_u16(final_status).unwrap_or(StatusCode::OK)),
        &resp_headers,
        strip_alt_svc,
        false,
        false,
    );
    builder
        .body(http_body_util::BodyExt::boxed(StreamBody::new(stream)))
        .unwrap_or_else(|_| {
            plain_response(StatusCode::BAD_GATEWAY, "Failed building streamed response")
        })
}
