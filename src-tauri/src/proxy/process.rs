use std::net::{IpAddr, SocketAddr};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use dashmap::DashMap;

#[derive(Debug, Clone)]
pub struct ClientProcessInfo {
    pub pid: u32,
    pub name: String,
}

const PID_CACHE_TTL: Duration = Duration::from_secs(30);
const PID_CACHE_MAX_ENTRIES: usize = 4_096;

fn pid_name_cache() -> &'static DashMap<u32, (String, Instant)> {
    static CACHE: OnceLock<DashMap<u32, (String, Instant)>> = OnceLock::new();
    CACHE.get_or_init(DashMap::new)
}

/// Returns `true` only when `client_addr` has a non-zero port and belongs to this host
/// (loopback or local host interface), meaning its owning PID can exist in the local OS TCP table.
pub fn is_resolvable_local_client_addr(client_addr: SocketAddr) -> bool {
    if client_addr.port() == 0 {
        return false;
    }
    match client_addr.ip() {
        IpAddr::V4(v4) if v4.is_loopback() => true,
        IpAddr::V6(v6)
            if v6.is_loopback() || v6.to_ipv4_mapped().is_some_and(|v4| v4.is_loopback()) =>
        {
            true
        }
        _ => is_local_interface_ip(&client_addr),
    }
}

/// Resolves an accepted loopback/local client TCP socket (`127.0.0.1:ephemeral_port` or `[::1]:port`)
/// to its owning OS Process ID (PID) and executable name (`chrome.exe`, `node.exe`, `python`, `Postman`, etc.).
pub fn resolve_client_process(
    client_addr: SocketAddr,
    proxy_port: Option<u16>,
) -> Option<ClientProcessInfo> {
    // Only local / loopback client sockets exist in the local OS TCP table
    if !is_resolvable_local_client_addr(client_addr) {
        return None;
    }

    let pid = lookup_owning_pid(client_addr, proxy_port)?;
    let name = resolve_process_name_cached(pid)
        .unwrap_or_else(|| format!("pid-{pid}"));

    Some(ClientProcessInfo { pid, name })
}

async fn resolve_client_process_async_with<F>(
    client_addr: SocketAddr,
    proxy_port: Option<u16>,
    resolver: F,
) -> Option<ClientProcessInfo>
where
    F: FnOnce(SocketAddr, Option<u16>) -> Option<ClientProcessInfo> + Send + 'static,
{
    if !is_resolvable_local_client_addr(client_addr) {
        return None;
    }

    let handle = tokio::task::spawn_blocking(move || resolver(client_addr, proxy_port));
    match tokio::time::timeout(Duration::from_millis(250), handle).await {
        Ok(Ok(info)) => info,
        Ok(Err(_join_err)) => None,
        Err(_elapsed) => {
            tracing::debug!(%client_addr, ?proxy_port, "Client process resolution timed out");
            None
        }
    }
}

/// Asynchronous non-blocking wrapper around [`resolve_client_process`].
/// Executes OS process-table queries on Tokio's blocking thread pool with a short timeout
/// so slow lookups (`GetExtendedTcpTable`, `/proc` scan, or `lsof`) never stall async worker threads.
pub async fn resolve_client_process_async(
    client_addr: SocketAddr,
    proxy_port: Option<u16>,
) -> Option<ClientProcessInfo> {
    resolve_client_process_async_with(client_addr, proxy_port, resolve_client_process).await
}

fn is_local_interface_ip(addr: &SocketAddr) -> bool {
    crate::proxy::network::is_host_own_ip(addr.ip())
}

