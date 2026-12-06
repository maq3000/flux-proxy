use std::net::SocketAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};

use bytes::Bytes;
use chrono::{DateTime, Utc};
use http::{Response, StatusCode};
use http_body_util::{BodyExt, StreamBody};
use hyper::body::{Frame, Incoming};
use tokio::sync::mpsc;

use crate::models::{
    HeaderPair, SessionDetail, SessionSummary, SessionTimings, SessionTransferStats, SseEventRecord,
};
use crate::proxy::filters::ConnectTunnelDecision;
use crate::proxy::network::normalize_client_ip;
use crate::proxy::process::ClientProcessInfo;
use crate::proxy::throttle::BandwidthPacer;
use crate::proxy::upstream_client::{duration_ms_f64, elapsed_ms, timestamp_at_instant};

use super::super::pipeline_stages::*;
use super::super::{
    encode_inline_or_offload, format_mitm_tls_display, parse_host_and_optional_port,
    plain_response, record_completed_session, ClientConnContext, ProxyBodyError, ProxyBoxBody,
    SharedProxyContext, MAX_CAPTURED_BODY_BYTES,
};
use super::body_codec::{extract_content_encoding_tokens, BoundedSseSink};

pub(super) struct SseStreamResponseParams {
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
    pub(super) body_bytes: Bytes,
    pub(super) req_mutated: bool,
    pub(super) resp_mutated: bool,
    pub(super) bp_modified: bool,
    pub(super) is_mocked: bool,
    pub(super) matched_rule_id: Option<String>,
    pub(super) remapped_to: Option<String>,
    pub(super) base_timings: SessionTimings,
    pub(super) base_stats: SessionTransferStats,
    pub(super) resp_headers: Vec<HeaderPair>,
    pub(super) upstream_resp_body: Incoming,
}

