use std::collections::VecDeque;
use std::path::{Component, Path, PathBuf, Prefix};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{Duration, Instant};
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::models::{
    AutoResponderRule, BindHostMode, BreakpointAction, BreakpointConfig, BreakpointResolution,
    CaCertificateInfo, CodecOperation, CodecTransformResult, ComposedRequest, DoctorCheckResult,
    HostRemapRule, LoadedSessionBody, NetworkInterfaceInfo, PausedBreakpointItem, ProxyError,
    ProxyFilterBackendConfig, ProxyStatus, PythonRunnerStatus, SanitizationOptions, SessionDetail,
    SessionSummary, StorageStats, ThrottleConfig, UpstreamProxyConfig, UpstreamTimeoutConfig,
    WebSocketFrameRecord, WsInjectDirection, WsInjectOpcode,
};
use crate::proxy::client_certs::{AddClientCertificateRequest, ClientCertificateEntry};
use crate::proxy::codec::execute_codec_transform;
use crate::proxy::network::list_network_interfaces_with_options;
use crate::proxy::server::ProxyEngineController;
use crate::storage::export_import::{
    import_sessions_from_bytes, import_sessions_from_path, write_raw_bytes_to_file,
    CompiledSanitizationOptions, StreamingSessionExporter, MAX_IMPORT_FILE_BYTES,
};

pub struct AppState {
    pub controller: Arc<ProxyEngineController>,
}

async fn run_blocking<F, T>(label: &'static str, f: F) -> Result<T, ProxyError>
where
    F: FnOnce() -> T + Send + 'static,
    T: Send + 'static,
{
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| ProxyError::Custom(format!("{label} task join error: {e}")))
}

#[tauri::command]
pub async fn get_proxy_status(state: State<'_, AppState>) -> Result<ProxyStatus, ProxyError> {
    Ok(state.controller.status().await)
}

#[tauri::command]
pub async fn start_proxy(
    host: Option<String>,
    port: Option<u16>,
    state: State<'_, AppState>,
) -> Result<ProxyStatus, ProxyError> {
    let bind_port = port.unwrap_or_else(|| state.controller.preferred_port());
    match host.map(|h| h.trim().to_string()).filter(|h| !h.is_empty()) {
        Some(explicit_host) => state.controller.start(explicit_host, bind_port).await,
        None => state.controller.start_with_config(bind_port).await,
    }
}

#[tauri::command]
pub async fn set_proxy_port(
    port: u16,
    state: State<'_, AppState>,
) -> Result<ProxyStatus, ProxyError> {
    state.controller.set_port(port).await
}

#[tauri::command]
pub async fn set_allow_remote(
    allow: bool,
    state: State<'_, AppState>,
) -> Result<ProxyStatus, ProxyError> {
    state.controller.set_allow_remote(allow).await
}

#[tauri::command]
pub async fn set_bind_configuration(
    bind_mode: BindHostMode,
    specific_bind_ip: Option<String>,
    also_bind_loopback: Option<bool>,
    state: State<'_, AppState>,
) -> Result<ProxyStatus, ProxyError> {
    state
        .controller
        .set_bind_configuration(
            bind_mode,
            specific_bind_ip,
            also_bind_loopback.unwrap_or(true),
        )
        .await
}

#[tauri::command]
pub async fn get_network_interfaces(
    include_virtual: Option<bool>,
) -> Result<Vec<NetworkInterfaceInfo>, ProxyError> {
    let include = include_virtual.unwrap_or(false);
    run_blocking("List network interfaces", move || {
        list_network_interfaces_with_options(include)
    })
    .await
}

#[tauri::command]
pub async fn stop_proxy(state: State<'_, AppState>) -> Result<ProxyStatus, ProxyError> {
    Ok(state.controller.stop().await)
}

#[tauri::command]
pub async fn set_system_proxy(
    enabled: bool,
    state: State<'_, AppState>,
) -> Result<ProxyStatus, ProxyError> {
    state.controller.set_system_proxy(enabled).await
}

#[tauri::command]
pub async fn set_auto_system_proxy(
    auto: bool,
    state: State<'_, AppState>,
) -> Result<ProxyStatus, ProxyError> {
    state.controller.set_auto_system_proxy(auto).await
}

#[tauri::command]
pub async fn run_proxy_doctor(
    state: State<'_, AppState>,
) -> Result<Vec<DoctorCheckResult>, ProxyError> {
    Ok(crate::proxy::doctor::run_proxy_doctor(&state.controller).await)
}

#[tauri::command]
pub async fn fix_doctor_issue(
    issue_id: String,
    state: State<'_, AppState>,
) -> Result<Vec<DoctorCheckResult>, ProxyError> {
    crate::proxy::doctor::fix_doctor_issue(&state.controller, &issue_id).await
}

#[tauri::command]
pub async fn get_sessions(state: State<'_, AppState>) -> Result<Vec<SessionSummary>, ProxyError> {
    let store = state.controller.context.store.clone();
    run_blocking("Get sessions", move || store.list_summaries()).await
}

#[tauri::command]
pub async fn get_session_detail(
    id: u64,
    state: State<'_, AppState>,
) -> Result<Option<SessionDetail>, ProxyError> {
    let store = state.controller.context.store.clone();
    run_blocking("Get session detail", move || store.get(id)).await
}

#[tauri::command]
pub async fn clear_sessions(state: State<'_, AppState>) -> Result<(), ProxyError> {
    let store = state.controller.context.store.clone();
    run_blocking("Clear sessions", move || store.clear()).await?;
    state.controller.context.emit_storage_stats_changed();
    Ok(())
}

#[tauri::command]
pub async fn delete_sessions(
    ids: Vec<u64>,
    state: State<'_, AppState>,
) -> Result<usize, ProxyError> {
    let store = state.controller.context.store.clone();
    let removed = run_blocking("Delete sessions", move || store.remove_many(&ids)).await?;
    state.controller.context.emit_storage_stats_changed();
    Ok(removed)
}

#[tauri::command]
pub async fn save_sessions_sqlite(state: State<'_, AppState>) -> Result<usize, ProxyError> {
    let store = state.controller.context.store.clone();
    let saved = run_blocking("Save sessions SQLite", move || store.save_all_to_sqlite()).await??;
    state.controller.context.emit_storage_stats_changed();
    Ok(saved)
}

#[tauri::command]
pub async fn load_sessions_sqlite(
    state: State<'_, AppState>,
) -> Result<Vec<SessionSummary>, ProxyError> {
    let store = state.controller.context.store.clone();
    let loaded = run_blocking("Load sessions SQLite", move || store.load_from_sqlite()).await??;
    state.controller.context.emit_storage_stats_changed();
    Ok(loaded)
}

#[tauri::command]
pub async fn update_session_annotations(
    ids: Vec<u64>,
    comment: Option<String>,
    marked_color: Option<String>,
    state: State<'_, AppState>,
) -> Result<Vec<SessionSummary>, ProxyError> {
    let store = state.controller.context.store.clone();
    run_blocking("Update session annotations", move || {
        store.update_annotations(&ids, comment, marked_color)
    })
    .await?
}

#[tauri::command]
pub async fn get_ca_info(state: State<'_, AppState>) -> Result<CaCertificateInfo, ProxyError> {
    let ca = state.controller.context.ca.clone();
    tokio::task::spawn_blocking(move || ca.info_with_trust_status())
        .await
        .map_err(|e| ProxyError::Custom(format!("CA info task join error: {e}")))
}

#[tauri::command]
pub async fn install_root_ca(state: State<'_, AppState>) -> Result<String, ProxyError> {
    let ca = state.controller.context.ca.clone();
    tokio::task::spawn_blocking(move || ca.install_into_os_trust_store())
        .await
        .map_err(|e| ProxyError::Custom(format!("CA install task join error: {e}")))?
}

#[tauri::command]
pub async fn uninstall_root_ca(state: State<'_, AppState>) -> Result<String, ProxyError> {
    let ca = state.controller.context.ca.clone();
    tokio::task::spawn_blocking(move || ca.uninstall_from_os_trust_store())
        .await
        .map_err(|e| ProxyError::Custom(format!("CA uninstall task join error: {e}")))?
}

#[tauri::command]
pub async fn list_client_certificates(
    state: State<'_, AppState>,
) -> Result<Vec<ClientCertificateEntry>, ProxyError> {
    let certs = state.controller.context.client_certs.clone();
    run_blocking("List client certificates", move || certs.list()).await
}

#[tauri::command]
pub async fn add_client_certificate(
    request: AddClientCertificateRequest,
    state: State<'_, AppState>,
) -> Result<ClientCertificateEntry, ProxyError> {
    let certs = state.controller.context.client_certs.clone();
    run_blocking("Add client certificate", move || certs.add_certificate(request)).await?
}

#[tauri::command]
pub async fn toggle_client_certificate(
    id: String,
    enabled: bool,
    state: State<'_, AppState>,
) -> Result<ClientCertificateEntry, ProxyError> {
    let certs = state.controller.context.client_certs.clone();
    run_blocking("Toggle client certificate", move || {
        certs.toggle_certificate(&id, enabled)
    })
    .await?
}

