use std::sync::OnceLock;

use base64::Engine as _;
use regex::Regex;

use crate::models::{HeaderPair, SanitizationOptions, SessionDetail, SseEventRecord};

use super::har::url_decode_component;
use super::raw::{decode_detail_body_bytes, find_header_value};

pub(super) const BUILTIN_REDACTED_AUTH_HEADERS: &[&str] = &[
    "authorization",
    "proxy-authorization",
    "cookie",
    "set-cookie",
    "x-api-key",
    "x-auth-token",
    "sec-websocket-protocol",
    "x-csrf-token",
    "x-amz-security-token",
];

pub(super) fn normalize_sensitive_key(raw: &str) -> String {
    raw.trim()
        .chars()
        .filter(|&c| c != '_' && c != '-')
        .map(|c| c.to_ascii_lowercase())
        .collect()
}

pub(super) fn normalize_sanitization_tokens(items: &[String]) -> Vec<String> {
    items
        .iter()
        .map(|s| s.trim().to_ascii_lowercase())
        .filter(|s| !s.is_empty())
        .collect()
}

pub(super) fn normalize_sanitization_keys(items: &[String]) -> Vec<String> {
    items
        .iter()
        .map(|s| normalize_sensitive_key(s))
        .filter(|s| !s.is_empty())
        .collect()
}

pub(super) fn bearer_token_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"(?i)\bBearer\s+[A-Za-z0-9\-._~+/]+=*")
            .expect("valid bearer regex")
    })
}

pub(super) fn jwt_token_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r"\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*")
            .expect("valid jwt regex")
    })
}

pub(super) fn redact_bearer_and_jwt_in_text(text: &str, replacement: &str) -> Option<String> {
    if text.is_empty() {
        return None;
    }
    let after_bearer = bearer_token_regex()
        .replace_all(text, format!("Bearer {replacement}").as_str())
        .into_owned();
    let after_jwt = jwt_token_regex()
        .replace_all(&after_bearer, replacement)
        .into_owned();
    if after_jwt != text {
        Some(after_jwt)
    } else {
        None
    }
}

pub(super) fn sanitize_url_component_replacement(replacement: &str) -> String {
    let mut out = String::with_capacity(replacement.len());
    for ch in replacement.chars() {
        match ch {
            '\r' | '\n' | '\0' => {}
            '%' => out.push_str("%25"),
            '&' => out.push_str("%26"),
            '=' => out.push_str("%3D"),
            '#' => out.push_str("%23"),
            '+' => out.push_str("%2B"),
            _ => out.push(ch),
        }
    }
    out
}

pub(super) fn redact_headers_in_place(
    headers: &mut [HeaderPair],
    redact_auth_headers: bool,
    custom_headers_lower: &[String],
    redact_string_tokens: bool,
    replacement: &str,
) {
    for h in headers.iter_mut() {
        let lower_name = h.name.trim().to_ascii_lowercase();
        let is_builtin = redact_auth_headers
            && BUILTIN_REDACTED_AUTH_HEADERS
                .iter()
                .any(|&builtin| builtin == lower_name);
        let is_custom = custom_headers_lower.iter().any(|c| c == &lower_name);
        if is_builtin || is_custom {
            h.value = replacement.to_string();
            h.raw_bytes_b64 = None;
        } else if redact_string_tokens {
            if let Some(redacted) = redact_bearer_and_jwt_in_text(&h.value, replacement) {
                h.value = redacted;
                h.raw_bytes_b64 = None;
            }
        }
    }
}

