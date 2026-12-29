// SPDX-License-Identifier: MIT
use cad_io::{
    CadDrawing, CadEntity, CadLayer, CadVertex, ShxOutlineRequest, decode_tch_from_dxf_bytes,
    export_dwg_bytes, export_dxf_string, import_dwg_bytes, import_dxf_bytes, outline_shx_text,
    parse_step_ast,
};
use std::collections::BTreeMap;

fn sample_drawing() -> CadDrawing {
    CadDrawing {
        version: "AC1032".to_string(),
        units: "millimeters".to_string(),
        layers: vec![
            CadLayer {
                name: "WALLS".to_string(),
                color_hex: Some("#112233".to_string()),
                frozen: false,
                locked: false,
            },
            CadLayer {
                name: "DIMS".to_string(),
                color_hex: Some("#0F766E".to_string()),
                frozen: false,
                locked: false,
            },
        ],
        blocks: vec![cad_io::CadBlockDef {
            name: "BOLT_M6".into(), base: [0., 0.], entity_count: 1,
            entities: vec![CadEntity::Circle {
                handle: "AB".into(), layer: "WALLS".into(), color: None, center: [0., 0.], radius: 3.,
            }],
        }],
        entities: vec![
            CadEntity::Line {
                handle: "10".to_string(),
                layer: "WALLS".to_string(),
                color: None,
                start: [0.0, 0.0],
                end: [120.0, 0.0],
            },
            CadEntity::Arc {
                handle: "11".to_string(),
                layer: "WALLS".to_string(),
                color: None,
                center: [60.0, 40.0],
                radius: 20.0,
                start_angle: 0.0,
                end_angle: std::f64::consts::FRAC_PI_2,
            },
            CadEntity::Circle {
                handle: "12".to_string(),
                layer: "WALLS".to_string(),
                color: None,
                center: [30.0, 30.0],
                radius: 8.5,
            },
            CadEntity::LwPolyline {
                handle: "13".to_string(),
                layer: "WALLS".to_string(),
                color: None,
                vertices: vec![
                    CadVertex { x: 0.0, y: 0.0, bulge: 0.0 },
                    CadVertex { x: 100.0, y: 0.0, bulge: 0.41421356237 },
                    CadVertex { x: 100.0, y: 50.0, bulge: 0.0 },
                    CadVertex { x: 0.0, y: 50.0, bulge: 0.0 },
                ],
                closed: true,
                width: 0.0,
            },
            CadEntity::Ellipse {
                handle: "14".to_string(),
                layer: "WALLS".to_string(),
                color: None,
                center: [70.0, 20.0],
                major_axis: [15.0, 0.0],
                ratio: 0.5,
                start_param: 0.0,
                end_param: std::f64::consts::TAU,
            },
            CadEntity::Spline {
                handle: "15".to_string(),
                layer: "WALLS".to_string(),
                color: None,
                degree: 3,
                knots: vec![0.0, 0.0, 0.0, 0.0, 1.0, 1.0, 1.0, 1.0],
                control_points: vec![[0.0, 0.0], [20.0, 40.0], [60.0, 10.0], [100.0, 50.0]],
                weights: vec![],
                closed: false,
            },
            CadEntity::Hatch {
                handle: "16".to_string(),
                layer: "WALLS".to_string(),
                color: None,
                pattern: "ANSI31".to_string(),
                solid: false,
                scale: 1.0,
                angle: 0.0,
                loops: vec![vec![
                    CadVertex { x: 0.0, y: 0.0, bulge: 0.0 },
                    CadVertex { x: 10.0, y: 0.0, bulge: 0.0 },
                    CadVertex { x: 10.0, y: 10.0, bulge: 0.0 },
                    CadVertex { x: 0.0, y: 10.0, bulge: 0.0 },
                ]],
            },
            CadEntity::Insert {
                handle: "17".to_string(),
                layer: "WALLS".to_string(),
                color: None,
                block_name: "BOLT_M6".to_string(),
                position: [20.0, 20.0],
                scale: [1.0, 1.0],
                rotation: 0.0,
            },
            CadEntity::Dimension {
                handle: "18".to_string(),
                layer: "DIMS".to_string(),
                color: None,
                dim_kind: "linear".to_string(),
                ordinate_x: false,
                rotation: 0.0,
                definition: [120.0, -10.0],
                text_at: [60.0, -10.0],
                p13: Some([0.0, 0.0]),
                p14: Some([120.0, 0.0]),
                p15: None,
                p16: None,
                text: "120.00".to_string(),
                measurement: Some(120.0),
            },
            CadEntity::Text {
                handle: "19".to_string(),
                layer: "DIMS".to_string(),
                color: None,
                position: [10.0, 60.0],
                height: 5.0,
                text: "BRACKET".to_string(),
                rotation: 0.0,
                width_factor: 1.0,
                shx_width: 0.0,
                flags: 0,
            },
            CadEntity::MText {
                handle: "1A".to_string(),
                layer: "DIMS".to_string(),
                color: None,
                position: [10.0, 75.0],
                height: 4.0,
                width: 80.0,
                text: "SCALE 1:1\\P6061-T6".to_string(),
                rotation: 0.0,
                shx_width: 0.0,
            },
        ],
        diagnostics: vec![],
        entity_counts: BTreeMap::new(),
    }
}

