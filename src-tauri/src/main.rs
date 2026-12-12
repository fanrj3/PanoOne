#![cfg_attr(
    all(target_os = "windows", feature = "desktop"),
    windows_subsystem = "windows"
)]

fn main() {
    let args: Vec<_> = std::env::args_os().skip(1).collect();
    if args.first().is_some_and(|argument| argument == "mcp") {
        let code = match panoon_lib::mcp_launcher::run(&args[1..]) {
            Ok(code) => code,
            Err(error) => { eprintln!("PanoOn MCP: {error}"); 1 }
        };
        std::process::exit(code);
    }
    run_application();
}

#[cfg(feature = "desktop")]
fn run_application() {
    panoon_lib::run();
}

#[cfg(not(feature = "desktop"))]
fn run_application() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let result = if args.first().map(String::as_str) == Some("tui") {
        panoon_lib::terminal_launcher::run()
    } else {
        panoon_lib::web_launcher::run()
    };
    if let Err(error) = result {
        let recorded = panoon_lib::observability::observe::<()>("application", serde_json::json!({}), Err(error)).unwrap_err();
        if let Ok(logger) = panoon_lib::observability::global() {
            if let Err(error) = logger.close() { eprintln!("PanoOn LOG_CLOSE_FAILED: {}", panoon_lib::observability::redaction::text(&error.to_string())); }
        }
        eprintln!("error: {}", panoon_lib::observability::redaction::text(&format!("{recorded:#}")));
        std::process::exit(1);
    }
}
