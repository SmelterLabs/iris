#!/usr/bin/env python3
"""Generate and verify Iris's Rust Hermes gateway contract (`src-tauri/src/gateway_contract.rs`).

Reads Hermes's machine-readable OpenRPC contract (`apps/shared/src/gateway-contract.openrpc.json`)
and generates:
  - Typed Rust request/response structs for the methods Iris calls on `/api/ws`
  - The contract version, OpenRPC version, surface fingerprint, and method/field manifest
  - Runtime contract drift verification (`check_contract`) that compares what Iris was built
    against with both live `runtime.describe` output and the installed Hermes contract file.

Usage:
  python scripts/gen_gateway_contract.py [--contract PATH]
  python scripts/gen_gateway_contract.py --check [--contract PATH]
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
from pathlib import Path
from typing import Any

REPO_ROOT = Path(__file__).resolve().parent.parent
OUT_PATH = REPO_ROOT / "src-tauri" / "src" / "gateway_contract.rs"

# The gateway contract surface Iris uses (Phase 1 + Phase 2 foundation).
# Each entry is (method_name, is_canonical_method, required_param_fields_iris_sends).
IRIS_METHODS: list[tuple[str, bool, list[str]]] = [
    ("runtime.describe", True, []),
    ("config.set", True, ["session_id", "key", "value", "profile"]),
    ("client.capabilities", False, ["server_requests", "client"]),
    ("client.hello", True, ["capabilities", "watermarks"]),
    ("session.create", True, ["request_id", "source", "cwd", "model", "provider", "title", "reasoning", "client", "profile"]),
    ("session.resume", True, ["session_id", "omit_messages", "profile"]),
    ("session.detach", True, ["session_id"]),
    ("session.info", True, ["session_id"]),
    ("session.list", True, ["scope", "limit", "profile"]),
    ("session.mutate", True, ["session_id", "request_id", "expected_revision", "expected_generation", "operation", "payload"]),
    ("session.stats", True, ["session_id"]),
    ("session.events.since", True, ["session_id", "last_sequence", "replay_epoch", "profile"]),
    ("session.transcript", True, ["session_id", "cursor", "limit", "order", "profile"]),
    ("session.steer", True, ["session_id", "execution_generation", "text", "profile"]),
    ("session.interrupt", True, ["session_id", "execution_generation", "profile"]),
    ("prompt.submit", True, ["session_id", "submission_id", "text", "attachments", "model_override", "profile"]),
    ("prompt.receipt", True, ["session_id", "admission_id", "include_result"]),
    ("prompt.cancel", True, ["session_id", "admission_id"]),
    ("prompt.resolve_unknown", True, ["session_id", "admission_id", "execution_generation"]),
    ("approval.respond", True, ["session_id", "execution_generation", "prompt_id", "choice", "profile"]),
    ("clarify.respond", True, ["session_id", "execution_generation", "prompt_id", "answer"]),
    ("image.attach_bytes", True, ["session_id", "content_base64", "filename", "profile"]),
    ("model.options", False, ["profile", "refresh"]),
    ("commands.catalog", False, ["profile"]),
]

# Schemas emitted as typed Rust structs (in deterministic order).
GENERATED_STRUCTS: list[tuple[str, str, bool]] = [
    # (OpenRPC schema name, Rust struct name, add_profile_if_missing)
    ("SessionCreateDescriptor", "SessionCreateDescriptor", False),
    ("RuntimeDescribeResult", "RuntimeDescribeResult", False),
    ("CanonicalClientIdentity", "ClientIdentity", False),
    ("ClientCapabilitiesParams", "ClientCapabilitiesParams", False),
    ("ClientHelloParams", "ClientHelloParams", False),
    ("CanonicalCreateParams", "SessionCreateParams", False),
    ("CanonicalResumeParams", "SessionResumeParams", False),
    ("CanonicalSubmitParams", "PromptSubmitParams", False),
    ("CanonicalApprovalParams", "ApprovalRespondParams", False),
    ("ClarifyRespondParams", "ClarifyRespondParams", True),
    ("CanonicalCorrectionParams", "SessionSteerParams", False),
    ("CanonicalInterruptParams", "SessionInterruptParams", False),
    ("PromptCancelParams", "PromptCancelParams", True),
    ("PromptReceiptParams", "PromptReceiptParams", True),
    ("PromptResolveUnknownParams", "PromptResolveUnknownParams", True),
    ("SessionMutateParams", "SessionMutateParams", True),
    ("CanonicalListParams", "SessionListParams", False),
    ("CanonicalEventsParams", "SessionEventsSinceParams", False),
    ("ImageAttachBytesParams", "ImageAttachBytesParams", False),
    ("SessionStatsParams", "SessionStatsParams", True),
]

REQUIRED_CAPABILITIES = [
    "durable-admission-v1",
    "event-replay-v1",
    "local-cli-create-v1",
]
REQUIRED_CREATE_SOURCES = ["tui"]
REQUIRED_CREATE_PARAMS = ["cwd", "model", "provider", "request_id", "source"]

RUST_KEYWORDS = {"type", "match", "ref", "mod", "fn", "in", "move", "use", "self", "super", "loop", "where", "async", "await"}


def discover_contract(explicit: str | None) -> Path:
    candidates: list[Path] = []
    if explicit:
        candidates.append(Path(explicit))
    env_path = os.environ.get("HERMES_CONTRACT_PATH")
    if env_path:
        candidates.append(Path(env_path))
    hermes_home = os.environ.get("HERMES_HOME")
    if hermes_home:
        candidates.append(Path(hermes_home) / "hermes-agent" / "apps" / "shared" / "src" / "gateway-contract.openrpc.json")
    home = Path.home()
    candidates.append(home / ".hermes" / "hermes-agent" / "apps" / "shared" / "src" / "gateway-contract.openrpc.json")
    local_app_data = os.environ.get("LOCALAPPDATA")
    if local_app_data:
        candidates.append(Path(local_app_data) / "hermes" / "hermes-agent" / "apps" / "shared" / "src" / "gateway-contract.openrpc.json")
    for candidate in candidates:
        if candidate.is_file():
            return candidate
    raise SystemExit(
        "Could not locate Hermes gateway-contract.openrpc.json. "
        "Pass --contract <path> or set HERMES_CONTRACT_PATH / HERMES_HOME."
    )


def resolve_schema_ref(doc: dict[str, Any], ref: str | None) -> tuple[str | None, dict[str, Any]]:
    if not ref or not ref.startswith("#/components/schemas/"):
        return None, {}
    name = ref.split("/")[-1]
    return name, doc.get("components", {}).get("schemas", {}).get(name, {})


def method_lookup(doc: dict[str, Any]) -> tuple[dict[str, dict[str, Any]], dict[str, dict[str, Any]]]:
    canonical = {m["name"]: m for m in doc.get("x-canonical-methods", []) if isinstance(m, dict) and "name" in m}
    regular = {m["name"]: m for m in doc.get("methods", []) if isinstance(m, dict) and "name" in m}
    return canonical, regular


def schema_param_properties(doc: dict[str, Any], method_obj: dict[str, Any]) -> set[str]:
    params = method_obj.get("params") or []
    if not params:
        return set()
    p0 = params[0].get("schema") or {}
    if "$ref" in p0:
        _, resolved = resolve_schema_ref(doc, p0["$ref"])
        return set((resolved.get("properties") or {}).keys())
    return set((p0.get("properties") or {}).keys())


def surface_fingerprint(doc: dict[str, Any]) -> tuple[str, list[dict[str, Any]]]:
    canonical, regular = method_lookup(doc)
    surface: list[dict[str, Any]] = []
    for name, is_canonical, expected_fields in IRIS_METHODS:
        m = canonical.get(name) if is_canonical else regular.get(name)
        if m is None:
            m = regular.get(name) or canonical.get(name)
        if m is None:
            raise SystemExit(f"Contract is missing required method: {name}")
        props = sorted(schema_param_properties(doc, m))
        missing = [f for f in expected_fields if f not in props]
        if missing:
            raise SystemExit(f"Contract method '{name}' is missing expected fields: {missing} (found: {props})")
        surface.append({
            "method": name,
            "canonical": is_canonical,
            "fields": sorted(expected_fields),
        })
    canonical_json = json.dumps(
        {
            "openrpc": doc.get("openrpc"),
            "version": (doc.get("info") or {}).get("version"),
            "surface": surface,
        },
        sort_keys=True,
        separators=(",", ":"),
    ).encode("utf-8")
    return hashlib.sha256(canonical_json).hexdigest(), surface


def rust_type(prop: dict[str, Any], required: bool, known_structs: dict[str, str]) -> str:
    base = _rust_base_type(prop, known_structs)
    if not required and not base.startswith("Option<"):
        return f"Option<{base}>"
    return base


def _rust_base_type(prop: dict[str, Any], known_structs: dict[str, str]) -> str:
    if "$ref" in prop:
        ref_name = prop["$ref"].split("/")[-1]
        return known_structs.get(ref_name, "Value")
    if "anyOf" in prop:
        non_null = [branch for branch in prop["anyOf"] if branch.get("type") != "null"]
        has_null = len(non_null) < len(prop["anyOf"])
        if len(non_null) == 1:
            inner = _rust_base_type(non_null[0], known_structs)
            return f"Option<{inner}>" if has_null else inner
        return "Option<Value>" if has_null else "Value"
    t = prop.get("type")
    if t == "string":
        return "String"
    if t == "integer":
        return "i64"
    if t == "number":
        return "f64"
    if t == "boolean":
        return "bool"
    if t == "array":
        items = prop.get("items") or {}
        inner = _rust_base_type(items, known_structs)
        return f"Vec<{inner}>"
    if t == "object":
        return "Value"
    return "Value"


def rust_field_name(wire_name: str) -> tuple[str, bool]:
    if wire_name in RUST_KEYWORDS:
        return f"r#{wire_name}", True
    return wire_name, False


def render_struct(schema_name: str, rust_name: str, schema: dict[str, Any], known_structs: dict[str, str], add_profile: bool) -> str:
    props: dict[str, Any] = dict(schema.get("properties") or {})
    required_set = set(schema.get("required") or [])
    if add_profile and "profile" not in props:
        props["profile"] = {"anyOf": [{"type": "string"}, {"type": "null"}]}

    lines: list[str] = []
    lines.append(f"/// Generated from OpenRPC schema `{schema_name}`.")
    lines.append("#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]")
    lines.append(f"pub struct {rust_name} {{")
    for wire_name, prop in props.items():
        ident, needs_rename = rust_field_name(wire_name)
        is_req = wire_name in required_set
        ty = rust_type(prop, is_req, known_structs)
        if needs_rename:
            lines.append(f'    #[serde(rename = "{wire_name}")]')
        if ty.startswith("Option<"):
            lines.append('    #[serde(default, skip_serializing_if = "Option::is_none")]')
        else:
            lines.append("    #[serde(default)]")
        lines.append(f"    pub {ident}: {ty},")
    lines.append("}")
    return "\n".join(lines)


def generate_rust(doc: dict[str, Any]) -> str:
    schemas = doc.get("components", {}).get("schemas", {})
    info = doc.get("info") or {}
    openrpc_ver = str(doc.get("openrpc") or "")
    contract_title = str(info.get("title") or "Hermes TUI/Desktop gateway")
    contract_ver = str(info.get("version") or "unknown")
    full_sha = hashlib.sha256(
        json.dumps(doc, sort_keys=True, separators=(",", ":")).encode("utf-8")
    ).hexdigest()
    surf_sha, surface = surface_fingerprint(doc)

    known_structs = {schema_name: rust_name for schema_name, rust_name, _ in GENERATED_STRUCTS}

    notifications = sorted(
        n["name"]
        for n in doc.get("x-notifications", [])
        if isinstance(n, dict) and isinstance(n.get("name"), str)
    )

    out: list[str] = []
    out.append("// @generated by scripts/gen_gateway_contract.py from Hermes gateway-contract.openrpc.json.")
    out.append("// Do not edit by hand; regenerate with `python scripts/gen_gateway_contract.py`.")
    out.append("#![allow(dead_code)]")
    out.append("")
    out.append("use serde::{Deserialize, Serialize};")
    out.append("use serde_json::Value;")
    out.append("use std::collections::{BTreeMap, HashSet};")
    out.append("use std::path::{Path, PathBuf};")
    out.append("")
    out.append(f'pub const CONTRACT_TITLE: &str = {json.dumps(contract_title)};')
    out.append(f'pub const CONTRACT_OPENRPC_VERSION: &str = {json.dumps(openrpc_ver)};')
    out.append(f'pub const CONTRACT_VERSION: &str = {json.dumps(contract_ver)};')
    out.append(f'pub const CONTRACT_SHA256: &str = {json.dumps(full_sha)};')
    out.append(f'pub const SURFACE_FINGERPRINT: &str = {json.dumps(surf_sha)};')
    out.append("")
    out.append("pub const REQUIRED_CAPABILITIES: &[&str] = &[")
    for cap in REQUIRED_CAPABILITIES:
        out.append(f"    {json.dumps(cap)},")
    out.append("];")
    out.append("")
    out.append("pub const REQUIRED_CREATE_SOURCES: &[&str] = &[")
    for src in REQUIRED_CREATE_SOURCES:
        out.append(f"    {json.dumps(src)},")
    out.append("];")
    out.append("")
    out.append("pub const REQUIRED_CREATE_PARAMS: &[&str] = &[")
    for p in REQUIRED_CREATE_PARAMS:
        out.append(f"    {json.dumps(p)},")
    out.append("];")
    out.append("")
    out.append("pub const GATEWAY_EVENT_TYPES: &[&str] = &[")
    for ev in notifications:
        out.append(f"    {json.dumps(ev)},")
    out.append("];")
    out.append("")
    out.append("#[derive(Debug, Clone, Copy, PartialEq, Eq)]")
    out.append("pub struct ContractMethodSpec {")
    out.append("    pub method: &'static str,")
    out.append("    pub canonical: bool,")
    out.append("    pub required_fields: &'static [&'static str],")
    out.append("}")
    out.append("")
    out.append("pub const IRIS_CONTRACT_METHODS: &[ContractMethodSpec] = &[")
    for item in surface:
        fields = ", ".join(json.dumps(f) for f in item["fields"])
        out.append(
            f'    ContractMethodSpec {{ method: {json.dumps(item["method"])}, '
            f'canonical: {"true" if item["canonical"] else "false"}, '
            f"required_fields: &[{fields}] }},"
        )
    out.append("];")
    out.append("")

    for schema_name, rust_name, add_profile in GENERATED_STRUCTS:
        schema = schemas.get(schema_name)
        if not isinstance(schema, dict):
            raise SystemExit(f"Contract is missing expected schema: {schema_name}")
        out.append(render_struct(schema_name, rust_name, schema, known_structs, add_profile))
        out.append("")

    out.append(RUNTIME_CHECKER_RUST)
    return "\n".join(out).rstrip() + "\n"


RUNTIME_CHECKER_RUST = r'''
/// Result of comparing the gateway contract Iris was built against with what the connected
/// Hermes gateway (`runtime.describe`) and installed Hermes OpenRPC contract report.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ContractReport {
    pub ok: bool,
    pub built_version: String,
    pub installed_version: Option<String>,
    pub warnings: Vec<String>,
    pub summary: Option<String>,
}

/// Locates the installed Hermes checkout's OpenRPC contract file on this computer, if present.
pub fn find_installed_openrpc(hermes_home: Option<&str>) -> Option<PathBuf> {
    let rel = Path::new("hermes-agent")
        .join("apps")
        .join("shared")
        .join("src")
        .join("gateway-contract.openrpc.json");
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(explicit) = std::env::var("IRIS_HERMES_CONTRACT_PATH") {
        let trimmed = explicit.trim();
        if !trimmed.is_empty() {
            candidates.push(PathBuf::from(trimmed));
        }
    }
    if let Some(home) = hermes_home.map(str::trim).filter(|h| !h.is_empty()) {
        candidates.push(Path::new(home).join(&rel));
    }
    if let Some(dirs) = directories::BaseDirs::new() {
        candidates.push(dirs.home_dir().join(".hermes").join(&rel));
        candidates.push(dirs.data_local_dir().join("hermes").join(&rel));
    }
    candidates.into_iter().find(|path| path.is_file())
}

/// Reads the installed Hermes contract JSON from disk when present.
pub fn read_installed_openrpc(hermes_home: Option<&str>) -> Option<String> {
    let path = find_installed_openrpc(hermes_home)?;
    std::fs::read_to_string(path).ok()
}

/// Compares the contract Iris was built against with:
/// 1. The live `runtime.describe` answer from the connected gateway, and
/// 2. Optionally, the installed Hermes `gateway-contract.openrpc.json` text.
///
/// Any version change, missing required capability, missing required method, or removed
/// required parameter produces a named warning suitable for Settings and diagnostics.
pub fn check_contract(describe: &Value, installed_openrpc_json: Option<&str>) -> ContractReport {
    let mut warnings: Vec<String> = Vec::new();
    let mut installed_version: Option<String> = None;

    let str_list = |value: Option<&Value>| -> HashSet<String> {
        value
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|v| v.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default()
    };

    let caps = str_list(describe.get("capabilities"));
    let missing_caps: Vec<&str> = REQUIRED_CAPABILITIES
        .iter()
        .copied()
        .filter(|cap| !caps.contains(*cap))
        .collect();
    if !missing_caps.is_empty() {
        warnings.push(format!(
            "Gateway runtime is missing expected capabilities: {}.",
            missing_caps.join(", ")
        ));
    }

    let sources = str_list(describe.pointer("/session_create/sources"));
    let missing_sources: Vec<&str> = REQUIRED_CREATE_SOURCES
        .iter()
        .copied()
        .filter(|src| !sources.contains(*src))
        .collect();
    if !missing_sources.is_empty() {
        warnings.push(format!(
            "Gateway session_create is missing expected sources: {}.",
            missing_sources.join(", ")
        ));
    }

    let create_params = str_list(describe.pointer("/session_create/parameters"));
    let missing_params: Vec<&str> = REQUIRED_CREATE_PARAMS
        .iter()
        .copied()
        .filter(|param| !create_params.contains(*param))
        .collect();
    if !missing_params.is_empty() {
        warnings.push(format!(
            "Gateway session_create is missing expected parameters: {}.",
            missing_params.join(", ")
        ));
    }

    if let Some(raw) = installed_openrpc_json {
        match serde_json::from_str::<Value>(raw) {
            Err(_) => {
                warnings.push(
                    "Installed Hermes gateway contract file could not be parsed as JSON.".to_string(),
                );
            }
            Ok(doc) => {
                let ver = doc
                    .pointer("/info/version")
                    .and_then(Value::as_str)
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string);
                installed_version = ver.clone();
                match ver.as_deref() {
                    Some(v) if v != CONTRACT_VERSION => {
                        warnings.push(format!(
                            "Hermes gateway contract version mismatch: Iris expects v{CONTRACT_VERSION}, installed Hermes reports v{v}."
                        ));
                    }
                    None => {
                        warnings.push(format!(
                            "Installed Hermes gateway contract has no info.version (Iris expects v{CONTRACT_VERSION})."
                        ));
                    }
                    _ => {}
                }

                let schemas = doc.pointer("/components/schemas").and_then(Value::as_object);
                let index_methods = |key: &str| -> BTreeMap<String, &Value> {
                    doc.get(key)
                        .and_then(Value::as_array)
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|m| {
                                    let name = m.get("name").and_then(Value::as_str)?;
                                    Some((name.to_string(), m))
                                })
                                .collect()
                        })
                        .unwrap_or_default()
                };
                let canonical = index_methods("x-canonical-methods");
                let regular = index_methods("methods");

                let mut missing_methods: Vec<&str> = Vec::new();
                let mut missing_fields: Vec<String> = Vec::new();

                for spec in IRIS_CONTRACT_METHODS {
                    let method_obj = if spec.canonical {
                        canonical.get(spec.method).or_else(|| regular.get(spec.method))
                    } else {
                        regular.get(spec.method).or_else(|| canonical.get(spec.method))
                    };
                    let Some(method_obj) = method_obj else {
                        missing_methods.push(spec.method);
                        continue;
                    };
                    let props = extract_method_param_properties(method_obj, schemas);
                    let absent: Vec<&str> = spec
                        .required_fields
                        .iter()
                        .copied()
                        .filter(|f| !props.contains(*f))
                        .collect();
                    if !absent.is_empty() {
                        missing_fields.push(format!("{} ({})", spec.method, absent.join(", ")));
                    }
                }

                if !missing_methods.is_empty() {
                    warnings.push(format!(
                        "Installed Hermes contract is missing methods Iris uses: {}.",
                        missing_methods.join(", ")
                    ));
                }
                if !missing_fields.is_empty() {
                    warnings.push(format!(
                        "Installed Hermes contract removed fields Iris sends: {}.",
                        missing_fields.join("; ")
                    ));
                }
            }
        }
    }

    let ok = warnings.is_empty();
    let summary = if ok {
        None
    } else {
        Some(warnings.join(" "))
    };
    ContractReport {
        ok,
        built_version: CONTRACT_VERSION.to_string(),
        installed_version,
        warnings,
        summary,
    }
}

fn extract_method_param_properties(
    method_obj: &Value,
    schemas: Option<&serde_json::Map<String, Value>>,
) -> HashSet<String> {
    let Some(first_schema) = method_obj
        .get("params")
        .and_then(Value::as_array)
        .and_then(|arr| arr.first())
        .and_then(|p| p.get("schema"))
    else {
        return HashSet::new();
    };
    let resolved = if let Some(ref_str) = first_schema.get("$ref").and_then(Value::as_str) {
        ref_str
            .strip_prefix("#/components/schemas/")
            .and_then(|name| schemas.and_then(|map| map.get(name)))
            .unwrap_or(first_schema)
    } else {
        first_schema
    };
    resolved
        .get("properties")
        .and_then(Value::as_object)
        .map(|map| map.keys().cloned().collect())
        .unwrap_or_default()
}
'''


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--contract", help="Path to Hermes gateway-contract.openrpc.json")
    parser.add_argument(
        "--check",
        action="store_true",
        help="Verify src-tauri/src/gateway_contract.rs matches the Hermes contract without writing.",
    )
    args = parser.parse_args()

    contract_path = discover_contract(args.contract)
    doc = json.loads(contract_path.read_text(encoding="utf-8"))
    rendered = generate_rust(doc)

    if args.check:
        if not OUT_PATH.is_file():
            sys.stderr.write(f"ERROR: {OUT_PATH} does not exist. Run python scripts/gen_gateway_contract.py\n")
            raise SystemExit(1)
        existing = OUT_PATH.read_text(encoding="utf-8").replace("\r\n", "\n")
        if existing != rendered:
            sys.stderr.write(
                f"ERROR: {OUT_PATH.relative_to(REPO_ROOT)} is out of date with {contract_path}.\n"
                "Re-run `python scripts/gen_gateway_contract.py` to update Iris's generated contract.\n"
            )
            raise SystemExit(1)
        print(
            f"OK: {OUT_PATH.relative_to(REPO_ROOT)} matches Hermes contract "
            f"v{(doc.get('info') or {}).get('version')} ({len(IRIS_METHODS)} methods)."
        )
        return

    OUT_PATH.write_text(rendered, encoding="utf-8", newline="\n")
    print(
        f"Generated {OUT_PATH.relative_to(REPO_ROOT)} from {contract_path.name} "
        f"(v{(doc.get('info') or {}).get('version')}, {len(GENERATED_STRUCTS)} structs, {len(IRIS_METHODS)} checked methods)."
    )


if __name__ == "__main__":
    main()
