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
