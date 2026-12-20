//! Serves the production React console from an explicit `PRISMGATE_WEB_DIR` (or `WG_WEB_DIR`), the
//! compile-time embedded `frontend/dist` bundle, or the minimal `web/` stub.
use crate::ApiError;
use axum::{
    body::Body,
    http::{HeaderValue, Method, StatusCode, Uri, header},
    response::{IntoResponse, Response},
};
use std::{
    env,
    path::{Component, Path, PathBuf},
};

mod embedded {
    include!(concat!(env!("OUT_DIR"), "/embedded_ui.rs"));
}

const UI_CSP: &str = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'";

const RESERVED_PREFIXES: &[&str] = &[
    "admin",
    "v1",
    "v1beta",
    "gemini",
    "backend-api",
    "jina",
    "typesafe",
    "health",
    "oauth",
    "realtime",
    "mcp",
];

fn content_type(path: &str) -> &'static str {
    match Path::new(path)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .as_deref()
    {
        Some("html") => "text/html; charset=utf-8",
        Some("js" | "mjs") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("json") => "application/json; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("jpg" | "jpeg") => "image/jpeg",
        Some("webp") => "image/webp",
        Some("ico") => "image/x-icon",
        Some("woff2") => "font/woff2",
        Some("woff") => "font/woff",
        Some("ttf") => "font/ttf",
        Some("txt") => "text/plain; charset=utf-8",
        Some("wasm") => "application/wasm",
        _ => "application/octet-stream",
    }
}

fn is_reserved_path(trimmed: &str) -> bool {
    let first = trimmed.split('/').next().unwrap_or_default();
    RESERVED_PREFIXES.contains(&first)
}

fn has_file_extension(trimmed: &str) -> bool {
    let last = trimmed.rsplit('/').next().unwrap_or_default();
    if let Some((stem, ext)) = last.rsplit_once('.') {
        !stem.is_empty() && !ext.is_empty() && ext.len() <= 10
    } else {
        false
    }
}

fn sanitize_rel(trimmed: &str) -> Option<PathBuf> {
    if trimmed.is_empty() || trimmed.contains('\0') || trimmed.contains('\\') {
        return None;
    }
    let mut out = PathBuf::new();
    for comp in Path::new(trimmed).components() {
        match comp {
            Component::Normal(seg) => out.push(seg),
            _ => return None,
        }
    }
    if out.as_os_str().is_empty() {
        None
    } else {
        Some(out)
    }
}

fn build_response(
    method: &Method,
    bytes: Vec<u8>,
    mime: &'static str,
    immutable: bool,
    html: bool,
) -> Response {
    let mut builder = Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, mime);
    if immutable {
        builder = builder.header(
            header::CACHE_CONTROL,
            HeaderValue::from_static("public, max-age=31536000, immutable"),
        );
    }
    if html {
        builder = builder.header(header::CONTENT_SECURITY_POLICY, UI_CSP);
    }
    let body = if *method == Method::HEAD {
        Body::empty()
    } else {
        Body::from(bytes)
    };
    builder
        .body(body)
        .unwrap_or_else(|_| ApiError::not_found("Console asset not found").into_response())
}

async fn read_from_dir(root: &Path, rel: &Path) -> Option<Vec<u8>> {
    let root_canon = tokio::fs::canonicalize(root).await.ok()?;
    let candidate = root_canon.join(rel);
    let canon = tokio::fs::canonicalize(&candidate).await.ok()?;
    if !canon.starts_with(&root_canon) {
        return None;
    }
    let meta = tokio::fs::metadata(&canon).await.ok()?;
    if !meta.is_file() {
        return None;
    }
    tokio::fs::read(&canon).await.ok()
}

pub(crate) async fn serve(method: Method, uri: Uri) -> Response {
    if method != Method::GET && method != Method::HEAD {
        return ApiError::not_found("Route not found").into_response();
    }
    let trimmed = uri.path().trim_start_matches('/');
    if is_reserved_path(trimmed) {
        return ApiError::not_found("Route not found").into_response();
    }
    let is_asset_like = trimmed.starts_with("assets/") || has_file_extension(trimmed);

    // 1. Runtime override via PRISMGATE_WEB_DIR / WG_WEB_DIR (e.g. Docker volume or custom static bundle).
    if let Some(dir) = crate::env_var_os("PRISMGATE_WEB_DIR", "WG_WEB_DIR") {
        let root = PathBuf::from(dir);
        if !trimmed.is_empty()
            && let Some(rel) = sanitize_rel(trimmed)
            && let Some(bytes) = read_from_dir(&root, &rel).await
        {
            let mime = content_type(trimmed);
            return build_response(
                &method,
                bytes,
                mime,
                trimmed.starts_with("assets/"),
                mime.starts_with("text/html"),
            );
        }
        if is_asset_like {
            return ApiError::not_found("Console asset not found").into_response();
        }
        if let Some(bytes) = read_from_dir(&root, Path::new("index.html")).await {
            return build_response(&method, bytes, "text/html; charset=utf-8", false, true);
        }
        return ApiError::not_found("Console asset not found").into_response();
    }

    // 2. Compile-time embedded frontend/dist bundle.
    if embedded::HAS_UI {
        if !trimmed.is_empty()
            && let Some((bytes, mime)) = embedded::get(trimmed)
        {
            return build_response(
                &method,
                bytes.to_vec(),
                mime,
                trimmed.starts_with("assets/"),
                mime.starts_with("text/html"),
            );
        }
        if is_asset_like {
            return ApiError::not_found("Console asset not found").into_response();
        }
        if let Some((bytes, mime)) = embedded::get("index.html") {
            return build_response(&method, bytes.to_vec(), mime, false, true);
        }
    }

    // 3. Fallback to minimal web/index.html stub (dev source checkout without built dist).
    if trimmed.is_empty() || trimmed == "index.html" {
        let stub = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("web")
            .join("index.html");
        if let Ok(bytes) = tokio::fs::read(stub).await {
            return build_response(&method, bytes, "text/html; charset=utf-8", false, true);
        }
    }
    ApiError::not_found("Console asset not found").into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reserved_prefixes_never_fall_back_to_spa() {
        for p in [
            "admin",
            "admin/unknown",
            "v1/unknown",
            "v1beta/models",
            "gemini/v1/models",
            "health/missing",
            "oauth/callback",
            "realtime",
        ] {
            assert!(is_reserved_path(p), "expected reserved: {p}");
        }
        for p in ["", "stu", "status", "upstreams", "statistics", "assets/app.js"] {
            assert!(!is_reserved_path(p), "expected ui path: {p}");
        }
    }

    #[test]
    fn sanitize_rel_blocks_traversal() {
        assert!(sanitize_rel("../secret").is_none());
        assert!(sanitize_rel("assets/../../etc/passwd").is_none());
        assert!(sanitize_rel("a\\b").is_none());
        assert_eq!(
            sanitize_rel("assets/index.js"),
            Some(PathBuf::from("assets/index.js"))
        );
    }

    #[test]
    fn file_extension_detection() {
        assert!(has_file_extension("assets/index-123.js"));
        assert!(has_file_extension("favicon.ico"));
        assert!(!has_file_extension("upstreams"));
        assert!(!has_file_extension("stu"));
    }
}
