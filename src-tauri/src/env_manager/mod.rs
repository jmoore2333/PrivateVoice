// The installer runs only in release builds (debug builds start the server
// from python/.venv), so most of it is unused in a plain debug build.
#![cfg_attr(debug_assertions, allow(dead_code))]

pub mod gpu;
pub mod marker;
pub mod paths;
pub mod process;
pub mod setup;
pub mod validate;
