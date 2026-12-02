use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use zeroize::{Zeroize, Zeroizing};

/// Prefix marking a private key file protected with Windows DPAPI (`CryptProtectData`).
pub const DPAPI_PREFIX: &str = "FLUX_DPAPI_V1:";

static TMP_FILE_COUNTER: AtomicU64 = AtomicU64::new(1);

struct TempFileGuard(Option<PathBuf>);

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if let Some(path) = self.0.take() {
            let _ = fs::remove_file(path);
        }
    }
}

/// Atomically writes sensitive file contents using a sibling temporary file + `fs::rename`.
/// On Unix, the temporary file is created with `0600` permissions before writing any bytes.
pub fn write_atomic_secure_file(path: &Path, contents: &[u8]) -> Result<(), std::io::Error> {
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("secret");
    let tmp_path = parent.join(format!(
        ".{file_name}.{}.{}.tmp",
        std::process::id(),
        TMP_FILE_COUNTER.fetch_add(1, Ordering::Relaxed)
    ));

    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }

    let mut file = opts.open(&tmp_path)?;
    let mut guard = TempFileGuard(Some(tmp_path.clone()));
    file.write_all(contents)?;
    file.sync_all()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600))?;
    }
    drop(file);

    fs::rename(&tmp_path, path)?;
    guard.0 = None;
    Ok(())
}

#[cfg(target_os = "windows")]
mod win32 {
    use std::ptr;

    use base64::Engine as _;
    use windows_sys::Win32::Foundation::{LocalFree, HLOCAL};
    use windows_sys::Win32::Security::Cryptography::{
        CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
    };
    use zeroize::{Zeroize, Zeroizing};

    use super::DPAPI_PREFIX;

    struct LocalAllocBlobGuard {
        pb: *mut u8,
        cb: usize,
        wipe_on_drop: bool,
    }

    impl Drop for LocalAllocBlobGuard {
        fn drop(&mut self) {
            if !self.pb.is_null() {
                unsafe {
                    if self.wipe_on_drop && self.cb > 0 {
                        std::slice::from_raw_parts_mut(self.pb, self.cb).zeroize();
                    }
                    LocalFree(self.pb as HLOCAL);
                }
            }
        }
    }

    pub fn protect_bytes(plain: &[u8]) -> Result<Vec<u8>, std::io::Error> {
        let cb_in = u32::try_from(plain.len()).map_err(|_| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "Key material exceeds Win32 DPAPI u32 size limit",
            )
        })?;
        let data_in = CRYPT_INTEGER_BLOB {
            cbData: cb_in,
            pbData: if plain.is_empty() {
                ptr::null_mut()
            } else {
                plain.as_ptr() as *mut u8
            },
        };
        let mut data_out = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: ptr::null_mut(),
        };

        let ok = unsafe {
            CryptProtectData(
                &data_in,
                ptr::null(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut data_out,
            )
        };
        if ok == 0 {
            return Err(std::io::Error::last_os_error());
        }

        let guard = LocalAllocBlobGuard {
            pb: data_out.pbData,
            cb: data_out.cbData as usize,
            wipe_on_drop: false,
        };
        let cipher = if guard.pb.is_null() || guard.cb == 0 {
            &[][..]
        } else {
            unsafe { std::slice::from_raw_parts(guard.pb, guard.cb) }
        };

        let b64 = base64::engine::general_purpose::STANDARD.encode(cipher);
        let mut encoded = Vec::with_capacity(DPAPI_PREFIX.len() + b64.len());
        encoded.extend_from_slice(DPAPI_PREFIX.as_bytes());
        encoded.extend_from_slice(b64.as_bytes());
        Ok(encoded)
    }

    pub fn unprotect_bytes(encoded: &[u8]) -> Result<Zeroizing<Vec<u8>>, std::io::Error> {
        let text = std::str::from_utf8(encoded).map_err(|e| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!("Invalid UTF-8 in DPAPI key payload: {e}"),
            )
        })?;
        let b64_part = text
            .strip_prefix(DPAPI_PREFIX)
            .ok_or_else(|| {
                std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    "Missing FLUX_DPAPI_V1: prefix",
                )
            })?
            .chars()
            .filter(|c| !c.is_ascii_whitespace())
            .collect::<String>();

        let cipher = base64::engine::general_purpose::STANDARD
            .decode(b64_part)
            .map_err(|e| {
                std::io::Error::new(
                    std::io::ErrorKind::InvalidData,
                    format!("Invalid base64 in DPAPI key payload: {e}"),
                )
            })?;

        let cb_in = u32::try_from(cipher.len()).map_err(|_| {
            std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "DPAPI ciphertext exceeds Win32 u32 size limit",
            )
        })?;
        let data_in = CRYPT_INTEGER_BLOB {
            cbData: cb_in,
            pbData: if cipher.is_empty() {
                ptr::null_mut()
            } else {
                cipher.as_ptr() as *mut u8
            },
        };
        let mut data_out = CRYPT_INTEGER_BLOB {
            cbData: 0,
            pbData: ptr::null_mut(),
        };

        let ok = unsafe {
            CryptUnprotectData(
                &data_in,
                ptr::null_mut(),
                ptr::null(),
                ptr::null(),
                ptr::null(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut data_out,
            )
        };
        if ok == 0 {
            return Err(std::io::Error::last_os_error());
        }

        let guard = LocalAllocBlobGuard {
            pb: data_out.pbData,
            cb: data_out.cbData as usize,
            wipe_on_drop: true,
        };
        let plain = if guard.pb.is_null() || guard.cb == 0 {
            Vec::new()
        } else {
            unsafe { std::slice::from_raw_parts(guard.pb, guard.cb) }.to_vec()
        };
        Ok(Zeroizing::new(plain))
    }
}

