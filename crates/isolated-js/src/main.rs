//! Single request per process. Never link the interpreter into the desktop host.
#[cfg(target_os = "macos")]
mod guest;

fn main() {
    #[cfg(target_os = "macos")]
    if guest::run().is_some() {
        return;
    }
    std::process::exit(1)
}