pub(super) async fn build_and_spawn_sse_stream_response(
    params: SseStreamResponseParams,
) -> Response<ProxyBoxBody> {
    let SseStreamResponseParams {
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
        remapped_to,
        mut base_timings,
        mut base_stats,
        resp_headers,
        mut upstream_resp_body,
    } = params;
    let mut sse_remaining_encodings = extract_content_encoding_tokens(&resp_headers);
    let outer_sse_encoding = sse_remaining_encodings
        .last()
        .map(|t| t.trim().to_ascii_lowercase())
        .filter(|t| {
            matches!(
                t.as_str(),
                "zstd" | "x-zstd" | "gzip" | "x-gzip" | "deflate" | "br"
            )
        });
    if outer_sse_encoding.is_some() {
        sse_remaining_encodings.pop();
        while sse_remaining_encodings
            .last()
            .is_some_and(|t| t.eq_ignore_ascii_case("identity"))
        {
            sse_remaining_encodings.pop();
        }
    }
    base_stats.is_streaming = Some(true);
    base_stats.response_body_bytes = Some(0);
    base_stats.response_wire_body_bytes = Some(0);
    base_timings.client_begin_response = Some(got_response_headers_at.clone());
    compute_timings_summary(&mut base_timings, elapsed_ms(start));

    let capped_req = &body_bytes[..body_bytes.len().min(MAX_CAPTURED_BODY_BYTES)];
    let mut initial_summary = SessionSummary {
        id: session_id,
        status: final_status,
        protocol: protocol_label,
        scheme: scheme_str.clone(),
        method: method_str,
        host: host_header.clone(),
        path: path_and_query,
        url: full_url,
        content_type: content_type.clone(),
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

    let (req_b64, req_txt, req_offloaded) = encode_inline_or_offload(capped_req);
    let initial_detail = SessionDetail {
        summary: initial_summary,
        request_headers: req_headers,
        response_headers: resp_headers.clone(),
        request_body_base64: req_b64,
        response_body_base64: String::new(),
        request_body_text: req_txt,
        response_body_text: Some(String::new()),
        tls_version: format_mitm_tls_display(
            &scheme_str,
            client_conn.client_tls_version.as_deref(),
            Some("SSE"),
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

    if !client_conn.is_capture_suppressed() {
        record_completed_session(&ctx, initial_detail, Some(capped_req), None).await;
    }

    let (chunk_tx, chunk_rx) = mpsc::channel::<Result<Frame<Bytes>, ProxyBodyError>>(64);
    let sse_ctx = ctx.clone();
    let sse_lifecycle = client_conn.lifecycle.clone();
    let (sse_host, sse_opt_port) = parse_host_and_optional_port(&host_header);
    let sse_port = sse_opt_port.unwrap_or_else(|| default_port_for_scheme(&scheme_str));
    let sse_is_https = scheme_str.eq_ignore_ascii_case("https");

    tokio::spawn(async move {
        enum SseStreamDecoder {
            Zstd(zstd::stream::write::Decoder<'static, BoundedSseSink>),
            Gzip(flate2::write::GzDecoder<BoundedSseSink>),
            Deflate(flate2::write::ZlibDecoder<BoundedSseSink>),
            Brotli(Box<brotli::DecompressorWriter<BoundedSseSink>>),
        }

        impl SseStreamDecoder {
            fn write_and_take(&mut self, input: &[u8]) -> Result<Vec<u8>, String> {
                use std::io::Write;
                match self {
                    Self::Zstd(d) => {
                        d.write_all(input)
                            .and_then(|()| d.flush())
                            .map_err(|e| e.to_string())?;
                        Ok(d.get_mut().take_bytes())
                    }
                    Self::Gzip(d) => {
                        d.write_all(input)
                            .and_then(|()| d.flush())
                            .map_err(|e| e.to_string())?;
                        Ok(d.get_mut().take_bytes())
                    }
                    Self::Deflate(d) => {
                        d.write_all(input)
                            .and_then(|()| d.flush())
                            .map_err(|e| e.to_string())?;
                        Ok(d.get_mut().take_bytes())
                    }
                    Self::Brotli(d) => {
                        d.write_all(input)
                            .and_then(|()| d.flush())
                            .map_err(|e| e.to_string())?;
                        Ok(d.get_mut().take_bytes())
                    }
                }
            }

            fn flush_tail(mut self) -> Vec<u8> {
                use std::io::Write;
                match &mut self {
                    Self::Zstd(d) => {
                        let _ = d.flush();
                        d.get_mut().take_bytes()
                    }
                    Self::Gzip(d) => {
                        let _ = d.flush();
                        d.get_mut().take_bytes()
                    }
                    Self::Deflate(d) => {
                        let _ = d.flush();
                        d.get_mut().take_bytes()
                    }
                    Self::Brotli(d) => {
                        let _ = d.flush();
                        d.get_mut().take_bytes()
                    }
                }
            }
        }

        let make_sink = || BoundedSseSink::new(MAX_CAPTURED_BODY_BYTES);

        let mut decoder = match outer_sse_encoding.as_deref() {
            Some("zstd" | "x-zstd") => {
                match zstd::stream::write::Decoder::new(make_sink()) {
                    Ok(dec) => Some(SseStreamDecoder::Zstd(dec)),
                    Err(err) => {
                        tracing::warn!("Failed to initialize SSE zstd stream decoder: {err}");
                        return;
                    }
                }
            }
            Some("gzip" | "x-gzip") => {
                Some(SseStreamDecoder::Gzip(flate2::write::GzDecoder::new(make_sink())))
            }
            Some("deflate") => {
                Some(SseStreamDecoder::Deflate(flate2::write::ZlibDecoder::new(make_sink())))
            }
            Some("br") => Some(SseStreamDecoder::Brotli(Box::new(
                brotli::DecompressorWriter::new(make_sink(), 4096),
            ))),
            _ => None,
        };

        const MAX_SSE_EVENTS: usize = 1024;
        let mut pending_parse_buf: Vec<u8> = Vec::new();
        let mut total_parsed_events = 0usize;
        let mut total_bytes = 0usize;
        let mut total_wire_bytes = 0usize;
        let mut last_sse_emit: Option<Instant> = None;
        let mut sse_stream_error: Option<String> = None;
        let mut download_pacer = BandwidthPacer::new();
        let mut abort_sig = sse_lifecycle.clone();
        let mut drain_expire_sig = sse_lifecycle.clone();
        let mut config_rx = sse_ctx.filters.subscribe_config_updates();
        let mut config_closed = false;

        loop {
            let maybe_frame = tokio::select! {
                biased;
                _ = abort_sig.wait_abort() => {
                    let _ = chunk_tx.try_send(Err(std::io::Error::new(
                        std::io::ErrorKind::ConnectionAborted,
                        "Proxy aborted SSE stream",
                    )));
                    break;
                }
                _ = drain_expire_sig.wait_drain_expired() => {
                    let _ = chunk_tx.try_send(Err(std::io::Error::new(
                        std::io::ErrorKind::ConnectionAborted,
                        "Proxy drain deadline expired for SSE stream",
                    )));
                    break;
                }
                changed = config_rx.changed(), if !config_closed => {
                    if changed.is_err() {
                        config_closed = true;
                        continue;
                    }
                    if !sse_ctx.filters.is_lan_client_allowed(client_addr.ip())
                        || (sse_is_https
                            && matches!(
                                sse_ctx.filters.evaluate_connect_tunnel(&sse_host, sse_port),
                                ConnectTunnelDecision::Passthrough(_)
                            ))
                    {
                        let _ = chunk_tx.try_send(Err(std::io::Error::new(
                            std::io::ErrorKind::ConnectionAborted,
                            "Proxy terminated SSE stream after filter policy change",
                        )));
                        break;
                    }
                    continue;
                }
                res = upstream_resp_body.frame() => res,
            };
            match maybe_frame {
                Some(Ok(frame)) => match frame.into_data() {
                    Ok(chunk) => {
                        if chunk.is_empty() {
                            continue;
                        }
                        total_wire_bytes = total_wire_bytes.saturating_add(chunk.len());
                        if let Err(err) =
                            download_pacer.pace(&sse_ctx.throttle, chunk.len(), true).await
                        {
                            let msg = err.to_string();
                            sse_stream_error = Some(msg.clone());
                            let send_err = std::io::Error::other(msg);
                            tokio::select! {
                                biased;
                                _ = abort_sig.wait_abort() => {}
                                _ = drain_expire_sig.wait_drain_expired() => {}
                                _ = chunk_tx.send(Err(send_err)) => {}
                            }
                            break;
                        }
                        let effective_chunk = if let Some(dec) = decoder.as_mut() {
                            match dec.write_and_take(&chunk) {
                                Ok(decoded) if decoded.is_empty() => continue,
                                Ok(decoded) => Bytes::from(decoded),
                                Err(err) => {
                                    tracing::warn!("SSE stream decode error: {err}");
                                    let msg = format!("SSE stream decode error: {err}");
                                    sse_stream_error = Some(msg.clone());
                                    let send_err =
                                        std::io::Error::new(std::io::ErrorKind::InvalidData, msg);
                                    tokio::select! {
                                        biased;
                                        _ = abort_sig.wait_abort() => {}
                                        _ = drain_expire_sig.wait_drain_expired() => {}
                                        _ = chunk_tx.send(Err(send_err)) => {}
                                    }
                                    break;
                                }
                            }
                        } else {
                            chunk
                        };

                        let chunk_offset_ms = start.elapsed().as_millis() as u64;
                        total_bytes = total_bytes.saturating_add(effective_chunk.len());
                        if !sse_lifecycle.is_capture_suppressed() {
                            record_sse_chunk(
                                &sse_ctx,
                                session_id,
                                &effective_chunk,
                                &mut pending_parse_buf,
                                &mut total_parsed_events,
                                total_bytes,
                                chunk_offset_ms,
                                MAX_SSE_EVENTS,
                                &mut last_sse_emit,
                            );
                        }

                        let send_ok = tokio::select! {
                            biased;
                            _ = abort_sig.wait_abort() => false,
                            _ = drain_expire_sig.wait_drain_expired() => false,
                            res = chunk_tx.send(Ok(Frame::data(effective_chunk))) => res.is_ok(),
                        };
                        if !send_ok {
                            break;
                        }
                    }
                    Err(frame) => {
                        if let Ok(trailers) = frame.into_trailers() {
                            if let Some(dec) = decoder.take() {
                                let tail_decoded = dec.flush_tail();
                                if !tail_decoded.is_empty() {
                                    let chunk_offset_ms = start.elapsed().as_millis() as u64;
                                    total_bytes =
                                        total_bytes.saturating_add(tail_decoded.len());
                                    if !sse_lifecycle.is_capture_suppressed() {
                                        record_sse_chunk(
                                            &sse_ctx,
                                            session_id,
                                            &tail_decoded,
                                            &mut pending_parse_buf,
                                            &mut total_parsed_events,
                                            total_bytes,
                                            chunk_offset_ms,
                                            MAX_SSE_EVENTS,
                                            &mut last_sse_emit,
                                        );
                                    }
                                    let send_ok = tokio::select! {
                                        biased;
                                        _ = abort_sig.wait_abort() => false,
                                        _ = drain_expire_sig.wait_drain_expired() => false,
                                        res = chunk_tx.send(Ok(Frame::data(Bytes::from(tail_decoded)))) => res.is_ok(),
                                    };
                                    if !send_ok {
                                        break;
                                    }
                                }
                            }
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
                        "Upstream SSE stream error for session #{session_id} after {total_bytes} bytes: {chain}"
                    );
                    let err_msg = format!("Upstream SSE stream error: {chain}");
                    sse_stream_error = Some(err_msg.clone());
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

        if sse_stream_error.is_none() {
            if let Some(dec) = decoder.take() {
                let tail_decoded = dec.flush_tail();
                if !tail_decoded.is_empty() {
                    let chunk_offset_ms = start.elapsed().as_millis() as u64;
                    total_bytes = total_bytes.saturating_add(tail_decoded.len());
                    if !sse_lifecycle.is_capture_suppressed() {
                        record_sse_chunk(
                            &sse_ctx,
                            session_id,
                            &tail_decoded,
                            &mut pending_parse_buf,
                            &mut total_parsed_events,
                            total_bytes,
                            chunk_offset_ms,
                            MAX_SSE_EVENTS,
                            &mut last_sse_emit,
                        );
                    }
                    let _ = chunk_tx.send(Ok(Frame::data(Bytes::from(tail_decoded)))).await;
                }
            }
        }
        drop(chunk_tx);

        if !sse_lifecycle.is_capture_suppressed() {
            // Flush any trailing partial SSE block and finalize Base64/text/SQLite offload once
            let end_ms = start.elapsed().as_millis() as u64;
            let trailing_event =
                if !pending_parse_buf.is_empty() && total_parsed_events < MAX_SSE_EVENTS {
                    parse_single_sse_block(&pending_parse_buf, total_parsed_events + 1, end_ms)
                } else {
                    None
                };
            let _ = sse_ctx
                .store
                .finalize_sse_stream_async(session_id, end_ms, trailing_event, MAX_SSE_EVENTS)
                .await;
            let done_instant = Instant::now();
            let done_at = timestamp_at_instant(start, start_utc, done_instant);
            let download_ms = duration_ms_f64(
                done_instant.saturating_duration_since(got_response_headers_instant),
            );
            let overall_ms = duration_ms_f64(done_instant.saturating_duration_since(start));
            if let Some(updated_summary) =
                sse_ctx.store.update_session_telemetry(session_id, |detail| {
                    if let Some(ref err_msg) = sse_stream_error {
                        detail.summary.error = Some(err_msg.clone());
                    }
                    let timings = detail.timings.get_or_insert_with(Default::default);
                    timings.server_done_response = Some(done_at.clone());
                    timings.client_done_response = Some(done_at);
                    timings.content_download_ms = Some(download_ms);
                    compute_timings_summary(timings, overall_ms);

                    let stats = detail.transfer_stats.get_or_insert_with(Default::default);
                    stats.response_body_bytes = Some(total_bytes);
                    stats.response_wire_body_bytes = Some(total_wire_bytes);

                    let t_clone = detail.timings.clone();
                    let s_clone = detail.transfer_stats.clone();
                    detail
                        .summary
                        .apply_telemetry(t_clone.as_ref(), s_clone.as_ref());
                })
            {
                let _ = sse_ctx.event_tx.send(updated_summary);
            }
        }
    });

    let stream = futures_util::stream::unfold(chunk_rx, |mut rx| async move {
        rx.recv().await.map(|frame| (frame, rx))
    });
    let strip_alt_svc = ctx.filters.is_strip_alt_svc_enabled();
    let mut builder = append_filtered_response_headers(
        Response::builder().status(StatusCode::from_u16(final_status).unwrap_or(StatusCode::OK)),
        &resp_headers,
        strip_alt_svc,
        true,
        true,
    );
    if !sse_remaining_encodings.is_empty() {
        builder = builder.header("Content-Encoding", sse_remaining_encodings.join(", "));
    }
        builder
        .body(http_body_util::BodyExt::boxed(StreamBody::new(stream)))
        .unwrap_or_else(|_| {
            plain_response(StatusCode::BAD_GATEWAY, "Failed building SSE response")
        })
}

#[allow(clippy::too_many_arguments)]
const SSE_IPC_THROTTLE_MS: u64 = 75;

#[allow(clippy::too_many_arguments)]
pub(in crate::proxy::server) fn record_sse_chunk(
    sse_ctx: &SharedProxyContext,
    session_id: u64,
    chunk_slice: &[u8],
    pending_parse_buf: &mut Vec<u8>,
    total_parsed_events: &mut usize,
    total_bytes: usize,
    chunk_offset_ms: u64,
    max_events: usize,
    last_emit: &mut Option<Instant>,
) {
    if *total_parsed_events < max_events && pending_parse_buf.len() < MAX_CAPTURED_BODY_BYTES {
        let room = MAX_CAPTURED_BODY_BYTES - pending_parse_buf.len();
        let take = chunk_slice.len().min(room);
        pending_parse_buf.extend_from_slice(&chunk_slice[..take]);
    }
    let new_events = drain_complete_sse_events_incremental(
        pending_parse_buf,
        total_parsed_events,
        chunk_offset_ms,
        max_events,
    );
    if let Some(updated_summary) = sse_ctx.store.append_sse_chunk(
        session_id,
        crate::storage::SseChunkUpdate {
            chunk_slice,
            new_events,
            total_bytes,
            duration_ms: chunk_offset_ms,
            max_capture_bytes: MAX_CAPTURED_BODY_BYTES,
            max_events,
        },
    ) {
        let should_emit = last_emit
            .is_none_or(|prev| prev.elapsed() >= Duration::from_millis(SSE_IPC_THROTTLE_MS));
        if should_emit {
            *last_emit = Some(Instant::now());
            let _ = sse_ctx.event_tx.send(updated_summary);
        }
    }
}

pub(in crate::proxy::server) fn drain_complete_sse_events_incremental(
    pending_buf: &mut Vec<u8>,
    total_parsed_events: &mut usize,
    offset_ms: u64,
    max_events: usize,
) -> Vec<SseEventRecord> {
    if *total_parsed_events >= max_events {
        pending_buf.clear();
        return Vec::new();
    }
    let mut cursor = 0usize;
    let mut new_events = Vec::new();
    while cursor < pending_buf.len() && *total_parsed_events < max_events {
        let slice = &pending_buf[cursor..];
        let Some((rel_end, delim_len)) = find_sse_delimiter(slice) else {
            break;
        };
        let block = &slice[..rel_end];
        cursor += rel_end + delim_len;
        if let Some(ev) = parse_single_sse_block(block, *total_parsed_events + 1, offset_ms) {
            *total_parsed_events += 1;
            new_events.push(ev);
        }
    }
    if *total_parsed_events >= max_events {
        pending_buf.clear();
    } else if cursor > 0 {
        pending_buf.drain(..cursor);
    }
    new_events
}

pub(in crate::proxy::server) fn drain_complete_sse_events(
    buf: &[u8],
    cursor: &mut usize,
    offset_ms: u64,
    out: &mut Vec<SseEventRecord>,
) {
    while *cursor < buf.len() {
        let slice = &buf[*cursor..];
        let delim = find_sse_delimiter(slice);
        let Some((rel_end, delim_len)) = delim else {
            break;
        };
        let block = &slice[..rel_end];
        *cursor += rel_end + delim_len;
        if out.len() < 1024 {
            if let Some(ev) = parse_single_sse_block(block, out.len() + 1, offset_ms) {
                out.push(ev);
            }
        }
    }
}

pub(in crate::proxy::server) fn find_sse_delimiter(slice: &[u8]) -> Option<(usize, usize)> {
    for i in 0..slice.len() {
        if i + 3 < slice.len() && &slice[i..i + 4] == b"\r\n\r\n" {
            return Some((i, 4));
        }
        if i + 1 < slice.len() && &slice[i..i + 2] == b"\n\n" {
            return Some((i, 2));
        }
    }
    None
}

pub fn parse_sse_events_from_bytes(
    buf: &[u8],
    total_duration_ms: u64,
) -> Vec<SseEventRecord> {
    let mut cursor = 0usize;
    let mut out = Vec::new();
    drain_complete_sse_events(buf, &mut cursor, total_duration_ms, &mut out);
    if cursor < buf.len() {
        if let Some(ev) = parse_single_sse_block(&buf[cursor..], out.len() + 1, total_duration_ms) {
            out.push(ev);
        }
    }
    out
}

pub(in crate::proxy::server) fn parse_single_sse_block(
    block: &[u8],
    index: usize,
    offset_ms: u64,
) -> Option<SseEventRecord> {
    let text = String::from_utf8_lossy(block);
    if text.trim().is_empty() {
        return None;
    }

    let mut id: Option<String> = None;
    let mut event_name: Option<String> = None;
    let mut retry: Option<u64> = None;
    let mut data_lines: Vec<String> = Vec::new();
    let mut comment_lines: Vec<String> = Vec::new();

    for raw_line in text.lines() {
        let line = raw_line.trim_end_matches('\r');
        if line.is_empty() {
            continue;
        }
        if let Some(comment) = line.strip_prefix(':') {
            comment_lines.push(comment.trim_start().to_string());
            continue;
        }
        let (field, val) = match line.split_once(':') {
            Some((f, v)) => (f.trim(), v.strip_prefix(' ').unwrap_or(v)),
            None => (line.trim(), ""),
        };
        match field {
            "id" => id = Some(val.to_string()),
            "event" => event_name = Some(val.to_string()),
            "data" => data_lines.push(val.to_string()),
            "retry" => retry = val.trim().parse::<u64>().ok(),
            _ => {}
        }
    }

    let (resolved_event, resolved_data) = if !data_lines.is_empty() {
        (
            event_name.unwrap_or_else(|| "message".to_string()),
            data_lines.join("\n"),
        )
    } else if !comment_lines.is_empty() {
        (":comment".to_string(), comment_lines.join("\n"))
    } else {
        (
            event_name.unwrap_or_else(|| "message".to_string()),
            String::new(),
        )
    };

    Some(SseEventRecord {
        index,
        id,
        event: resolved_event,
        data: resolved_data,
        retry,
        byte_length: block.len(),
        offset_ms,
        timestamp: Utc::now().to_rfc3339(),
    })
}