fn trim_leading_bom_and_ws(mut bytes: &[u8]) -> &[u8] {
    if bytes.starts_with(&[0xEF, 0xBB, 0xBF]) {
        bytes = &bytes[3..];
    }
    while let Some((&first, rest)) = bytes.split_first() {
        if first.is_ascii_whitespace() {
            bytes = rest;
        } else {
            break;
        }
    }
    bytes
}

/// Writes private key material securely and atomically to `path`:
/// - On Windows: encrypts via Win32 DPAPI (`CryptProtectData` + `CRYPTPROTECT_UI_FORBIDDEN`) with `FLUX_DPAPI_V1:<base64>`, then writes atomically via `.tmp` + rename.
/// - On Unix: writes raw bytes atomically via `.tmp` + rename with `0600` file permissions.
pub fn write_protected_key_bytes(path: &Path, plain_bytes: &[u8]) -> Result<(), std::io::Error> {
    #[cfg(target_os = "windows")]
    {
        let protected = win32::protect_bytes(plain_bytes)?;
        write_atomic_secure_file(path, &protected)
    }

    #[cfg(not(target_os = "windows"))]
    {
        write_atomic_secure_file(path, plain_bytes)
    }
}

/// Reads private key material from `path`.
/// Transparently decrypts `FLUX_DPAPI_V1:<base64>` payloads on Windows and migrates
/// legacy plaintext `-----BEGIN` PEM key files into DPAPI on first load.
pub fn read_protected_key_bytes(path: &Path) -> Result<Zeroizing<Vec<u8>>, std::io::Error> {
    let raw = Zeroizing::new(fs::read(path)?);
    let trimmed = trim_leading_bom_and_ws(&raw);

    if trimmed.starts_with(DPAPI_PREFIX.as_bytes()) {
        #[cfg(target_os = "windows")]
        {
            win32::unprotect_bytes(trimmed)
        }
        #[cfg(not(target_os = "windows"))]
        {
            Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "Cannot decrypt Windows DPAPI key payload (FLUX_DPAPI_V1:) on this OS",
            ))
        }
    } else if trimmed.starts_with(b"-----BEGIN") {
        #[cfg(target_os = "windows")]
        {
            if let Err(err) = write_protected_key_bytes(path, &raw) {
                tracing::warn!(
                    "Failed to migrate plain PEM key '{}' to Windows DPAPI: {err}",
                    path.display()
                );
            }
        }
        Ok(raw)
    } else {
        Ok(raw)
    }
}

/// Reads UTF-8 private key text from `path`, transparently handling DPAPI decryption and legacy PEM migration.
pub fn read_protected_key_string(path: &Path) -> Result<Zeroizing<String>, std::io::Error> {
    let mut bytes = read_protected_key_bytes(path)?;
    let raw = std::mem::take(&mut *bytes);
    match String::from_utf8(raw) {
        Ok(s) => Ok(Zeroizing::new(s)),
        Err(e) => {
            let msg = format!("Private key '{}' is not valid UTF-8: {e}", path.display());
            let mut bad = e.into_bytes();
            bad.zeroize();
            Err(std::io::Error::new(std::io::ErrorKind::InvalidData, msg))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "windows")]
    #[test]
    fn dpapi_roundtrip_and_plain_pem_migration_on_windows() {
        let dir = std::env::temp_dir().join(format!(
            "fluxproxy_dpapi_unit_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let key_path = dir.join("test.key");
        let sample_pem = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQCtest\n-----END PRIVATE KEY-----\n";

        // 1. Writing encrypts with FLUX_DPAPI_V1: prefix and hides PEM header
        write_protected_key_bytes(&key_path, sample_pem.as_bytes()).unwrap();
        let disk_text = fs::read_to_string(&key_path).unwrap();
        assert!(disk_text.starts_with(DPAPI_PREFIX));
        assert!(!disk_text.contains("-----BEGIN"));

        // 2. Reading decrypts transparently back to exact original bytes
        let loaded = read_protected_key_string(&key_path).unwrap();
        assert_eq!(loaded.as_str(), sample_pem);

        // 3. Legacy plaintext PEM file is read cleanly and migrated in-place to DPAPI
        fs::write(&key_path, sample_pem.as_bytes()).unwrap();
        assert!(fs::read_to_string(&key_path).unwrap().starts_with("-----BEGIN"));
        let migrated_loaded = read_protected_key_string(&key_path).unwrap();
        assert_eq!(migrated_loaded.as_str(), sample_pem);
        let migrated_disk = fs::read_to_string(&key_path).unwrap();
        assert!(migrated_disk.starts_with(DPAPI_PREFIX));
        assert!(!migrated_disk.contains("-----BEGIN"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sec06_atomic_secure_file_overwrites_cleanly_and_leaves_no_tmp_artifacts() {
        let dir = std::env::temp_dir().join(format!(
            "fluxproxy_atomic_write_unit_{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();

        let target = dir.join("secret.key");
        write_atomic_secure_file(&target, b"first-secret-payload").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"first-secret-payload");

        write_atomic_secure_file(&target, b"second-secret-payload").unwrap();
        assert_eq!(fs::read(&target).unwrap(), b"second-secret-payload");

        write_protected_key_bytes(&target, b"third-secret-payload").unwrap();
        let loaded = read_protected_key_bytes(&target).unwrap();
        assert_eq!(&*loaded, b"third-secret-payload");
        let loaded_str = read_protected_key_string(&target).unwrap();
        assert_eq!(loaded_str.as_str(), "third-secret-payload");

        let leftovers: Vec<String> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(
            leftovers,
            vec!["secret.key".to_string()],
            "atomic write must clean up all .tmp files, found: {leftovers:?}"
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