pub(super) fn mask_sensitive_json_value(
    value: &mut serde_json::Value,
    mask_keys_normalized: &[String],
    replacement: &str,
    redact_string_tokens: bool,
) -> bool {
    match value {
        serde_json::Value::Object(map) => {
            let mut modified = false;
            for (k, v) in map.iter_mut() {
                let k_norm = normalize_sensitive_key(k);
                if mask_keys_normalized.iter().any(|mk| mk == &k_norm) {
                    *v = serde_json::Value::String(replacement.to_string());
                    modified = true;
                } else if mask_sensitive_json_value(
                    v,
                    mask_keys_normalized,
                    replacement,
                    redact_string_tokens,
                ) {
                    modified = true;
                }
            }
            modified
        }
        serde_json::Value::Array(arr) => {
            let mut modified = false;
            for item in arr.iter_mut() {
                if mask_sensitive_json_value(
                    item,
                    mask_keys_normalized,
                    replacement,
                    redact_string_tokens,
                ) {
                    modified = true;
                }
            }
            modified
        }
        serde_json::Value::String(s) if redact_string_tokens => {
            if let Some(updated) = redact_bearer_and_jwt_in_text(s, replacement) {
                *s = updated;
                true
            } else {
                false
            }
        }
        _ => false,
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum JsonSanitizeOutcome {
    NotJson,
    Unchanged,
    Modified(String),
}

pub(super) fn sanitize_json_text_outcome(
    text: &str,
    mask_keys_normalized: &[String],
    replacement: &str,
    redact_string_tokens: bool,
) -> JsonSanitizeOutcome {
    let Ok(mut parsed) = serde_json::from_str::<serde_json::Value>(text) else {
        return JsonSanitizeOutcome::NotJson;
    };
    if !mask_sensitive_json_value(
        &mut parsed,
        mask_keys_normalized,
        replacement,
        redact_string_tokens,
    ) {
        return JsonSanitizeOutcome::Unchanged;
    }
    let serialized = if text.contains('\n') {
        serde_json::to_string_pretty(&parsed).ok()
    } else {
        serde_json::to_string(&parsed).ok()
    };
    match serialized {
        Some(s) => JsonSanitizeOutcome::Modified(s),
        None => JsonSanitizeOutcome::Unchanged,
    }
}

pub(super) fn sanitize_ndjson_text_outcome(
    text: &str,
    is_ndjson_ct: bool,
    mask_keys_normalized: &[String],
    replacement: &str,
    redact_string_tokens: bool,
) -> JsonSanitizeOutcome {
    if !text.contains('\n') && !is_ndjson_ct {
        return JsonSanitizeOutcome::NotJson;
    }
    let mut out = String::with_capacity(text.len());
    let mut non_empty_lines = 0usize;
    let mut any_modified = false;

    for segment in text.split_inclusive('\n') {
        let (line_no_lf, has_lf) = match segment.strip_suffix('\n') {
            Some(s) => (s, true),
            None => (segment, false),
        };
        let (line_clean, has_cr) = match line_no_lf.strip_suffix('\r') {
            Some(s) => (s, true),
            None => (line_no_lf, false),
        };
        let trimmed_line = line_clean.trim();
        if trimmed_line.is_empty() {
            out.push_str(segment);
            continue;
        }
        non_empty_lines += 1;
        let Ok(mut val) = serde_json::from_str::<serde_json::Value>(trimmed_line) else {
            return JsonSanitizeOutcome::NotJson;
        };
        if mask_sensitive_json_value(
            &mut val,
            mask_keys_normalized,
            replacement,
            redact_string_tokens,
        ) {
            if let Ok(compact) = serde_json::to_string(&val) {
                out.push_str(&compact);
                if has_cr {
                    out.push('\r');
                }
                if has_lf {
                    out.push('\n');
                }
                any_modified = true;
                continue;
            }
        }
        out.push_str(segment);
    }

    let min_lines = if is_ndjson_ct { 1 } else { 2 };
    if non_empty_lines < min_lines {
        return JsonSanitizeOutcome::NotJson;
    }
    if any_modified {
        JsonSanitizeOutcome::Modified(out)
    } else {
        JsonSanitizeOutcome::Unchanged
    }
}

fn xml_local_name(raw_name: &str) -> &str {
    raw_name
        .trim()
        .rsplit_once(':')
        .map_or(raw_name.trim(), |(_, local)| local)
}

fn parse_xml_tag_attributes(tag_inner: &str) -> (String, Vec<(String, usize, usize, String)>) {
    let bytes = tag_inner.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;
    while i < len && bytes[i].is_ascii_whitespace() {
        i += 1;
    }
    let name_start = i;
    while i < len && !bytes[i].is_ascii_whitespace() && bytes[i] != b'/' && bytes[i] != b'>' {
        i += 1;
    }
    let tag_name = tag_inner[name_start..i].to_string();
    let mut attrs = Vec::new();

    while i < len {
        while i < len && (bytes[i].is_ascii_whitespace() || bytes[i] == b'/') {
            i += 1;
        }
        if i >= len || bytes[i] == b'>' {
            break;
        }
        let attr_start = i;
        while i < len
            && !bytes[i].is_ascii_whitespace()
            && bytes[i] != b'='
            && bytes[i] != b'/'
            && bytes[i] != b'>'
        {
            i += 1;
        }
        let attr_name = &tag_inner[attr_start..i];
        while i < len && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        if i < len && bytes[i] == b'=' {
            i += 1;
            while i < len && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if i < len && (bytes[i] == b'"' || bytes[i] == b'\'') {
                let quote = bytes[i];
                i += 1;
                let val_start = i;
                while i < len && bytes[i] != quote {
                    i += 1;
                }
                let val_end = i;
                if i < len && bytes[i] == quote {
                    i += 1;
                }
                attrs.push((
                    attr_name.to_string(),
                    val_start,
                    val_end,
                    tag_inner[val_start..val_end].to_string(),
                ));
            } else {
                let val_start = i;
                while i < len
                    && !bytes[i].is_ascii_whitespace()
                    && bytes[i] != b'/'
                    && bytes[i] != b'>'
                {
                    i += 1;
                }
                let val_end = i;
                attrs.push((
                    attr_name.to_string(),
                    val_start,
                    val_end,
                    tag_inner[val_start..val_end].to_string(),
                ));
            }
        }
    }

    (tag_name, attrs)
}

fn find_tag_closing_gt(text: &str, start_after_lt: usize) -> Option<usize> {
    let bytes = text.as_bytes();
    let mut i = start_after_lt;
    let mut quote: Option<u8> = None;
    while i < bytes.len() {
        let b = bytes[i];
        match quote {
            Some(q) => {
                if b == q {
                    quote = None;
                }
            }
            None => {
                if b == b'"' || b == b'\'' {
                    quote = Some(b);
                } else if b == b'>' {
                    return Some(i);
                }
            }
        }
        i += 1;
    }
    None
}

fn match_closing_xml_tag(rest: &str, expected_tag_name: &str) -> Option<usize> {
    let after_open = rest.strip_prefix("</")?;
    let expected_local = xml_local_name(expected_tag_name);
    let gt_rel = after_open.find('>')?;
    let close_name = after_open[..gt_rel].trim();
    if close_name.eq_ignore_ascii_case(expected_tag_name)
        || xml_local_name(close_name).eq_ignore_ascii_case(expected_local)
    {
        Some(2 + gt_rel + 1)
    } else {
        None
    }
}

pub(super) fn sanitize_xml_html_text(
    text: &str,
    mask_keys_normalized: &[String],
    replacement: &str,
    redact_string_tokens: bool,
) -> Option<String> {
    if text.trim().is_empty() || (mask_keys_normalized.is_empty() && !redact_string_tokens) {
        return None;
    }

    let mut out = String::with_capacity(text.len());
    let mut modified = false;
    let mut cursor = 0usize;
    let password_key_enabled = mask_keys_normalized.iter().any(|k| k == "password");

    while cursor < text.len() {
        let Some(rel_lt) = text[cursor..].find('<') else {
            out.push_str(&text[cursor..]);
            break;
        };
        let lt_pos = cursor + rel_lt;
        out.push_str(&text[cursor..lt_pos]);
        let rest = &text[lt_pos..];

        if rest.starts_with("<!--") {
            let end = rest.find("-->").map_or(text.len(), |p| lt_pos + p + 3);
            out.push_str(&text[lt_pos..end]);
            cursor = end;
            continue;
        }
        if rest.starts_with("<![CDATA[") {
            let end = rest.find("]]>").map_or(text.len(), |p| lt_pos + p + 3);
            out.push_str(&text[lt_pos..end]);
            cursor = end;
            continue;
        }

        let Some(gt_pos) = find_tag_closing_gt(text, lt_pos + 1) else {
            out.push_str(&text[lt_pos..]);
            break;
        };
        let tag_inner = &text[lt_pos + 1..gt_pos];
        let trimmed_inner = tag_inner.trim();
        if trimmed_inner.starts_with('/')
            || trimmed_inner.starts_with('?')
            || trimmed_inner.starts_with('!')
        {
            out.push_str(&text[lt_pos..=gt_pos]);
            cursor = gt_pos + 1;
            continue;
        }

        let is_self_closing = trimmed_inner.ends_with('/');
        let (tag_name, attrs) = parse_xml_tag_attributes(tag_inner);
        let tag_local = xml_local_name(&tag_name).to_ascii_lowercase();

        let mut replace_ranges: Vec<(usize, usize)> = Vec::new();
        if !mask_keys_normalized.is_empty() {
            for (attr_name, vs, ve, _) in &attrs {
                let norm_attr = normalize_sensitive_key(xml_local_name(attr_name));
                if mask_keys_normalized.iter().any(|mk| mk == &norm_attr) {
                    replace_ranges.push((*vs, *ve));
                }
            }
            if tag_local == "input" {
                let is_sensitive_input = attrs.iter().any(|(name, _, _, val)| {
                    (name.eq_ignore_ascii_case("name") || name.eq_ignore_ascii_case("id"))
                        && mask_keys_normalized
                            .iter()
                            .any(|mk| mk == &normalize_sensitive_key(val))
                }) || (password_key_enabled
                    && attrs.iter().any(|(name, _, _, val)| {
                        name.eq_ignore_ascii_case("type") && val.trim().eq_ignore_ascii_case("password")
                    }));
                if is_sensitive_input {
                    for (attr_name, vs, ve, _) in &attrs {
                        if attr_name.eq_ignore_ascii_case("value") {
                            replace_ranges.push((*vs, *ve));
                        }
                    }
                }
            } else if tag_local == "meta" {
                let is_sensitive_meta = attrs.iter().any(|(name, _, _, val)| {
                    (name.eq_ignore_ascii_case("name") || name.eq_ignore_ascii_case("property"))
                        && mask_keys_normalized
                            .iter()
                            .any(|mk| mk == &normalize_sensitive_key(val))
                });
                if is_sensitive_meta {
                    for (attr_name, vs, ve, _) in &attrs {
                        if attr_name.eq_ignore_ascii_case("content") {
                            replace_ranges.push((*vs, *ve));
                        }
                    }
                }
            }
        }

        replace_ranges.sort_unstable_by_key(|r| r.0);
        replace_ranges.dedup();
        out.push('<');
        if replace_ranges.is_empty() {
            out.push_str(tag_inner);
        } else {
            let mut inner_cursor = 0usize;
            for (vs, ve) in replace_ranges {
                if vs >= inner_cursor && ve <= tag_inner.len() {
                    out.push_str(&tag_inner[inner_cursor..vs]);
                    if &tag_inner[vs..ve] != replacement {
                        modified = true;
                    }
                    out.push_str(replacement);
                    inner_cursor = ve;
                }
            }
            out.push_str(&tag_inner[inner_cursor..]);
        }
        out.push('>');
        cursor = gt_pos + 1;

        if !is_self_closing
            && !tag_name.is_empty()
            && mask_keys_normalized
                .iter()
                .any(|mk| mk == &normalize_sensitive_key(&tag_local))
        {
            let body_rest = &text[cursor..];
            let cdata_ws_len = body_rest.len() - body_rest.trim_start().len();
            if let Some(after_ws) = body_rest[cdata_ws_len..].strip_prefix("<![CDATA[") {
                if let Some(cdata_end) = after_ws.find("]]>") {
                    let after_cdata = &after_ws[cdata_end + 3..];
                    let ws_len = after_cdata.len() - after_cdata.trim_start().len();
                    if let Some(close_len) =
                        match_closing_xml_tag(&after_cdata[ws_len..], &tag_name)
                    {
                        let inner_cdata = &after_ws[..cdata_end];
                        if inner_cdata != replacement {
                            modified = true;
                        }
                        out.push_str(&body_rest[..cdata_ws_len]);
                        out.push_str("<![CDATA[");
                        out.push_str(replacement);
                        out.push_str("]]>");
                        out.push_str(&after_cdata[..ws_len + close_len]);
                        cursor += cdata_ws_len + "<![CDATA[".len() + cdata_end + 3 + ws_len + close_len;
                        continue;
                    }
                }
            }

            if let Some(next_lt_rel) = body_rest.find('<') {
                if let Some(close_len) =
                    match_closing_xml_tag(&body_rest[next_lt_rel..], &tag_name)
                {
                    let inner_val = &body_rest[..next_lt_rel];
                    if !inner_val.trim().is_empty() {
                        if inner_val != replacement {
                            modified = true;
                        }
                        out.push_str(replacement);
                        out.push_str(&body_rest[next_lt_rel..next_lt_rel + close_len]);
                        cursor += next_lt_rel + close_len;
                        continue;
                    }
                }
            }
        }
    }

    if redact_string_tokens {
        if let Some(token_redacted) = redact_bearer_and_jwt_in_text(&out, replacement) {
            return Some(token_redacted);
        }
    }

    if modified {
        Some(out)
    } else {
        None
    }
}

fn plaintext_kv_regex() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(
            r#"(?m)(^|[\s,;(&{\[])(?:(["'])([A-Za-z0-9_.\-]{1,64})(["'])|([A-Za-z0-9_.\-]{1,64}))(\s*[:=]\s*)(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s,;)}\]&\r\n]+))"#,
        )
        .expect("valid plaintext kv regex")
    })
}

