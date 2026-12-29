//! Native registry transport: one conditional GET for a packument, end to end
//! (cache lookup, request, streaming, decode, cache write) off the JS thread.
//!
//! Mirrors `attemptRegistryFetch` in src/shared/registry/npm-registry.ts. The
//! JS side keeps scheduling, retries and the concurrency controller, and falls
//! back to its own node:http transport when an outcome says it should.

use std::collections::HashMap;
use std::panic::AssertUnwindSafe;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use futures_util::FutureExt;
use napi::bindgen_prelude::*;
use napi_derive::napi;
use tokio::sync::oneshot;

/// Kept equal to the JS transport (src/shared/http/http-request.ts, npm-registry.ts).
const CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
const KEEP_ALIVE: Duration = Duration::from_secs(30);
const POOL_CONNECTIONS: usize = 24;
const DEFAULT_HEADERS_TIMEOUT_MS: u32 = 30_000;

/// Response body bytes received across all requests, not yet reported to JS.
static RECEIVED_BYTES: AtomicU64 = AtomicU64::new(0);

/// In-flight requests by JS-assigned id. `Pending` is a cancel handle; `Cancelled`
/// records a cancel that arrived before the request started running (the async
/// body starts on a runtime thread, after the JS call has already returned).
enum Slot {
  Pending(oneshot::Sender<()>),
  Cancelled,
}

static IN_FLIGHT: OnceLock<Mutex<HashMap<u32, Slot>>> = OnceLock::new();

fn in_flight() -> std::sync::MutexGuard<'static, HashMap<u32, Slot>> {
  let map = IN_FLIGHT.get_or_init(Default::default);
  map.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
}

#[napi(object)]
pub struct FetchRequest {
  /// Absolute packument URL.
  pub url: String,
  pub authorization: Option<String>,
  /// ETag cache entry to revalidate against and to write on a 200; null = no cache.
  pub cache_file: Option<String>,
  /// Ask for the full document, which has the publish times, instead of the abbreviated one.
  pub full_metadata: Option<bool>,
  /// Id for `cancelFetch`.
  pub request_id: Option<u32>,
  /// Overrides the 30 s allowed until the headers arrive, then between body chunks (tests).
  pub headers_timeout_ms: Option<u32>,
}

#[napi(object)]
pub struct FetchOutcome {
  /// success | not-found | retryable | congested | transient | cancelled | fallback
  pub kind: String,
  /// Version data as JSON text (`ParsedVersions`); JSON.parse beats building
  /// hundreds of strings through napi one by one.
  pub data_json: Option<String>,
  pub revalidated: bool,
  /// Compressed body bytes of a 200 (0 for a 304 or an error).
  pub bytes: f64,
  pub latency_ms: f64,
  pub status: u32,
  /// Raw Retry-After header of a congestion response.
  pub retry_after: Option<String>,
  /// For transient / fallback: tls | redirect | connect | timeout | io | decode | internal
  pub error_class: Option<String>,
  pub error: Option<String>,
}

impl FetchOutcome {
  fn kind(kind: &str, started: Instant) -> Self {
    FetchOutcome {
      kind: kind.to_owned(),
      data_json: None,
      revalidated: false,
      bytes: 0.0,
      latency_ms: started.elapsed().as_secs_f64() * 1000.0,
      status: 0,
      retry_after: None,
      error_class: None,
      error: None,
    }
  }

  /// A reqwest error goes in as `without_url()`: the address may hold a token, and this is logged.
  fn failed(kind: &str, class: &str, error: impl ToString, started: Instant) -> Self {
    FetchOutcome {
      error_class: Some(class.to_owned()),
      error: Some(error.to_string()),
      ..Self::kind(kind, started)
    }
  }
}

fn client() -> std::result::Result<&'static reqwest::Client, String> {
  static CLIENT: OnceLock<std::result::Result<reqwest::Client, String>> = OnceLock::new();
  CLIENT
    .get_or_init(|| {
      let _ = rustls::crypto::ring::default_provider().install_default();
      let mut builder = reqwest::Client::builder()
        .http1_only()
        // The JS transport ignores proxy env vars; stay identical.
        .no_proxy()
        // `Referer` would repeat the address, which may hold a token, at the host a redirect names.
        .referer(false)
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
          if follows_here(attempt.previous(), attempt.url()) {
            attempt.follow()
          } else {
            attempt.error("a redirect that the JS transport has to follow")
          }
        }))
        .connect_timeout(CONNECT_TIMEOUT)
        .pool_idle_timeout(KEEP_ALIVE)
        .pool_max_idle_per_host(POOL_CONNECTIONS)
        .tls_backend_rustls();
      // The OS trust store is used by default; honor Node's extra CA bundle too.
      if let Ok(path) = std::env::var("NODE_EXTRA_CA_CERTS") {
        if let Ok(pem) = std::fs::read(&path) {
          for cert in reqwest::Certificate::from_pem_bundle(&pem).unwrap_or_default() {
            builder = builder.add_root_certificate(cert);
          }
        }
      }
      builder.build().map_err(|e| e.to_string())
    })
    .as_ref()
    .map_err(Clone::clone)
}

