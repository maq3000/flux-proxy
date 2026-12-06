use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Instant;

use bytes::Bytes;
use chrono::{DateTime, Utc};
use http::{Response, StatusCode, Version};

use crate::models::{AutoResponderRule, HeaderPair};
use crate::proxy::network::normalize_client_ip;
use crate::proxy::process::ClientProcessInfo;
use crate::scripting::ScriptMockResponse;

use super::super::pipeline_stages::*;
use super::super::{
    boxed_full, format_mitm_tls_display, plain_response, record_completed_session,
    resolve_protocol_label, ClientConnContext, ProxyBoxBody, SharedProxyContext,
    MAX_CAPTURED_BODY_BYTES,
};

pub(super) struct PythonMockResponseParams<'a> {
    pub(super) ctx: &'a Arc<SharedProxyContext>,
    pub(super) session_id: u64,
    pub(super) mock: ScriptMockResponse,
    pub(super) alpn: Option<&'a str>,
    pub(super) req_version: Version,
    pub(super) scheme_str: String,
    pub(super) method_str: String,
    pub(super) host_header: String,
    pub(super) path_and_query: String,
    pub(super) full_url: String,
    pub(super) req_headers: Vec<HeaderPair>,
    pub(super) body_bytes: Bytes,
    pub(super) start: Instant,
    pub(super) start_utc: DateTime<Utc>,
    pub(super) timestamp: String,
    pub(super) client_proc: Option<&'a ClientProcessInfo>,
    pub(super) req_mutated: bool,
    pub(super) bp_modified: bool,
    pub(super) client_addr: SocketAddr,
    pub(super) client_conn: &'a ClientConnContext,
    pub(super) req_begin_at: &'a str,
    pub(super) client_done_request_at: &'a str,
    pub(super) client_read_ms: f64,
    pub(super) client_tls_ms: Option<f64>,
    pub(super) total_bp_pause_ms: f64,
    pub(super) total_script_hook_ms: f64,
    pub(super) client_http_ver: &'a str,
    pub(super) req_headers_bytes: usize,
    pub(super) client_reused: bool,
}

pub(super) async fn build_and_record_python_mock_response(
    params: PythonMockResponseParams<'_>,
) -> Response<ProxyBoxBody> {
    let PythonMockResponseParams {
        ctx,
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
        client_proc,
        req_mutated,
        bp_modified,
        client_addr,
        client_conn,
        req_begin_at,
        client_done_request_at,
        client_read_ms,
        client_tls_ms,
        total_bp_pause_ms,
        total_script_hook_ms,
        client_http_ver,
        req_headers_bytes,
        client_reused,
    } = params;

    let mock_status = mock.status;
    let is_head_mock = method_str.eq_ignore_ascii_case("HEAD");
    let (mut detail, mock_resp_headers, mock_bytes) = build_python_mock_detail(
        ctx,
        PythonMockSessionInput {
            session_id,
            mock,
            protocol: resolve_protocol_label(&scheme_str, alpn, req_version),
            scheme: scheme_str.clone(),
            method: method_str,
            host: host_header,
            path: path_and_query,
            full_url,
            req_headers,
            req_bytes: &body_bytes,
            elapsed_ms: start.elapsed().as_millis() as u64,
            timestamp,
            process_name: client_proc.map(|p| p.name.clone()),
            process_pid: client_proc.map(|p| p.pid),
            req_mutated,
            bp_modified,
            client_ip: Some(normalize_client_ip(client_addr)),
            client_addr: client_addr.to_string(),
            tls_version: format_mitm_tls_display(
                &scheme_str,
                client_conn.client_tls_version.as_deref(),
                Some("Python Mock"),
                None,
            ),
        },
    );
    apply_mock_session_telemetry(
        &mut detail,
        MockTimingStatsInput {
            start,
            start_utc,
            client_connected_at: Some(client_conn.connected_at.as_str()),
            req_begin_at,
            client_done_request_at,
            client_read_ms,
            client_tls_ms,
            total_bp_pause_ms,
            total_script_hook_ms,
            autoresponder_delay_ms: None,
            client_http_ver,
            status: mock_status,
            req_headers_bytes,
            req_body_len: body_bytes.len(),
            resp_headers: &mock_resp_headers,
            resp_body_len: mock_bytes.len(),
            client_conn_id: Some(client_conn.conn_id),
            client_reused,
            client_tls_version: client_conn.client_tls_version.as_deref(),
            client_tls_cipher: client_conn.client_tls_cipher.as_deref(),
            client_alpn: client_conn.client_alpn.as_deref(),
        },
    );

    let capped_req = &body_bytes[..body_bytes.len().min(MAX_CAPTURED_BODY_BYTES)];
    let capped_mock = &mock_bytes[..mock_bytes.len().min(MAX_CAPTURED_BODY_BYTES)];
    if !client_conn.is_capture_suppressed() {
        record_completed_session(ctx, detail, Some(capped_req), Some(capped_mock)).await;
    }

    let strip_alt_svc = ctx.filters.is_strip_alt_svc_enabled();
    let is_bodyless = is_bodyless_http_status(mock_status);
    let resp_builder = append_filtered_response_headers(
        Response::builder().status(StatusCode::from_u16(mock_status).unwrap_or(StatusCode::OK)),
        &mock_resp_headers,
        strip_alt_svc,
        false,
        is_bodyless,
    );
    let wire_body = if is_bodyless || is_head_mock {
        Bytes::new()
    } else {
        mock_bytes
    };
    resp_builder
        .body(boxed_full(wire_body))
        .unwrap_or_else(|_| {
            plain_response(
                StatusCode::INTERNAL_SERVER_ERROR,
                "Python script mock build error",
            )
        })
}

