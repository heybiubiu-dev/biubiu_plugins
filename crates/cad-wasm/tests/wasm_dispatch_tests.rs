// SPDX-License-Identifier: MIT
use cad_core_wasm::dispatch_json;
use serde_json::json;

#[test]
fn wasm_dispatch_covers_all_domains() {
    let ping = dispatch_json("ping", "{}").expect("ping");
    assert_eq!(ping["ok"], true);
    assert_eq!(ping["abi"], 1);

    let err = dispatch_json("nonexistent.op", "{}");
    assert!(err.is_err());

    let solid = dispatch_json(
        "solid3d.build",
        &json!({
            "feature": {
                "op": "box",
                "width": 20.0,
                "depth": 10.0,
                "height": 5.0
            }
        })
        .to_string(),
    )
    .expect("solid3d.build");
    assert_eq!(solid["solid"]["metrics"]["isWatertight"], true);
    assert!((solid["solid"]["metrics"]["volumeMm3"].as_f64().unwrap() - 1000.0).abs() < 1e-2);
}

#[test]
fn reject_invalid_mesh_and_unbounded_tessellation() {
    let bad = json!({"view":"top", "mesh":{"positions":[[0,0,0]],"normals":[[0,0,1]],"indices":[[0,1,2]]}});
    assert!(dispatch_json("hlr.project", &bad.to_string()).unwrap_err().contains("index"));
    let huge = json!({"feature":{"op":"sphere","radius":5,"segments":4294967295u32}});
    assert!(dispatch_json("solid3d.build", &huge.to_string()).unwrap_err().contains("budget"));
}

#[test]
fn r7_b1_reject_incomplete_or_reversed_mesh_faces() {
    let shape = json!({"feature":{"op":"box","width":20,"depth":10,"height":8}});
    let built = dispatch_json("solid3d.build", &shape.to_string()).unwrap();
    for reverse in [false, true] {
        let mut mesh = built["solid"]["mesh"].clone();
        let faces = mesh["indices"].as_array_mut().unwrap();
        if reverse {
            faces[0].as_array_mut().unwrap().swap(0, 1);
        } else {
            faces.pop();
        }
        let request = json!({"view":"top","mesh":mesh});
        assert!(dispatch_json("hlr.project", &request.to_string()).is_err());
    }
}