pub(super) fn sanitize_plaintext_key_values(
    text: &str,
    mask_keys_normalized: &[String],
    replacement: &str,
    redact_string_tokens: bool,
) -> Option<String> {
    if text.trim().is_empty() || (mask_keys_normalized.is_empty() && !redact_string_tokens) {
        return None;
    }

    let mut kv_modified = false;
    let after_kv = if mask_keys_normalized.is_empty() {
        text.to_string()
    } else {
        plaintext_kv_regex()
            .replace_all(text, |caps: &regex::Captures<'_>| {
                let full_match = caps.get(0).map_or("", |m| m.as_str());
                let lead = caps.get(1).map_or("", |m| m.as_str());
                let key_str = if let (Some(q1), Some(k), Some(q2)) =
                    (caps.get(2), caps.get(3), caps.get(4))
                {
                    if q1.as_str() != q2.as_str() {
                        return full_match.to_string();
                    }
                    k.as_str()
                } else if let Some(k) = caps.get(5) {
                    k.as_str()
                } else {
                    return full_match.to_string();
                };

                let norm_key = normalize_sensitive_key(key_str);
                if !mask_keys_normalized.iter().any(|mk| mk == &norm_key) {
                    return full_match.to_string();
                }

                let sep = caps.get(6).map_or("=", |m| m.as_str());
                let key_rendered = if let Some(q1) = caps.get(2) {
                    format!("{}{}{}", q1.as_str(), key_str, q1.as_str())
                } else {
                    key_str.to_string()
                };
                let val_rendered = if let Some(v) = caps.get(7) {
                    if v.as_str() == replacement {
                        return full_match.to_string();
                    }
                    format!("\"{replacement}\"")
                } else if let Some(v) = caps.get(8) {
                    if v.as_str() == replacement {
                        return full_match.to_string();
                    }
                    format!("'{replacement}'")
                } else if let Some(v) = caps.get(9) {
                    if v.as_str() == replacement {
                        return full_match.to_string();
                    }
                    replacement.to_string()
                } else {
                    return full_match.to_string();
                };

                kv_modified = true;
                format!("{lead}{key_rendered}{sep}{val_rendered}")
            })
            .into_owned()
    };

    if redact_string_tokens {
        if let Some(after_tok) = redact_bearer_and_jwt_in_text(&after_kv, replacement) {
            return Some(after_tok);
        }
    }

    if kv_modified {
        Some(after_kv)
    } else {
        None
    }
}

pub(super) fn is_likely_urlencoded_form(text: &str) -> bool {
    let trimmed = text.trim();
    if trimmed.is_empty()
        || trimmed.starts_with('{')
        || trimmed.starts_with('[')
        || trimmed.starts_with('<')
        || !trimmed.contains('=')
    {
        return false;
    }
    trimmed.split('&').all(|seg| {
        let seg_clean = seg.trim_matches(|c| c == '\r' || c == '\n');
        if seg_clean.is_empty() {
            return true;
        }
        match seg_clean.split_once('=') {
            Some((k, v)) => {
                let k_clean = k.trim_matches(|c| c == '\r' || c == '\n');
                let v_clean = v.trim_matches(|c| c == '\r' || c == '\n');
                !k_clean.trim().is_empty()
                    && !k_clean.chars().any(char::is_whitespace)
                    && !v_clean.chars().any(char::is_whitespace)
            }
            None => !seg_clean.chars().any(char::is_whitespace),
        }
    })
}