#[tauri::command]
pub async fn remove_client_certificate(
    id: String,
    state: State<'_, AppState>,
) -> Result<Vec<ClientCertificateEntry>, ProxyError> {
    let certs = state.controller.context.client_certs.clone();
    run_blocking("Remove client certificate", move || certs.remove_certificate(&id)).await?
}

#[tauri::command]
pub async fn list_rules(
    state: State<'_, AppState>,
) -> Result<Vec<AutoResponderRule>, ProxyError> {
    Ok(state.controller.context.rules.list_rules())
}

#[tauri::command]
pub async fn upsert_rule(
    rule: AutoResponderRule,
    state: State<'_, AppState>,
) -> Result<Vec<AutoResponderRule>, ProxyError> {
    state.controller.context.rules.upsert_rule(rule);
    Ok(state.controller.context.rules.list_rules())
}

#[tauri::command]
pub async fn delete_rule(
    id: String,
    state: State<'_, AppState>,
) -> Result<Vec<AutoResponderRule>, ProxyError> {
    state.controller.context.rules.delete_rule(&id);
    Ok(state.controller.context.rules.list_rules())
}

#[tauri::command]
pub async fn get_autoresponder_enabled(
    state: State<'_, AppState>,
) -> Result<bool, ProxyError> {
    Ok(state.controller.context.rules.is_enabled())
}

#[tauri::command]
pub async fn set_autoresponder_enabled(
    enabled: bool,
    state: State<'_, AppState>,
) -> Result<bool, ProxyError> {
    state.controller.context.rules.set_enabled(enabled);
    Ok(state.controller.context.rules.is_enabled())
}

#[tauri::command]
pub async fn set_autoresponder_config(
    enabled: bool,
    rules: Vec<AutoResponderRule>,
    state: State<'_, AppState>,
) -> Result<Vec<AutoResponderRule>, ProxyError> {
    state.controller.context.rules.set_enabled(enabled);
    state.controller.context.rules.set_rules(rules);
    Ok(state.controller.context.rules.list_rules())
}

#[tauri::command]
pub async fn execute_composed_request(
    request: ComposedRequest,
    state: State<'_, AppState>,
) -> Result<SessionDetail, ProxyError> {
    state.controller.execute_composed(request).await
}

#[tauri::command]
pub async fn get_filter_backend_config(
    state: State<'_, AppState>,
) -> Result<ProxyFilterBackendConfig, ProxyError> {
    Ok(state.controller.context.filters.get_config())
}

#[tauri::command]
pub async fn update_filter_backend_config(
    config: ProxyFilterBackendConfig,
    state: State<'_, AppState>,
) -> Result<ProxyFilterBackendConfig, ProxyError> {
    Ok(state.controller.context.filters.update_config(config))
}

#[tauri::command]
pub async fn get_tls_rule_hit_counts(
    state: State<'_, AppState>,
) -> Result<std::collections::HashMap<String, u64>, ProxyError> {
    Ok(state.controller.context.filters.get_tls_rule_hit_counts())
}

#[tauri::command]
pub async fn reset_tls_bypass_rules_to_recommended(
    state: State<'_, AppState>,
) -> Result<ProxyFilterBackendConfig, ProxyError> {
    Ok(state
        .controller
        .context
        .filters
        .reset_tls_bypass_rules_to_recommended())
}

#[tauri::command]
pub async fn get_breakpoint_config(
    state: State<'_, AppState>,
) -> Result<BreakpointConfig, ProxyError> {
    Ok(state.controller.context.breakpoints.get_config())
}

#[tauri::command]
pub async fn update_breakpoint_config(
    config: BreakpointConfig,
    state: State<'_, AppState>,
) -> Result<BreakpointConfig, ProxyError> {
    Ok(state.controller.context.breakpoints.update_config(config))
}

#[tauri::command]
pub async fn list_paused_breakpoints(
    state: State<'_, AppState>,
) -> Result<Vec<PausedBreakpointItem>, ProxyError> {
    Ok(state.controller.context.breakpoints.list_paused())
}

#[tauri::command]
pub async fn resolve_breakpoint(
    resolution: BreakpointResolution,
    state: State<'_, AppState>,
) -> Result<bool, ProxyError> {
    Ok(state.controller.context.breakpoints.resolve(resolution))
}

#[tauri::command]
pub async fn resume_all_breakpoints(
    action: Option<BreakpointAction>,
    state: State<'_, AppState>,
) -> Result<usize, ProxyError> {
    Ok(state
        .controller
        .context
        .breakpoints
        .resume_all(action.unwrap_or(BreakpointAction::Continue)))
}

#[tauri::command]
pub async fn load_breakpoint_body(
    breakpoint_id: String,
    is_response: bool,
    state: State<'_, AppState>,
) -> Result<Option<LoadedSessionBody>, ProxyError> {
    let breakpoints = state.controller.context.breakpoints.clone();
    run_blocking("Load breakpoint body", move || {
        breakpoints.load_paused_body(&breakpoint_id, is_response)
    })
    .await?
}

#[tauri::command]
pub async fn codec_transform(
    operation: CodecOperation,
    input: String,
    input_is_base64: Option<bool>,
) -> Result<CodecTransformResult, ProxyError> {
    let is_b64 = input_is_base64.unwrap_or(false);
    run_blocking("Codec transform", move || {
        execute_codec_transform(operation, &input, is_b64)
    })
    .await?
}

#[tauri::command]
pub async fn set_session_retention_limit(
    limit: Option<usize>,
    state: State<'_, AppState>,
) -> Result<(), ProxyError> {
    let store = state.controller.context.store.clone();
    run_blocking("Set session retention limit", move || {
        store.set_retention_limit(limit)
    })
    .await??;
    state.controller.context.emit_storage_stats_changed();
    Ok(())
}

#[tauri::command]
pub async fn set_drop_non_matching(
    enabled: bool,
    state: State<'_, AppState>,
) -> Result<(), ProxyError> {
    state
        .controller
        .context
        .filters
        .set_drop_non_matching(enabled);
    state.controller.context.emit_storage_stats_changed();
    Ok(())
}

#[tauri::command]
pub async fn get_memory_storage_stats(
    state: State<'_, AppState>,
) -> Result<StorageStats, ProxyError> {
    let store = state.controller.context.store.clone();
    let drop_enabled = state
        .controller
        .context
        .filters
        .is_drop_non_matching_enabled();
    run_blocking("Get storage stats", move || store.storage_stats(drop_enabled)).await
}

#[tauri::command]
pub async fn clear_sqlite_database(
    state: State<'_, AppState>,
) -> Result<StorageStats, ProxyError> {
    let store = state.controller.context.store.clone();
    let drop_enabled = state
        .controller
        .context
        .filters
        .is_drop_non_matching_enabled();
    let stats = tokio::task::spawn_blocking(move || store.clear_sqlite_archive(drop_enabled))
        .await
        .map_err(|e| ProxyError::Custom(format!("Clear SQLite task join error: {e}")))??;
    state.controller.context.emit_storage_stats_changed();
    Ok(stats)
}

#[tauri::command]
pub async fn get_clear_db_on_exit(state: State<'_, AppState>) -> Result<bool, ProxyError> {
    Ok(state.controller.context.store.clear_db_on_exit())
}

#[tauri::command]
pub async fn set_clear_db_on_exit(
    enabled: bool,
    state: State<'_, AppState>,
) -> Result<bool, ProxyError> {
    let store = state.controller.context.store.clone();
    run_blocking("Set clear DB on exit", move || {
        store.set_clear_db_on_exit(enabled)
    })
    .await?
}

