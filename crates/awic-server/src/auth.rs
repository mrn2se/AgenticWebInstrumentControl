//! The optional bearer token (SPECIFICATION.md §12, R-01): if `[auth].token`
//! is set in config, every HTTP route *and* the `/ws` upgrade require it.
//! Unset (the default) means no auth at all, which is the specified
//! out-of-the-box behavior.
//!
//! A browser cannot attach a header to the scripts, images and WebSocket a
//! page loads, so it signs in once: opening the page with `?token=<token>`,
//! or entering it in the form an unauthenticated page load gets, answers with
//! a cookie and a redirect that takes the token out of the address bar. The
//! cookie is `HttpOnly` and `SameSite=Strict`: no script reads it and no other
//! site's request carries it.

use axum::body::Body;
use axum::extract::State;
use axum::http::{header, Method, Request, StatusCode};
use axum::middleware::Next;
use axum::response::{Html, IntoResponse, Response};

use crate::state::AppState;

/// Applied as a layer over the whole router (SPEC §12): the `/ws` upgrade is
/// an ordinary HTTP request until the moment it's upgraded, so this runs for
/// it exactly like any other route.
pub async fn require_auth(
    State(state): State<AppState>,
    req: Request<Body>,
    next: Next,
) -> Response {
    match &state.config().auth.token {
        None => next.run(req).await,
        Some(expected) => {
            let page_load = is_page_load(&req);
            if page_load && query_token_matches(&req, expected) {
                sign_in(&req, expected)
            } else if is_authorized(&req, expected) {
                next.run(req).await
            } else if page_load {
                (StatusCode::UNAUTHORIZED, Html(SIGN_IN_HTML)).into_response()
            } else {
                (StatusCode::UNAUTHORIZED, "missing or invalid bearer token").into_response()
            }
        }
    }
}

/// Name of the cookie a signed-in browser sends.
const COOKIE: &str = "awic_token";

const SIGN_IN_HTML: &str = r#"<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>AWIC</title>
<style>:root { color-scheme: light dark; }</style></head>
<body style="font-family: sans-serif; max-width: 24rem; margin: 4rem auto; padding: 0 1rem; line-height: 1.5;">
<h1>AWIC</h1>
<form method="get">
<p><label for="token">This server needs its token (<code>[auth] token</code>):</label></p>
<p><input id="token" name="token" type="password" required autofocus autocomplete="current-password">
<button>Open</button></p>
</form>
</body>
</html>
"#;

/// A browser navigating to a page, as opposed to a script, an image or an
/// API client: only navigations ask for `text/html`.
fn is_page_load(req: &Request<Body>) -> bool {
    req.method() == Method::GET
        && req
            .headers()
            .get(header::ACCEPT)
            .and_then(|v| v.to_str().ok())
            .is_some_and(|accept| accept.contains("text/html"))
}

/// Sets the cookie and redirects to the same URL without its `token`.
fn sign_in(req: &Request<Body>, token: &str) -> Response {
    // `//host` and `/\host` would send the browser to another site.
    let path = match req.uri().path() {
        path if path.starts_with("//") || path.contains('\\') => "/",
        path => path,
    };
    let mut rest = form_urlencoded::Serializer::new(String::new());
    for (k, v) in form_urlencoded::parse(req.uri().query().unwrap_or("").as_bytes()) {
        if k != "token" {
            rest.append_pair(&k, &v);
        }
    }
    let rest = rest.finish();
    let location = if rest.is_empty() {
        path.to_string()
    } else {
        format!("{path}?{rest}")
    };
    let value: String = form_urlencoded::byte_serialize(token.as_bytes()).collect();
    (
        StatusCode::SEE_OTHER,
        [
            (header::LOCATION, location),
            (
                header::SET_COOKIE,
                format!("{COOKIE}={value}; Path=/; HttpOnly; SameSite=Strict"),
            ),
            (header::CACHE_CONTROL, "no-store".to_string()),
        ],
    )
        .into_response()
}

/// A request is authorized if it carries `Authorization: Bearer <token>`, the
/// cookie [`sign_in`] set, or a `?token=<token>` query parameter.
fn is_authorized(req: &Request<Body>, expected: &str) -> bool {
    let header_token = req
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "));
    if header_token.is_some_and(|t| constant_time_eq(t.as_bytes(), expected.as_bytes())) {
        return true;
    }

    let cookie_matches = req
        .headers()
        .get_all(header::COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(';'))
        .filter_map(|pair| pair.trim().split_once('='))
        .filter(|(name, _)| *name == COOKIE)
        .any(|(_, value)| token_param_matches(&format!("token={value}"), expected));
    cookie_matches || query_token_matches(req, expected)
}

