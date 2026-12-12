fn main() {
    println!("cargo:rerun-if-env-changed=PANOON_BUILD_ID");
    println!("cargo:rerun-if-changed=../build/build-info.json");
    let build_id = std::env::var("PANOON_BUILD_ID").ok().or_else(|| {
        std::fs::read_to_string("../build/build-info.json").ok().map(|source| {
            let value: serde_json::Value = serde_json::from_str(&source).expect("构建信息格式无效");
            value["buildId"].as_str().expect("构建信息缺少 buildId").to_owned()
        })
    }).unwrap_or_else(|| format!("{}-source", std::env::var("CARGO_PKG_VERSION").unwrap()));
    println!("cargo:rustc-env=PANOON_BUILD_ID={build_id}");
    println!("cargo:rerun-if-changed=icons/icon.ico");
    #[cfg(feature = "desktop")]
    tauri_build::build();
    #[cfg(not(feature = "desktop"))]
    {
        // The headless web launcher embeds the frontend bundle at compile time.
        // Keep a placeholder so bare checkouts still compile; release builds must
        // run `npm run build` first to embed the real bundle.
        let dist = std::path::Path::new("../dist");
        if !dist.join("index.html").is_file() {
            let _ = std::fs::create_dir_all(dist);
            let _ = std::fs::write(
                dist.join("index.html"),
                "<!doctype html><html><head></head><body>PanoOn web bundle was not built for this binary. Run `npm run build` before compiling.</body></html>",
            );
        }
    }
}