pub(super) fn sanitize_urlencoded_text(
    text: &str,
    mask_keys_normalized: &[String],
    replacement: &str,
) -> Option<String> {
    if text.is_empty() {
        return None;
    }
    let safe_rep = sanitize_url_component_replacement(replacement);
    let mut modified = false;
    let mut parts: Vec<String> = Vec::new();
    for seg in text.split('&') {
        if let Some((raw_k, raw_v)) = seg.split_once('=') {
            let leading_ws: String = raw_k
                .chars()
                .take_while(|&c| c == '\r' || c == '\n')
                .collect();
            let k_clean = &raw_k[leading_ws.len()..];
            let decoded_norm = normalize_sensitive_key(&url_decode_component(k_clean));
            if mask_keys_normalized.iter().any(|mk| mk == &decoded_norm) {
                let trailing_ws_len = raw_v
                    .bytes()
                    .rev()
                    .take_while(|&b| b == b'\r' || b == b'\n')
                    .count();
                let trailing_ws = &raw_v[raw_v.len() - trailing_ws_len..];
                parts.push(format!("{raw_k}={safe_rep}{trailing_ws}"));
                modified = true;
                continue;
            }
        }
        parts.push(seg.to_string());
    }
    if modified {
        Some(parts.join("&"))
    } else {
        None
    }
}

pub(super) fn extract_multipart_boundary(content_type: &str) -> Option<String> {
    let mut parts = content_type.split(';');
    let media_type = parts.next()?.trim().to_ascii_lowercase();
    if !media_type.starts_with("multipart/") {
        return None;
    }
    for param in parts {
        let p = param.trim();
        if let Some((k, v)) = p.split_once('=') {
            if k.trim().eq_ignore_ascii_case("boundary") {
                let unquoted = v.trim().trim_matches('"').trim();
                if !unquoted.is_empty() {
                    return Some(unquoted.to_string());
                }
            }
        }
    }
    None
}

fn extract_multipart_disposition_name(headers_str: &str) -> Option<String> {
    for line in headers_str.lines() {
        let trimmed = line.trim_end_matches('\r');
        if let Some((hname, hval)) = trimmed.split_once(':') {
            if hname.trim().eq_ignore_ascii_case("content-disposition") {
                for param in hval.split(';').skip(1) {
                    if let Some((pk, pv)) = param.trim().split_once('=') {
                        if pk.trim().eq_ignore_ascii_case("name") {
                            let val = pv.trim().trim_matches('"').trim();
                            if !val.is_empty() {
                                return Some(val.to_string());
                            }
                        }
                    }
                }
            }
        }
    }
    None
}

fn extract_multipart_part_content_type(headers_str: &str) -> Option<String> {
    for line in headers_str.lines() {
        let trimmed = line.trim_end_matches('\r');
        if let Some((hname, hval)) = trimmed.split_once(':') {
            if hname.trim().eq_ignore_ascii_case("content-type") {
                let ct = hval.trim();
                if !ct.is_empty() {
                    return Some(ct.to_string());
                }
            }
        }
    }
    None
}

fn match_boundary_delimiter(
    buf: &[u8],
    dash_pos: usize,
    dash_boundary: &[u8],
) -> Option<(usize, bool)> {
    let rest = buf.get(dash_pos..)?;
    if !rest.starts_with(dash_boundary) {
        return None;
    }
    let mut cursor = dash_pos + dash_boundary.len();
    if buf.get(cursor..).is_some_and(|s| s.starts_with(b"--")) {
        cursor += 2;
        return Some((cursor, true));
    }
    while buf
        .get(cursor)
        .is_some_and(|&b| b == b' ' || b == b'\t')
    {
        cursor += 1;
    }
    if buf.get(cursor..).is_some_and(|s| s.starts_with(b"\r\n")) {
        Some((cursor + 2, false))
    } else if buf.get(cursor).is_some_and(|&b| b == b'\n') {
        Some((cursor + 1, false))
    } else {
        None
    }
}

fn find_first_boundary(buf: &[u8], dash_boundary: &[u8]) -> Option<(usize, bool)> {
    if let Some((after, is_close)) = match_boundary_delimiter(buf, 0, dash_boundary) {
        return Some((after, is_close));
    }
    let mut idx = 0;
    while idx < buf.len() {
        if buf[idx] == b'\n' {
            if let Some((after, is_close)) = match_boundary_delimiter(buf, idx + 1, dash_boundary)
            {
                return Some((after, is_close));
            }
        }
        idx += 1;
    }
    None
}

fn find_next_boundary(
    buf: &[u8],
    body_start: usize,
    dash_boundary: &[u8],
) -> Option<(usize, usize, bool)> {
    if let Some((after, is_close)) = match_boundary_delimiter(buf, body_start, dash_boundary) {
        return Some((body_start, after, is_close));
    }
    let mut idx = body_start;
    while idx < buf.len() {
        if buf[idx] == b'\n' {
            let body_end = if idx > body_start && buf[idx - 1] == b'\r' {
                idx - 1
            } else {
                idx
            };
            if let Some((after, is_close)) = match_boundary_delimiter(buf, idx + 1, dash_boundary)
            {
                return Some((body_end, after, is_close));
            }
        }
        idx += 1;
    }
    None
}

fn find_part_header_separator(part: &[u8]) -> Option<(usize, usize)> {
    let mut i = 0;
    while i < part.len() {
        if part[i..].starts_with(b"\r\n\r\n") {
            return Some((i, i + 4));
        }
        if part[i..].starts_with(b"\n\n") {
            return Some((i, i + 2));
        }
        i += 1;
    }
    None
}

pub(super) fn sanitize_multipart_bytes(
    raw: &[u8],
    content_type_hint: &str,
    mask_keys_normalized: &[String],
    replacement: &str,
    redact_string_tokens: bool,
    depth: usize,
) -> Option<Vec<u8>> {
    if depth >= 4 || raw.is_empty() || (mask_keys_normalized.is_empty() && !redact_string_tokens) {
        return None;
    }
    let boundary = extract_multipart_boundary(content_type_hint)?;
    let dash_boundary = format!("--{boundary}").into_bytes();

    let (mut part_start, mut is_closing) = find_first_boundary(raw, &dash_boundary)?;
    if is_closing {
        return None;
    }

    let mut out = Vec::with_capacity(raw.len());
    let mut copied_until = 0usize;
    let mut modified = false;

    while let Some((body_end_abs, next_part_start, next_closing)) =
        find_next_boundary(raw, part_start, &dash_boundary)
    {
        let part_slice = &raw[part_start..body_end_abs];
        if let Some((hdr_end_rel, body_start_rel)) = find_part_header_separator(part_slice) {
            let hdr_bytes = &part_slice[..hdr_end_rel];
            let body_slice = &part_slice[body_start_rel..];
            let body_abs_start = part_start + body_start_rel;

            let headers_str = String::from_utf8_lossy(hdr_bytes);
            let field_name = extract_multipart_disposition_name(&headers_str);
            let part_ct = extract_multipart_part_content_type(&headers_str);

            let key_matched = field_name
                .as_deref()
                .map(normalize_sensitive_key)
                .is_some_and(|norm| mask_keys_normalized.iter().any(|mk| mk == &norm));

            let replacement_bytes: Option<Vec<u8>> = if key_matched {
                if body_slice != replacement.as_bytes() {
                    Some(replacement.as_bytes().to_vec())
                } else {
                    None
                }
            } else if let Some(nested_ct) = part_ct
                .as_deref()
                .filter(|ct| ct.to_ascii_lowercase().contains("multipart/"))
            {
                sanitize_multipart_bytes(
                    body_slice,
                    nested_ct,
                    mask_keys_normalized,
                    replacement,
                    redact_string_tokens,
                    depth + 1,
                )
            } else if let Ok(part_text) = std::str::from_utf8(body_slice) {
                sanitize_body_payload_with_depth(
                    part_text,
                    part_ct.as_deref(),
                    mask_keys_normalized,
                    replacement,
                    redact_string_tokens,
                    depth + 1,
                )
                .map(|s| s.into_bytes())
            } else {
                None
            };

            if let Some(new_body) = replacement_bytes {
                out.extend_from_slice(&raw[copied_until..body_abs_start]);
                out.extend_from_slice(&new_body);
                copied_until = body_end_abs;
                modified = true;
            }
        }

        part_start = next_part_start;
        is_closing = next_closing;
        if is_closing {
            break;
        }
    }

    if !modified {
        return None;
    }
    out.extend_from_slice(&raw[copied_until..]);
    Some(out)
}

