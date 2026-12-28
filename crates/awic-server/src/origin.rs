//! Cross-origin guard for `/ws` and `/mcp` (SPECIFICATION.md §12).
//!
//! Browsers enforce no same-origin policy on WebSocket upgrades, and a plain
//! `text/plain` POST needs no CORS preflight. With no token configured — the
//! default — any page the user happens to visit could otherwise open
//! `ws://127.0.0.1:8080/ws` and switch USB power or write to a UART: a
//! physical effect triggered by a website. The MCP transport spec asks
//! servers to validate `Origin` for the same reason (DNS rebinding).
//!
//! The rule: a request **without** an `Origin` header comes from a non-browser
//! client (a script, an MCP client, `awic mcp-stdio`) and passes — this guard
//! is not authentication, the optional token is. A request **with** one must
//! come from the server's own origin (its `Host`), or from a configured
//! `[server] allowed_origins` entry.
//!
//! `Origin` matching `Host` is not enough on its own: with DNS rebinding a
//! website points its own name at this server, and both then carry that name.
//! So without a token the name must also be one no website can own
//! ([`is_local_name`]). With a token there is nothing to gain by rebinding:
//! the browser holds no credentials for the website's name.

use axum::body::Body;
use axum::extract::State;
use axum::http::{header, Request, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};

use crate::state::AppState;

pub async fn require_same_origin(
    State(state): State<AppState>,
    req: Request<Body>,
    next: Next,
) -> Response {
    let origin = req
        .headers()
        .get(header::ORIGIN)
        .map(|v| v.to_str().unwrap_or("<non-ascii>").to_string());
    let host = req
        .headers()
        .get(header::HOST)
        .and_then(|v| v.to_str().ok());
    match origin {
        None => next.run(req).await,
        Some(origin)
            if origin_allowed(
                &origin,
                host,
                &state.config().server.allowed_origins,
                state.config().auth.token.is_some(),
            ) =>
        {
            next.run(req).await
        }
        Some(origin) => {
            tracing::warn!(%origin, host = host.unwrap_or(""), path = %req.uri().path(),
                "refused a cross-origin request");
            (
                StatusCode::FORBIDDEN,
                format!(
                    "cross-origin request refused: Origin {origin} is not this server ({}), \
                     or not a local name; \
                     add it to [server] allowed_origins if it should be trusted",
                    host.unwrap_or("unknown host")
                ),
            )
                .into_response()
        }
    }
}

/// Same-origin means the Origin's authority equals the request's `Host` —
/// true for the UI served by this server, however the user reached it
/// (localhost, a LAN IP, a hostname). `null` (sandboxed frames, `file://`)
/// never matches.
fn origin_allowed(
    origin: &str,
    host: Option<&str>,
    allowed: &[String],
    token_required: bool,
) -> bool {
    if allowed.iter().any(|a| a.eq_ignore_ascii_case(origin)) {
        return true;
    }
    let authority = origin
        .strip_prefix("http://")
        .or_else(|| origin.strip_prefix("https://"));
    match (authority, host) {
        (Some(authority), Some(host)) => {
            authority.eq_ignore_ascii_case(host) && (token_required || is_local_name(host))
        }
        _ => false,
    }
}

/// Whether a `Host` value (`name[:port]`) is an IP address or a name that
/// only a local network resolves: one without dots, or under a suffix that is
/// not in the public DNS. A bench reached by a public name needs an
/// `allowed_origins` entry or a token.
fn is_local_name(host: &str) -> bool {
    const LOCAL_SUFFIXES: [&str; 8] = [
        ".localhost",
        ".local",
        ".lan",
        ".home",
        ".internal",
        ".intranet",
        ".localdomain",
        ".home.arpa",
    ];
    if let Some(rest) = host.strip_prefix('[') {
        return rest
            .split_once(']')
            .is_some_and(|(ip, _)| ip.parse::<std::net::Ipv6Addr>().is_ok());
    }
    let name = host
        .split_once(':')
        .map_or(host, |(name, _)| name)
        .to_ascii_lowercase();
    !name.is_empty()
        && (!name.contains('.')
            || name.parse::<std::net::Ipv4Addr>().is_ok()
            || LOCAL_SUFFIXES.iter().any(|s| name.ends_with(s)))
}

#[cfg(test)]
mod tests {
    use super::{is_local_name, origin_allowed};

    fn dev() -> Vec<String> {
        vec!["http://localhost:5173".to_string()]
    }

    #[test]
    fn the_ui_served_by_this_server_is_same_origin() {
        assert!(origin_allowed(
            "http://127.0.0.1:8080",
            Some("127.0.0.1:8080"),
            &[],
            false
        ));
        assert!(origin_allowed(
            "http://192.168.1.20:8080",
            Some("192.168.1.20:8080"),
            &[],
            false
        ));
        assert!(origin_allowed(
            "https://bench.lan",
            Some("BENCH.lan"),
            &[],
            false
        ));
    }

    #[test]
    fn another_site_is_refused() {
        assert!(!origin_allowed(
            "https://evil.example",
            Some("127.0.0.1:8080"),
            &[],
            false
        ));
        // Same host, different port: a different origin.
        assert!(!origin_allowed(
            "http://127.0.0.1:9999",
            Some("127.0.0.1:8080"),
            &[],
            false
        ));
    }

    #[test]
    fn a_rebound_public_name_is_refused_unless_a_token_guards_the_server() {
        let origin = "http://evil.example:8080";
        let host = Some("evil.example:8080");
        assert!(!origin_allowed(origin, host, &[], false));
        assert!(origin_allowed(origin, host, &[], true));
        assert!(origin_allowed(origin, host, &[origin.to_string()], false));
    }

    #[test]
    fn local_names_are_addresses_bare_names_and_private_suffixes() {
        for host in [
            "koster:8080",
            "localhost",
            "192.168.1.32:8080",
            "[::1]:8080",
            "bench.local",
            "Bench.LAN:8080",
        ] {
            assert!(is_local_name(host), "{host}");
        }
        for host in [
            "evil.example",
            "127.0.0.1.evil.example:8080",
            "",
            "a.lan.evil.com",
        ] {
            assert!(!is_local_name(host), "{host}");
        }
    }

    #[test]
    fn null_and_unparsable_origins_are_refused() {
        assert!(!origin_allowed("null", Some("127.0.0.1:8080"), &[], false));
        assert!(!origin_allowed(
            "file:///tmp/x.html",
            Some("127.0.0.1:8080"),
            &[],
            false
        ));
        assert!(!origin_allowed("http://127.0.0.1:8080", None, &[], false));
    }

    #[test]
    fn configured_origins_pass_even_when_host_differs() {
        // The Vite dev proxy rewrites Host to the backend but forwards Origin.
        assert!(origin_allowed(
            "http://localhost:5173",
            Some("127.0.0.1:8080"),
            &dev(),
            false
        ));
        assert!(!origin_allowed(
            "http://localhost:5174",
            Some("127.0.0.1:8080"),
            &dev(),
            false
        ));
    }
}
