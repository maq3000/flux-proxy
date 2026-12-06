use bytes::Bytes;
use http_body_util::{BodyExt, LengthLimitError, Limited};

use crate::models::HeaderPair;
use crate::proxy::throttle::BandwidthPacer;

use super::super::{
    format_error_chain, MAX_CAPTURED_BODY_BYTES, MAX_CONTENT_ENCODING_LAYERS,
    ZSTD_SPAWN_BLOCKING_THRESHOLD_BYTES,
};

#[derive(Debug)]
pub(in crate::proxy::server) enum RequestBodyReadError {
    PayloadTooLarge(usize),
    Transport(String),
}

pub(in crate::proxy::server) async fn collect_request_body_limited<B>(
    body: B,
    max_bytes: usize,
) -> Result<Bytes, RequestBodyReadError>
where
    B: hyper::body::Body<Data = Bytes>,
    B::Error: Into<Box<dyn std::error::Error + Send + Sync>>,
{
    match Limited::new(body, max_bytes).collect().await {
        Ok(collected) => Ok(collected.to_bytes()),
        Err(err) => {
            if err.is::<LengthLimitError>() {
                Err(RequestBodyReadError::PayloadTooLarge(max_bytes))
            } else {
                Err(RequestBodyReadError::Transport(err.to_string()))
            }
        }
    }
}

#[derive(Debug)]
pub(in crate::proxy::server) enum ResponseBodyReadError {
    PayloadTooLarge { limit: usize, bytes_read: usize },
    Throttle { message: String, bytes_read: usize },
    Transport { message: String, bytes_read: usize },
}

pub(in crate::proxy::server) enum ResponseBodyCollectOutcome<B> {
    Complete {
        bytes: Bytes,
        trailers: Option<http::HeaderMap>,
    },
    Spilled {
        prefix: Vec<Bytes>,
        remaining: B,
    },
}

fn merge_trailers(dest: &mut Option<http::HeaderMap>, incoming: http::HeaderMap) {
    if incoming.is_empty() {
        return;
    }
    let map = dest.get_or_insert_with(http::HeaderMap::new);
    let mut current_name: Option<http::HeaderName> = None;
    for (name_opt, val) in incoming {
        if let Some(name) = name_opt {
            current_name = Some(name);
        }
        if let Some(ref name) = current_name {
            map.append(name.clone(), val);
        }
    }
}

pub(in crate::proxy::server) async fn collect_response_body_or_spill<B>(
    mut body: B,
    throttle: &crate::proxy::throttle::ThrottleEngine,
    max_bytes: usize,
    spill_threshold: Option<usize>,
) -> Result<ResponseBodyCollectOutcome<B>, ResponseBodyReadError>
where
    B: hyper::body::Body<Data = Bytes> + Unpin,
    B::Error: std::error::Error + Send + Sync + 'static,
{
    let use_throttle = throttle.get_config().download_bytes_per_sec().is_some()
        || throttle.is_offline();
    if spill_threshold.is_none() && !use_throttle {
        return match Limited::new(body, max_bytes).collect().await {
            Ok(collected) => {
                let trailers = collected.trailers().cloned().filter(|t| !t.is_empty());
                Ok(ResponseBodyCollectOutcome::Complete {
                    bytes: collected.to_bytes(),
                    trailers,
                })
            }
            Err(err) => {
                if err.is::<LengthLimitError>() {
                    Err(ResponseBodyReadError::PayloadTooLarge {
                        limit: max_bytes,
                        bytes_read: max_bytes,
                    })
                } else {
                    Err(ResponseBodyReadError::Transport {
                        message: format_error_chain(err.as_ref()),
                        bytes_read: 0,
                    })
                }
            }
        };
    }

    let mut collected: Vec<u8> = Vec::new();
    let mut prefix_chunks: Vec<Bytes> = Vec::new();
    let mut trailers: Option<http::HeaderMap> = None;
    let mut bytes_read: usize = 0;
    let mut pacer = BandwidthPacer::new();

    loop {
        match body.frame().await {
            Some(Ok(frame)) => match frame.into_data() {
                Ok(chunk) => {
                    if chunk.is_empty() {
                        continue;
                    }
                    if spill_threshold.is_none() && bytes_read.saturating_add(chunk.len()) > max_bytes
                    {
                        return Err(ResponseBodyReadError::PayloadTooLarge {
                            limit: max_bytes,
                            bytes_read,
                        });
                    }
                    if use_throttle {
                        if let Err(err) = pacer.pace(throttle, chunk.len(), true).await {
                            return Err(ResponseBodyReadError::Throttle {
                                message: err.to_string(),
                                bytes_read,
                            });
                        }
                    }
                    bytes_read = bytes_read.saturating_add(chunk.len());
                    if let Some(threshold) = spill_threshold {
                        prefix_chunks.push(chunk);
                        if bytes_read > threshold {
                            return Ok(ResponseBodyCollectOutcome::Spilled {
                                prefix: prefix_chunks,
                                remaining: body,
                            });
                        }
                    } else {
                        collected.extend_from_slice(&chunk);
                    }
                }
                Err(frame) => {
                    if let Ok(incoming_trailers) = frame.into_trailers() {
                        merge_trailers(&mut trailers, incoming_trailers);
                    }
                }
            },
            None => {
                if spill_threshold.is_some() {
                    if prefix_chunks.len() == 1 {
                        return Ok(ResponseBodyCollectOutcome::Complete {
                            bytes: prefix_chunks.into_iter().next().unwrap_or_default(),
                            trailers,
                        });
                    }
                    let mut flat = Vec::with_capacity(bytes_read);
                    for c in prefix_chunks {
                        flat.extend_from_slice(&c);
                    }
                    return Ok(ResponseBodyCollectOutcome::Complete {
                        bytes: Bytes::from(flat),
                        trailers,
                    });
                }
                return Ok(ResponseBodyCollectOutcome::Complete {
                    bytes: Bytes::from(collected),
                    trailers,
                });
            }
            Some(Err(err)) => {
                return Err(ResponseBodyReadError::Transport {
                    message: format_error_chain(&err),
                    bytes_read,
                });
            }
        }
    }
}