fn sanitize_body_payload_with_depth(
    text: &str,
    content_type_hint: Option<&str>,
    mask_keys_normalized: &[String],
    replacement: &str,
    redact_string_tokens: bool,
    depth: usize,
) -> Option<String> {
    if (mask_keys_normalized.is_empty() && !redact_string_tokens) || text.trim().is_empty() {
        return None;
    }
    let trimmed = text.trim_start();
    let ct_lower = content_type_hint.unwrap_or("").to_ascii_lowercase();

    if ct_lower.contains("multipart/") {
        if let Some(ct_raw) = content_type_hint {
            if let Some(sanitized_bytes) = sanitize_multipart_bytes(
                text.as_bytes(),
                ct_raw,
                mask_keys_normalized,
                replacement,
                redact_string_tokens,
                depth,
            ) {
                if let Ok(utf8) = String::from_utf8(sanitized_bytes) {
                    return Some(utf8);
                }
            }
        }
    }

    let is_json_hint =
        ct_lower.contains("json") || trimmed.starts_with('{') || trimmed.starts_with('[');

    if is_json_hint {
        match sanitize_json_text_outcome(
            text,
            mask_keys_normalized,
            replacement,
            redact_string_tokens,
        ) {
            JsonSanitizeOutcome::Modified(updated) => return Some(updated),
            JsonSanitizeOutcome::Unchanged => return None,
            JsonSanitizeOutcome::NotJson => {}
        }

        let is_ndjson_ct = ct_lower.contains("ndjson") || ct_lower.contains("jsonl");
        match sanitize_ndjson_text_outcome(
            text,
            is_ndjson_ct,
            mask_keys_normalized,
            replacement,
            redact_string_tokens,
        ) {
            JsonSanitizeOutcome::Modified(updated) => return Some(updated),
            JsonSanitizeOutcome::Unchanged => return None,
            JsonSanitizeOutcome::NotJson => {}
        }
    }

    let is_form_hint = ct_lower.contains("application/x-www-form-urlencoded")
        || is_likely_urlencoded_form(text);
    if is_form_hint {
        let after_form = if !mask_keys_normalized.is_empty() {
            sanitize_urlencoded_text(text, mask_keys_normalized, replacement)
        } else {
            None
        };
        if redact_string_tokens {
            let candidate = after_form.as_deref().unwrap_or(text);
            if let Some(after_tok) = redact_bearer_and_jwt_in_text(candidate, replacement) {
                return Some(after_tok);
            }
        }
        return after_form;
    }

    let is_xml_or_html = ct_lower.contains("xml")
        || ct_lower.contains("html")
        || ct_lower.contains("soap")
        || trimmed.starts_with('<');
    if is_xml_or_html {
        return sanitize_xml_html_text(
            text,
            mask_keys_normalized,
            replacement,
            redact_string_tokens,
        );
    }

    sanitize_plaintext_key_values(
        text,
        mask_keys_normalized,
        replacement,
        redact_string_tokens,
    )
}

pub(super) fn sanitize_body_payload(
    text: &str,
    content_type_hint: Option<&str>,
    mask_keys_normalized: &[String],
    replacement: &str,
    redact_string_tokens: bool,
) -> Option<String> {
    sanitize_body_payload_with_depth(
        text,
        content_type_hint,
        mask_keys_normalized,
        replacement,
        redact_string_tokens,
        0,
    )
}

pub(super) fn split_socketio_prefix(payload: &str) -> Option<(&str, &str)> {
    let json_start = payload.find(['[', '{'])?;
    if json_start == 0 {
        return None;
    }
    let prefix = &payload[..json_start];
    let bytes = prefix.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() && bytes[i].is_ascii_digit() {
        i += 1;
    }
    if i == 0 {
        return None;
    }
    let mut rest = &prefix[i..];
    if rest.starts_with('/') {
        let comma_idx = rest.find(',')?;
        let ns = &rest[..comma_idx];
        if ns.chars().any(char::is_whitespace) {
            return None;
        }
        rest = &rest[comma_idx + 1..];
    }
    if !rest.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    Some((prefix, &payload[json_start..]))
}

pub(super) fn sanitize_single_ws_record(
    record: &str,
    mask_keys_normalized: &[String],
    replacement: &str,
    redact_tokens: bool,
) -> Option<String> {
    if record.is_empty() {
        return None;
    }
    if let Some((prefix, json_part)) = split_socketio_prefix(record) {
        match sanitize_json_text_outcome(
            json_part,
            mask_keys_normalized,
            replacement,
            redact_tokens,
        ) {
            JsonSanitizeOutcome::Modified(sanitized_json) => {
                return Some(format!("{prefix}{sanitized_json}"));
            }
            JsonSanitizeOutcome::Unchanged => return None,
            JsonSanitizeOutcome::NotJson => {
                if let Some(sanitized_fallback) = sanitize_body_payload(
                    json_part,
                    None,
                    mask_keys_normalized,
                    replacement,
                    redact_tokens,
                ) {
                    return Some(format!("{prefix}{sanitized_fallback}"));
                }
                return None;
            }
        }
    }
    match sanitize_json_text_outcome(record, mask_keys_normalized, replacement, redact_tokens) {
        JsonSanitizeOutcome::Modified(sanitized_json) => Some(sanitized_json),
        JsonSanitizeOutcome::Unchanged => None,
        JsonSanitizeOutcome::NotJson => sanitize_body_payload(
            record,
            None,
            mask_keys_normalized,
            replacement,
            redact_tokens,
        ),
    }
}

