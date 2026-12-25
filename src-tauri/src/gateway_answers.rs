//! Limits on what Iris takes in from a gateway. A gateway is another computer's program, so
//! nothing it sends is read, parsed or stored without a bound: a broken or hostile one must not
//! be able to fill the memory of the app or of the computer it runs on.
//!
//! Read every new kind of gateway answer through this module, never with `Response::json`,
//! `bytes` or `text`.

use crate::gateway::GatewayError;
use serde::de::DeserializeOwned;
use std::time::Duration;

/// Most a gateway may send in one answer, or in one event of a run's stream.
pub(crate) const MAX_ANSWER_BYTES: usize = 16 * 1024 * 1024;
/// The messages of a session hold whole tool results, so a page of them may be larger.
pub(crate) const MAX_MESSAGES_BYTES: usize = 64 * 1024 * 1024;
/// Health answers are small and asked for all the time.
pub(crate) const MAX_HEALTH_BYTES: usize = 1024 * 1024;
/// The answer to an upload is a short receipt.
const MAX_UPLOAD_ANSWER_BYTES: usize = 64 * 1024;
/// How long the receipt of an upload may take once the gateway has started to answer. The
/// upload itself has no deadline, so its request has none either.
pub(crate) const UPLOAD_ANSWER_DEADLINE: Duration = Duration::from_secs(20);
/// A session id is kept in several lists for as long as Iris runs, so one that is longer than
/// any gateway makes them is not accepted.
pub(crate) const MAX_SESSION_ID_BYTES: usize = 512;
/// A JSON value of a few bytes takes up many times that in memory, so a text limited to some
/// size may hold only one value for each of this many bytes of the limit.
const BYTES_PER_JSON_VALUE: usize = 128;

fn too_large(message: String) -> GatewayError {
    GatewayError::Api { status: 413, message }
}

/// Reads a response body whole, up to `max_bytes`.
pub(crate) async fn read_body(
    mut resp: reqwest::Response,
    max_bytes: usize,
) -> Result<Vec<u8>, GatewayError> {
    let refuse = || too_large(format!("the gateway's answer is over the limit of {max_bytes} bytes"));
    if resp.content_length().is_some_and(|len| len > max_bytes as u64) {
        return Err(refuse());
    }
    let mut out = Vec::new();
    while let Some(chunk) = resp.chunk().await? {
        if out.len() + chunk.len() > max_bytes {
            return Err(refuse());
        }
        out.extend_from_slice(&chunk);
    }
    Ok(out)
}

/// Parses JSON from a gateway that was read with the limit `max_bytes`, unless it holds more
/// values than such a text may (see [`BYTES_PER_JSON_VALUE`]).
pub(crate) fn parse_json<T: DeserializeOwned>(
    bytes: &[u8],
    max_bytes: usize,
) -> Result<T, GatewayError> {
    let max_values = max_bytes / BYTES_PER_JSON_VALUE;
    if count_json_values(bytes) > max_values {
        return Err(too_large(format!(
            "the gateway's answer is over the limit of {max_values} JSON values"
        )));
    }
    Ok(serde_json::from_slice(bytes)?)
}

/// Reads and parses a JSON body, whatever the status of the answer.
pub(crate) async fn read_json_body<T: DeserializeOwned>(
    resp: reqwest::Response,
    max_bytes: usize,
) -> Result<T, GatewayError> {
    parse_json(&read_body(resp, max_bytes).await?, max_bytes)
}

/// Reads the receipt of an upload. One that is not JSON, or too long to be a receipt, counts as
/// `Null`: the status already says whether the file arrived.
pub(crate) async fn read_upload_answer(
    resp: reqwest::Response,
    deadline: Duration,
) -> Result<serde_json::Value, GatewayError> {
    match tokio::time::timeout(deadline, read_body(resp, MAX_UPLOAD_ANSWER_BYTES)).await {
        Ok(Ok(bytes)) => Ok(parse_json(&bytes, MAX_UPLOAD_ANSWER_BYTES).unwrap_or_default()),
        Ok(Err(GatewayError::Api { status: 413, .. })) => Ok(serde_json::Value::Null),
        Ok(Err(err)) => Err(err),
        Err(_) => Err(GatewayError::Http("the gateway stopped answering".to_string())),
    }
}

/// Every value but the first follows an opening bracket or a comma, or the name of a field that
/// does, so those outside of strings are counted.
fn count_json_values(bytes: &[u8]) -> usize {
    let (mut count, mut in_string, mut escaped) = (0, false, false);
    for &byte in bytes {
        if escaped {
            escaped = false;
        } else if in_string {
            in_string = byte != b'"';
            escaped = byte == b'\\';
        } else if byte == b'"' {
            in_string = true;
        } else if matches!(byte, b',' | b'[' | b'{') {
            count += 1;
        }
    }
    count
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn json_with_more_values_than_its_limit_allows_is_refused() {
        let list = |items: usize| format!("[{}0]", "0,".repeat(items - 1));
        // Room for ten values: the list itself takes one, every item after the first another.
        let limit = 10 * BYTES_PER_JSON_VALUE;
        assert_eq!(parse_json::<Vec<u8>>(list(10).as_bytes(), limit).unwrap().len(), 10);
        assert!(matches!(
            parse_json::<Vec<u8>>(list(11).as_bytes(), limit),
            Err(GatewayError::Api { status: 413, .. })
        ));

        let text = r#"{"text":"[1,2,3,4,5,6,7,8,9,10] \\\" ,,,{{{","n":1}"#;
        assert_eq!(count_json_values(text.as_bytes()), 2);
        assert_eq!(parse_json::<Value>(text.as_bytes(), limit).unwrap()["n"], 1);
    }
}