#[test]
fn dxf_round_trip_preserves_modern_entities() {
    let src = sample_drawing();
    let dxf = export_dxf_string(&src).unwrap();
    assert!(dxf.contains("LWPOLYLINE") && dxf.contains("SPLINE") && dxf.contains("HATCH"));
    let parsed = import_dxf_bytes(dxf.as_bytes()).expect("dxf import failed");
    assert!(parsed.entity_counts.get("LINE").copied().unwrap_or(0) >= 1);
    assert!(parsed.entity_counts.get("LWPOLYLINE").copied().unwrap_or(0) >= 1);
    assert!(parsed.entity_counts.get("CIRCLE").copied().unwrap_or(0) >= 1);
    assert!(parsed.entity_counts.get("ARC").copied().unwrap_or(0) >= 1);
    assert!(parsed.entity_counts.get("ELLIPSE").copied().unwrap_or(0) >= 1);
    assert!(parsed.entity_counts.get("SPLINE").copied().unwrap_or(0) >= 1);
    assert!(parsed.entity_counts.get("HATCH").copied().unwrap_or(0) >= 1);
    assert!(parsed.entity_counts.get("INSERT").copied().unwrap_or(0) >= 1);
    assert!(parsed.entity_counts.get("TEXT").copied().unwrap_or(0) >= 1);
    assert!(parsed.entity_counts.get("MTEXT").copied().unwrap_or(0) >= 1);
    let lw = parsed.entities.iter().find_map(|e| match e {
        CadEntity::LwPolyline { vertices, .. } => Some(vertices),
        _ => None,
    }).expect("lwpolyline missing");
    assert!((lw[1].bulge - 0.41421356237).abs() < 1e-4, "bulge must round-trip");
}

#[test]
fn dwg_round_trip_r2000_to_r2018() {
    let src = sample_drawing();
    for (ver, expected_id) in [
        (2000, "AC1015"),
        (2004, "AC1018"),
        (2010, "AC1024"),
        (2013, "AC1027"),
        (2018, "AC1032"),
    ] {
        let bytes = export_dwg_bytes(&src, ver).unwrap_or_else(|e| panic!("export {ver}: {e}"));
        assert!(bytes.starts_with(expected_id.as_bytes()), "expected magic {expected_id}");
        let back = import_dwg_bytes(&bytes).unwrap_or_else(|e| panic!("import {ver}: {e}"));
        assert_eq!(back.version, expected_id);
        assert!(back.entities.len() >= 6, "ver {ver} entities={}", back.entities.len());
    }
}