fn insert_pid_cache_entry(
    cache: &DashMap<u32, (String, Instant)>,
    pid: u32,
    name: String,
    now: Instant,
) {
    if !cache.contains_key(&pid) && cache.len() >= PID_CACHE_MAX_ENTRIES {
        cache.retain(|_, (_, ts)| now.saturating_duration_since(*ts) < PID_CACHE_TTL);
        if cache.len() >= PID_CACHE_MAX_ENTRIES {
            let evict_batch = cache.len().saturating_sub(PID_CACHE_MAX_ENTRIES)
                + (PID_CACHE_MAX_ENTRIES / 16).max(1);
            let mut entries: Vec<(u32, Instant)> =
                cache.iter().map(|entry| (*entry.key(), entry.value().1)).collect();
            let remove_count = evict_batch.min(entries.len());
            if remove_count > 0 {
                if remove_count < entries.len() {
                    entries.select_nth_unstable_by_key(remove_count - 1, |(_, ts)| *ts);
                }
                for (evict_pid, _) in entries.into_iter().take(remove_count) {
                    cache.remove(&evict_pid);
                }
            }
        }
    }
    cache.insert(pid, (name, now));
}

fn resolve_process_name_cached(pid: u32) -> Option<String> {
    let cache = pid_name_cache();
    if let Some(entry) = cache.get(&pid) {
        if entry.1.elapsed() < PID_CACHE_TTL {
            return Some(entry.0.clone());
        }
    }

    let Some(resolved) = query_os_process_name(pid) else {
        cache.remove(&pid);
        return None;
    };
    insert_pid_cache_entry(cache, pid, resolved.clone(), Instant::now());
    Some(resolved)
}

// ============================================================================
// Windows Implementation (`GetExtendedTcpTable` + `QueryFullProcessImageNameW`)
// ============================================================================
#[cfg(target_os = "windows")]
mod imp {
    use super::*;
    use std::ffi::c_void;
    use std::net::{Ipv4Addr, Ipv6Addr};
    use std::path::Path;