pub(super) fn sanitize_ws_frame_payload(
    payload: &str,
    mask_keys_normalized: &[String],
    replacement: &str,
    redact_tokens: bool,
) -> Option<String> {
    if payload.is_empty() || (mask_keys_normalized.is_empty() && !redact_tokens) {
        return None;
    }
    if payload.contains('\x1e') {
        let mut modified = false;
        let parts: Vec<String> = payload
            .split('\x1e')
            .map(|segment| {
                if let Some(updated) = sanitize_single_ws_record(
                    segment,
                    mask_keys_normalized,
                    replacement,
                    redact_tokens,
                ) {
                    modified = true;
                    updated
                } else {
                    segment.to_string()
                }
            })
            .collect();
        if modified {
            return Some(parts.join("\x1e"));
        }
        return None;
    }

    sanitize_single_ws_record(payload, mask_keys_normalized, replacement, redact_tokens)
}

fn sanitize_sse_event_data(
    data: &str,
    mask_keys_normalized: &[String],
    replacement: &str,
    redact_string_tokens: bool,
) -> Option<String> {
    if data.is_empty() || (mask_keys_normalized.is_empty() && !redact_string_tokens) {
        return None;
    }
    let trimmed = data.trim_start();
    if trimmed.starts_with('{') || trimmed.starts_with('[') {
        match sanitize_json_text_outcome(data, mask_keys_normalized, replacement, redact_string_tokens) {
            JsonSanitizeOutcome::Modified(updated) => return Some(updated),
            JsonSanitizeOutcome::Unchanged => return None,
            JsonSanitizeOutcome::NotJson => {}
        }
    }
    sanitize_body_payload(
        data,
        None,
        mask_keys_normalized,
        replacement,
        redact_string_tokens,
    )
}