pub(in crate::proxy::server) async fn collect_response_body_limited<B>(
    body: B,
    throttle: &crate::proxy::throttle::ThrottleEngine,
    max_bytes: usize,
) -> Result<Bytes, ResponseBodyReadError>
where
    B: hyper::body::Body<Data = Bytes> + Unpin,
    B::Error: std::error::Error + Send + Sync + 'static,
{
    match collect_response_body_or_spill(body, throttle, max_bytes, None).await? {
        ResponseBodyCollectOutcome::Complete { bytes, .. } => Ok(bytes),
        ResponseBodyCollectOutcome::Spilled { .. } => unreachable!(),
    }
}

pub(in crate::proxy::server) struct BoundedSseSink {
    pub(in crate::proxy::server) buf: Vec<u8>,
    pub(in crate::proxy::server) total_written: usize,
    pub(in crate::proxy::server) max_total: usize,
}

impl BoundedSseSink {
    pub(in crate::proxy::server) fn new(max_total: usize) -> Self {
        Self {
            buf: Vec::new(),
            total_written: 0,
            max_total,
        }
    }

    pub(in crate::proxy::server) fn take_bytes(&mut self) -> Vec<u8> {
        self.total_written = 0;
        std::mem::take(&mut self.buf)
    }
}

impl std::io::Write for BoundedSseSink {
    fn write(&mut self, data: &[u8]) -> std::io::Result<usize> {
        if self.total_written.saturating_add(data.len()) > self.max_total {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                format!(
                    "SSE decompressed output exceeds limit of {} bytes",
                    self.max_total
                ),
            ));
        }
        self.total_written = self.total_written.saturating_add(data.len());
        self.buf.extend_from_slice(data);
        Ok(data.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

fn read_prefix_best_effort<R: std::io::Read>(mut reader: R, max_bytes: usize) -> Vec<u8> {
    let mut out = Vec::new();
    let mut chunk = [0u8; 4096];
    while out.len() < max_bytes {
        let need = (max_bytes - out.len()).min(chunk.len());
        match reader.read(&mut chunk[..need]) {
            Ok(0) => break,
            Ok(n) => out.extend_from_slice(&chunk[..n]),
            Err(err) if err.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    out
}

pub(in crate::proxy::server) fn decode_stream_preview_best_effort(
    encodings: &[String],
    raw_prefix: &[u8],
    max_bytes: usize,
) -> Vec<u8> {
    if raw_prefix.is_empty() || encodings.is_empty() || max_bytes == 0 {
        return raw_prefix.to_vec();
    }
    let mut current = raw_prefix.to_vec();
    let mut decoded_any = false;
    let mut peeled_layers = 0usize;

    for enc in encodings.iter().rev() {
        if peeled_layers >= MAX_CONTENT_ENCODING_LAYERS {
            break;
        }
        let enc_lower = enc.trim().to_ascii_lowercase();
        if enc_lower.is_empty() || enc_lower == "identity" {
            continue;
        }
        let next = match enc_lower.as_str() {
            "zstd" | "x-zstd" => match zstd::stream::read::Decoder::new(current.as_slice()) {
                Ok(dec) => read_prefix_best_effort(dec, max_bytes),
                Err(_) => break,
            },
            "gzip" | "x-gzip" => read_prefix_best_effort(
                flate2::read::GzDecoder::new(current.as_slice()),
                max_bytes,
            ),
            "deflate" => {
                let zlib = read_prefix_best_effort(
                    flate2::read::ZlibDecoder::new(current.as_slice()),
                    max_bytes,
                );
                if zlib.is_empty() {
                    read_prefix_best_effort(
                        flate2::read::DeflateDecoder::new(current.as_slice()),
                        max_bytes,
                    )
                } else {
                    zlib
                }
            }
            "br" => read_prefix_best_effort(
                brotli::Decompressor::new(current.as_slice(), 4096),
                max_bytes,
            ),
            _ => break,
        };
        if next.is_empty() {
            break;
        }
        current = next;
        decoded_any = true;
        peeled_layers += 1;
    }

    if decoded_any {
        current
    } else {
        raw_prefix.to_vec()
    }
}

pub(in crate::proxy::server) fn utf8_prefix_lossless(bytes: &[u8]) -> Option<String> {
    if bytes.is_empty() {
        return None;
    }
    match std::str::from_utf8(bytes) {
        Ok(s) => Some(s.to_owned()),
        Err(err) => {
            let valid_up_to = err.valid_up_to();
            if valid_up_to > 0 && err.error_len().is_none() {
                std::str::from_utf8(&bytes[..valid_up_to])
                    .ok()
                    .map(str::to_owned)
            } else {
                None
            }
        }
    }
}

pub(crate) fn extract_content_encoding_tokens(headers: &[HeaderPair]) -> Vec<String> {
    let mut tokens = Vec::new();
    for h in headers {
        if h.name.trim().eq_ignore_ascii_case("content-encoding") {
            for token in h.value.split(',') {
                let trimmed = token.trim();
                if !trimmed.is_empty() {
                    tokens.push(trimmed.to_string());
                }
            }
        }
    }
    tokens
}

pub(crate) fn has_zstd_content_encoding(headers: &[HeaderPair]) -> bool {
    extract_content_encoding_tokens(headers)
        .iter()
        .any(|token| token.eq_ignore_ascii_case("zstd") || token.eq_ignore_ascii_case("x-zstd"))
}

pub(crate) const MAX_ZSTD_DECOMPRESSED_BYTES: u64 = MAX_CAPTURED_BODY_BYTES as u64;

pub(crate) fn decode_zstd_bounded(input: &[u8], max_bytes: u64) -> Result<Vec<u8>, std::io::Error> {
    use std::io::Read;

    let decoder = zstd::stream::read::Decoder::new(input)?;
    let mut out = Vec::new();
    decoder
        .take(max_bytes.saturating_add(1))
        .read_to_end(&mut out)?;
    if (out.len() as u64) > max_bytes {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("zstd decompressed payload exceeds limit of {max_bytes} bytes"),
        ));
    }
    Ok(out)
}

pub(in crate::proxy::server) fn decode_single_layer_bounded(
    encoding: &str,
    input: &[u8],
    max_bytes: u64,
) -> Result<Vec<u8>, std::io::Error> {
    use std::io::Read;

    let enc_lower = encoding.trim().to_ascii_lowercase();
    let mut out = Vec::new();
    match enc_lower.as_str() {
        "zstd" | "x-zstd" => return decode_zstd_bounded(input, max_bytes),
        "gzip" | "x-gzip" => {
            let decoder = flate2::read::GzDecoder::new(input);
            decoder
                .take(max_bytes.saturating_add(1))
                .read_to_end(&mut out)?;
        }
        "deflate" => {
            let zlib_res = {
                let mut tmp = Vec::new();
                flate2::read::ZlibDecoder::new(input)
                    .take(max_bytes.saturating_add(1))
                    .read_to_end(&mut tmp)
                    .map(|_| tmp)
            };
            match zlib_res {
                Ok(tmp) => out = tmp,
                Err(_) => {
                    flate2::read::DeflateDecoder::new(input)
                        .take(max_bytes.saturating_add(1))
                        .read_to_end(&mut out)?;
                }
            }
        }
        "br" => {
            let decoder = brotli::Decompressor::new(input, 4096);
            decoder
                .take(max_bytes.saturating_add(1))
                .read_to_end(&mut out)?;
        }
        other => {
            return Err(std::io::Error::new(
                std::io::ErrorKind::Unsupported,
                format!("unsupported Content-Encoding '{other}'"),
            ));
        }
    }

    if (out.len() as u64) > max_bytes {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            format!("{enc_lower} decompressed payload exceeds limit of {max_bytes} bytes"),
        ));
    }
    Ok(out)
}