fn query_token_matches(req: &Request<Body>, expected: &str) -> bool {
    req.uri()
        .query()
        .is_some_and(|query| token_param_matches(query, expected))
}

fn token_param_matches(query: &str, expected: &str) -> bool {
    // Percent-decode the query value: a browser URL-encodes `+`, `/`, `=`
    // and `%`, so a base64-style token would otherwise authenticate over the
    // Authorization header yet fail on the WebSocket path — confusingly, and
    // only there.
    form_urlencoded::parse(query.as_bytes())
        .any(|(k, v)| k == "token" && constant_time_eq(v.as_bytes(), expected.as_bytes()))
}

/// Compares in time independent of *where* the inputs differ.
///
/// A plain `==` returns at the first mismatching byte, so response latency
/// leaks how long a correct prefix an attacker has guessed. This token is the
/// only thing standing between the LAN and an endpoint that can cut USB power,
/// so it gets the standard fix. The length check does leak the token length,
/// which is conventional and acceptable (the `subtle` crate does the same).
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

#[cfg(test)]
mod tests {
    use super::*;

    fn request(auth_header: Option<&str>, query: Option<&str>) -> Request<Body> {
        let uri = match query {
            Some(q) => format!("/ws?{q}"),
            None => "/ws".to_string(),
        };
        let mut builder = Request::builder().uri(uri);
        if let Some(value) = auth_header {
            builder = builder.header(header::AUTHORIZATION, value);
        }
        builder.body(Body::empty()).unwrap()
    }

    #[test]
    fn percent_encoded_query_token_is_decoded_before_comparison() {
        // A base64-style token as a browser would send it on the WS upgrade.
        let req = request(None, Some("token=ab%2Bc%2Fd%3D"));
        assert!(is_authorized(&req, "ab+c/d="));
    }

    #[test]
    fn constant_time_eq_matches_plain_equality() {
        assert!(constant_time_eq(b"secret", b"secret"));
        assert!(!constant_time_eq(b"secret", b"secreT"));
        assert!(!constant_time_eq(b"secret", b"secre"));
        assert!(!constant_time_eq(b"", b"x"));
        assert!(constant_time_eq(b"", b""));
    }

    #[test]
    fn bearer_header_with_matching_token_is_authorized() {
        let req = request(Some("Bearer secret"), None);
        assert!(is_authorized(&req, "secret"));
    }

    #[test]
    fn bearer_header_with_wrong_token_is_rejected() {
        let req = request(Some("Bearer wrong"), None);
        assert!(!is_authorized(&req, "secret"));
    }

    #[test]
    fn query_token_with_matching_value_is_authorized() {
        let req = request(None, Some("token=secret"));
        assert!(is_authorized(&req, "secret"));
    }

    #[test]
    fn signing_in_sets_a_cookie_that_authorizes_and_drops_the_token_from_the_url() {
        let token = "ab+c/d= ;x";
        let query: String = form_urlencoded::byte_serialize(token.as_bytes()).collect();
        let req = request(None, Some(&format!("token={query}&view=1")));
        let resp = sign_in(&req, token);
        assert_eq!(resp.headers()[header::LOCATION], "/ws?view=1");
        let cookie = resp.headers()[header::SET_COOKIE].to_str().unwrap();
        assert!(cookie.contains("HttpOnly; SameSite=Strict"), "{cookie}");

        let pair = cookie.split(';').next().unwrap();
        let with_cookie = |value: String| {
            let mut req = request(None, None);
            req.headers_mut()
                .insert(header::COOKIE, value.parse().unwrap());
            req
        };
        let sent = with_cookie(format!("other=1; {pair}"));
        assert!(is_authorized(&sent, token));
        assert!(!is_authorized(&sent, "another"));
        assert!(!is_authorized(&with_cookie(format!("{COOKIE}=")), token));
    }

    #[test]
    fn signing_in_never_redirects_to_another_site() {
        for uri in ["//evil.example/?token=t", "//evil.example/x?token=t"] {
            let req = Request::builder().uri(uri).body(Body::empty()).unwrap();
            assert_eq!(sign_in(&req, "t").headers()[header::LOCATION], "/");
        }
    }

    #[test]
    fn no_credentials_at_all_is_rejected() {
        let req = request(None, None);
        assert!(!is_authorized(&req, "secret"));
    }
}