/// Whether the next hop of a redirect carries the token where the JS transport would. reqwest builds
/// every hop from the first headers and drops the token against the hop before only: once a chain has
/// left its first origin, the hop after that would carry it again, in plain text after a step down to
/// http. And from http to https of the same host it drops what the JS transport keeps.
fn follows_here(previous: &[reqwest::Url], next: &reqwest::Url) -> bool {
  let first = &previous[0];
  let upgrade =
    first.scheme() == "http" && next.scheme() == "https" && next.host_str() == first.host_str();
  let left = previous.iter().any(|url| url.origin() != first.origin());
  !upgrade && !left && previous.len() <= 10
}

/// Whether a TLS failure is anywhere in the error chain. rustls errors reach
/// us wrapped in `std::io::Error`, whose `source()` skips the wrapped error
/// itself, so io errors are unwrapped explicitly.
fn is_tls_error(error: &(dyn std::error::Error + 'static)) -> bool {
  let mut current = Some(error);
  while let Some(err) = current {
    if err.is::<rustls::Error>() {
      return true;
    }
    if let Some(inner) = err
      .downcast_ref::<std::io::Error>()
      .and_then(|io| io.get_ref())
    {
      if is_tls_error(inner) {
        return true;
      }
    }
    current = err.source();
  }
  false
}

/// Classify a reqwest error; TLS problems are what the JS side retries with Node's own stack.
fn error_class(error: &reqwest::Error) -> &'static str {
  if is_tls_error(error) {
    "tls"
  } else if error.is_timeout() {
    "timeout"
  } else if error.is_connect() {
    "connect"
  } else if error.is_redirect() {
    "redirect"
  } else {
    "io"
  }
}

/// Start tracking a request; the receiver fires when it is cancelled.
fn register(id: Option<u32>) -> Option<oneshot::Receiver<()>> {
  let id = id?;
  let (tx, rx) = oneshot::channel();
  let mut map = in_flight();
  match map.remove(&id) {
    Some(Slot::Cancelled) => {
      let _ = tx.send(());
    }
    _ => {
      map.insert(id, Slot::Pending(tx));
    }
  }
  Some(rx)
}

fn unregister(id: Option<u32>) {
  if let Some(id) = id {
    in_flight().remove(&id);
  }
}

