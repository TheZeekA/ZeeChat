fn main() {
    hide_cli_resources_from_tauri_build();
    tauri_build::build()
}

/// `bundle.resources` in tauri.conf.json ships the terminal program (`cli/dist/zeechat.exe`), its
/// settings schema and the release `zeechat-host.exe` in the installers. Only the bundler needs
/// them: the desktop app never reads them at run time. tauri-build would otherwise copy them next
/// to every build's exe (88 MB), fail any `cargo build`/`cargo test`/`tauri dev` until both exes
/// had been built, and watch `target/release/zeechat-host.exe`, which every release build of this
/// crate rewrites. So they are removed from the config tauri-build reads, through its documented
/// `TAURI_CONFIG` merge patch (a `null` deletes a key). The bundler reads the config itself and is
/// unaffected.
fn hide_cli_resources_from_tauri_build() {
    const CLI_RESOURCES: [&str; 3] = [
        "../cli/dist/zeechat.exe",
        "target/release/zeechat-host.exe",
        "../cli/schema/zeechat-terminal-settings.schema.json",
    ];

    let mut patch: serde_json::Value = match std::env::var("TAURI_CONFIG") {
        Ok(s) => serde_json::from_str(&s).expect("TAURI_CONFIG is not valid JSON"),
        Err(_) => serde_json::json!({}),
    };
    if !patch.is_object() {
        patch = serde_json::json!({});
    }
    let bundle = patch.as_object_mut().unwrap().entry("bundle").or_insert_with(|| serde_json::json!({}));
    if !bundle.is_object() {
        *bundle = serde_json::json!({});
    }
    let resources = bundle.as_object_mut().unwrap().entry("resources").or_insert_with(|| serde_json::json!({}));
    if !resources.is_object() {
        // A list replaces the base map as a whole; drop our entries from it instead.
        if let Some(list) = resources.as_array_mut() {
            list.retain(|v| !v.as_str().is_some_and(|s| CLI_RESOURCES.contains(&s)));
        }
    } else {
        let map = resources.as_object_mut().unwrap();
        for r in CLI_RESOURCES {
            map.insert(r.to_string(), serde_json::Value::Null);
        }
    }
    std::env::set_var("TAURI_CONFIG", patch.to_string());
}