#[test]
fn clean_room_shx_renders_ascii_gdt_and_cjk() {
    let ascii = outline_shx_text(&ShxOutlineRequest {
        text: "BIUBIU CAD 120.5".to_string(),
        height: 5.0,
        width_factor: 1.0,
        oblique_deg: 0.0,
        font: None,
    })
    .expect("ascii shx");
    assert_eq!(ascii.missing_glyphs, 0);
    assert!(ascii.width > 20.0);
    assert!(!ascii.strokes.is_empty());

    let cjk = outline_shx_text(&ShxOutlineRequest {
        text: "图纸标题栏比例毫米⌀±⊥∥□△".to_string(),
        height: 5.0,
        width_factor: 1.0,
        oblique_deg: 0.0,
        font: None,
    })
    .expect("cjk shx");
    assert_eq!(cjk.missing_glyphs, 0, "all bundled CJK/GD&T glyphs must resolve");
    assert!(cjk.strokes.len() > 20);
}

#[test]
fn clean_room_tch_decoder_and_diagnostics() {
    let dxf = [
        "0", "SECTION", "2", "ENTITIES",
        "0", "TCH_WALL", "5", "A1", "8", "A-WALL", "10", "0.0", "20", "0.0", "11", "4000.0", "21", "0.0", "41", "200.0", "42", "2800.0",
        "0", "TCH_DOOR", "5", "A2", "8", "A-DOOR", "10", "1200.0", "20", "0.0", "40", "900.0", "41", "2100.0",
        "0", "TCH_MYSTERY_PROXY", "5", "A3", "8", "A-PROXY", "10", "50.0", "20", "50.0",
        "0", "ENDSEC", "0", "EOF",
    ].join("\n");
    let report = decode_tch_from_dxf_bytes(dxf.as_bytes()).expect("tch decode");
    assert_eq!(report.total_tch_found, 3);
    assert_eq!(report.entities.len(), 3);
    assert_eq!(report.diagnostics.len(), 1);
    assert_eq!(report.diagnostics[0].code, "tch_proxy_unmapped");
}

#[test]
fn step_ast_parser_extracts_header_and_entities() {
    let step = r#"ISO-10303-21;
HEADER;
/* Sample bracket STEP AP214 */
FILE_DESCRIPTION(('Biubiu bracket'), '2;1');
FILE_NAME('bracket.step', '2026-12-28T00:00:00', ('Engineer'), ('Biubiu'), 'preproc', 'biubiu-cad', 'auth');
FILE_SCHEMA(('AUTOMOTIVE_DESIGN'));
ENDSEC;
DATA;
#1 = PRODUCT('BRK-001', 'Mounting Bracket', 'Al 6061', (#2));
#2 = CARTESIAN_POINT('Origin', (0.0, 0.0, 0.0));
#3 = MANIFOLD_SOLID_BREP('Body', #4);
#4 = ADVANCED_FACE('Top', (), #5, .T.);
#5 = ( GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((#2)) );
ENDSEC;
END-ISO-10303-21;
"#;
    let ast = parse_step_ast(step).expect("step ast");
    assert_eq!(ast.header.file_schemas, vec!["AUTOMOTIVE_DESIGN".to_string()]);
    assert_eq!(ast.header.file_name.as_deref(), Some("bracket.step"));
    assert_eq!(ast.products, vec!["Mounting Bracket".to_string()]);
    assert_eq!(ast.solid_count, 1);
    assert_eq!(ast.face_count, 1);
    assert_eq!(ast.point_count, 1);
    assert_eq!(ast.entity_count, 5);
}

#[test]
fn step_rejects_unbounded_depth_overflow_and_truncated_tokens() {
    let nested = format!("DATA;#1=X({}1{});ENDSEC;", "(".repeat(80), ")".repeat(80));
    for input in [nested.as_str(), "DATA;#1=X(1.E999);", "DATA;/*", "DATA;'bad", "DATA;.BAD"] {
        assert!(parse_step_ast(input).is_err(), "{input}");
    }
}

#[test]
fn non_ascii_six_byte_color_does_not_split_utf8() {
    let mut d = sample_drawing();
    d.layers[0].color_hex = Some("#一二".into());
    let out = export_dxf_string(&d).unwrap();
    assert_eq!(import_dxf_bytes(out.as_bytes()).unwrap().entities.len(), d.entities.len());
}

