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
