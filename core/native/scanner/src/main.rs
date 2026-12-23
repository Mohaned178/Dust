//! Dust's folder scanner: reads folders, adds up sizes and writes the result
//! to standard output. It never changes anything on disk. The format and the
//! request it expects on standard input are described in `wire.rs`.

#[cfg(not(all(windows, target_endian = "little")))]
compile_error!("dust-scan is for Windows only");

mod dirinfo;
mod names;
mod notable;
mod scan;
mod tree;
mod win;
mod wire;

use scan::{Outcome, Scan};
use std::fs::File;
use std::io::Read;
use std::process::ExitCode;
use std::sync::Arc;
use std::thread;
use std::time::Duration;

const PROGRESS_INTERVAL: Duration = Duration::from_millis(200);
/// The longest this program may live once its parent is gone or has cancelled.
const EXIT_DEADLINE: Duration = Duration::from_secs(5);
const THREAD_STACK_BYTES: usize = 256 * 1024;
const MAX_THREADS: usize = 64;

const EXIT_BAD_REQUEST: u8 = 2;
const EXIT_FAILED: u8 = 3;

struct Args {
    threads: usize,
    cluster_size: u64,
}

fn parse_args(args: impl Iterator<Item = String>) -> Option<Args> {
    let mut parsed = Args {
        threads: 4,
        cluster_size: 4096,
    };
    let mut args = args;
    while let Some(flag) = args.next() {
        let value = args.next()?;
        match flag.as_str() {
            "--threads" => parsed.threads = value.parse::<usize>().ok()?.clamp(1, MAX_THREADS),
            "--cluster-size" => parsed.cluster_size = value.parse().ok()?,
            _ => return None,
        }
    }
    Some(parsed)
}

/// Cancels the scan when the parent closes our input or dies, and makes sure
/// the program ends soon after, even if a drive or the parent stopped
/// responding.
fn watch_parent(mut input: File, scan: &Scan) {
    let mut ignored = [0u8; 64];
    loop {
        match input.read(&mut ignored) {
            Ok(0) => break,
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
            Err(_) => break,
        }
    }
    scan.cancel();
    thread::sleep(EXIT_DEADLINE);
    std::process::exit(i32::from(EXIT_FAILED));
}

fn run() -> Result<(), u8> {
    let args = parse_args(std::env::args().skip(1)).ok_or(EXIT_BAD_REQUEST)?;
    let mut input = win::stdin().ok_or(EXIT_BAD_REQUEST)?;
    let request = wire::read_request(&mut input).map_err(|_| EXIT_BAD_REQUEST)?;
    let output = win::stdout().ok_or(EXIT_BAD_REQUEST)?;
    let mut output = wire::Output::start(output).map_err(|_| EXIT_FAILED)?;

    let scan = Arc::new(Scan::new(request, args.cluster_size));
    let spawn =
        |job: Box<dyn FnOnce() + Send>| thread::Builder::new().stack_size(THREAD_STACK_BYTES).spawn(job).is_ok();
    let watched = Arc::clone(&scan);
    if !spawn(Box::new(move || watch_parent(input, &watched))) {
        return Err(EXIT_FAILED);
    }
    let started = (0..args.threads)
        .filter(|_| {
            let scan = Arc::clone(&scan);
            spawn(Box::new(move || scan.work()))
        })
        .count();
    if started == 0 {
        return Err(EXIT_FAILED);
    }

    loop {
        // A failed write means the parent is gone.
        match scan.wait(PROGRESS_INTERVAL) {
            Outcome::Progress(totals, areas, path) => {
                output.progress(totals, &areas, &path).map_err(|_| EXIT_FAILED)?
            }
            Outcome::Finished(finished) => return output.finish(&finished).map_err(|_| EXIT_FAILED),
            Outcome::Failed => return Err(EXIT_FAILED),
        }
    }
}

fn main() -> ExitCode {
    win::silence_error_boxes();
    win::show_cloud_tags();
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(code) => ExitCode::from(code),
    }
}
