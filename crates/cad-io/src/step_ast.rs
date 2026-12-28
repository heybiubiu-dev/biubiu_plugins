// SPDX-License-Identifier: MIT
//! Pure-Rust ISO 10303-21 (STEP Part-21) header & entity AST parser.
//!
//! Parses HEADER (`FILE_DESCRIPTION`, `FILE_NAME`, `FILE_SCHEMA`) and DATA section
//! entity instances (`#id = ENTITY_NAME(params...);` including typed parameters,
//! enums, strings with `''` escaping, lists, references, `$`, `*`, and complex
//! parenthesized entity records). Zero external dependencies, WASM-native.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::CadImportDiagnostic;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind", content = "value")]
pub enum StepValue {
    String(String),
    Int(i64),
    Real(f64),
    Ref(u64),
    Enum(String),
    Omitted,
    Derived,
    List(Vec<StepValue>),
    Typed {
        type_name: String,
        value: Box<StepValue>,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StepEntity {
    pub id: u64,
    pub entity_type: String,
    pub params: Vec<StepValue>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub complex_parts: Vec<(String, Vec<StepValue>)>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StepHeader {
    pub file_description: Vec<String>,
    pub implementation_level: Option<String>,
    pub file_name: Option<String>,
    pub timestamp: Option<String>,
    pub author: Vec<String>,
    pub organization: Vec<String>,
    pub preprocessor_version: Option<String>,
    pub originating_system: Option<String>,
    pub authorization: Option<String>,
    pub file_schemas: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StepAstDocument {
    pub header: StepHeader,
    pub entity_count: usize,
    pub entity_type_counts: BTreeMap<String, usize>,
    pub products: Vec<String>,
    pub solid_count: usize,
    pub face_count: usize,
    pub point_count: usize,
    pub entities: Vec<StepEntity>,
    pub diagnostics: Vec<CadImportDiagnostic>,
}

#[derive(Clone, Debug, PartialEq)]
enum Tok {
    Ident(String),
    Str(String),
    Int(i64),
    Real(f64),
    Ref(u64),
    Enum(String),
    LParen,
    RParen,
    Comma,
    Semi,
    Eq,
    Dollar,
    Star,
}

fn strip_comments(src: &str) -> String {
    let bytes = src.as_bytes();
    let mut out = String::with_capacity(src.len());
    let mut i = 0;
    let mut in_str = false;
    while i < bytes.len() {
        if in_str {
            if bytes[i] == b'\'' {
                out.push('\'');
                if i + 1 < bytes.len() && bytes[i + 1] == b'\'' {
                    out.push('\'');
                    i += 2;
                    continue;
                }
                in_str = false;
                i += 1;
            } else {
                let ch = src[i..].chars().next().unwrap();
                out.push(ch);
                i += ch.len_utf8();
            }
        } else if bytes[i] == b'\'' {
            in_str = true;
            out.push('\'');
            i += 1;
        } else if bytes[i] == b'/' && i + 1 < bytes.len() && bytes[i + 1] == b'*' {
            i += 2;
            while i + 1 < bytes.len() && !(bytes[i] == b'*' && bytes[i + 1] == b'/') {
                i += 1;
            }
            i = (i + 2).min(bytes.len());
            out.push(' ');
        } else {
            let ch = src[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

fn tokenize_step(src: &str) -> Result<Vec<Tok>, String> {
    let clean = strip_comments(src);
    let b = clean.as_bytes();
    let mut toks = Vec::new();
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b' ' | b'\t' | b'\r' | b'\n' => i += 1,
            b'(' => {
                toks.push(Tok::LParen);
                i += 1;
            }
            b')' => {
                toks.push(Tok::RParen);
                i += 1;
            }
            b',' => {
                toks.push(Tok::Comma);
                i += 1;
            }
            b';' => {
                toks.push(Tok::Semi);
                i += 1;
            }
            b'=' => {
                toks.push(Tok::Eq);
                i += 1;
            }
            b'$' => {
                toks.push(Tok::Dollar);
                i += 1;
            }
            b'*' => {
                toks.push(Tok::Star);
                i += 1;
            }
            b'\'' => {
                i += 1;
                let mut s = String::new();
                while i < b.len() {
                    if b[i] == b'\'' {
                        if i + 1 < b.len() && b[i + 1] == b'\'' {
                            s.push('\'');
                            i += 2;
                        } else {
                            i += 1;
                            break;
                        }
                    } else {
                        let ch = clean[i..].chars().next().unwrap();
                        s.push(ch);
                        i += ch.len_utf8();
                    }
                }
                toks.push(Tok::Str(s));
            }
            b'#' => {
                i += 1;
                let start = i;
                while i < b.len() && b[i].is_ascii_digit() {
                    i += 1;
                }
                let id = clean[start..i]
                    .parse::<u64>()
                    .map_err(|_| "invalid STEP entity reference".to_string())?;
                toks.push(Tok::Ref(id));
            }
            b'.' => {
                i += 1;
                let start = i;
                while i < b.len() && b[i] != b'.' {
                    i += 1;
                }
                let name = clean[start..i].to_string();
                if i < b.len() {
                    i += 1;
                }
                toks.push(Tok::Enum(name));
            }
            c if c.is_ascii_digit() || c == b'-' || c == b'+' => {
                let start = i;
                i += 1;
                let mut is_real = false;
                while i < b.len()
                    && (b[i].is_ascii_digit()
                        || b[i] == b'.'
                        || b[i] == b'E'
                        || b[i] == b'e'
                        || b[i] == b'-'
                        || b[i] == b'+')
                {
                    if b[i] == b'.' || b[i] == b'E' || b[i] == b'e' {
                        is_real = true;
                    }
                    if (b[i] == b'-' || b[i] == b'+')
                        && b[i - 1] != b'E'
                        && b[i - 1] != b'e'
                    {
                        break;
                    }
                    i += 1;
                }
                let raw = &clean[start..i];
                if is_real {
                    let v = raw
                        .parse::<f64>()
                        .map_err(|_| format!("invalid STEP real '{raw}'"))?;
                    toks.push(Tok::Real(v));
                } else {
                    let v = raw
                        .parse::<i64>()
                        .map_err(|_| format!("invalid STEP integer '{raw}'"))?;
                    toks.push(Tok::Int(v));
                }
            }
            c if c.is_ascii_alphabetic() || c == b'_' => {
                let start = i;
                while i < b.len()
                    && (b[i].is_ascii_alphanumeric() || b[i] == b'_' || b[i] == b'-')
                {
                    i += 1;
                }
                toks.push(Tok::Ident(clean[start..i].to_ascii_uppercase()));
            }
            _ => {
                i += 1;
            }
        }
    }
    Ok(toks)
}

struct Parser<'a> {
    toks: &'a [Tok],
    pos: usize,
}

impl<'a> Parser<'a> {
    fn peek(&self) -> Option<&'a Tok> {
        self.toks.get(self.pos)
    }
    fn next(&mut self) -> Option<&'a Tok> {
        let t = self.toks.get(self.pos);
        if t.is_some() {
            self.pos += 1;
        }
        t
    }

    fn parse_param_list(&mut self) -> Result<Vec<StepValue>, String> {
        match self.next() {
            Some(Tok::LParen) => {}
            other => return Err(format!("expected '(' in STEP param list, got {other:?}")),
        }
        let mut items = Vec::new();
        if matches!(self.peek(), Some(Tok::RParen)) {
            self.next();
            return Ok(items);
        }
        loop {
            items.push(self.parse_value()?);
            match self.next() {
                Some(Tok::Comma) => continue,
                Some(Tok::RParen) => break,
                other => {
                    return Err(format!(
                        "expected ',' or ')' in STEP param list, got {other:?}"
                    ));
                }
            }
        }
        Ok(items)
    }

    fn parse_value(&mut self) -> Result<StepValue, String> {
        match self.next() {
            Some(Tok::Str(s)) => Ok(StepValue::String(s.clone())),
            Some(Tok::Int(v)) => Ok(StepValue::Int(*v)),
            Some(Tok::Real(v)) => Ok(StepValue::Real(*v)),
            Some(Tok::Ref(id)) => Ok(StepValue::Ref(*id)),
            Some(Tok::Enum(e)) => Ok(StepValue::Enum(e.clone())),
            Some(Tok::Dollar) => Ok(StepValue::Omitted),
            Some(Tok::Star) => Ok(StepValue::Derived),
            Some(Tok::LParen) => {
                let mut list = Vec::new();
                if matches!(self.peek(), Some(Tok::RParen)) {
                    self.next();
                    return Ok(StepValue::List(list));
                }
                loop {
                    list.push(self.parse_value()?);
                    match self.next() {
                        Some(Tok::Comma) => continue,
                        Some(Tok::RParen) => break,
                        other => {
                            return Err(format!("expected ',' or ')' in STEP list, got {other:?}"));
                        }
                    }
                }
                Ok(StepValue::List(list))
            }
            Some(Tok::Ident(name)) => {
                let inner_list = self.parse_param_list()?;
                let inner = if inner_list.len() == 1 {
                    inner_list.into_iter().next().unwrap()
                } else {
                    StepValue::List(inner_list)
                };
                Ok(StepValue::Typed {
                    type_name: name.clone(),
                    value: Box::new(inner),
                })
            }
            other => Err(format!("unexpected STEP token {other:?}")),
        }
    }
}

fn string_list(val: Option<&StepValue>) -> Vec<String> {
    match val {
        Some(StepValue::List(items)) => items
            .iter()
            .filter_map(|v| match v {
                StepValue::String(s) => Some(s.clone()),
                _ => None,
            })
            .collect(),
        _ => Vec::new(),
    }
}

fn opt_string(val: Option<&StepValue>) -> Option<String> {
    match val {
        Some(StepValue::String(s)) => Some(s.clone()),
        _ => None,
    }
}

/// Parses an ISO 10303-21 Part-21 STEP file into a structured AST summary.
pub fn parse_step_ast(input: &str) -> Result<StepAstDocument, String> {
    let toks = tokenize_step(input)?;
    let mut p = Parser { toks: &toks, pos: 0 };
    let mut diagnostics = Vec::new();
    let mut header = StepHeader::default();
    let mut entities = Vec::new();
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    let mut products = Vec::new();

    if !matches!(p.peek(), Some(Tok::Ident(s)) if s == "ISO-10303-21") {
        diagnostics.push(CadImportDiagnostic {
            severity: "warning".to_string(),
            code: "step_missing_banner".to_string(),
            i18n_key: "cad.diag.stepMissingBanner".to_string(),
            handle: None,
            entity_type: None,
            layer: None,
            message: "Missing ISO-10303-21; header banner.".to_string(),
        });
    }

    let mut in_header = false;
    let mut in_data = false;

    while let Some(tok) = p.peek().cloned() {
        match tok {
            Tok::Ident(ref kw) if kw == "HEADER" => {
                p.next();
                if matches!(p.peek(), Some(Tok::Semi)) {
                    p.next();
                }
                in_header = true;
                in_data = false;
            }
            Tok::Ident(ref kw) if kw == "DATA" => {
                p.next();
                if matches!(p.peek(), Some(Tok::LParen)) {
                    let _ = p.parse_param_list();
                }
                if matches!(p.peek(), Some(Tok::Semi)) {
                    p.next();
                }
                in_header = false;
                in_data = true;
            }
            Tok::Ident(ref kw) if kw == "ENDSEC" => {
                p.next();
                if matches!(p.peek(), Some(Tok::Semi)) {
                    p.next();
                }
                in_header = false;
                in_data = false;
            }
            Tok::Ident(ref kw) if kw == "END-ISO-10303-21" => break,
            Tok::Ident(name) if in_header => {
                p.next();
                if matches!(p.peek(), Some(Tok::LParen)) {
                    let params = p.parse_param_list()?;
                    match name.as_str() {
                        "FILE_DESCRIPTION" => {
                            header.file_description = string_list(params.first());
                            header.implementation_level = opt_string(params.get(1));
                        }
                        "FILE_NAME" => {
                            header.file_name = opt_string(params.first());
                            header.timestamp = opt_string(params.get(1));
                            header.author = string_list(params.get(2));
                            header.organization = string_list(params.get(3));
                            header.preprocessor_version = opt_string(params.get(4));
                            header.originating_system = opt_string(params.get(5));
                            header.authorization = opt_string(params.get(6));
                        }
                        "FILE_SCHEMA" => {
                            header.file_schemas = string_list(params.first());
                        }
                        _ => {}
                    }
                }
                if matches!(p.peek(), Some(Tok::Semi)) {
                    p.next();
                }
            }
            Tok::Ref(id) if in_data => {
                p.next();
                if !matches!(p.next(), Some(Tok::Eq)) {
                    diagnostics.push(CadImportDiagnostic {
                        severity: "error".to_string(),
                        code: "step_malformed_entity".to_string(),
                        i18n_key: "cad.diag.stepMalformedEntity".to_string(),
                        handle: Some(format!("#{id}")),
                        entity_type: None,
                        layer: None,
                        message: format!("Expected '=' after #{id}."),
                    });
                    while let Some(t) = p.next() {
                        if matches!(t, Tok::Semi) {
                            break;
                        }
                    }
                    continue;
                }
                match p.peek().cloned() {
                    Some(Tok::Ident(etype)) => {
                        p.next();
                        let params = p.parse_param_list()?;
                        *counts.entry(etype.clone()).or_insert(0) += 1;
                        if etype == "PRODUCT"
                            && let Some(StepValue::String(name)) = params.get(1)
                            && !name.is_empty()
                        {
                            products.push(name.clone());
                        }
                        entities.push(StepEntity {
                            id,
                            entity_type: etype,
                            params,
                            complex_parts: Vec::new(),
                        });
                    }
                    Some(Tok::LParen) => {
                        p.next();
                        let mut parts = Vec::new();
                        while let Some(Tok::Ident(part_name)) = p.peek().cloned() {
                            p.next();
                            let params = p.parse_param_list()?;
                            *counts.entry(part_name.clone()).or_insert(0) += 1;
                            parts.push((part_name, params));
                        }
                        if matches!(p.peek(), Some(Tok::RParen)) {
                            p.next();
                        }
                        let main_name = parts
                            .first()
                            .map(|(n, _)| n.clone())
                            .unwrap_or_else(|| "COMPLEX".to_string());
                        entities.push(StepEntity {
                            id,
                            entity_type: main_name,
                            params: Vec::new(),
                            complex_parts: parts,
                        });
                    }
                    other => {
                        diagnostics.push(CadImportDiagnostic {
                            severity: "warning".to_string(),
                            code: "step_unexpected_rhs".to_string(),
                            i18n_key: "cad.diag.stepUnexpectedRhs".to_string(),
                            handle: Some(format!("#{id}")),
                            entity_type: None,
                            layer: None,
                            message: format!("Unexpected RHS token for #{id}: {other:?}"),
                        });
                    }
                }
                if matches!(p.peek(), Some(Tok::Semi)) {
                    p.next();
                }
            }
            _ => {
                p.next();
            }
        }
    }

    let solid_count = counts.get("MANIFOLD_SOLID_BREP").copied().unwrap_or(0)
        + counts.get("FACETED_BREP").copied().unwrap_or(0)
        + counts.get("BREP_WITH_VOIDS").copied().unwrap_or(0);
    let face_count = counts.get("ADVANCED_FACE").copied().unwrap_or(0)
        + counts.get("FACE_SURFACE").copied().unwrap_or(0);
    let point_count = counts.get("CARTESIAN_POINT").copied().unwrap_or(0);

    Ok(StepAstDocument {
        header,
        entity_count: entities.len(),
        entity_type_counts: counts,
        products,
        solid_count,
        face_count,
        point_count,
        entities,
        diagnostics,
    })
}