    const AF_INET: u32 = 2;
    const AF_INET6: u32 = 23;
    const TCP_TABLE_OWNER_PID_CONNECTIONS: i32 = 4;
    const NO_ERROR: u32 = 0;
    const ERROR_INSUFFICIENT_BUFFER: u32 = 122;
    const PROCESS_QUERY_LIMITED_INFORMATION: u32 = 0x1000;

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(super) struct MibTcpRowOwnerPid {
        dw_state: u32,
        dw_local_addr: u32,
        dw_local_port: u32,
        dw_remote_addr: u32,
        dw_remote_port: u32,
        dw_owning_pid: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub(super) struct MibTcp6RowOwnerPid {
        uc_local_addr: [u8; 16],
        dw_local_scope_id: u32,
        dw_local_port: u32,
        uc_remote_addr: [u8; 16],
        dw_remote_scope_id: u32,
        dw_remote_port: u32,
        dw_state: u32,
        dw_owning_pid: u32,
    }

    #[link(name = "iphlpapi")]
    extern "system" {
        fn GetExtendedTcpTable(
            p_tcp_table: *mut u8,
            pdw_size: *mut u32,
            b_order: i32,
            ul_af: u32,
            table_class: i32,
            reserved: u32,
        ) -> u32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(
            dw_desired_access: u32,
            b_inherit_handle: i32,
            dw_process_id: u32,
        ) -> *mut c_void;

        fn QueryFullProcessImageNameW(
            h_process: *mut c_void,
            dw_flags: u32,
            lp_exe_name: *mut u16,
            lpdw_size: *mut u32,
        ) -> i32;

        fn CloseHandle(h_object: *mut c_void) -> i32;
    }

    fn fetch_tcp_table_raw(af: u32) -> Option<Vec<u8>> {
        let mut size: u32 = 0;
        // Initial probe to obtain required byte buffer size
        let first = unsafe {
            GetExtendedTcpTable(
                std::ptr::null_mut(),
                &mut size,
                0,
                af,
                TCP_TABLE_OWNER_PID_CONNECTIONS,
                0,
            )
        };
        if first != ERROR_INSUFFICIENT_BUFFER && first != NO_ERROR {
            return None;
        }

        // Retry up to 3 times if concurrent socket churn grows the table mid-call
        for _ in 0..3 {
            let alloc_len = (size as usize).saturating_add(512);
            let mut buf = vec![0u8; alloc_len];
            let mut actual_size = alloc_len as u32;
            let status = unsafe {
                GetExtendedTcpTable(
                    buf.as_mut_ptr(),
                    &mut actual_size,
                    0,
                    af,
                    TCP_TABLE_OWNER_PID_CONNECTIONS,
                    0,
                )
            };
            if status == NO_ERROR {
                buf.truncate(actual_size as usize);
                return Some(buf);
            }
            if status == ERROR_INSUFFICIENT_BUFFER {
                size = actual_size;
                continue;
            }
            return None;
        }
        None
    }

    fn find_ipv4_pid(target_ip: Ipv4Addr, target_port: u16, proxy_port: Option<u16>) -> Option<u32> {
        let buf = fetch_tcp_table_raw(AF_INET)?;
        if buf.len() < 4 {
            return None;
        }
        let num_entries = u32::from_ne_bytes([buf[0], buf[1], buf[2], buf[3]]) as usize;
        let row_size = std::mem::size_of::<MibTcpRowOwnerPid>();
        let max_rows = (buf.len() - 4) / row_size;
        let count = num_entries.min(max_rows);

        let mut fallback_pid: Option<u32> = None;
        let rows_ptr = unsafe { buf.as_ptr().add(4) as *const MibTcpRowOwnerPid };

        for i in 0..count {
            let row = unsafe { std::ptr::read_unaligned(rows_ptr.add(i)) };
            if row.dw_owning_pid == 0 {
                continue;
            }
            let local_port = u16::from_be((row.dw_local_port & 0xFFFF) as u16);
            if local_port != target_port {
                continue;
            }
            let local_ip = Ipv4Addr::from(row.dw_local_addr.to_ne_bytes());
            if local_ip != target_ip && !local_ip.is_unspecified() {
                continue;
            }
            let remote_port = u16::from_be((row.dw_remote_port & 0xFFFF) as u16);
            if let Some(expected_proxy_port) = proxy_port {
                if remote_port == expected_proxy_port {
                    return Some(row.dw_owning_pid);
                }
            }
            fallback_pid = Some(row.dw_owning_pid);
        }

        fallback_pid
    }

    fn find_ipv6_pid(target_ip: Ipv6Addr, target_port: u16, proxy_port: Option<u16>) -> Option<u32> {
        let buf = fetch_tcp_table_raw(AF_INET6)?;
        if buf.len() < 4 {
            return None;
        }
        let num_entries = u32::from_ne_bytes([buf[0], buf[1], buf[2], buf[3]]) as usize;
        let row_size = std::mem::size_of::<MibTcp6RowOwnerPid>();
        let max_rows = (buf.len() - 4) / row_size;
        let count = num_entries.min(max_rows);

        let mut fallback_pid: Option<u32> = None;
        let rows_ptr = unsafe { buf.as_ptr().add(4) as *const MibTcp6RowOwnerPid };
        let target_octets = target_ip.octets();

        for i in 0..count {
            let row = unsafe { std::ptr::read_unaligned(rows_ptr.add(i)) };
            if row.dw_owning_pid == 0 {
                continue;
            }
            let local_port = u16::from_be((row.dw_local_port & 0xFFFF) as u16);
            if local_port != target_port {
                continue;
            }
            let local_addr = Ipv6Addr::from(row.uc_local_addr);
            if row.uc_local_addr != target_octets && !local_addr.is_unspecified() {
                continue;
            }
            let remote_port = u16::from_be((row.dw_remote_port & 0xFFFF) as u16);
            if let Some(expected_proxy_port) = proxy_port {
                if remote_port == expected_proxy_port {
                    return Some(row.dw_owning_pid);
                }
            }
            fallback_pid = Some(row.dw_owning_pid);
        }

        fallback_pid
    }

    pub fn lookup_owning_pid(client_addr: SocketAddr, proxy_port: Option<u16>) -> Option<u32> {
        match client_addr {
            SocketAddr::V4(v4) => find_ipv4_pid(*v4.ip(), v4.port(), proxy_port),
            SocketAddr::V6(v6) => {
                if let Some(mapped_v4) = v6.ip().to_ipv4_mapped() {
                    if let Some(pid) = find_ipv4_pid(mapped_v4, v6.port(), proxy_port) {
                        return Some(pid);
                    }
                }
                find_ipv6_pid(*v6.ip(), v6.port(), proxy_port)
            }
        }
    }

    pub fn query_os_process_name(pid: u32) -> Option<String> {
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if handle.is_null() {
            return None;
        }

        let mut wide_buf = [0u16; 1024];
        let mut len = wide_buf.len() as u32;
        let ok = unsafe {
            QueryFullProcessImageNameW(handle, 0, wide_buf.as_mut_ptr(), &mut len)
        };
        unsafe {
            CloseHandle(handle);
        }

        if ok == 0 || len == 0 {
            return None;
        }

        let full_path = String::from_utf16_lossy(&wide_buf[..len as usize]);
        Path::new(&full_path)
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
    }
}

// ============================================================================
// Linux Implementation (`/proc/net/tcp` + `/proc/<pid>/fd`)
// ============================================================================
#[cfg(target_os = "linux")]
mod imp {
    use super::*;
    use std::fs;