async fn run(request: FetchRequest, started: Instant) -> FetchOutcome {
  let client = match client() {
    Ok(client) => client,
    Err(error) => return FetchOutcome::failed("fallback", "internal", error, started),
  };

  let cached = match request.cache_file.clone() {
    Some(file) => tokio::task::spawn_blocking(move || inup_core::read_cache_entry(&file))
      .await
      .ok()
      .flatten(),
    None => None,
  };

  let mut http = client
    .get(&request.url)
    .header(
      "accept",
      if request.full_metadata == Some(true) {
        "application/json"
      } else {
        "application/vnd.npm.install-v1+json"
      },
    )
    .header("accept-encoding", "gzip, deflate, br");
  if let Some(auth) = &request.authorization {
    http = http.header("authorization", auth);
  }
  if let Some(entry) = &cached {
    http = http.header("if-none-match", &entry.etag);
  }

  let headers_timeout = Duration::from_millis(
    request
      .headers_timeout_ms
      .unwrap_or(DEFAULT_HEADERS_TIMEOUT_MS)
      .into(),
  );
  let mut response = match tokio::time::timeout(headers_timeout, http.send()).await {
    Err(_) => return FetchOutcome::failed("transient", "timeout", "headers timeout", started),
    Ok(Err(error)) => {
      let class = error_class(&error);
      let kind = if class == "tls" || class == "redirect" {
        "fallback"
      } else {
        "transient"
      };
      return FetchOutcome::failed(kind, class, error.without_url(), started);
    }
    Ok(Ok(response)) => response,
  };

  let status = response.status().as_u16();
  if status == 304 {
    if let Some(entry) = cached {
      return FetchOutcome {
        kind: "success".into(),
        data_json: Some(entry.data.get().to_owned()),
        revalidated: true,
        status: 304,
        ..FetchOutcome::kind("success", started)
      };
    }
  }
  if !(200..300).contains(&status) {
    let kind = match status {
      429 | 503 => "congested",
      408 | 500..=u16::MAX => "retryable",
      _ => "not-found",
    };
    let retry_after = response
      .headers()
      .get("retry-after")
      .and_then(|v| v.to_str().ok())
      .map(str::to_owned);
    return FetchOutcome {
      status: status.into(),
      retry_after,
      ..FetchOutcome::kind(kind, started)
    };
  }

  let header = |name: &str| {
    response
      .headers()
      .get(name)
      .and_then(|v| v.to_str().ok())
      .map(str::to_owned)
  };
  let encoding = header("content-encoding")
    .unwrap_or_default()
    .to_ascii_lowercase();
  let etag = header("etag").filter(|e| !e.is_empty());

  let mut body = Vec::with_capacity(response.content_length().unwrap_or(0) as usize);
  loop {
    // A body that keeps coming has no time limit; one that stops is a stalled connection.
    let next = match tokio::time::timeout(headers_timeout, response.chunk()).await {
      Err(_) => return FetchOutcome::failed("transient", "timeout", "body timeout", started),
      Ok(next) => next,
    };
    match next {
      Ok(Some(chunk)) => {
        RECEIVED_BYTES.fetch_add(chunk.len() as u64, Ordering::Relaxed);
        body.extend_from_slice(&chunk);
      }
      Ok(None) => break,
      Err(error) => {
        let class = error_class(&error);
        return FetchOutcome::failed("transient", class, error.without_url(), started);
      }
    }
  }
  let bytes = body.len() as f64;

  let cache_file = request.cache_file;
  let decoded = tokio::task::spawn_blocking(move || {
    let parsed = inup_core::decode_packument(&body, &encoding)?;
    if let (Some(file), Some(etag)) = (cache_file, etag) {
      // Best-effort, like writeEtag.
      let _ = std::fs::write(file, inup_core::cache_entry_json(&etag, &parsed));
    }
    Ok::<_, inup_core::Error>(inup_core::parsed_json(&parsed))
  })
  .await;

  match decoded {
    Ok(Ok(json)) => FetchOutcome {
      data_json: Some(json),
      bytes,
      status: status.into(),
      ..FetchOutcome::kind("success", started)
    },
    Ok(Err(error)) => FetchOutcome::failed("transient", "decode", error, started),
    Err(error) => FetchOutcome::failed("fallback", "internal", error, started),
  }
}

/// One registry attempt. Never rejects: every failure is an outcome kind, and
/// a panic becomes `fallback` so the JS transport redoes the attempt.
#[napi]
pub async fn fetch_packument(request: FetchRequest) -> Result<FetchOutcome> {
  let started = Instant::now();
  let id = request.request_id;
  let cancelled = register(id);
  let work = AssertUnwindSafe(run(request, started)).catch_unwind();
  let outcome = match cancelled {
    Some(cancelled) => tokio::select! {
      result = work => result,
      _ = cancelled => Ok(FetchOutcome::kind("cancelled", started)),
    },
    None => work.await,
  };
  unregister(id);
  Ok(outcome.unwrap_or_else(|_| FetchOutcome::failed("fallback", "internal", "panic", started)))
}

/// Abort an in-flight `fetchPackument`; it resolves with kind `cancelled`.
/// Call it only for requests whose promise has not settled yet.
#[napi]
pub fn cancel_fetch(request_id: u32) {
  let mut map = in_flight();
  match map.remove(&request_id) {
    Some(Slot::Pending(tx)) => {
      let _ = tx.send(());
    }
    _ => {
      map.insert(request_id, Slot::Cancelled);
    }
  }
}

/// Body bytes received since the last call (feeds the concurrency controller).
#[napi]
pub fn take_received_bytes() -> f64 {
  RECEIVED_BYTES.swap(0, Ordering::Relaxed) as f64
}

#[cfg(test)]
mod tests {
  use std::io::{BufRead, BufReader, Write};
  use std::net::TcpListener;
  use std::sync::mpsc;
  use std::thread;
  use std::time::Instant;

  use super::{follows_here, run, FetchOutcome, FetchRequest};

  /// Answers one request with `response` and hands back what was sent, in lower case.
  fn serve(response: String) -> (u16, thread::JoinHandle<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let request = thread::spawn(move || {
      let (mut stream, _) = listener.accept().unwrap();
      let mut reader = BufReader::new(stream.try_clone().unwrap());
      let mut head = String::new();
      while !head.ends_with("\r\n\r\n") && reader.read_line(&mut head).unwrap() > 0 {}
      stream.write_all(response.as_bytes()).unwrap();
      head.to_lowercase()
    });
    (port, request)
  }

  fn fetch(url: String) -> FetchOutcome {
    let request = FetchRequest {
      url,
      authorization: Some("Bearer made-up".into()),
      cache_file: None,
      full_metadata: None,
      request_id: None,
      headers_timeout_ms: Some(5_000),
    };
    tokio::runtime::Builder::new_current_thread()
      .enable_all()
      .build()
      .unwrap()
      .block_on(run(request, Instant::now()))
  }

