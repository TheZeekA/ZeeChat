//! `zeechat-host.exe`: ZeeChat's backend without a window, for the terminal program.
//! Speaks newline-delimited JSON on stdin/stdout (see `zeechat_lib::host`). Console subsystem
//! on purpose (no `windows_subsystem` attribute): it is always started with piped stdio.
//! stdout carries protocol lines only; nothing in here prints anything else to it.

use std::io::Write;

#[tokio::main]
async fn main() {
    let data_dir = zeechat_lib::default_data_dir();
    let input = tokio::io::BufReader::new(tokio::io::stdin());
    let output = tokio::io::stdout();
    let code = match zeechat_lib::host::serve(input, output, data_dir).await {
        Ok(()) => 0,
        Err(e) => {
            // Typically the database could not be opened; the terminal prints this and exits.
            let line = serde_json::json!({ "event": "fatal", "payload": { "message": e.to_string() } });
            let mut stdout = std::io::stdout().lock();
            let _ = writeln!(stdout, "{line}");
            let _ = stdout.flush();
            1
        }
    };
    // Exit directly: the runtime's blocking stdin reader must not hold the process open.
    std::process::exit(code);
}