    fn find_socket_inode_in_proc_table(
        proc_file: &str,
        target_port: u16,
        proxy_port: Option<u16>,
    ) -> Option<String> {
        let content = fs::read_to_string(proc_file).ok()?;
        let port_hex = format!("{target_port:04X}");
        let remote_hex = proxy_port.map(|p| format!("{p:04X}"));
        let mut fallback_inode: Option<String> = None;

        for line in content.lines().skip(1) {
            let cols: Vec<&str> = line.split_whitespace().collect();
            if cols.len() < 10 {
                continue;
            }
            let local_col = cols[1];
            let remote_col = cols[2];
            let inode = cols[9];
            if inode == "0" {
                continue;
            }
            if let Some((_, lport)) = local_col.split_once(':') {
                if lport.eq_ignore_ascii_case(&port_hex) {
                    if let Some(ref expected_rport) = remote_hex {
                        if let Some((_, rport)) = remote_col.split_once(':') {
                            if rport.eq_ignore_ascii_case(expected_rport) {
                                return Some(inode.to_string());
                            }
                        }
                    }
                    fallback_inode = Some(inode.to_string());
                }
            }
        }
        fallback_inode
    }

    pub fn lookup_owning_pid(client_addr: SocketAddr, proxy_port: Option<u16>) -> Option<u32> {
        let port = client_addr.port();
        let inode = match client_addr {
            SocketAddr::V4(_) => find_socket_inode_in_proc_table("/proc/net/tcp", port, proxy_port)
                .or_else(|| find_socket_inode_in_proc_table("/proc/net/tcp6", port, proxy_port)),
            SocketAddr::V6(_) => find_socket_inode_in_proc_table("/proc/net/tcp6", port, proxy_port)
                .or_else(|| find_socket_inode_in_proc_table("/proc/net/tcp", port, proxy_port)),
        }?;

        let target_link = format!("socket:[{inode}]");
        let proc_entries = fs::read_dir("/proc").ok()?;
        for entry in proc_entries.flatten() {
            let file_name = entry.file_name();
            let Some(pid_str) = file_name.to_str() else {
                continue;
            };
            let Ok(pid) = pid_str.parse::<u32>() else {
                continue;
            };
            let fd_dir = entry.path().join("fd");
            let Ok(fds) = fs::read_dir(fd_dir) else {
                continue;
            };
            for fd in fds.flatten() {
                if let Ok(link) = fs::read_link(fd.path()) {
                    if link.to_string_lossy() == target_link {
                        return Some(pid);
                    }
                }
            }
        }
        None
    }

    pub fn query_os_process_name(pid: u32) -> Option<String> {
        if let Ok(exe) = fs::read_link(format!("/proc/{pid}/exe")) {
            if let Some(name) = exe.file_name() {
                return Some(name.to_string_lossy().into_owned());
            }
        }
        fs::read_to_string(format!("/proc/{pid}/comm"))
            .ok()
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
    }
}

// ============================================================================
// macOS Implementation (`lsof` + `libproc` `proc_name`)
// ============================================================================
#[cfg(target_os = "macos")]
mod imp {
    use super::*;
    use std::ffi::c_void;

