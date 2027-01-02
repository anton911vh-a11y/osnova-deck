//! RFC 8785 JSON Canonicalization Scheme (JCS) + SHA-256, matching the Node
//! `canonicalJson` in apps/host-agent/src/roomCrypto.ts.
//!
//! This is the shared JCS module for the Harness space design (§17.9). It is
//! exercised by unit tests now and consumed by the relay/host crypto parity work
//! that lands in later stages; until then the non-test binary does not call it.
#![allow(dead_code)]
//!
//! Behaviour parity with the Node reference implementation:
//! - object keys are omitted when their value is `undefined` (N/A in Rust: serde_json
//!   has no undefined; keys absent from a `Value` are simply not serialized);
//! - array entries that are `undefined` serialize as `null` (same N/A note);
//! - keys are sorted by UTF-16 code units (JavaScript `Array.prototype.sort()` order),
//!   matching RFC 8785;
//! - non-finite numbers (NaN/Infinity) are rejected.

use serde_json::Value;
use sha2::{Digest, Sha256};

/// SHA-256 of `bytes`, returned as lowercase hex.
pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

/// Compare two strings by their UTF-16 code units (RFC 8785 / JavaScript default sort).
fn cmp_utf16(a: &str, b: &str) -> std::cmp::Ordering {
    let mut ai = a.encode_utf16();
    let mut bi = b.encode_utf16();
    loop {
        match (ai.next(), bi.next()) {
            (Some(x), Some(y)) if x == y => continue,
            (Some(x), Some(y)) => return x.cmp(&y),
            (Some(_), None) => return std::cmp::Ordering::Greater,
            (None, Some(_)) => return std::cmp::Ordering::Less,
            (None, None) => return std::cmp::Ordering::Equal,
        }
    }
}

/// Serialize a scalar `Value` the way JavaScript `JSON.stringify` does.
fn encode_scalar(value: &Value) -> Result<String, String> {
    match value {
        Value::Null => Ok("null".to_string()),
        Value::Bool(b) => Ok(if *b { "true".to_string() } else { "false".to_string() }),
        Value::Number(n) => {
            if let Some(f) = n.as_f64() {
                if !f.is_finite() {
                    return Err("non-finite-number".to_string());
                }
            }
            Ok(n.to_string())
        }
        Value::String(s) => serde_json::to_string(s).map_err(|e| e.to_string()),
        _ => Err("unserializable-json-value".to_string()),
    }
}

/// RFC 8785 JCS canonicalization of a `serde_json::Value`.
pub fn canonicalize(value: &Value) -> Result<String, String> {
    let mut out = String::new();
    encode(value, &mut out)?;
    Ok(out)
}

/// SHA-256 (hex) of the canonical form of `value`, mirroring Node sha256Hex(canonicalJson(v)).
pub fn hash(value: &Value) -> Result<String, String> {
    Ok(sha256_hex(canonicalize(value)?.as_bytes()))
}