#[tauri::command]
pub async fn load_session_body(
    id: u64,
    is_response: bool,
    state: State<'_, AppState>,
) -> Result<LoadedSessionBody, ProxyError> {
    let store = state.controller.context.store.clone();
    run_blocking("Load session body", move || {
        store.load_session_body(id, is_response)
    })
    .await?
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileDialogFilter {
    pub name: String,
    pub extensions: Vec<String>,
}

#[tauri::command]
pub async fn pick_save_file_dialog(
    title: Option<String>,
    default_name: Option<String>,
    filters: Vec<FileDialogFilter>,
) -> Result<Option<String>, ProxyError> {
    tokio::task::spawn_blocking(move || {
        let mut dialog = rfd::FileDialog::new();
        if let Some(t) = title.as_deref() {
            if !t.is_empty() {
                dialog = dialog.set_title(t);
            }
        }
        if let Some(name) = default_name.as_deref() {
            if !name.is_empty() {
                dialog = dialog.set_file_name(name);
            }
        }
        for f in &filters {
            let ext_refs: Vec<&str> = f.extensions.iter().map(String::as_str).collect();
            if !ext_refs.is_empty() {
                dialog = dialog.add_filter(&f.name, &ext_refs);
            }
        }
        Ok(dialog.save_file().map(|p| {
            register_authorized_write_path(&p);
            p.to_string_lossy().into_owned()
        }))
    })
    .await
    .map_err(|e| ProxyError::Custom(format!("Native save dialog join error: {e}")))?
}

#[tauri::command]
pub async fn pick_open_file_dialog(
    title: Option<String>,
    filters: Vec<FileDialogFilter>,
) -> Result<Option<String>, ProxyError> {
    tokio::task::spawn_blocking(move || {
        let mut dialog = rfd::FileDialog::new();
        if let Some(t) = title.as_deref() {
            if !t.is_empty() {
                dialog = dialog.set_title(t);
            }
        }
        for f in &filters {
            let ext_refs: Vec<&str> = f.extensions.iter().map(String::as_str).collect();
            if !ext_refs.is_empty() {
                dialog = dialog.add_filter(&f.name, &ext_refs);
            }
        }
        Ok(dialog.pick_file().map(|p| {
            register_authorized_read_path(&p, DialogTokenSource::NativeDialog);
            p.to_string_lossy().into_owned()
        }))
    })
    .await
    .map_err(|e| ProxyError::Custom(format!("Native open dialog join error: {e}")))?
}

pub const MAX_SETTINGS_FILE_BYTES: u64 = 16 * 1024 * 1024;
pub const MAX_AUTHORIZED_DIALOG_PATHS: usize = 128;
pub const WRITE_DIALOG_TOKEN_TTL: Duration = Duration::from_secs(300);
pub const ALLOWED_TEXT_EXPORT_EXTENSIONS: &[&str] = &["txt", "md", "json", "yaml", "yml"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum DialogAccessMode {
    None,
    Read,
    Write,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum DialogTokenSource {
    NativeDialog,
    DragDrop,
}

#[derive(Debug, Clone)]
struct ReadDialogEntry {
    key: String,
    from_native_dialog: bool,
}

struct AuthorizedReadPathRegistry {
    max_entries: usize,
    entries: VecDeque<ReadDialogEntry>,
}

impl AuthorizedReadPathRegistry {
    fn new(max_entries: usize) -> Self {
        Self {
            max_entries: max_entries.max(1),
            entries: VecDeque::with_capacity(max_entries.min(256)),
        }
    }

    fn register(&mut self, key: String, source: DialogTokenSource) {
        if key.is_empty() {
            return;
        }
        let mut from_native_dialog = source == DialogTokenSource::NativeDialog;
        if let Some(pos) = self.entries.iter().position(|existing| existing.key == key) {
            if let Some(prev) = self.entries.remove(pos) {
                from_native_dialog = from_native_dialog || prev.from_native_dialog;
            }
        }
        while self.entries.len() >= self.max_entries {
            self.entries.pop_front();
        }
        self.entries.push_back(ReadDialogEntry {
            key,
            from_native_dialog,
        });
    }

    fn is_authorized(&self, key: &str, require_native_dialog: bool) -> bool {
        !key.is_empty()
            && self
                .entries
                .iter()
                .any(|existing| existing.key == key && (!require_native_dialog || existing.from_native_dialog))
    }
}

#[derive(Debug, Clone)]
struct WriteDialogEntry {
    key: String,
    expires_at: Instant,
    from_native_dialog: bool,
}

struct AuthorizedWritePathRegistry {
    max_entries: usize,
    entries: VecDeque<WriteDialogEntry>,
}

impl AuthorizedWritePathRegistry {
    fn new(max_entries: usize) -> Self {
        Self {
            max_entries: max_entries.max(1),
            entries: VecDeque::with_capacity(max_entries.min(256)),
        }
    }

    fn prune_expired(&mut self, now: Instant) {
        self.entries.retain(|entry| entry.expires_at > now);
    }

    fn register_with_ttl(
        &mut self,
        key: String,
        from_native_dialog: bool,
        now: Instant,
        ttl: Duration,
    ) {
        if key.is_empty() || ttl.is_zero() {
            return;
        }
        self.prune_expired(now);
        if let Some(pos) = self.entries.iter().position(|existing| existing.key == key) {
            self.entries.remove(pos);
        }
        while self.entries.len() >= self.max_entries {
            self.entries.pop_front();
        }
        self.entries.push_back(WriteDialogEntry {
            key,
            expires_at: now + ttl,
            from_native_dialog,
        });
    }

    fn contains_valid_at(
        &mut self,
        key: &str,
        require_native_dialog: bool,
        now: Instant,
    ) -> bool {
        if key.is_empty() {
            return false;
        }
        self.prune_expired(now);
        self.entries
            .iter()
            .any(|existing| existing.key == key && (!require_native_dialog || existing.from_native_dialog))
    }

    fn consume_at(&mut self, key: &str, require_native_dialog: bool, now: Instant) -> bool {
        if key.is_empty() {
            return false;
        }
        self.prune_expired(now);
        if let Some(pos) = self.entries.iter().position(|existing| {
            existing.key == key && (!require_native_dialog || existing.from_native_dialog)
        }) {
            self.entries.remove(pos);
            true
        } else {
            false
        }
    }
}

static READ_PATHS: OnceLock<StdMutex<AuthorizedReadPathRegistry>> = OnceLock::new();
static WRITE_PATHS: OnceLock<StdMutex<AuthorizedWritePathRegistry>> = OnceLock::new();

fn read_dialog_registry() -> &'static StdMutex<AuthorizedReadPathRegistry> {
    READ_PATHS.get_or_init(|| StdMutex::new(AuthorizedReadPathRegistry::new(MAX_AUTHORIZED_DIALOG_PATHS)))
}

fn write_dialog_registry() -> &'static StdMutex<AuthorizedWritePathRegistry> {
    WRITE_PATHS.get_or_init(|| StdMutex::new(AuthorizedWritePathRegistry::new(MAX_AUTHORIZED_DIALOG_PATHS)))
}

fn is_windows_verbatim_unc_prefix(raw: &str) -> bool {
    raw.get(..8)
        .is_some_and(|p| p.eq_ignore_ascii_case(r"\\?\UNC\") || p.eq_ignore_ascii_case("//?/UNC/"))
}

fn is_windows_device_namespace(raw: &str, path: &Path) -> bool {
    if raw.starts_with(r"\\.\") || raw.starts_with("//./") {
        return true;
    }
    if (raw.starts_with(r"\\?\") || raw.starts_with("//?/"))
        && !is_windows_verbatim_disk_prefix(raw)
        && !is_windows_verbatim_unc_prefix(raw)
    {
        return true;
    }
    path.components().any(|comp| {
        matches!(
            comp,
            Component::Prefix(prefix)
                if matches!(prefix.kind(), Prefix::DeviceNS(..) | Prefix::Verbatim(..))
        )
    })
}

fn is_unc_network_path(raw: &str, path: &Path) -> bool {
    if is_windows_device_namespace(raw, path) {
        return false;
    }
    if is_windows_verbatim_unc_prefix(raw) {
        return true;
    }
    if raw.starts_with("//") || (raw.starts_with(r"\\") && !is_windows_verbatim_disk_prefix(raw)) {
        return true;
    }
    path.components().any(|comp| {
        matches!(
            comp,
            Component::Prefix(prefix)
                if matches!(prefix.kind(), Prefix::UNC(..) | Prefix::VerbatimUNC(..))
        )
    })
}

fn validate_unc_structure(raw: &str) -> bool {
    let rest = if is_windows_verbatim_unc_prefix(raw) {
        &raw[8..]
    } else if let Some(s) = raw.strip_prefix(r"\\").or_else(|| raw.strip_prefix("//")) {
        s
    } else {
        return false;
    };
    let mut parts = rest.split(['\\', '/']);
    let Some(server) = parts.next() else {
        return false;
    };
    let Some(share) = parts.next() else {
        return false;
    };
    if server.is_empty() || server == "." || server == ".." || server == "?" {
        return false;
    }
    if share.is_empty() || share == "." || share == ".." {
        return false;
    }
    let remaining: Vec<&str> = parts.filter(|s| !s.is_empty()).collect();
    !remaining.is_empty() && !remaining.iter().any(|s| *s == "." || *s == "..")
}

fn normalize_unc_path_key(raw: &str) -> String {
    let rest = if is_windows_verbatim_unc_prefix(raw) {
        &raw[8..]
    } else {
        raw.trim_start_matches(['\\', '/'])
    };
    let normalized_slashes = rest
        .split(['\\', '/'])
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\\");
    let full = format!(r"\\{normalized_slashes}");
    #[cfg(target_os = "windows")]
    {
        full.to_ascii_lowercase()
    }
    #[cfg(not(target_os = "windows"))]
    {
        full
    }
}

fn normalize_dialog_path_key(path: &Path) -> String {
    let raw_input = path.to_string_lossy();
    let trimmed_input = raw_input.trim();
    if is_unc_network_path(trimmed_input, path) {
        return normalize_unc_path_key(trimmed_input);
    }

    let resolved = if path.exists() {
        std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf())
    } else if let Some(file_name) = path.file_name() {
        let parent_dir = match path.parent() {
            Some(p) if !p.as_os_str().is_empty() => p.to_path_buf(),
            _ => std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")),
        };
        if let Ok(canon_parent) = std::fs::canonicalize(&parent_dir) {
            canon_parent.join(file_name)
        } else if path.is_relative() {
            std::env::current_dir()
                .map(|cwd| cwd.join(path))
                .unwrap_or_else(|_| path.to_path_buf())
        } else {
            path.to_path_buf()
        }
    } else {
        path.to_path_buf()
    };

    let raw_str = resolved.to_string_lossy().into_owned();
    #[cfg(target_os = "windows")]
    {
        let stripped = if is_windows_verbatim_disk_prefix(&raw_str) {
            &raw_str[4..]
        } else {
            raw_str.as_str()
        };
        stripped.replace('/', "\\").to_ascii_lowercase()
    }
    #[cfg(not(target_os = "windows"))]
    {
        raw_str
    }
}

pub(crate) fn register_authorized_read_path(path: &Path, source: DialogTokenSource) {
    let key = normalize_dialog_path_key(path);
    let mut guard = read_dialog_registry()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    guard.register(key, source);
}

pub(crate) fn register_authorized_write_path(path: &Path) {
    let key = normalize_dialog_path_key(path);
    let mut guard = write_dialog_registry()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    guard.register_with_ttl(key, true, Instant::now(), WRITE_DIALOG_TOKEN_TTL);
}

fn is_authorized_read_path(path: &Path, require_native_dialog: bool) -> bool {
    let key = normalize_dialog_path_key(path);
    let guard = read_dialog_registry()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    guard.is_authorized(&key, require_native_dialog)
}

fn has_valid_write_token(path: &Path, require_native_dialog: bool) -> bool {
    let key = normalize_dialog_path_key(path);
    let mut guard = write_dialog_registry()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    guard.contains_valid_at(&key, require_native_dialog, Instant::now())
}

fn consume_authorized_write_token(path: &Path, require_native_dialog: bool) -> bool {
    let key = normalize_dialog_path_key(path);
    let mut guard = write_dialog_registry()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    guard.consume_at(&key, require_native_dialog, Instant::now())
}

fn is_reserved_dos_device_name(component: &str) -> bool {
    let stem = component
        .split('.')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_uppercase();
    matches!(
        stem.as_str(),
        "CON"
            | "PRN"
            | "AUX"
            | "NUL"
            | "COM1"
            | "COM2"
            | "COM3"
            | "COM4"
            | "COM5"
            | "COM6"
            | "COM7"
            | "COM8"
            | "COM9"
            | "LPT1"
            | "LPT2"
            | "LPT3"
            | "LPT4"
            | "LPT5"
            | "LPT6"
            | "LPT7"
            | "LPT8"
            | "LPT9"
    )
}

fn is_windows_verbatim_disk_prefix(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    bytes.len() >= 7
        && &bytes[0..4] == br"\\?\"
        && bytes[4].is_ascii_alphabetic()
        && bytes[5] == b':'
        && (bytes[6] == b'\\' || bytes[6] == b'/')
}

pub(crate) fn validate_user_file_path(
    raw_path: &str,
    allowed_extensions: Option<&[&str]>,
    must_exist: bool,
    access_mode: DialogAccessMode,
) -> Result<PathBuf, ProxyError> {
    if raw_path.contains('\0') {
        return Err(ProxyError::Custom(
            "Путь к файлу содержит недопустимый NUL-байт.".into(),
        ));
    }
    let trimmed = raw_path.trim();
    if trimmed.is_empty() {
        return Err(ProxyError::Custom(
            "Путь к файлу не может быть пустым.".into(),
        ));
    }
    if trimmed.ends_with('/') || trimmed.ends_with('\\') {
        return Err(ProxyError::Custom(
            "Указан путь к каталогу вместо имени файла.".into(),
        ));
    }
    if trimmed == ".."
        || trimmed.starts_with(r"..\")
        || trimmed.ends_with(r"\..")
        || trimmed.contains(r"\..\")
        || trimmed.starts_with("../")
        || trimmed.ends_with("/..")
        || trimmed.contains("/../")
    {
        return Err(ProxyError::Custom(
            "Путь к файлу не может содержать переходы '..'.".into(),
        ));
    }

    let path = PathBuf::from(trimmed);
    if is_windows_device_namespace(trimmed, &path) {
        return Err(ProxyError::Custom(
            "Пути к пространствам имён устройств ОС запрещены.".into(),
        ));
    }

    let is_unc = is_unc_network_path(trimmed, &path);
    if is_unc {
        if !validate_unc_structure(trimmed) {
            return Err(ProxyError::Custom(
                "Некорректный сетевой UNC-путь.".into(),
            ));
        }
        if access_mode == DialogAccessMode::None {
            return Err(ProxyError::Custom(
                "Сетевые UNC-пути и пути к устройствам запрещены.".into(),
            ));
        }
    }

    for comp in path.components() {
        match comp {
            Component::ParentDir => {
                return Err(ProxyError::Custom(
                    "Путь к файлу не может содержать переходы '..'.".into(),
                ));
            }
            Component::Prefix(prefix) => match prefix.kind() {
                Prefix::DeviceNS(..) | Prefix::Verbatim(..) => {
                    return Err(ProxyError::Custom(
                        "Пути к пространствам имён устройств ОС запрещены.".into(),
                    ));
                }
                Prefix::UNC(..) | Prefix::VerbatimUNC(..) => {
                    if !is_unc || access_mode == DialogAccessMode::None {
                        return Err(ProxyError::Custom(
                            "Сетевые UNC-пути и пространства имён устройств запрещены.".into(),
                        ));
                    }
                }
                Prefix::Disk(_) | Prefix::VerbatimDisk(_) => {}
            },
            Component::Normal(seg) => {
                let seg_str = seg.to_string_lossy();
                if seg_str.contains(':') {
                    return Err(ProxyError::Custom(
                        "Альтернативные потоки NTFS (:) и двоеточия в имени файла запрещены."
                            .into(),
                    ));
                }
                if is_reserved_dos_device_name(&seg_str) {
                    return Err(ProxyError::Custom(format!(
                        "Использование зарезервированного имени устройства ОС '{seg_str}' запрещено."
                    )));
                }
            }
            Component::RootDir | Component::CurDir => {}
        }
    }

    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|s| !s.is_empty() && *s != "." && *s != "..")
        .ok_or_else(|| ProxyError::Custom("Некорректное имя файла в пути.".into()))?;
    if file_name.trim().is_empty() {
        return Err(ProxyError::Custom("Некорректное имя файла в пути.".into()));
    }
    if file_name.contains(':') {
        return Err(ProxyError::Custom(
            "Альтернативные потоки NTFS (:) в имени файла запрещены.".into(),
        ));
    }
    if is_reserved_dos_device_name(file_name) {
        return Err(ProxyError::Custom(format!(
            "Использование зарезервированного имени устройства ОС '{file_name}' запрещено."
        )));
    }

    // Validate dialog token BEFORE any filesystem syscall (important for UNC anti-SMB-probe)
    match access_mode {
        DialogAccessMode::None => {}
        DialogAccessMode::Read => {
            if !is_authorized_read_path(&path, is_unc) {
                return Err(ProxyError::Custom(if is_unc {
                    "Доступ к сетевому UNC-пути запрещён: файл должен быть выбран через системный диалог rfd."
                        .into()
                } else {
                    "Доступ к файлу запрещён: путь должен быть выбран через системный диалог открытия файла."
                        .into()
                }));
            }
        }
        DialogAccessMode::Write => {
            if !has_valid_write_token(&path, is_unc) {
                return Err(ProxyError::Custom(if is_unc {
                    "Запись по сетевому UNC-пути запрещена: путь должен быть выбран через системный диалог сохранения rfd."
                        .into()
                } else {
                    "Запись в файл запрещена: путь должен быть выбран через системный диалог сохранения (write-токен отсутствует или истёк)."
                        .into()
                }));
            }
        }
    }

    if let Some(exts) = allowed_extensions {
        let ext = path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .ok_or_else(|| {
                ProxyError::Custom(format!(
                    "Отсутствует расширение файла. Ожидается одно из: {}",
                    exts.join(", ")
                ))
            })?;
        if !exts.iter().any(|allowed| allowed.eq_ignore_ascii_case(&ext)) {
            return Err(ProxyError::Custom(format!(
                "Недопустимое расширение файла '.{ext}'. Разрешены: {}",
                exts.join(", ")
            )));
        }
    }

    if path.is_dir() {
        return Err(ProxyError::Custom(format!(
            "Указанный путь является каталогом: {}",
            path.display()
        )));
    }

    if must_exist && !path.is_file() {
        return Err(ProxyError::Custom(format!(
            "Файл не найден или недоступен: {}",
            path.display()
        )));
    }

    if access_mode == DialogAccessMode::Write && !consume_authorized_write_token(&path, is_unc) {
        return Err(ProxyError::Custom(
            "Токен записи истёк или уже был использован. Повторно выберите файл через диалог сохранения."
                .into(),
        ));
    }

    Ok(path)
}

#[tauri::command]
pub async fn export_sessions_file(
    session_ids: Vec<u64>,
    format: String,
    file_path: String,
    sanitization: Option<SanitizationOptions>,
    include_evicted_sqlite: Option<bool>,
    state: State<'_, AppState>,
) -> Result<usize, ProxyError> {
    let validated_path = validate_user_file_path(
        &file_path,
        Some(&["har", "saz", "json", "txt", "raw"]),
        false,
        DialogAccessMode::Write,
    )?;
    let fmt_clean = format.trim().trim_start_matches('.').to_ascii_lowercase();
    if !fmt_clean.is_empty() {
        let ext = validated_path
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .unwrap_or_default();
        let compatible = match fmt_clean.as_str() {
            "raw" | "txt" => ext == "txt" || ext == "raw",
            "har" | "saz" | "json" => ext == fmt_clean,
            _ => {
                return Err(ProxyError::Custom(format!(
                    "Неподдерживаемый формат экспорта: '{format}'"
                )));
            }
        };
        if !compatible {
            return Err(ProxyError::Custom(format!(
                "Расширение файла '.{ext}' не соответствует выбранному формату экспорта '{fmt_clean}'."
            )));
        }
    }

    let include_archived = include_evicted_sqlite.unwrap_or(false);
    let store = state.controller.context.store.clone();
    tokio::task::spawn_blocking(move || {
        let compiled_sanitization = sanitization.as_ref().map(CompiledSanitizationOptions::new);
        let estimated_count = store.estimate_export_count(&session_ids, include_archived);
        let mut exporter =
            StreamingSessionExporter::create(&validated_path, &format, estimated_count)?;
        store.for_each_export_session(&session_ids, include_archived, |detail| {
            if let Some(ref sanitizer) = compiled_sanitization {
                let sanitized = sanitizer.sanitize_detail(&detail);
                exporter.write_session(&sanitized)
            } else {
                exporter.write_session(&detail)
            }
        })?;
        exporter.finish()
    })
    .await
    .map_err(|e| ProxyError::Custom(format!("Export task join error: {e}")))?
}

#[tauri::command]
pub async fn import_sessions_file(
    file_path: String,
    state: State<'_, AppState>,
) -> Result<Vec<SessionSummary>, ProxyError> {
    let validated_path = validate_user_file_path(
        &file_path,
        Some(&["har", "saz", "json", "zip"]),
        true,
        DialogAccessMode::Read,
    )?;
    let store = state.controller.context.store.clone();
    let event_tx = state.controller.context.event_tx.clone();
    let summaries = tokio::task::spawn_blocking(move || {
        let details = import_sessions_from_path(&validated_path)?;
        let summaries = store.import_sessions(details);
        for summary in &summaries {
            let _ = event_tx.send(summary.clone());
        }
        Ok::<_, ProxyError>(summaries)
    })
    .await
    .map_err(|e| ProxyError::Custom(format!("Import task join error: {e}")))??;
    state.controller.context.emit_storage_stats_changed();
    Ok(summaries)
}

pub(crate) fn estimate_base64_decoded_len(non_ws_len: u64, trailing_pad: u64) -> u64 {
    let pad = trailing_pad.min(2);
    let full_quads = non_ws_len / 4;
    let rem = non_ws_len % 4;
    if rem == 0 {
        full_quads.saturating_mul(3).saturating_sub(pad)
    } else {
        full_quads.saturating_mul(3).saturating_add(rem.saturating_sub(1))
    }
}

pub(crate) fn max_raw_base64_payload_len(max_decoded_bytes: u64) -> u64 {
    let max_encoded = max_decoded_bytes.div_ceil(3).saturating_mul(4);
    max_encoded.saturating_add(max_encoded / 16).saturating_add(64)
}

pub(crate) fn validate_base64_import_size(
    data_base64: &str,
    max_decoded_bytes: u64,
) -> Result<bool, ProxyError> {
    let max_raw_len = max_raw_base64_payload_len(max_decoded_bytes);
    if (data_base64.len() as u64) > max_raw_len {
        return Err(ProxyError::Custom(format!(
            "Размер Base64-полезной нагрузки ({} байт) превышает допустимый лимит импорта ({max_decoded_bytes} байт)",
            data_base64.len()
        )));
    }

    let mut non_ws_len: u64 = 0;
    let mut has_whitespace = false;
    let mut last_two = [0u8; 2];

    if data_base64.is_ascii() {
        for &b in data_base64.as_bytes() {
            if b.is_ascii_whitespace() {
                has_whitespace = true;
            } else {
                last_two[0] = last_two[1];
                last_two[1] = b;
                non_ws_len += 1;
            }
        }
    } else {
        for ch in data_base64.chars() {
            if ch.is_whitespace() {
                has_whitespace = true;
            } else {
                last_two[0] = last_two[1];
                last_two[1] = if ch == '=' { b'=' } else { 0 };
                non_ws_len += 1;
            }
        }
    }

    if non_ws_len == 0 {
        return Err(ProxyError::Custom("Импортируемый файл пуст".into()));
    }

    let trailing_pad = if non_ws_len >= 2 && &last_two == b"==" {
        2
    } else if last_two[1] == b'=' {
        1
    } else {
        0
    };

    let estimated = estimate_base64_decoded_len(non_ws_len, trailing_pad);
    if estimated > max_decoded_bytes {
        return Err(ProxyError::Custom(format!(
            "Размер импортируемых данных (~{estimated} байт) превышает допустимый лимит импорта ({max_decoded_bytes} байт)"
        )));
    }

    Ok(has_whitespace)
}

pub(crate) fn decode_bounded_import_base64(
    data_base64: &str,
    max_decoded_bytes: u64,
) -> Result<Vec<u8>, ProxyError> {
    let has_whitespace = validate_base64_import_size(data_base64, max_decoded_bytes)?;
    let raw_bytes = if !has_whitespace {
        base64::engine::general_purpose::STANDARD
            .decode(data_base64.as_bytes())
            .map_err(|e| ProxyError::Custom(format!("Invalid Base64 archive payload: {e}")))?
    } else {
        let cleaned: String = data_base64.chars().filter(|c| !c.is_whitespace()).collect();
        base64::engine::general_purpose::STANDARD
            .decode(&cleaned)
            .map_err(|e| ProxyError::Custom(format!("Invalid Base64 archive payload: {e}")))?
    };

    if (raw_bytes.len() as u64) > max_decoded_bytes {
        return Err(ProxyError::Custom(format!(
            "Размер файла ({} байт) превышает допустимый лимит импорта ({max_decoded_bytes} байт)",
            raw_bytes.len()
        )));
    }

    Ok(raw_bytes)
}

#[tauri::command]
pub async fn import_sessions_bytes(
    file_name: String,
    data_base64: String,
    state: State<'_, AppState>,
) -> Result<Vec<SessionSummary>, ProxyError> {
    let max_raw_len = max_raw_base64_payload_len(MAX_IMPORT_FILE_BYTES);
    if (data_base64.len() as u64) > max_raw_len {
        return Err(ProxyError::Custom(format!(
            "Размер Base64-полезной нагрузки ({} байт) превышает допустимый лимит импорта ({MAX_IMPORT_FILE_BYTES} байт)",
            data_base64.len()
        )));
    }
    let store = state.controller.context.store.clone();
    let event_tx = state.controller.context.event_tx.clone();
    let summaries = tokio::task::spawn_blocking(move || {
        let raw_bytes = decode_bounded_import_base64(&data_base64, MAX_IMPORT_FILE_BYTES)?;
        let details = import_sessions_from_bytes(&file_name, &raw_bytes)?;
        let summaries = store.import_sessions(details);
        for summary in &summaries {
            let _ = event_tx.send(summary.clone());
        }
        Ok::<_, ProxyError>(summaries)
    })
    .await
    .map_err(|e| ProxyError::Custom(format!("Import bytes task join error: {e}")))??;
    state.controller.context.emit_storage_stats_changed();
    Ok(summaries)
}

#[tauri::command]
pub async fn save_session_body_file(
    session_id: u64,
    is_response: bool,
    file_path: String,
    state: State<'_, AppState>,
) -> Result<usize, ProxyError> {
    let validated_path =
        validate_user_file_path(&file_path, None, false, DialogAccessMode::Write)?;
    let store = state.controller.context.store.clone();
    tokio::task::spawn_blocking(move || {
        let bytes = store.extract_raw_body_bytes(session_id, is_response)?;
        write_raw_bytes_to_file(&validated_path, &bytes)
    })
    .await
    .map_err(|e| ProxyError::Custom(format!("Save body task join error: {e}")))?
}

#[tauri::command]
pub async fn export_settings_file(
    file_path: String,
    contents: String,
) -> Result<usize, ProxyError> {
    let validated_path = validate_user_file_path(
        &file_path,
        Some(&["json", "yaml", "yml"]),
        false,
        DialogAccessMode::Write,
    )?;
    tokio::task::spawn_blocking(move || {
        write_raw_bytes_to_file(&validated_path, contents.as_bytes())
    })
    .await
    .map_err(|e| ProxyError::Custom(format!("Export settings task join error: {e}")))?
}

#[tauri::command]
pub async fn export_text_file(
    file_path: String,
    contents: String,
) -> Result<usize, ProxyError> {
    let validated_path = validate_user_file_path(
        &file_path,
        Some(ALLOWED_TEXT_EXPORT_EXTENSIONS),
        false,
        DialogAccessMode::Write,
    )?;
    tokio::task::spawn_blocking(move || {
        write_raw_bytes_to_file(&validated_path, contents.as_bytes())
    })
    .await
    .map_err(|e| ProxyError::Custom(format!("Export text file task join error: {e}")))?
}

fn read_bounded_settings_file(path: &Path) -> Result<String, ProxyError> {
    let meta = std::fs::metadata(path)?;
    if meta.len() > MAX_SETTINGS_FILE_BYTES {
        return Err(ProxyError::Custom(format!(
            "Размер файла настроек {} ({} байт) превышает допустимый лимит ({MAX_SETTINGS_FILE_BYTES} байт)",
            path.display(),
            meta.len()
        )));
    }
    let bytes = crate::storage::export_import::read_bounded_file(path, MAX_SETTINGS_FILE_BYTES)?;
    let raw = String::from_utf8(bytes).map_err(|e| {
        ProxyError::Custom(format!(
            "Файл настроек {} содержит некорректную UTF-8 кодировку: {e}",
            path.display()
        ))
    })?;
    Ok(raw.trim_start_matches('\u{feff}').to_owned())
}

#[tauri::command]
pub async fn import_settings_file(file_path: String) -> Result<String, ProxyError> {
    let validated_path =
        validate_user_file_path(&file_path, Some(&["json"]), true, DialogAccessMode::Read)?;
    tokio::task::spawn_blocking(move || read_bounded_settings_file(&validated_path))
        .await
        .map_err(|e| ProxyError::Custom(format!("Import settings task join error: {e}")))?
}

#[tauri::command]
pub async fn set_python_script(
    code: String,
    enabled: bool,
    state: State<'_, AppState>,
) -> Result<PythonRunnerStatus, ProxyError> {
    state
        .controller
        .context
        .script_runner
        .set_script(code, enabled)
        .await
}

#[tauri::command]
pub async fn get_python_runner_status(
    state: State<'_, AppState>,
) -> Result<PythonRunnerStatus, ProxyError> {
    Ok(state.controller.context.script_runner.get_status().await)
}

#[tauri::command]
pub async fn generate_stress_sessions(
    count: Option<usize>,
    state: State<'_, AppState>,
) -> Result<usize, ProxyError> {
    let target = count.unwrap_or(10_000);
    let store = state.controller.context.store.clone();
    let filters = state.controller.context.filters.clone();
    let event_tx = state.controller.context.event_tx.clone();
    let generated = run_blocking("Generate stress sessions", move || {
        store.generate_stress_sessions(target, &filters, &event_tx)
    })
    .await?;
    state.controller.context.emit_storage_stats_changed();
    Ok(generated)
}

#[tauri::command]
pub async fn get_host_remap_rules(
    state: State<'_, AppState>,
) -> Result<Vec<HostRemapRule>, ProxyError> {
    Ok(state.controller.context.host_remap.list_rules())
}

#[tauri::command]
pub async fn update_host_remap_rules(
    rules: Vec<HostRemapRule>,
    state: State<'_, AppState>,
) -> Result<Vec<HostRemapRule>, ProxyError> {
    let saved = state.controller.context.host_remap.set_rules(rules)?;
    state.controller.context.rebuild_upstream_clients();
    Ok(saved)
}

#[tauri::command]
pub async fn get_throttle_config(state: State<'_, AppState>) -> Result<ThrottleConfig, ProxyError> {
    Ok(state.controller.context.throttle.get_config())
}

#[tauri::command]
pub async fn set_throttle_config(
    config: ThrottleConfig,
    state: State<'_, AppState>,
) -> Result<ThrottleConfig, ProxyError> {
    Ok(state.controller.context.throttle.set_config(config))
}

#[tauri::command]
pub async fn get_upstream_proxy_config(
    state: State<'_, AppState>,
) -> Result<UpstreamProxyConfig, ProxyError> {
    Ok(state.controller.get_upstream_proxy_config())
}

#[tauri::command]
pub async fn set_upstream_proxy_config(
    config: UpstreamProxyConfig,
    state: State<'_, AppState>,
) -> Result<UpstreamProxyConfig, ProxyError> {
    state.controller.set_upstream_proxy_config(config)
}

#[tauri::command]
pub async fn get_upstream_timeouts(
    state: State<'_, AppState>,
) -> Result<UpstreamTimeoutConfig, ProxyError> {
    Ok(state.controller.get_upstream_timeouts())
}

#[tauri::command]
pub async fn set_upstream_timeouts(
    config: UpstreamTimeoutConfig,
    state: State<'_, AppState>,
) -> Result<UpstreamTimeoutConfig, ProxyError> {
    state.controller.set_upstream_timeouts(config)
}

#[tauri::command]
pub async fn cancel_composed_request(
    request_id: String,
    state: State<'_, AppState>,
) -> Result<bool, ProxyError> {
    Ok(state.controller.cancel_composed_request(&request_id))
}

#[tauri::command]
pub async fn inject_websocket_frame(
    session_id: u64,
    direction: WsInjectDirection,
    opcode: WsInjectOpcode,
    payload: String,
    state: State<'_, AppState>,
) -> Result<WebSocketFrameRecord, ProxyError> {
    state
        .controller
        .context
        .inject_websocket_frame(session_id, direction, opcode, payload)
        .await
}

#[cfg(test)]
mod tests {
    use super::{
        read_bounded_settings_file, validate_user_file_path, DialogAccessMode,
        MAX_SETTINGS_FILE_BYTES,
    };

    #[test]
    fn validates_user_file_paths_and_extensions() {
        assert!(validate_user_file_path("", Some(&["har"]), false, DialogAccessMode::None).is_err());
        assert!(validate_user_file_path("   ", None, false, DialogAccessMode::None).is_err());
        assert!(validate_user_file_path(
            "capture.har\0.exe",
            Some(&["har"]),
            false,
            DialogAccessMode::None
        )
        .is_err());
        assert!(validate_user_file_path("some/dir/", None, false, DialogAccessMode::None).is_err());
        assert!(
            validate_user_file_path("some/dir/..", None, false, DialogAccessMode::None).is_err()
        );
        assert!(validate_user_file_path(
            "capture.exe",
            Some(&["har", "saz"]),
            false,
            DialogAccessMode::None
        )
        .is_err());
        assert!(validate_user_file_path(
            "capture",
            Some(&["har", "saz"]),
            false,
            DialogAccessMode::None
        )
        .is_err());

        let valid_har = validate_user_file_path(
            "exports/trace.HAR",
            Some(&["har", "saz"]),
            false,
            DialogAccessMode::None,
        )
        .expect("valid extension case-insensitive");
        assert!(valid_har.ends_with("trace.HAR"));

        let valid_body =
            validate_user_file_path("payload.bin", None, false, DialogAccessMode::None)
                .expect("unrestricted save body path");
        assert!(valid_body.ends_with("payload.bin"));
    }

    #[test]
    fn sec02_rejects_parent_traversal_unc_ntfs_ads_and_dos_device_names() {
        // 1. Parent directory traversal
        assert!(
            validate_user_file_path("a/../../etc/passwd", None, false, DialogAccessMode::None)
                .is_err()
        );
        assert!(validate_user_file_path(
            "../a.json",
            Some(&["json"]),
            false,
            DialogAccessMode::None
        )
        .is_err());
        assert!(validate_user_file_path(
            "a/b/../c.json",
            Some(&["json"]),
            false,
            DialogAccessMode::None
        )
        .is_err());
        assert!(validate_user_file_path(
            r"a\..\b.json",
            Some(&["json"]),
            false,
            DialogAccessMode::None
        )
        .is_err());

        // 2. UNC & device namespaces without dialog token
        assert!(validate_user_file_path(
            r"\\attacker\share\a.json",
            Some(&["json"]),
            false,
            DialogAccessMode::None
        )
        .is_err());
        assert!(validate_user_file_path(
            "//attacker/share/a.json",
            Some(&["json"]),
            false,
            DialogAccessMode::None
        )
        .is_err());
        assert!(validate_user_file_path(
            r"\\?\UNC\attacker\share\a.json",
            Some(&["json"]),
            false,
            DialogAccessMode::None
        )
        .is_err());
        assert!(validate_user_file_path(
            r"\\.\pipe\a.json",
            Some(&["json"]),
            false,
            DialogAccessMode::None
        )
        .is_err());

        // 3. NTFS Alternate Data Streams (:)
        assert!(
            validate_user_file_path("file.json:ads", None, false, DialogAccessMode::None).is_err()
        );
        assert!(validate_user_file_path(
            "dir:ads/file.json",
            Some(&["json"]),
            false,
            DialogAccessMode::None
        )
        .is_err());

        // 4. Reserved DOS device names
        for reserved in [
            "CON.json",
            "con",
            "PRN.har",
            "AUX.saz",
            "NUL.txt",
            "COM1.json",
            "COM9.json",
            "LPT1.json",
            "lpt9.har",
            "dir/CON.json",
        ] {
            assert!(
                validate_user_file_path(reserved, None, false, DialogAccessMode::None).is_err(),
                "must reject reserved DOS device path: {reserved}"
            );
        }

        // 5. Legitimate lookalike filenames remain accepted
        for safe in ["config.json", "console.har", "null.json", "com10.json"] {
            assert!(
                validate_user_file_path(safe, None, false, DialogAccessMode::None).is_ok(),
                "must allow safe lookalike path: {safe}"
            );
        }
    }

    #[test]
    fn sec02_import_settings_file_enforces_16mib_limit_and_strips_bom() {
        let dir = std::env::temp_dir().join(format!(
            "fluxproxy_sec02_settings_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let small_path = dir.join("valid-settings.json");
        std::fs::write(&small_path, "\u{feff}{\"schemaVersion\":1}").unwrap();
        let validated_small = validate_user_file_path(
            &small_path.display().to_string(),
            Some(&["json"]),
            true,
            DialogAccessMode::None,
        )
        .unwrap();
        let content = read_bounded_settings_file(&validated_small).unwrap();
        assert_eq!(content, "{\"schemaVersion\":1}");

        let huge_path = dir.join("oversized-settings.json");
        let file = std::fs::File::create(&huge_path).unwrap();
        file.set_len(MAX_SETTINGS_FILE_BYTES + 1).unwrap();
        drop(file);

        let validated_huge = validate_user_file_path(
            &huge_path.display().to_string(),
            Some(&["json"]),
            true,
            DialogAccessMode::None,
        )
        .unwrap();
        let err = read_bounded_settings_file(&validated_huge)
            .expect_err("must reject settings file exceeding 16 MiB");
        assert!(err.to_string().contains("превышает допустимый лимит"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sec04_authorized_dialog_registry_enforces_fifo_capacity_128() {
        use super::{
            AuthorizedReadPathRegistry, AuthorizedWritePathRegistry, DialogTokenSource,
            MAX_AUTHORIZED_DIALOG_PATHS, WRITE_DIALOG_TOKEN_TTL,
        };
        use std::time::{Duration, Instant};

        assert_eq!(MAX_AUTHORIZED_DIALOG_PATHS, 128);
        let mut read_reg = AuthorizedReadPathRegistry::new(MAX_AUTHORIZED_DIALOG_PATHS);

        for i in 0..130 {
            read_reg.register(
                format!("c:\\tmp\\open_{i}.txt"),
                DialogTokenSource::NativeDialog,
            );
        }

        assert!(!read_reg.is_authorized("c:\\tmp\\open_0.txt", false));
        assert!(!read_reg.is_authorized("c:\\tmp\\open_1.txt", false));
        for i in 2..130 {
            assert!(
                read_reg.is_authorized(&format!("c:\\tmp\\open_{i}.txt"), false),
                "expected entry {i} to remain in bounded FIFO READ_PATHS registry"
            );
        }

        // Re-registering an existing path refreshes its FIFO position without duplicating,
        // and DragDrop does not downgrade an existing NativeDialog privilege.
        read_reg.register(
            "c:\\tmp\\open_2.txt".to_string(),
            DialogTokenSource::DragDrop,
        );
        read_reg.register(
            "c:\\tmp\\open_130.txt".to_string(),
            DialogTokenSource::DragDrop,
        );
        assert!(read_reg.is_authorized("c:\\tmp\\open_2.txt", true));
        assert!(!read_reg.is_authorized("c:\\tmp\\open_3.txt", false));
        assert!(read_reg.is_authorized("c:\\tmp\\open_130.txt", false));
        assert!(!read_reg.is_authorized("c:\\tmp\\open_130.txt", true));

        // Write registry enforces FIFO capacity, TTL expiry, and one-time consumption
        let base_now = Instant::now();
        let mut write_reg = AuthorizedWritePathRegistry::new(MAX_AUTHORIZED_DIALOG_PATHS);
        for i in 0..130 {
            write_reg.register_with_ttl(
                format!("c:\\tmp\\save_{i}.txt"),
                true,
                base_now,
                WRITE_DIALOG_TOKEN_TTL,
            );
        }
        assert!(!write_reg.contains_valid_at("c:\\tmp\\save_0.txt", false, base_now));
        assert!(!write_reg.contains_valid_at("c:\\tmp\\save_1.txt", false, base_now));
        assert!(write_reg.consume_at("c:\\tmp\\save_2.txt", true, base_now));
        assert!(
            !write_reg.consume_at("c:\\tmp\\save_2.txt", true, base_now),
            "write token must be one-time"
        );
        assert!(
            !write_reg.contains_valid_at(
                "c:\\tmp\\save_3.txt",
                true,
                base_now + WRITE_DIALOG_TOKEN_TTL + Duration::from_millis(1)
            ),
            "write token must expire after TTL"
        );
    }

    #[tokio::test]
    async fn sec04_dialog_tokens_and_export_text_file_enforce_authorization_and_extensions() {
        use super::{
            export_text_file, register_authorized_write_path, validate_user_file_path,
        };

        let dir = std::env::temp_dir().join(format!(
            "fluxproxy_sec04_dialog_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let unauthorized_txt = dir.join("unauthorized.txt");
        assert!(validate_user_file_path(
            &unauthorized_txt.display().to_string(),
            Some(&["txt"]),
            false,
            DialogAccessMode::Write
        )
        .is_err());

        let unauth_export = export_text_file(
            unauthorized_txt.display().to_string(),
            "secret".to_string(),
        )
        .await;
        assert!(
            unauth_export.is_err(),
            "export_text_file must reject unregistered paths"
        );
        assert!(!unauthorized_txt.exists());

        // Authorized text export extensions succeed
        for (ext, content) in [
            ("txt", "plain text report"),
            ("md", "# Markdown Report"),
            ("json", "{\"openapi\":\"3.0.3\"}"),
            ("yaml", "openapi: 3.0.3\n"),
            ("yml", "openapi: 3.0.3\n"),
        ] {
            let p = dir.join(format!("authorized.{ext}"));
            register_authorized_write_path(&p);
            let written = export_text_file(p.display().to_string(), content.to_string())
                .await
                .unwrap_or_else(|e| panic!("expected .{ext} export to succeed: {e}"));
            assert_eq!(written, content.len());
            assert_eq!(std::fs::read_to_string(&p).unwrap(), content);
        }

        // Disallowed extensions (.bat, .exe, .ps1) must be rejected even if registered in write cache
        for bad_ext in ["bat", "exe", "ps1"] {
            let bad_path = dir.join(format!("payload.{bad_ext}"));
            register_authorized_write_path(&bad_path);
            let err = export_text_file(bad_path.display().to_string(), "echo pwn".to_string())
                .await
                .expect_err("disallowed extension must fail");
            assert!(err.to_string().contains("Недопустимое расширение файла"));
            assert!(!bad_path.exists());
        }

        // Case/slash normalization test on Windows (and exact path on Unix)
        let norm_target = dir.join("mixed_Case_Report.MD");
        register_authorized_write_path(&norm_target);
        #[cfg(target_os = "windows")]
        let variant = norm_target.display().to_string().replace('\\', "/").to_uppercase();
        #[cfg(not(target_os = "windows"))]
        let variant = norm_target.display().to_string();
        assert!(validate_user_file_path(&variant, Some(&["md"]), false, DialogAccessMode::Write).is_ok());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn sec03_separates_read_and_write_dialog_tokens_and_enforces_one_time_write() {
        use super::{
            export_text_file, register_authorized_read_path, register_authorized_write_path,
            validate_user_file_path, DialogTokenSource,
        };

        let dir = std::env::temp_dir().join(format!(
            "fluxproxy_sec03_rw_sep_{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        // 1. A file opened via pick_open_file_dialog / DragDrop (READ_PATHS) MUST NOT be writable
        let opened_doc = dir.join("opened-readonly.json");
        std::fs::write(&opened_doc, "{\"protected\":true}").unwrap();
        register_authorized_read_path(&opened_doc, DialogTokenSource::NativeDialog);
        assert!(validate_user_file_path(
            &opened_doc.display().to_string(),
            Some(&["json"]),
            true,
            DialogAccessMode::Read
        )
        .is_ok());
        assert!(
            validate_user_file_path(
                &opened_doc.display().to_string(),
                None,
                false,
                DialogAccessMode::Write
            )
            .is_err(),
            "READ_PATHS entry must not authorize Write operations (e.g. save_session_body_file)"
        );
        assert!(
            export_text_file(opened_doc.display().to_string(), "overwritten".into())
                .await
                .is_err()
        );
        assert_eq!(std::fs::read_to_string(&opened_doc).unwrap(), "{\"protected\":true}");

        let dropped_doc = dir.join("dropped-readonly.har");
        std::fs::write(&dropped_doc, "{}").unwrap();
        register_authorized_read_path(&dropped_doc, DialogTokenSource::DragDrop);
        assert!(validate_user_file_path(
            &dropped_doc.display().to_string(),
            Some(&["har"]),
            true,
            DialogAccessMode::Read
        )
        .is_ok());
        assert!(validate_user_file_path(
            &dropped_doc.display().to_string(),
            None,
            false,
            DialogAccessMode::Write
        )
        .is_err());

        // 2. A path registered in WRITE_PATHS must NOT authorize Read operations,
        //    and its write token must be consumed after the first write.
        let save_target = dir.join("save-once.txt");
        register_authorized_write_path(&save_target);
        assert!(
            validate_user_file_path(
                &save_target.display().to_string(),
                Some(&["txt"]),
                false,
                DialogAccessMode::Read
            )
            .is_err(),
            "WRITE_PATHS entry must not authorize Read operations"
        );

        let first_write = export_text_file(save_target.display().to_string(), "first-ok".into())
            .await
            .expect("first authorized write must succeed");
        assert_eq!(first_write, 8);
        assert_eq!(std::fs::read_to_string(&save_target).unwrap(), "first-ok");

        let second_write =
            export_text_file(save_target.display().to_string(), "second-blocked".into()).await;
        assert!(
            second_write.is_err(),
            "one-time write token must reject a second write without re-picking via save dialog"
        );
        assert_eq!(std::fs::read_to_string(&save_target).unwrap(), "first-ok");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sec03_unc_paths_require_native_rfd_dialog_token_and_reject_device_ns() {
        use super::{
            register_authorized_read_path, register_authorized_write_path, validate_user_file_path,
            DialogTokenSource,
        };

        let unc_read_native = r"\\nas-corp\audit\client-native.p12";
        let unc_read_drop = r"\\nas-corp\audit\dropped-untrusted.har";
        let unc_write_native = r"\\nas-corp\exports\trace-out.har";

        // 1. Unauthorized UNC paths always rejected
        for mode in [DialogAccessMode::None, DialogAccessMode::Read, DialogAccessMode::Write] {
            assert!(
                validate_user_file_path(unc_read_native, Some(&["p12"]), false, mode).is_err(),
                "unregistered UNC path must fail in mode {mode:?}"
            );
        }

        // 2. DragDrop NEVER authorizes UNC paths
        register_authorized_read_path(std::path::Path::new(unc_read_drop), DialogTokenSource::DragDrop);
        assert!(
            validate_user_file_path(unc_read_drop, Some(&["har"]), false, DialogAccessMode::Read)
                .is_err(),
            "DragDrop must not authorize UNC paths"
        );

        // 3. Native rfd Read dialog authorizes UNC Read (including slash / \\?\UNC\ variants), NOT Write
        register_authorized_read_path(
            std::path::Path::new(unc_read_native),
            DialogTokenSource::NativeDialog,
        );
        assert!(validate_user_file_path(
            "//nas-corp/audit/client-native.p12",
            Some(&["p12"]),
            false,
            DialogAccessMode::Read
        )
        .is_ok());
        assert!(validate_user_file_path(
            r"\\?\UNC\nas-corp\audit\client-native.p12",
            Some(&["p12"]),
            false,
            DialogAccessMode::Read
        )
        .is_ok());
        assert!(validate_user_file_path(
            unc_read_native,
            Some(&["p12"]),
            false,
            DialogAccessMode::Write
        )
        .is_err());

        // 4. Native rfd Save dialog authorizes UNC Write once, NOT Read
        register_authorized_write_path(std::path::Path::new(unc_write_native));
        assert!(validate_user_file_path(
            unc_write_native,
            Some(&["har"]),
            false,
            DialogAccessMode::Read
        )
        .is_err());
        assert!(validate_user_file_path(
            r"\\?\UNC\nas-corp\exports\trace-out.har",
            Some(&["har"]),
            false,
            DialogAccessMode::Write
        )
        .is_ok());
        assert!(validate_user_file_path(
            unc_write_native,
            Some(&["har"]),
            false,
            DialogAccessMode::Write
        )
        .is_err());

        // 5. Device namespaces are unconditionally rejected even if registered
        for dev in [
            r"\\.\pipe\flux.json",
            "//./pipe/flux.json",
            r"\\?\GLOBALROOT\Device\Harddisk0\flux.json",
            r"\\?\pipe\flux.json",
        ] {
            register_authorized_read_path(std::path::Path::new(dev), DialogTokenSource::NativeDialog);
            register_authorized_write_path(std::path::Path::new(dev));
            assert!(
                validate_user_file_path(dev, Some(&["json"]), false, DialogAccessMode::Read).is_err(),
                "device namespace must always be rejected for Read: {dev}"
            );
            assert!(
                validate_user_file_path(dev, Some(&["json"]), false, DialogAccessMode::Write)
                    .is_err(),
                "device namespace must always be rejected for Write: {dev}"
            );
        }
    }

    #[test]
    fn sec06_import_sessions_base64_precheck_rejects_oversized_before_decode() {
        use super::{
            decode_bounded_import_base64, estimate_base64_decoded_len, max_raw_base64_payload_len,
            validate_base64_import_size,
        };
        use crate::storage::export_import::MAX_IMPORT_FILE_BYTES;
        use base64::Engine as _;

        // Exact boundary arithmetic for 256 MiB limit
        let max_b64_256 = MAX_IMPORT_FILE_BYTES.div_ceil(3) * 4;
        assert_eq!(
            estimate_base64_decoded_len(max_b64_256, 2),
            MAX_IMPORT_FILE_BYTES
        );
        assert!(estimate_base64_decoded_len(max_b64_256 + 4, 0) > MAX_IMPORT_FILE_BYTES);
        assert!(max_raw_base64_payload_len(MAX_IMPORT_FILE_BYTES) > max_b64_256);

        // Exact 16-byte payload succeeds (compact and MIME-wrapped with CRLF whitespace)
        let payload_16 = b"0123456789abcdef";
        let b64_16 = base64::engine::general_purpose::STANDARD.encode(payload_16);
        assert_eq!(decode_bounded_import_base64(&b64_16, 16).unwrap(), payload_16);

        let wrapped_16 = format!("{}\r\n{}", &b64_16[..12], &b64_16[12..]);
        assert_eq!(
            decode_bounded_import_base64(&wrapped_16, 16).unwrap(),
            payload_16
        );

        // 17-byte payload must be rejected before decoding
        let b64_17 = base64::engine::general_purpose::STANDARD.encode(b"0123456789abcdefg");
        let err_17 = decode_bounded_import_base64(&b64_17, 16)
            .expect_err("17 bytes must exceed 16-byte import limit");
        assert!(err_17.to_string().contains("превышает допустимый лимит импорта"));

        // Invalid Base64 characters whose encoded length exceeds limit must fail with the SIZE error
        // (proving pre-check rejects BEFORE calling base64::decode)
        let oversized_invalid = "!".repeat(28);
        let err_invalid = decode_bounded_import_base64(&oversized_invalid, 16)
            .expect_err("oversized invalid Base64 must fail pre-check before decode");
        assert!(
            err_invalid
                .to_string()
                .contains("превышает допустимый лимит импорта"),
            "expected size limit error before base64::decode, got: {err_invalid}"
        );

        // Huge whitespace-only/whitespace-padded bomb must fail O(1) raw payload length cap
        let ws_bomb = format!("{}{}", " ".repeat(200), &b64_16);
        let err_ws = validate_base64_import_size(&ws_bomb, 16)
            .expect_err("excessive whitespace bomb must be rejected by O(1) raw cap");
        assert!(err_ws.to_string().contains("превышает допустимый лимит импорта"));

        // Empty or whitespace-only payload fails cleanly as empty
        let err_empty = decode_bounded_import_base64("  \r\n\t ", 16)
            .expect_err("whitespace-only Base64 must fail");
        assert!(err_empty.to_string().contains("Импортируемый файл пуст"));
    }

    #[test]
    fn sec07_tauri_conf_csp_hardened_for_production() {
        let raw = include_str!("../tauri.conf.json");
        let conf: serde_json::Value = serde_json::from_str(raw).expect("valid tauri.conf.json");
        let security = &conf["app"]["security"];
        let prod_csp = security["csp"].as_str().expect("app.security.csp string");
        let dev_csp = security["devCsp"]
            .as_str()
            .expect("app.security.devCsp string");

        assert!(
            !prod_csp.contains("'wasm-unsafe-eval'"),
            "prod CSP must not allow 'wasm-unsafe-eval': {prod_csp}"
        );
        assert!(
            !prod_csp.contains("http://localhost:*"),
            "prod CSP must not allow wildcard http://localhost:*: {prod_csp}"
        );
        assert!(prod_csp.contains("script-src 'self'"));
        assert!(prod_csp.contains("connect-src 'self' ipc: http://ipc.localhost tauri:"));

        assert!(
            !dev_csp.contains("'wasm-unsafe-eval'"),
            "devCsp must not allow 'wasm-unsafe-eval': {dev_csp}"
        );
        assert!(
            !dev_csp.contains("http://localhost:*"),
            "devCsp should scope localhost strictly to Vite dev port: {dev_csp}"
        );
        assert!(dev_csp.contains("http://localhost:5173"));
    }
}