    extern "C" {
        fn proc_name(pid: i32, buffer: *mut c_void, buffersize: u32) -> i32;
    }

    pub fn lookup_owning_pid(client_addr: SocketAddr, _proxy_port: Option<u16>) -> Option<u32> {
        // Use lsof fast port lookup on macOS
        let port = client_addr.port();
        let output = std::process::Command::new("lsof")
            .args(["-n", "-P", "-F", "p", "-i", &format!("TCP:{port}")])
            .output()
            .ok()?;
        let stdout = String::from_utf8_lossy(&output.stdout);
        let self_pid = std::process::id();
        let mut candidate: Option<u32> = None;

        for line in stdout.lines() {
            if let Some(rest) = line.strip_prefix('p') {
                if let Ok(pid) = rest.trim().parse::<u32>() {
                    if pid != self_pid {
                        return Some(pid);
                    }
                    candidate = Some(pid);
                }
            }
        }
        candidate
    }

    pub fn query_os_process_name(pid: u32) -> Option<String> {
        let mut buf = [0u8; 256];
        let len = unsafe { proc_name(pid as i32, buf.as_mut_ptr().cast::<c_void>(), buf.len() as u32) };
        if len <= 0 {
            return None;
        }
        let name = String::from_utf8_lossy(&buf[..len as usize]).trim_matches('\0').to_string();
        if name.is_empty() { None } else { Some(name) }
    }
}

#[cfg(not(any(target_os = "windows", target_os = "linux", target_os = "macos")))]
mod imp {
    use super::*;
    pub fn lookup_owning_pid(_client_addr: SocketAddr, _proxy_port: Option<u16>) -> Option<u32> {
        None
    }
    pub fn query_os_process_name(_pid: u32) -> Option<String> {
        None
    }
}

use imp::{lookup_owning_pid, query_os_process_name};

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{TcpListener, TcpStream};

    #[test]
    fn resolves_live_loopback_tcp_socket_to_current_process() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback listener");
        let server_addr = listener.local_addr().expect("listener local_addr");

        let client = TcpStream::connect(server_addr).expect("connect loopback client");
        let (_accepted, peer_addr) = listener.accept().expect("accept loopback client");
        assert_eq!(client.local_addr().unwrap(), peer_addr);

        let resolved = resolve_client_process(peer_addr, Some(server_addr.port()))
            .expect("should resolve active loopback socket to owning PID");