fn encode(value: &Value, out: &mut String) -> Result<(), String> {
    match value {
        Value::Array(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                encode(item, out)?;
            }
            out.push(']');
        }
        Value::Object(map) => {
            out.push('{');
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort_by(|a, b| cmp_utf16(a, b));
            for (i, key) in keys.iter().enumerate() {
                if i > 0 {
                    out.push(',');
                }
                out.push_str(&serde_json::to_string(*key).map_err(|e| e.to_string())?);
                out.push(':');
                encode(&map[*key], out)?;
            }
            out.push('}');
        }
        scalar => out.push_str(&encode_scalar(scalar)?),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture_path() -> std::path::PathBuf {
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("..")
            .join("..")
            .join("docs")
            .join("test-vectors")
            .join("jcs-v1.json")
    }

    #[test]
    fn canonicalize_matches_node_key_sort_and_scalars() {
        let v: Value = serde_json::from_str(r#"{"b":{"d":3,"c":2},"a":1}"#).unwrap();
        assert_eq!(canonicalize(&v).unwrap(), r#"{"a":1,"b":{"c":2,"d":3}}"#);
        assert_eq!(hash(&v).unwrap(), "932875ab5b23eb47bb2711f951d85ba23eef4b50c3e2eb6b5f3f9b9ac1217c6b");
    }

    #[test]
    fn canonicalize_sorts_keys_by_utf16_code_units() {
        // U+E000 (BMP, code unit 0xE000) sorts AFTER U+10000 (surrogate pair 0xD800 0xDC00)
        // under UTF-16 code-unit ordering, matching JavaScript sort() and RFC 8785.
        let low_bmp = char::from_u32(0xE000).unwrap().to_string();
        let supplementary = char::from_u32(0x10000).unwrap().to_string();
        assert_eq!(cmp_utf16(&low_bmp, &supplementary), std::cmp::Ordering::Greater);
        let mut map = serde_json::Map::new();
        map.insert(supplementary.clone(), serde_json::json!(1));
        map.insert(low_bmp.clone(), serde_json::json!(2));
        let v = Value::Object(map);
        let canonical = canonicalize(&v).unwrap();
        // The supplementary key (surrogate pair 0xD800...) must precede the BMP key.
        let expected_prefix = format!("{{\"{supplementary}\"");
        assert!(canonical.starts_with(&expected_prefix), "unexpected: {canonical}");
    }

    #[test]
    fn rejects_non_finite_numbers_and_non_json() {
        // serde_json cannot parse NaN/Infinity/undefined (they are not valid JSON), so
        // rejection happens at the boundary - the controlled representation per the spec.
        assert!(serde_json::from_str::<Value>("{\"a\":NaN}").is_err());
        assert!(serde_json::from_str::<Value>("{\"a\":Infinity}").is_err());
        assert!(serde_json::from_str::<Value>("{\"a\":undefined}").is_err());
    }

    #[test]
    fn jcs_fixtures_match_shared_hashes() {
        let raw = std::fs::read_to_string(fixture_path()).expect("read jcs-v1.json");
        let doc: Value = serde_json::from_str(&raw).expect("parse jcs-v1.json");
        let vectors = doc["vectors"].as_array().expect("vectors must be an array");
        assert!(!vectors.is_empty(), "jcs-v1.json must contain vectors");

        let required = [
            "resultCore-basic",
            "key-sort",
            "approval-policy",
            "reviewCore-basic",
            "execution-grant",
            "review-grant",
            "command-envelope",
            "signed-snapshot-keys",
            "signed-snapshot-access",
            "signed-snapshot-bindings",
            "bundle-part",
            "approval-override-review",
            "approval-override-resolve",
        ];
        let mut names: std::collections::HashSet<&str> = std::collections::HashSet::new();

        for vector in vectors {
            let name = vector["name"].as_str().unwrap_or("<unnamed>");
            let canonical = vector["canonical"]
                .as_str()
                .unwrap_or_else(|| panic!("{name}: missing canonical"));
            let expected_sha = vector["sha256"]
                .as_str()
                .unwrap_or_else(|| panic!("{name}: missing sha256"));
            names.insert(name);

            assert_eq!(
                sha256_hex(canonical.as_bytes()),
                expected_sha,
                "{name}: fixture canonical hash mismatch"
            );

            // When `canonical` is a JSON document, our canonicalizer must be idempotent over
            // it (proving key ordering and escaping match). Prompt-template vectors (e.g.
            // rework-block-example, review-template-example) carry plain text, not JSON, so
            // they only take the direct hash check above.
            if let Ok(parsed) = serde_json::from_str::<Value>(canonical) {
                assert_eq!(
                    canonicalize(&parsed).unwrap(),
                    canonical,
                    "{name}: round-trip canonicalization mismatch"
                );
            }

            if let Some(input) = vector["inputJson"].as_str() {
                if let Ok(parsed_input) = serde_json::from_str::<Value>(input) {
                    let canonicalized = canonicalize(&parsed_input).unwrap();
                    assert_eq!(canonicalized, canonical, "{name}: inputJson canonicalization mismatch");
                    assert_eq!(sha256_hex(canonicalized.as_bytes()), expected_sha, "{name}: inputJson hash mismatch");
                }
            }
        }

        for name in required {
            assert!(names.contains(name), "required vector missing from jcs-v1.json: {name}");
        }
    }
}
