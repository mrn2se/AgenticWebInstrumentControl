//! TCP front end for the SCPI engine (SPECIFICATION.md §9): line-oriented
//! (`\n` or `\r\n`), one [`awic_scpi::Engine`] + [`super::ServerHost`] per
//! connection, many connections concurrently. Shuts down alongside the rest
//! of the server (`AppState::subscribe_shutdown`), the same signal
//! `ws.rs`/`main.rs` use to close every `/ws` socket promptly.

use std::net::SocketAddr;
use std::sync::Arc;

use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::broadcast;

use awic_scpi::Engine;

use super::ServerHost;
use crate::state::AppState;

/// The longest command line accepted, terminator included. A client that
/// sends more without a newline is disconnected rather than buffered without
/// bound.
pub const MAX_LINE_BYTES: usize = 64 * 1024;

/// Binds `bind_addr` ([`awic_core::Config::scpi_bind_addr`], SPEC §9, §12) and serves SCPI connections until the server's shutdown signal fires.
pub async fn serve(state: AppState, bind_addr: String) -> std::io::Result<()> {
    let listener = TcpListener::bind(&bind_addr).await?;
    tracing::info!(bind = %bind_addr, "awic-scpi listening");
    serve_on(state, listener).await
}

/// Like [`serve`], but on an already-bound listener — the split point tests
/// use to bind an ephemeral port (`127.0.0.1:0`) and learn the real address
/// via `TcpListener::local_addr` before connecting.
pub async fn serve_on(state: AppState, listener: TcpListener) -> std::io::Result<()> {
    let mut shutdown = state.subscribe_shutdown();
    loop {
        tokio::select! {
            biased;
            _ = shutdown.recv() => {
                tracing::info!("scpi listener shutting down");
                return Ok(());
            }
            accepted = listener.accept() => {
                let (socket, peer) = match accepted {
                    Ok(v) => v,
                    Err(err) => {
                        tracing::warn!(%err, "scpi accept failed");
                        continue;
                    }
                };
                let state = state.clone();
                let conn_shutdown = state.subscribe_shutdown();
                tokio::spawn(handle_connection(socket, peer, state, conn_shutdown));
            }
        }
    }
}

/// Whether a connection's first line is an HTTP request line. A browser page
/// may POST to any port, and without this the lines of its body would run as
/// commands: a website driving the bench (SPEC §12). The request line always
/// comes first and ends in the version, whatever path the page chose.
fn is_http_request(line: &str) -> bool {
    line.rsplit_once(' ')
        .is_some_and(|(_, version)| version.starts_with("HTTP/"))
}

/// One SCPI TCP client's whole lifetime: read a line, run it through the
/// engine, write back whatever it produced (SPEC §9 gives no explicit
/// framing for the response beyond "line-oriented", so one `\n`-terminated
/// reply per line of input that produced output — nothing for a pure
/// setter, exactly like [`awic_scpi::Engine::execute_line`]'s own contract).
async fn handle_connection(
    socket: TcpStream,
    peer: SocketAddr,
    state: AppState,
    mut shutdown: broadcast::Receiver<()>,
) {
    let origin = format!("scpi {peer}");
    tracing::info!(%peer, "scpi connection opened");
    let host = Arc::new(ServerHost::new(state, origin));
    let mut engine = Engine::new(host);

    let (reader, mut writer) = socket.into_split();
    let mut reader = BufReader::new(reader);
    let mut line = String::new();
    let mut first = true;
    loop {
        line.clear();
        let mut limited = (&mut reader).take(MAX_LINE_BYTES as u64);
        tokio::select! {
            biased;
            _ = shutdown.recv() => break,
            result = limited.read_line(&mut line) => {
                match result {
                    Ok(0) => break, // client closed its write side
                    Ok(n) if n == MAX_LINE_BYTES && !line.ends_with('\n') => {
                        tracing::warn!(%peer, "scpi line too long, closing the connection");
                        break;
                    }
                    Ok(_) => {
                        let text = line.trim_end_matches(['\r', '\n']);
                        if text.is_empty() {
                            continue;
                        }
                        if std::mem::take(&mut first) && is_http_request(text) {
                            tracing::warn!(%peer, "refused an HTTP request on the scpi port");
                            break;
                        }
                        if let Some(response) = engine.execute_line(text).await {
                            let mut out = response.into_bytes();
                            out.push(b'\n');
                            if writer.write_all(&out).await.is_err() {
                                break;
                            }
                        }
                    }
                    Err(err) => {
                        tracing::warn!(%peer, %err, "scpi read error");
                        break;
                    }
                }
            }
        }
    }
    tracing::info!(%peer, "scpi connection closed");
}