        assert_eq!(resolved.pid, std::process::id());
        assert!(!resolved.name.is_empty());
    }

    #[tokio::test]
    async fn async_resolve_client_process_runs_off_worker_thread() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback listener");
        let server_addr = listener.local_addr().expect("listener local_addr");

        let client = TcpStream::connect(server_addr).expect("connect loopback client");
        let (_accepted, peer_addr) = listener.accept().expect("accept loopback client");
        assert_eq!(client.local_addr().unwrap(), peer_addr);

        let resolved = resolve_client_process_async(peer_addr, Some(server_addr.port()))
            .await
            .expect("async lookup should resolve active loopback socket to owning PID");
        assert_eq!(resolved.pid, std::process::id());
        assert!(!resolved.name.is_empty());

        let remote_addr: SocketAddr = "203.0.113.42:54321".parse().unwrap();
        assert!(resolve_client_process_async(remote_addr, Some(server_addr.port())).await.is_none());

        let zero_port_addr: SocketAddr = "127.0.0.1:0".parse().unwrap();
        assert!(resolve_client_process_async(zero_port_addr, Some(server_addr.port())).await.is_none());
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_mib_tcp_owner_pid_structs_match_win32_abi_sizes() {
        assert_eq!(std::mem::size_of::<imp::MibTcpRowOwnerPid>(), 24);
        assert_eq!(std::mem::size_of::<imp::MibTcp6RowOwnerPid>(), 56);
    }

    #[test]
    fn pid_name_cache_eviction_keeps_entries_bounded_and_prunes_expired_first() {
        let cache: DashMap<u32, (String, Instant)> = DashMap::new();
        let t0 = Instant::now();
        let t_now = t0 + PID_CACHE_TTL + Duration::from_secs(5);

        // Fill first half with expired entries, second half with fresh entries up to capacity
        let expired_count = PID_CACHE_MAX_ENTRIES / 2;
        for pid in 0..expired_count as u32 {
            cache.insert(pid, (format!("expired-{pid}.exe"), t0));
        }
        for pid in expired_count as u32..PID_CACHE_MAX_ENTRIES as u32 {
            cache.insert(pid, (format!("fresh-{pid}.exe"), t_now - Duration::from_secs(1)));
        }
        assert_eq!(cache.len(), PID_CACHE_MAX_ENTRIES);

        // Inserting one more when expired entries exist should prune expired entries without evicting fresh ones
        insert_pid_cache_entry(&cache, 999_001, "new.exe".to_string(), t_now);
        assert!(cache.len() <= PID_CACHE_MAX_ENTRIES);
        assert!(cache.contains_key(&999_001));
        assert!(!cache.contains_key(&0));
        assert!(cache.contains_key(&(expired_count as u32)));

        // Refill up to capacity with strictly fresh entries at ascending timestamps, then trigger batch eviction
        cache.clear();
        for i in 0..PID_CACHE_MAX_ENTRIES {
            let ts = t_now - Duration::from_millis((PID_CACHE_MAX_ENTRIES - i) as u64);
            cache.insert(i as u32, (format!("live-{i}.exe"), ts));
        }
        assert_eq!(cache.len(), PID_CACHE_MAX_ENTRIES);

        insert_pid_cache_entry(&cache, 999_002, "overflow.exe".to_string(), t_now);
        assert!(cache.len() < PID_CACHE_MAX_ENTRIES);
        assert!(cache.contains_key(&999_002));
        // Oldest entry (pid 0) must be evicted while newest live entry remains
        assert!(!cache.contains_key(&0));
        assert!(cache.contains_key(&((PID_CACHE_MAX_ENTRIES - 1) as u32)));

        // Further inserts remain capped at or below PID_CACHE_MAX_ENTRIES
        for extra in 0..600u32 {
            insert_pid_cache_entry(&cache, 1_000_000 + extra, format!("extra-{extra}.exe"), t_now);
            assert!(cache.len() <= PID_CACHE_MAX_ENTRIES);
        }
    }

    #[tokio::test]
    async fn resolve_client_process_async_with_skips_remote_and_zero_port_before_spawn_blocking() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;

        let calls = Arc::new(AtomicUsize::new(0));
        let remote_cases: &[SocketAddr] = &[
            "192.168.1.55:54321".parse().unwrap(),
            "203.0.113.42:54321".parse().unwrap(),
            "[::ffff:192.168.1.55]:54321".parse().unwrap(),
            "127.0.0.1:0".parse().unwrap(),
            "[::1]:0".parse().unwrap(),
        ];

        for &addr in remote_cases {
            let calls_clone = Arc::clone(&calls);
            let res = resolve_client_process_async_with(addr, Some(8888), move |_a, _p| {
                calls_clone.fetch_add(1, Ordering::SeqCst);
                Some(ClientProcessInfo {
                    pid: 42,
                    name: "should-not-run".to_string(),
                })
            })
            .await;
            assert!(res.is_none(), "expected None for {addr}");
            assert_eq!(
                calls.load(Ordering::SeqCst),
                0,
                "spawn_blocking resolver must not run for {addr}"
            );
        }

        let local_addr: SocketAddr = "127.0.0.1:54321".parse().unwrap();
        assert!(is_resolvable_local_client_addr(local_addr));
        let calls_clone = Arc::clone(&calls);
        let res = resolve_client_process_async_with(local_addr, Some(8888), move |_a, _p| {
            calls_clone.fetch_add(1, Ordering::SeqCst);
            Some(ClientProcessInfo {
                pid: 777,
                name: "loopback-app".to_string(),
            })
        })
        .await
        .expect("loopback socket must dispatch resolver");
        assert_eq!(res.pid, 777);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
    }
}