pub(super) struct AutoResponderMockResponseParams<'a> {
    pub(super) ctx: &'a Arc<SharedProxyContext>,
    pub(super) session_id: u64,
    pub(super) rule: &'a AutoResponderRule,
    pub(super) alpn: Option<&'a str>,
    pub(super) req_version: Version,
    pub(super) scheme_str: String,
    pub(super) method_str: String,
    pub(super) host_header: String,
    pub(super) path_and_query: String,
    pub(super) full_url: String,
    pub(super) req_headers: Vec<HeaderPair>,
    pub(super) body_bytes: Bytes,
    pub(super) start: Instant,
    pub(super) start_utc: DateTime<Utc>,
    pub(super) timestamp: String,
    pub(super) client_proc: Option<&'a ClientProcessInfo>,
    pub(super) req_mutated: bool,
    pub(super) bp_modified: bool,
    pub(super) client_addr: SocketAddr,
    pub(super) client_conn: &'a ClientConnContext,
    pub(super) req_begin_at: &'a str,
    pub(super) client_done_request_at: &'a str,
    pub(super) client_read_ms: f64,
    pub(super) client_tls_ms: Option<f64>,
    pub(super) total_bp_pause_ms: f64,
    pub(super) total_script_hook_ms: f64,
    pub(super) autoresponder_delay_ms: f64,
    pub(super) client_http_ver: &'a str,
    pub(super) req_headers_bytes: usize,
    pub(super) client_reused: bool,
}

pub(super) async fn build_and_record_autoresponder_mock_response(
    params: AutoResponderMockResponseParams<'_>,
) -> Response<ProxyBoxBody> {
    let AutoResponderMockResponseParams {
        ctx,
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
        client_proc,
        req_mutated,
        bp_modified,
        client_addr,
        client_conn,
        req_begin_at,
        client_done_request_at,
        client_read_ms,
        client_tls_ms,
        total_bp_pause_ms,
        total_script_hook_ms,
        autoresponder_delay_ms,
        client_http_ver,
        req_headers_bytes,
        client_reused,
    } = params;

    let is_head_mock = method_str.eq_ignore_ascii_case("HEAD");
    let (mut mock_detail, mock_resp_headers, mock_bytes) = build_autoresponder_mock_detail(
        ctx,
        AutoResponderMockInput {
            session_id,
            rule,
            protocol: resolve_protocol_label(&scheme_str, alpn, req_version),
            scheme: scheme_str.clone(),
            method: method_str,
            host: host_header,
            path: path_and_query,
            full_url,
            req_headers,
            req_bytes: &body_bytes,
            elapsed_ms: start.elapsed().as_millis() as u64,
            timestamp,
            process_name: client_proc.map(|p| p.name.clone()),
            process_pid: client_proc.map(|p| p.pid),
            req_mutated,
            bp_modified,
            client_ip: Some(normalize_client_ip(client_addr)),
            client_addr: client_addr.to_string(),
            tls_version: format_mitm_tls_display(
                &scheme_str,
                client_conn.client_tls_version.as_deref(),
                Some("Mock"),
                None,
            ),
        },
    );
    apply_mock_session_telemetry(
        &mut mock_detail,
        MockTimingStatsInput {
            start,
            start_utc,
            client_connected_at: Some(client_conn.connected_at.as_str()),
            req_begin_at,
            client_done_request_at,
            client_read_ms,
            client_tls_ms,
            total_bp_pause_ms,
            total_script_hook_ms,
            autoresponder_delay_ms: Some(autoresponder_delay_ms),
            client_http_ver,
            status: rule.status_code,
            req_headers_bytes,
            req_body_len: body_bytes.len(),
            resp_headers: &mock_resp_headers,
            resp_body_len: mock_bytes.len(),
            client_conn_id: Some(client_conn.conn_id),
            client_reused,
            client_tls_version: client_conn.client_tls_version.as_deref(),
            client_tls_cipher: client_conn.client_tls_cipher.as_deref(),
            client_alpn: client_conn.client_alpn.as_deref(),
        },
    );

    let capped_req = &body_bytes[..body_bytes.len().min(MAX_CAPTURED_BODY_BYTES)];
    let capped_mock = &mock_bytes[..mock_bytes.len().min(MAX_CAPTURED_BODY_BYTES)];
    if !client_conn.is_capture_suppressed() {
        record_completed_session(ctx, mock_detail, Some(capped_req), Some(capped_mock)).await;
    }

    let strip_alt_svc = ctx.filters.is_strip_alt_svc_enabled();
    let is_bodyless = is_bodyless_http_status(rule.status_code);
    let wire_body = if is_bodyless || is_head_mock {
        Bytes::new()
    } else {
        Bytes::from(mock_bytes)
    };
    let resp_builder = append_filtered_response_headers(
        Response::builder().status(StatusCode::from_u16(rule.status_code).unwrap_or(StatusCode::OK)),
        &mock_resp_headers,
        strip_alt_svc,
        true,
        is_bodyless,
    );
    resp_builder
        .body(boxed_full(wire_body))
        .unwrap_or_else(|_| {
            plain_response(StatusCode::INTERNAL_SERVER_ERROR, "Mock build error")
        })
}