#[test]
fn block_geometry_base_and_units_survive_export_and_unknowns_fail_closed() {
    let mut d = sample_drawing();
    d.units = "inches".into();
    let name = d.entities.iter().find_map(|ent| match ent {
        CadEntity::Insert { block_name, .. } => Some(block_name.clone()),
        _ => None,
    }).unwrap();
    d.blocks[0] = cad_io::CadBlockDef {
        name: name.clone(), base: [2., 3.], entity_count: 1, entities: vec![d.entities[0].clone()],
    };
    let text = export_dxf_string(&d).unwrap();
    for parsed in [import_dxf_bytes(text.as_bytes()).unwrap(),
                   import_dwg_bytes(&export_dwg_bytes(&d, 2018).unwrap()).unwrap()] {
        assert_eq!(parsed.units, "inches");
        let block = parsed.blocks.iter().find(|b| b.name == name).unwrap();
        assert_eq!(block.base, [2., 3.]);
        assert!(matches!(block.entities.as_slice(), [CadEntity::Line { end: [120., 0.], .. }]));
    }
    d.entities.push(CadEntity::Unknown { handle: "ff".into(), layer: "0".into(), dxf_type: "PROXY".into() });
    assert!(export_dxf_string(&d).unwrap_err().contains("PROXY"));
    assert!(export_dwg_bytes(&d, 2018).unwrap_err().contains("PROXY"));
}

#[test]
fn missing_insert_target_rejects_dxf_and_dwg_including_nested_inserts() {
    let mut drawing = sample_drawing();
    drawing.blocks.clear();
    for nested in [false, true] {
        if nested {
            drawing.blocks.push(cad_io::CadBlockDef {
                name: "assembly".into(), base: [0., 0.], entity_count: drawing.entities.len(),
                entities: std::mem::take(&mut drawing.entities),
            });
        }
        assert!(export_dxf_string(&drawing).unwrap_err().contains("missing block 'BOLT_M6'"));
        assert!(export_dwg_bytes(&drawing, 2018).unwrap_err().contains("missing block 'BOLT_M6'"));
    }
}

#[test]
fn r10_step_requires_complete_sections_and_valid_records() {
    let valid = "ISO-10303-21;HEADER;ENDSEC;DATA;#1=X();ENDSEC;END-ISO-10303-21;";
    assert_eq!(parse_step_ast(valid).unwrap().entity_count, 1);
    let mut accepted = Vec::new();
    for (from, to) in [
        ("ISO-10303-21;", ""), ("HEADER;", ""), ("HEADER;", "HEADER"),
        ("ENDSEC;DATA;", "DATA;"), ("DATA;", ""), ("#1=X();", ""),
        ("#1=X();", "#1=;"), ("#1=X();", "#1 X();"), ("#1=X();", "#1=42;"),
        ("#1=X();", "#1=X()"), ("#1=X();", "#1=();"), ("#1=X();", "#1=@X();"),
        ("ENDSEC;END-ISO-10303-21;", "END-ISO-10303-21;"),
        ("END-ISO-10303-21;", ""), ("END-ISO-10303-21;", "END-ISO-10303-21"),
        ("END-ISO-10303-21;", "END-ISO-10303-21;X;"),
    ] {
        let input = valid.replacen(from, to, 1);
        if parse_step_ast(&input).is_ok() {
            accepted.push(input);
        }
    }
    assert!(accepted.is_empty(), "{accepted:#?}");
}

#[test]
fn r11_step_enumeration_cannot_swallow_the_next_entity() {
    let bracket = include_str!("../../../fixtures/step/l_bracket_ap242.step");
    for step in [
        bracket,
        include_str!("../../../fixtures/step/l_bracket_ap214.step"),
        include_str!("../../../fixtures/step/flanged_housing_shell_ap242.step"),
        include_str!("../../../fixtures/step/stepped_shaft_revolve_ap242.step"),
    ] {
        let records = step
            .lines()
            .filter_map(|line| line.strip_prefix('#')?.split_once('='))
            .filter(|(id, _)| id.trim().parse::<u64>().is_ok())
            .count();
        assert_eq!(parse_step_ast(step).unwrap().entity_count, records);
    }
    let broken = bracket
        .replacen("#32,.T.);", "#32,.T);", 1)
        .replacen("#19,.T.);", "#19,T.);", 1);
    assert!(broken.contains("#32,.T);") && broken.contains("#19,T.);"));
    for input in [
        broken,
        bracket.replacen("#32,.T.", "#32,..", 1),
        bracket.replacen("#32,.T.", "#32,.1T.", 1),
        bracket.replacen("#32,.T.", "#32,.T-F.", 1),
    ] {
        let parsed = parse_step_ast(&input).map(|ast| ast.entity_count);
        assert_eq!(parsed, Err("malformed STEP enumeration token".into()));
    }
}

