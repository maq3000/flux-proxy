pub mod breakpoints;
pub mod ca;
pub mod client_certs;
pub mod codec;
pub mod doctor;
pub mod dpapi;
pub mod filters;
pub mod hosts;
pub mod ipc_channels;
pub mod network;
pub mod process;
pub mod rules;
pub mod server;
pub mod sysproxy;
pub mod throttle;
pub mod upstream_client;
pub mod upstream_proxy;

/// Returns the `ring`-backed rustls `CryptoProvider` to avoid pulling in
/// `aws-lc-rs` native build dependencies (CMake/NASM) on Windows.
#[allow(deprecated)]
pub(crate) fn ring_crypto_provider() -> std::sync::Arc<rustls::crypto::CryptoProvider> {
    std::sync::Arc::new(rustls::crypto::ring::default_provider())
}

/// Installs the `ring`-backed rustls `CryptoProvider` as the process default
/// if no provider has been installed yet.
#[allow(deprecated)]
pub(crate) fn ensure_ring_crypto_provider() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}
