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

fn strip_comments(src: &str) -> Result<String, String> {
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
            if i + 1 >= bytes.len() {
                return Err("unterminated STEP comment".into());
            }
            i += 2;
            out.push(' ');
        } else {
            let ch = src[i..].chars().next().unwrap();
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    if in_str {
        return Err("unterminated STEP string".into());
    }
    Ok(out)
}

fn tokenize_step(src: &str) -> Result<Vec<Tok>, String> {
    let clean = strip_comments(src)?;
    let mut depth = 0usize;
    let b = clean.as_bytes();
    let mut toks = Vec::new();
    let mut i = 0;
    while i < b.len() {
        match b[i] {
            b' ' | b'\t' | b'\r' | b'\n' => i += 1,
            b'(' => {
                depth += 1;
                if depth > 64 {
                    return Err("STEP nesting limit exceeded".into());
                }
                toks.push(Tok::LParen);
                i += 1;
            }
            b')' => {
                depth = depth.checked_sub(1).ok_or("unmatched STEP ')'")?;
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
                if i < b.len() && (b[i].is_ascii_alphabetic() || b[i] == b'_') {
                    i += 1;
                    while i < b.len() && (b[i].is_ascii_alphanumeric() || b[i] == b'_') {
                        i += 1;
                    }
                }
                if i == start || b.get(i) != Some(&b'.') {
                    return Err("malformed STEP enumeration token".into());
                }
                let name = clean[start..i].to_string();
                i += 1;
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
                    if !v.is_finite() {
                        return Err("STEP real out of range".into());
                    }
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
            _ => return Err(format!("Invalid STEP character at byte {i}")),
        }
    }
    if depth != 0 {
        return Err("unclosed STEP parameter list".into());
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

    fn at_keyword(&self, keyword: &str) -> bool {
        matches!(self.peek(), Some(Tok::Ident(name)) if name == keyword)
    }

    fn expect_keyword(&mut self, keyword: &str) -> Result<(), String> {
        if !self.at_keyword(keyword) {
            return Err(format!("Expected STEP {keyword}"));
        }
        self.next();
        Ok(())
    }

    fn expect_semi(&mut self) -> Result<(), String> {
        if !matches!(self.next(), Some(Tok::Semi)) {
            return Err("Expected ';' after STEP record".into());
        }
        Ok(())
    }

    fn expect_marker(&mut self, keyword: &str) -> Result<(), String> {
        self.expect_keyword(keyword)?;
        self.expect_semi()
    }

    fn parse_entity(&mut self) -> Result<StepEntity, String> {
        let Some(&Tok::Ref(id)) = self.next() else {
            return Err("Expected STEP entity or ENDSEC;".into());
        };
        if !matches!(self.next(), Some(Tok::Eq)) {
            return Err(format!("Expected '=' after #{id}"));
        }
        let entity = match self.next() {
            Some(Tok::Ident(name)) => StepEntity {
                id,
                entity_type: name.clone(),
                params: self.parse_param_list()?,
                complex_parts: Vec::new(),
            },
            Some(Tok::LParen) => {
                let mut parts = Vec::new();
                while let Some(Tok::Ident(name)) = self.peek() {
                    self.next();
                    parts.push((name.clone(), self.parse_param_list()?));
                }
                if parts.is_empty() || !matches!(self.next(), Some(Tok::RParen)) {
                    return Err(format!("Malformed complex STEP entity #{id}"));
                }
                StepEntity {
                    id,
                    entity_type: parts[0].0.clone(),
                    params: Vec::new(),
                    complex_parts: parts,
                }
            }
            _ => return Err(format!("Expected STEP entity record after #{id}=")),
        };
        self.expect_semi()?;
        Ok(entity)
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
    let mut header = StepHeader::default();
    let mut entities = Vec::new();
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    let mut products = Vec::new();

    p.expect_marker("ISO-10303-21")?;
    p.expect_marker("HEADER")?;
    while !p.at_keyword("ENDSEC") {
        let Some(Tok::Ident(name)) = p.next() else {
            return Err("Expected STEP header record or ENDSEC;".into());
        };
        let params = p.parse_param_list()?;
        p.expect_semi()?;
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
    p.expect_marker("ENDSEC")?;

    // Part 21 permits named DATA sections. Never recover by skipping a broken record:
    // a partial AST would look like a successfully inspected drawing.
    loop {
        p.expect_keyword("DATA")?;
        if matches!(p.peek(), Some(Tok::LParen)) {
            p.parse_param_list()?;
        }
        p.expect_semi()?;
        let start = entities.len();
        while !p.at_keyword("ENDSEC") {
            let entity = p.parse_entity()?;
            if entity.complex_parts.is_empty() {
                *counts.entry(entity.entity_type.clone()).or_default() += 1;
                if entity.entity_type == "PRODUCT"
                    && let Some(StepValue::String(name)) = entity.params.get(1)
                    && !name.is_empty()
                {
                    products.push(name.clone());
                }
            } else {
                for (name, _) in &entity.complex_parts {
                    *counts.entry(name.clone()).or_default() += 1;
                }
            }
            entities.push(entity);
        }
        if entities.len() == start {
            return Err("STEP DATA requires at least one entity".into());
        }
        p.expect_marker("ENDSEC")?;
        if !p.at_keyword("DATA") {
            break;
        }
    }
    p.expect_marker("END-ISO-10303-21")?;
    if p.peek().is_some() {
        return Err("Unexpected input after STEP terminator".into());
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
        diagnostics: Vec::new(),
    })
}