fn build_cdwg_sample(layers: &[&str], entity_count: usize, include_mixed: bool) -> Vec<u8> {
    let mut b = Vec::new();
    b.extend_from_slice(b"CDWG");
    b.extend_from_slice(&1u32.to_le_bytes());
    b.push(4); // mm
    b.extend_from_slice(&(layers.len() as u32).to_le_bytes());
    for l in layers {
        let lb = l.as_bytes();
        b.extend_from_slice(&(lb.len() as u16).to_le_bytes());
        b.extend_from_slice(lb);
    }
    b.extend_from_slice(&(entity_count as u32).to_le_bytes());
    for i in 0..entity_count {
        let li = (i % layers.len()) as u16;
        let x = (i as f64) * 2.5;
        let y = (i % 50) as f64 * 1.5;
        match if include_mixed { i % 4 } else { 0 } {
            0 => {
                b.push(1);
                b.extend_from_slice(&li.to_le_bytes());
                for v in [x, y, x + 10.0, y + 4.25] {
                    b.extend_from_slice(&v.to_le_bytes());
                }
            }
            1 => {
                b.push(2);
                b.extend_from_slice(&li.to_le_bytes());
                for v in [x + 5.0, y + 3.0, 2.25] {
                    b.extend_from_slice(&v.to_le_bytes());
                }
            }
            2 => {
                b.push(3);
                b.extend_from_slice(&li.to_le_bytes());
                for v in [x + 2.0, y + 1.0, 3.0, 0.25, 1.75] {
                    b.extend_from_slice(&v.to_le_bytes());
                }
            }
            _ => {
                b.push(4);
                b.extend_from_slice(&li.to_le_bytes());
                let closed = u8::from((i / 4) % 2 == 0);
                b.push(closed);
                b.extend_from_slice(&3u32.to_le_bytes());
                let verts: [[f64; 3]; 3] = [
                    [x, y, if closed == 1 { 0.25 } else { 0.0 }],
                    [x + 6.0, y, 0.0],
                    [x + 6.0, y + 4.0, 0.0],
                ];
                for v in verts {
                    for c in v {
                        b.extend_from_slice(&c.to_le_bytes());
                    }
                }
            }
        }
    }
    b
}