pub(crate) struct ContentEncodingDecodeResult {
    pub body: Bytes,
    pub decoded_any: bool,
    pub remaining_encodings: Vec<String>,
}

pub(crate) async fn maybe_decompress_content_encodings(
    headers: &[HeaderPair],
    body: Bytes,
) -> ContentEncodingDecodeResult {
    let mut remaining = extract_content_encoding_tokens(headers);
    if remaining.is_empty() {
        return ContentEncodingDecodeResult {
            body,
            decoded_any: false,
            remaining_encodings: remaining,
        };
    }

    if body.is_empty() {
        remaining.retain(|t| !t.eq_ignore_ascii_case("identity"));
        return ContentEncodingDecodeResult {
            body,
            decoded_any: false,
            remaining_encodings: remaining,
        };
    }

    let mut current = body;
    let mut decoded_any = false;
    let mut peeled_layers = 0usize;

    while let Some(outer) = remaining.last().cloned() {
        if peeled_layers >= MAX_CONTENT_ENCODING_LAYERS {
            tracing::warn!(
                "Reached max Content-Encoding decompression depth ({MAX_CONTENT_ENCODING_LAYERS}); preserving remaining encodings: {:?}",
                remaining
            );
            break;
        }
        let outer_lower = outer.to_ascii_lowercase();
        if outer_lower == "identity" {
            remaining.pop();
            continue;
        }
        if !matches!(
            outer_lower.as_str(),
            "zstd" | "x-zstd" | "gzip" | "x-gzip" | "deflate" | "br"
        ) {
            break;
        }

        let decode_res = if current.len() > ZSTD_SPAWN_BLOCKING_THRESHOLD_BYTES {
            let payload_for_task = current.clone();
            let enc_owned = outer_lower.clone();
            match tokio::task::spawn_blocking(move || {
                decode_single_layer_bounded(
                    &enc_owned,
                    payload_for_task.as_ref(),
                    MAX_ZSTD_DECOMPRESSED_BYTES,
                )
            })
            .await
            {
                Ok(res) => res,
                Err(join_err) => {
                    tracing::warn!(
                        "Content-Encoding '{outer}' spawn_blocking task failed ({} bytes): {join_err}",
                        current.len()
                    );
                    break;
                }
            }
        } else {
            decode_single_layer_bounded(
                &outer_lower,
                current.as_ref(),
                MAX_ZSTD_DECOMPRESSED_BYTES,
            )
        };

        match decode_res {
            Ok(decoded) => {
                current = Bytes::from(decoded);
                remaining.pop();
                decoded_any = true;
                peeled_layers += 1;
            }
            Err(err) => {
                tracing::warn!(
                    "Failed to decompress Content-Encoding '{outer}' ({} bytes): {err}",
                    current.len()
                );
                break;
            }
        }
    }

    ContentEncodingDecodeResult {
        body: current,
        decoded_any,
        remaining_encodings: remaining,
    }
}

#[allow(dead_code)]
pub(crate) async fn maybe_decompress_zstd(headers: &[HeaderPair], body: Bytes) -> (Bytes, bool) {
    if !has_zstd_content_encoding(headers) {
        return (body, false);
    }
    let res = maybe_decompress_content_encodings(headers, body).await;
    let all_decoded = res.remaining_encodings.is_empty();
    (res.body, res.decoded_any || all_decoded)
}