fn find_sse_block_delimiter(slice: &[u8]) -> Option<(usize, usize)> {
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

fn sanitize_single_raw_sse_block(
    block: &str,
    mask_keys_normalized: &[String],
    replacement: &str,
    redact_string_tokens: bool,
) -> Option<String> {
    if block.trim().is_empty() {
        return None;
    }
    let eol = if block.contains("\r\n") { "\r\n" } else { "\n" };
    let mut non_data_lines: Vec<String> = Vec::new();
    let mut data_parts: Vec<String> = Vec::new();
    let mut meta_modified = false;

    for raw_line in block.split('\n') {
        let line = raw_line.strip_suffix('\r').unwrap_or(raw_line);
        if let Some(after_colon) = line.strip_prefix("data:") {
            let val = after_colon.strip_prefix(' ').unwrap_or(after_colon);
            data_parts.push(val.to_string());
        } else if redact_string_tokens {
            if let Some(redacted_line) = redact_bearer_and_jwt_in_text(line, replacement) {
                non_data_lines.push(redacted_line);
                meta_modified = true;
            } else {
                non_data_lines.push(line.to_string());
            }
        } else {
            non_data_lines.push(line.to_string());
        }
    }

    let joined_data = data_parts.join("\n");
    let sanitized_data = if !data_parts.is_empty() {
        sanitize_sse_event_data(
            &joined_data,
            mask_keys_normalized,
            replacement,
            redact_string_tokens,
        )
    } else {
        None
    };

    if !meta_modified && sanitized_data.is_none() {
        return None;
    }

    let final_data = sanitized_data.unwrap_or(joined_data);
    let mut rebuilt = String::with_capacity(block.len());
    for (idx, line) in non_data_lines.iter().enumerate() {
        if idx > 0 {
            rebuilt.push_str(eol);
        }
        rebuilt.push_str(line);
    }
    if !data_parts.is_empty() {
        if final_data.is_empty() {
            if !rebuilt.is_empty() {
                rebuilt.push_str(eol);
            }
            rebuilt.push_str("data:");
        } else {
            for data_line in final_data.split('\n') {
                if !rebuilt.is_empty() {
                    rebuilt.push_str(eol);
                }
                rebuilt.push_str("data: ");
                rebuilt.push_str(data_line);
            }
        }
    }
    Some(rebuilt)
}

pub(super) fn sanitize_raw_sse_body(
    raw_sse: &str,
    mask_keys_normalized: &[String],
    replacement: &str,
    redact_string_tokens: bool,
) -> Option<String> {
    if raw_sse.is_empty() || (mask_keys_normalized.is_empty() && !redact_string_tokens) {
        return None;
    }

    let bytes = raw_sse.as_bytes();
    let mut cursor = 0usize;
    let mut out = String::with_capacity(raw_sse.len());
    let mut modified = false;

    while cursor < bytes.len() {
        let slice = &bytes[cursor..];
        if let Some((rel_end, delim_len)) = find_sse_block_delimiter(slice) {
            let block = &raw_sse[cursor..cursor + rel_end];
            let delim = &raw_sse[cursor + rel_end..cursor + rel_end + delim_len];
            if let Some(updated_block) = sanitize_single_raw_sse_block(
                block,
                mask_keys_normalized,
                replacement,
                redact_string_tokens,
            ) {
                out.push_str(&updated_block);
                modified = true;
            } else {
                out.push_str(block);
            }
            out.push_str(delim);
            cursor += rel_end + delim_len;
        } else {
            let tail = &raw_sse[cursor..];
            if let Some(updated_tail) = sanitize_single_raw_sse_block(
                tail,
                mask_keys_normalized,
                replacement,
                redact_string_tokens,
            ) {
                out.push_str(&updated_tail);
                modified = true;
            } else {
                out.push_str(tail);
            }
            break;
        }
    }

    if modified {
        Some(out)
    } else {
        None
    }
}

pub(super) fn strip_mtls_cn_from_tls_version(raw: &str) -> String {
    let lower = raw.to_ascii_lowercase();
    if let Some(pos) = lower.find("· mtls:") {
        let prefix = raw[..pos].trim_end();
        let open_parens = prefix.matches('(').count();
        let close_parens = prefix.matches(')').count();
        if open_parens > close_parens {
            format!("{prefix})")
        } else {
            prefix.to_string()
        }
    } else if let Some(pos) = lower.find("mtls:") {
        let prefix =
            raw[..pos].trim_end_matches(|c: char| c.is_whitespace() || c == '·' || c == ',');
        let open_parens = prefix.matches('(').count();
        let close_parens = prefix.matches(')').count();
        if open_parens > close_parens {
            format!("{prefix})")
        } else {
            prefix.to_string()
        }
    } else {
        raw.to_string()
    }
}

pub(super) fn rebuild_sse_response_body(events: &[SseEventRecord]) -> String {
    let mut out = String::new();
    for ev in events {
        if ev.event == ":comment" {
            for line in ev.data.lines() {
                out.push_str(": ");
                out.push_str(line);
                out.push('\n');
            }
            out.push('\n');
            continue;
        }
        if let Some(ref id) = ev.id {
            out.push_str("id: ");
            out.push_str(id);
            out.push('\n');
        }
        if !ev.event.is_empty() && ev.event != "message" {
            out.push_str("event: ");
            out.push_str(&ev.event);
            out.push('\n');
        }
        if let Some(retry) = ev.retry {
            out.push_str(&format!("retry: {retry}\n"));
        }
        if ev.data.is_empty() {
            out.push_str("data:\n");
        } else {
            for line in ev.data.split('\n') {
                out.push_str("data: ");
                out.push_str(line);
                out.push('\n');
            }
        }
        out.push('\n');
    }
    out
}

pub(super) fn update_content_length_header(headers: &mut [HeaderPair], byte_len: usize) {
    let len_str = byte_len.to_string();
    for h in headers.iter_mut() {
        if h.name.trim().eq_ignore_ascii_case("content-length") {
            h.value = len_str.clone();
            h.raw_bytes_b64 = None;
        }
    }
}

pub(super) fn sanitize_url_query(
    input: &str,
    strip_params_normalized: &[String],
    replacement: &str,
) -> String {
    if input.trim().is_empty() {
        return input.to_string();
    }

    let safe_rep = sanitize_url_component_replacement(replacement);
    let mut modified = false;

    // 1. Strip `username[:password]@` from authority when input carries `scheme://` or `//`
    let (prefix_and_host, remainder) = if let Some(scheme_pos) = input.find("://") {
        let after_scheme_idx = scheme_pos + 3;
        let rest = &input[after_scheme_idx..];
        let auth_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
        let authority = &rest[..auth_end];
        let cleaned_auth = if let Some((_, host_port)) = authority.rsplit_once('@') {
            modified = true;
            host_port
        } else {
            authority
        };
        (
            format!("{}{}", &input[..after_scheme_idx], cleaned_auth),
            &rest[auth_end..],
        )
    } else if let Some(rest) = input.strip_prefix("//") {
        let auth_end = rest.find(['/', '?', '#']).unwrap_or(rest.len());
        let authority = &rest[..auth_end];
        let cleaned_auth = if let Some((_, host_port)) = authority.rsplit_once('@') {
            modified = true;
            host_port
        } else {
            authority
        };
        (format!("//{cleaned_auth}"), &rest[auth_end..])
    } else {
        (String::new(), input)
    };

    // 2. Split fragment `#...` and redact non-empty fragment payloads
    let (before_fragment, sanitized_fragment) = match remainder.split_once('#') {
        Some((before, frag)) => {
            if !frag.is_empty() {
                if frag != safe_rep {
                    modified = true;
                }
                (before, Some(safe_rep.clone()))
            } else {
                (before, Some(String::new()))
            }
        }
        None => (remainder, None),
    };

    // 3. Redact matching query parameters
    let sanitized_base_and_query = if let Some((base, query)) = before_fragment.split_once('?') {
        if query.is_empty() || strip_params_normalized.is_empty() {
            before_fragment.to_string()
        } else {
            let mut rebuilt = Vec::new();
            for seg in query.split('&') {
                if seg.is_empty() {
                    rebuilt.push(String::new());
                    continue;
                }
                if let Some((raw_k, _raw_v)) = seg.split_once('=') {
                    let decoded_norm = normalize_sensitive_key(&url_decode_component(raw_k));
                    if strip_params_normalized.iter().any(|p| p == &decoded_norm) {
                        rebuilt.push(format!("{raw_k}={safe_rep}"));
                        modified = true;
                        continue;
                    }
                }
                rebuilt.push(seg.to_string());
            }
            format!("{base}?{}", rebuilt.join("&"))
        }
    } else {
        before_fragment.to_string()
    };

    if !modified {
        return input.to_string();
    }

    let mut out = format!("{prefix_and_host}{sanitized_base_and_query}");
    if let Some(frag) = sanitized_fragment {
        out.push('#');
        out.push_str(&frag);
    }
    out
}

/// Pure transformation that clones `sessions` and masks sensitive headers, JSON/form bodies,
/// Precompiled sanitization configuration reusable across streamed single-session sanitization.
pub struct CompiledSanitizationOptions {
    replacement: String,
    redact_auth_headers: bool,
    anonymize_client_info: bool,
    custom_headers_lower: Vec<String>,
    mask_keys_normalized: Vec<String>,
    strip_params_normalized: Vec<String>,
    redact_string_tokens: bool,
}

impl CompiledSanitizationOptions {
    pub fn new(opts: &SanitizationOptions) -> Self {
        let replacement = if opts.replacement_text.trim().is_empty() {
            "[REDACTED]".to_string()
        } else {
            opts.replacement_text.clone()
        };
        let custom_headers_lower = normalize_sanitization_tokens(&opts.custom_redacted_headers);
        let mask_keys_normalized = normalize_sanitization_keys(&opts.mask_json_keys);
        let strip_params_normalized = normalize_sanitization_keys(&opts.strip_query_params);
        let redact_string_tokens = opts.redact_auth_headers;
        Self {
            replacement,
            redact_auth_headers: opts.redact_auth_headers,
            anonymize_client_info: opts.anonymize_client_info,
            custom_headers_lower,
            mask_keys_normalized,
            strip_params_normalized,
            redact_string_tokens,
        }
    }

    fn sanitize_body_bytes(
        &self,
        raw_bytes: &[u8],
        content_type_hint: Option<&str>,
    ) -> Option<Vec<u8>> {
        if let Some(ct_raw) = content_type_hint {
            if ct_raw.to_ascii_lowercase().contains("multipart/") {
                return sanitize_multipart_bytes(
                    raw_bytes,
                    ct_raw,
                    &self.mask_keys_normalized,
                    &self.replacement,
                    self.redact_string_tokens,
                    0,
                );
            }
        }
        let text = std::str::from_utf8(raw_bytes).ok()?;
        sanitize_body_payload(
            text,
            content_type_hint,
            &self.mask_keys_normalized,
            &self.replacement,
            self.redact_string_tokens,
        )
        .map(String::into_bytes)
    }

    pub fn sanitize_detail(&self, orig: &SessionDetail) -> SessionDetail {
        let mut detail = orig.clone();
        let replacement = self.replacement.as_str();

        // 1. Redact sensitive request & response headers (including custom headers & embedded Bearer/JWT)
        if self.redact_auth_headers
            || !self.custom_headers_lower.is_empty()
            || self.redact_string_tokens
        {
            redact_headers_in_place(
                &mut detail.request_headers,
                self.redact_auth_headers,
                &self.custom_headers_lower,
                self.redact_string_tokens,
                replacement,
            );
            redact_headers_in_place(
                &mut detail.response_headers,
                self.redact_auth_headers,
                &self.custom_headers_lower,
                self.redact_string_tokens,
                replacement,
            );
        }

        // 2. Mask sensitive keys & embedded tokens in request/response bodies, SSE events, and WS frames
        if self.redact_string_tokens || !self.mask_keys_normalized.is_empty() {
            let req_bytes = decode_detail_body_bytes(&detail, false);
            let req_ct =
                find_header_value(&detail.request_headers, "content-type").map(str::to_string);
            if let Some(sanitized_req) = self.sanitize_body_bytes(&req_bytes, req_ct.as_deref()) {
                let new_len = sanitized_req.len();
                detail.request_body_base64 =
                    base64::engine::general_purpose::STANDARD.encode(&sanitized_req);
                detail.request_body_text =
                    std::str::from_utf8(&sanitized_req).ok().map(str::to_owned);
                if detail.summary.request_size.is_some() {
                    detail.summary.request_size = Some(new_len);
                }
                if let Some(ref mut stats) = detail.transfer_stats {
                    stats.request_body_bytes = Some(new_len);
                }
                update_content_length_header(&mut detail.request_headers, new_len);
            }

            let resp_bytes = decode_detail_body_bytes(&detail, true);
            let resp_ct = if !detail.summary.content_type.trim().is_empty() {
                Some(detail.summary.content_type.clone())
            } else {
                find_header_value(&detail.response_headers, "content-type").map(str::to_string)
            };
            let is_sse_response = resp_ct
                .as_deref()
                .is_some_and(|ct| ct.to_ascii_lowercase().contains("text/event-stream"));

            if is_sse_response {
                if !resp_bytes.is_empty() {
                    if let Ok(raw_sse_str) = std::str::from_utf8(&resp_bytes) {
                        if let Some(sanitized_sse) = sanitize_raw_sse_body(
                            raw_sse_str,
                            &self.mask_keys_normalized,
                            replacement,
                            self.redact_string_tokens,
                        ) {
                            let new_len = sanitized_sse.len();
                            detail.response_body_base64 =
                                base64::engine::general_purpose::STANDARD
                                    .encode(sanitized_sse.as_bytes());
                            detail.response_body_text = Some(sanitized_sse);
                            detail.summary.body_size = new_len;
                            if let Some(ref mut stats) = detail.transfer_stats {
                                stats.response_body_bytes = Some(new_len);
                            }
                            update_content_length_header(&mut detail.response_headers, new_len);
                        }
                    }
                }
            } else if let Some(sanitized_resp) =
                self.sanitize_body_bytes(&resp_bytes, resp_ct.as_deref())
            {
                let new_len = sanitized_resp.len();
                detail.response_body_base64 =
                    base64::engine::general_purpose::STANDARD.encode(&sanitized_resp);
                detail.response_body_text =
                    std::str::from_utf8(&sanitized_resp).ok().map(str::to_owned);
                detail.summary.body_size = new_len;
                if let Some(ref mut stats) = detail.transfer_stats {
                    stats.response_body_bytes = Some(new_len);
                }
                update_content_length_header(&mut detail.response_headers, new_len);
            }

            let mut sse_modified = false;
            for ev in detail.sse_events.iter_mut() {
                if let Some(sanitized_data) = sanitize_sse_event_data(
                    &ev.data,
                    &self.mask_keys_normalized,
                    replacement,
                    self.redact_string_tokens,
                ) {
                    ev.byte_length = sanitized_data.len();
                    ev.data = sanitized_data;
                    sse_modified = true;
                }
            }

            if resp_bytes.is_empty() && !detail.sse_events.is_empty() && sse_modified {
                let rebuilt_sse = rebuild_sse_response_body(&detail.sse_events);
                let new_len = rebuilt_sse.len();
                detail.response_body_base64 =
                    base64::engine::general_purpose::STANDARD.encode(rebuilt_sse.as_bytes());
                detail.response_body_text = Some(rebuilt_sse);
                detail.summary.body_size = new_len;
                if let Some(ref mut stats) = detail.transfer_stats {
                    stats.response_body_bytes = Some(new_len);
                }
                update_content_length_header(&mut detail.response_headers, new_len);
            }

            let mut ws_modified = false;
            for frame in detail.websocket_frames.iter_mut() {
                if let Some(sanitized_payload) = sanitize_ws_frame_payload(
                    &frame.payload_preview,
                    &self.mask_keys_normalized,
                    replacement,
                    self.redact_string_tokens,
                ) {
                    frame.byte_length = sanitized_payload.len();
                    frame.payload_preview = sanitized_payload;
                    ws_modified = true;
                }
            }

            let is_ws_session = detail.summary.status == 101
                || detail.summary.scheme.eq_ignore_ascii_case("ws")
                || detail.summary.scheme.eq_ignore_ascii_case("wss")
                || detail.summary.protocol.to_ascii_uppercase().contains("WS");
            if !detail.websocket_frames.is_empty() && (ws_modified || is_ws_session) {
                if let Ok(rebuilt_ws) = serde_json::to_string_pretty(&detail.websocket_frames) {
                    let new_len = rebuilt_ws.len();
                    detail.response_body_base64 =
                        base64::engine::general_purpose::STANDARD.encode(rebuilt_ws.as_bytes());
                    detail.response_body_text = Some(rebuilt_ws);
                    detail.summary.body_size = new_len;
                    if let Some(ref mut stats) = detail.transfer_stats {
                        stats.response_body_bytes = Some(new_len);
                    }
                    update_content_length_header(&mut detail.response_headers, new_len);
                }
            }
        }

        // 3. Redact userinfo, sensitive query parameters, and fragments in URL, path, Location & Referer
        if self.redact_auth_headers || !self.strip_params_normalized.is_empty() {
            detail.summary.url =
                sanitize_url_query(&detail.summary.url, &self.strip_params_normalized, replacement);
            detail.summary.path = sanitize_url_query(
                &detail.summary.path,
                &self.strip_params_normalized,
                replacement,
            );
            for hdr in detail
                .request_headers
                .iter_mut()
                .chain(detail.response_headers.iter_mut())
            {
                if hdr.name.trim().eq_ignore_ascii_case("location")
                    || hdr.name.trim().eq_ignore_ascii_case("referer")
                {
                    let sanitized_val = sanitize_url_query(
                        &hdr.value,
                        &self.strip_params_normalized,
                        replacement,
                    );
                    if sanitized_val != hdr.value {
                        hdr.value = sanitized_val;
                        hdr.raw_bytes_b64 = None;
                    }
                }
            }
        }

        // 4. Anonymize client address, IP, process info, mTLS CN, proxy/server IPs, comment, and error
        if self.anonymize_client_info {
            detail.client_addr = "0.0.0.0:0".to_string();
            detail.summary.client_ip = Some("0.0.0.0".to_string());
            detail.summary.process_name = Some("redacted-process".to_string());
            detail.summary.process_pid = None;
            detail.tls_version = detail
                .tls_version
                .as_deref()
                .map(strip_mtls_cn_from_tls_version)
                .filter(|s| !s.is_empty());
            detail.summary.server_ip = None;
            detail.summary.comment = None;
            detail.summary.error = None;
            if let Some(ref mut stats) = detail.transfer_stats {
                stats.client_conn_id = None;
                stats.server_mtls_cn = None;
                stats.via_proxy_addr = None;
                stats.server_ip = None;
                stats.server_addr = None;
            }
        }

        detail
    }
}

/// Deep-clones and sanitizes captured sessions by redacting sensitive headers, JSON/form/multipart keys,
/// query parameters, URL credentials/fragments, SSE/WebSocket payloads, and client/process metadata
/// according to `SanitizationOptions`.
pub fn sanitize_sessions(
    sessions: &[SessionDetail],
    opts: &SanitizationOptions,
) -> Vec<SessionDetail> {
    let compiled = CompiledSanitizationOptions::new(opts);
    sessions
        .iter()
        .map(|orig| compiled.sanitize_detail(orig))
        .collect()
}

// ============================================================================
// HAR 1.2 Conversion Helpers
// ============================================================================