#[test]
fn export_dwg_packed_roundtrips_mixed_entities_and_layers() {
    let packed = build_cdwg_sample(&["0", "WALLS", "DIMS"], 1_000, true);
    for ver in [2000u32, 2004, 2007, 2010, 2013, 2018] {
        let dwg = cad_io::export_dwg_packed_bytes(&packed, ver)
            .unwrap_or_else(|e| panic!("ver={ver} failed: {e}"));
        if ver == 2018 && std::env::var("CAD_DUMP_FAST_DWG").as_deref() == Ok("1") {
            let dir = std::path::PathBuf::from("../../.temp/cad/fast-dwg-audit");
            std::fs::create_dir_all(&dir).unwrap();
            std::fs::write(dir.join("fast-mixed-1k-r2018.dwg"), &dwg).unwrap();
            let big = build_cdwg_sample(&["0", "WALLS", "DIMS"], 100_000, true);
            let big_dwg = cad_io::export_dwg_packed_bytes(&big, 2018).unwrap();
            std::fs::write(dir.join("fast-mixed-100k-r2018.dwg"), &big_dwg).unwrap();
        }
        let parsed = import_dwg_bytes(&dwg)
            .unwrap_or_else(|e| panic!("reimport ver={ver} failed: {e}"));
        assert_eq!(parsed.units, "millimeters", "ver={ver}");
        assert_eq!(parsed.entities.len(), 1_000, "ver={ver}");
        assert_eq!(parsed.entity_counts.get("LINE").copied().unwrap_or(0), 250, "ver={ver}");
        assert_eq!(parsed.entity_counts.get("CIRCLE").copied().unwrap_or(0), 250, "ver={ver}");
        assert_eq!(parsed.entity_counts.get("ARC").copied().unwrap_or(0), 250, "ver={ver}");
        assert_eq!(parsed.entity_counts.get("LWPOLYLINE").copied().unwrap_or(0), 250, "ver={ver}");
        assert!(parsed.layers.iter().any(|l| l.name == "WALLS"), "ver={ver}");
        assert!(parsed.layers.iter().any(|l| l.name == "DIMS"), "ver={ver}");
        match &parsed.entities[0] {
            CadEntity::Line { layer, start, end, .. } => {
                assert_eq!(layer, "0");
                assert!((start[0] - 0.0).abs() < 1e-9 && (start[1] - 0.0).abs() < 1e-9);
                assert!((end[0] - 10.0).abs() < 1e-9 && (end[1] - 4.25).abs() < 1e-9);
            }
            other => panic!("expected Line at 0 for ver={ver}, got {other:?}"),
        }
        match &parsed.entities[1] {
            CadEntity::Circle { layer, center, radius, .. } => {
                assert_eq!(layer, "WALLS");
                assert!((center[0] - 7.5).abs() < 1e-9 && (center[1] - 4.5).abs() < 1e-9);
                assert!((radius - 2.25).abs() < 1e-9);
            }
            other => panic!("expected Circle at 1 for ver={ver}, got {other:?}"),
        }
        match &parsed.entities[2] {
            CadEntity::Arc { layer, center, radius, start_angle, end_angle, .. } => {
                assert_eq!(layer, "DIMS");
                assert!((center[0] - 7.0).abs() < 1e-9 && (center[1] - 4.0).abs() < 1e-9);
                assert!((radius - 3.0).abs() < 1e-9);
                assert!((start_angle - 0.25).abs() < 1e-9 && (end_angle - 1.75).abs() < 1e-9);
            }
            other => panic!("expected Arc at 2 for ver={ver}, got {other:?}"),
        }
        match &parsed.entities[3] {
            CadEntity::LwPolyline { layer, closed, vertices, .. } => {
                assert_eq!(layer, "0");
                assert!(*closed);
                assert_eq!(vertices.len(), 3);
                assert!((vertices[0].bulge - 0.25).abs() < 1e-9);
                assert!((vertices[2].x - 13.5).abs() < 1e-9 && (vertices[2].y - 8.5).abs() < 1e-9);
            }
            other => panic!("expected LwPolyline at 3 for ver={ver}, got {other:?}"),
        }
    }
}

#[test]
fn export_dwg_packed_rejects_malformed_inputs() {
    assert!(cad_io::export_dwg_packed_bytes(b"NOPE", 2018).is_err());
    let mut bad_ver = build_cdwg_sample(&["0"], 1, false);
    bad_ver[4..8].copy_from_slice(&2u32.to_le_bytes());
    assert!(cad_io::export_dwg_packed_bytes(&bad_ver, 2018).is_err());
    let mut trailing = build_cdwg_sample(&["0"], 1, false);
    trailing.push(0xAA);
    assert!(cad_io::export_dwg_packed_bytes(&trailing, 2018).is_err());
    let mut truncated = build_cdwg_sample(&["0"], 1, false);
    truncated.pop();
    assert!(cad_io::export_dwg_packed_bytes(&truncated, 2018).is_err());
    let mut bad_layer = build_cdwg_sample(&["0"], 1, false);
    let layer_off = 4 + 4 + 1 + 4 + 2 + 1 + 4 + 1;
    bad_layer[layer_off..layer_off + 2].copy_from_slice(&5u16.to_le_bytes());
    assert!(cad_io::export_dwg_packed_bytes(&bad_layer, 2018).is_err());
    let mut nan_coord = build_cdwg_sample(&["0"], 1, false);
    let x1_off = 4 + 4 + 1 + 4 + 2 + 1 + 4 + 3;
    nan_coord[x1_off..x1_off + 8].copy_from_slice(&f64::NAN.to_le_bytes());
    assert!(cad_io::export_dwg_packed_bytes(&nan_coord, 2018).is_err());
}