  fn redirect(status: u16, location: &str) -> String {
    format!(
      "HTTP/1.1 {status} Redirect\r\nlocation: {location}\r\ncontent-length: 0\r\n\
       connection: close\r\n\r\n"
    )
  }

  /// Answers every request with the next of `responses`, and hands on what was sent.
  fn serve_each(responses: Vec<String>) -> (u16, mpsc::Receiver<String>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let (heads, received) = mpsc::channel();
    thread::spawn(move || {
      for response in responses {
        let (mut stream, _) = listener.accept().unwrap();
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let mut head = String::new();
        while !head.ends_with("\r\n\r\n") && reader.read_line(&mut head).unwrap() > 0 {}
        let _ = heads.send(head.to_lowercase());
        stream.write_all(response.as_bytes()).unwrap();
      }
    });
    (port, received)
  }

  #[test]
  fn no_further_hop_after_another_origin_is_taken_here() {
    for status in [301, 302, 303, 307, 308] {
      let ok = "HTTP/1.1 200 OK\r\ncontent-length: 0\r\nconnection: close\r\n\r\n";
      let (other, at_other) = serve_each(vec![redirect(status, "/second"), ok.to_owned()]);
      let (own, _at_own) = serve_each(vec![redirect(
        status,
        &format!("http://127.0.0.1:{other}/first"),
      )]);

      let outcome = fetch(format!("http://127.0.0.1:{own}/demo"));

      let received: Vec<String> = at_other.try_iter().collect();
      assert!(
        !received.iter().any(|head| head.contains("made-up")),
        "{status}: {received:?}"
      );
      assert_eq!(outcome.kind, "fallback", "{status}: {:?}", outcome.error);
    }
  }

  #[test]
  fn from_http_to_https_of_the_same_host_is_left_to_the_js_transport() {
    // Nothing listens there: the redirect must not be followed here at all.
    let secure = TcpListener::bind("127.0.0.1:0")
      .unwrap()
      .local_addr()
      .unwrap()
      .port();
    let (own, _at_own) = serve_each(vec![redirect(
      307,
      &format!("https://127.0.0.1:{secure}/demo"),
    )]);

    let outcome = fetch(format!("http://127.0.0.1:{own}/demo"));

    assert_eq!(outcome.kind, "fallback", "{:?}", outcome.error);
  }

  #[test]
  fn which_redirects_are_followed_here() {
    let follows = |previous: &[&str], next: &str| {
      let previous: Vec<reqwest::Url> = previous.iter().map(|url| url.parse().unwrap()).collect();
      follows_here(&previous, &next.parse().unwrap())
    };
    let first = "https://a.example/x";

    assert!(follows(&[first], "https://b.example/"));
    assert!(follows(&[first], "http://a.example/"));
    assert!(follows(&[first; 10], first));
    assert!(!follows(&[first; 11], first));
    assert!(!follows(
      &[first, "http://a.example/"],
      "http://a.example/y"
    ));
    assert!(!follows(&[first, "https://b.example/"], first));
    assert!(!follows(&["http://a.example/"], "https://a.example/"));
    assert!(follows(&["http://a.example/"], "https://b.example/"));
  }

  #[test]
  fn a_redirect_gets_neither_the_token_nor_the_address_it_came_from() {
    let body = r#"{"versions":{"1.0.0":{}}}"#;
    let (other, at_other) = serve(format!(
      "HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
      body.len()
    ));
    let (own, at_own) = serve(format!(
      "HTTP/1.1 307 Temporary Redirect\r\nlocation: http://127.0.0.1:{other}/demo\r\n\
       content-length: 0\r\nconnection: close\r\n\r\n"
    ));

    let outcome = fetch(format!("http://127.0.0.1:{own}/s3cret/demo"));

    assert_eq!(outcome.kind, "success", "{:?}", outcome.error);
    assert!(at_own
      .join()
      .unwrap()
      .contains("authorization: bearer made-up"));
    let followed = at_other.join().unwrap();
    assert!(followed.starts_with("get /demo "), "{followed}");
    assert!(!followed.contains("made-up"), "{followed}");
    assert!(!followed.contains("s3cret"), "{followed}");
  }

  #[test]
  fn a_failure_does_not_name_the_address() {
    // Nothing listens on the port: it was free a moment ago.
    let port = TcpListener::bind("127.0.0.1:0")
      .unwrap()
      .local_addr()
      .unwrap()
      .port();

    let outcome = fetch(format!("http://127.0.0.1:{port}/s3cret/demo"));

    let error = outcome.error.unwrap();
    assert!(!error.contains("s3cret"), "{error}");
  }
}
