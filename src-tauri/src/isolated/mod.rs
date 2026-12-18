//! A page gets an opaque generation. The service probes through the render path.
//! Reserve before delivering bytes so cancellation can win even if IPC reorders.
mod process;

use process::LIMIT;
use std::collections::{HashMap, VecDeque};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Condvar, Mutex,
};
use std::time::{Duration, Instant};
use tauri::{ipc, Runtime, State, Webview};
use uuid::Uuid;

const WALL: Duration = Duration::from_millis(1500);
const UNAVAILABLE: &str = "Isolated execution unavailable";
type Reply<T> = Result<T, &'static str>;

struct Job {
    deadline: Instant,
    cancel: Arc<AtomicBool>,
    running: bool,
}
struct Pool {
    page: String,
    jobs: HashMap<String, Job>,
    starts: VecDeque<Instant>,
    closed: bool,
}

#[derive(Clone)]
pub(crate) struct Supervisor {
    pool: Arc<Mutex<Pool>>,
    reaped: Arc<Condvar>,
}

impl Default for Supervisor {
    fn default() -> Self {
        Self {
            pool: Arc::new(Mutex::new(Pool {
                page: Uuid::new_v4().to_string(),
                jobs: HashMap::new(),
                starts: VecDeque::new(),
                closed: false,
            })),
            reaped: Arc::default(),
        }
    }
}

impl Pool {
    fn reset(&mut self) {
        self.page = Uuid::new_v4().to_string();
        self.jobs.retain(|_, job| {
            job.cancel.store(true, Ordering::Release);
            job.running
        });
    }
}

impl Supervisor {
    pub fn reset(&self) {
        if let Ok(mut pool) = self.pool.lock() {
            pool.reset();
        }
    }

    pub fn shutdown(&self) {
        if let Ok(mut pool) = self.pool.lock() {
            pool.closed = true;
            pool.reset();
            // AppKit can exit without running Rust destructors. Allow active
            // waiters to collect their children before the hard exit path.
            drop(
                self.reaped
                    .wait_timeout_while(pool, WALL, |p| !p.jobs.is_empty()),
            );
        }
    }

    fn reserve(&self, page: &str) -> Reply<Option<String>> {
        let mut pool = self.pool.lock().map_err(|_| UNAVAILABLE)?;
        let now = Instant::now();
        pool.jobs.retain(|_, job| job.running || now < job.deadline);
        pool.starts
            .retain(|t| now.duration_since(*t) < Duration::from_secs(1));
        if pool.closed || page != pool.page {
            return Err(UNAVAILABLE);
        }
        if pool.jobs.len() >= 4 || pool.starts.len() >= 12 {
            return Ok(None);
        }
        let id = Uuid::new_v4().to_string();
        pool.starts.push_back(now);
        pool.jobs.insert(
            id.clone(),
            Job {
                deadline: now + WALL,
                cancel: Arc::default(),
                running: false,
            },
        );
        Ok(Some(id))
    }

    fn cancel(&self, id: &str) {
        if let Ok(mut pool) = self.pool.lock() {
            if let Some(job) = pool.jobs.get(id) {
                job.cancel.store(true, Ordering::Release);
                if !job.running {
                    pool.jobs.remove(id);
                }
            }
        }
    }

    async fn run(&self, id: String, bytes: &[u8]) -> Reply<Vec<u8>> {
        let (deadline, cancel) = {
            let mut pool = self.pool.lock().map_err(|_| UNAVAILABLE)?;
            let job = pool
                .jobs
                .get_mut(&id)
                .filter(|j| !j.running)
                .ok_or(UNAVAILABLE)?;
            job.running = true;
            (job.deadline, job.cancel.clone())
        };
        let supervisor = self.clone();
        let frame = valid_request(bytes).then(|| bytes.to_vec());
        tauri::async_runtime::spawn_blocking(move || {
            let answer = frame
                .and_then(|request| process::execute(request, deadline, &cancel))
                .filter(|b| json(b));
            let mut locked = supervisor.pool.lock().map_err(|_| UNAVAILABLE)?;
            locked.jobs.remove(&id);
            supervisor.reaped.notify_all();
            answer
                .filter(|_| !cancel.load(Ordering::Acquire) && Instant::now() < deadline)
                .ok_or(UNAVAILABLE)
        })
        .await
        .map_err(|_| UNAVAILABLE)?
    }
}

fn json(bytes: &[u8]) -> bool {
    serde_json::from_slice::<serde_json::Value>(bytes).is_ok()
}

fn split_frame(bytes: &[u8]) -> Option<(&[u8], &[u8])> {
    let (header, rest) = bytes.split_first_chunk::<4>()?;
    let n = u32::from_be_bytes(*header) as usize;
    if !(1..=LIMIT).contains(&n) {
        return None;
    }
    let (data, tail) = rest.split_at_checked(n)?;
    std::str::from_utf8(data).ok()?;
    Some((data, tail))
}

fn valid_request(bytes: &[u8]) -> bool {
    let Some((_source, rest)) = split_frame(bytes) else {
        return false;
    };
    let Some((input, tail)) = split_frame(rest) else {
        return false;
    };
    json(input) && tail.is_empty()
}

fn main_page<R: Runtime>(webview: &Webview<R>) -> Reply<()> {
    if tauri::is_dev()
        || webview.label() != "main"
        || !webview
            .url()
            .is_ok_and(|url| url.scheme() == "tauri" && url.host_str() == Some("localhost"))
    {
        return Err(UNAVAILABLE);
    }
    Ok(())
}

#[tauri::command]
pub(crate) fn isolated_page<R: Runtime>(
    webview: Webview<R>,
    state: State<Supervisor>,
) -> Reply<String> {
    main_page(&webview)?;
    let pool = state.pool.lock().map_err(|_| UNAVAILABLE)?;
    if pool.closed {
        return Err(UNAVAILABLE);
    }
    Ok(pool.page.clone())
}

#[tauri::command]
pub(crate) fn isolated_begin<R: Runtime>(
    webview: Webview<R>,
    state: State<Supervisor>,
    page: String,
) -> Reply<Option<String>> {
    main_page(&webview)?;
    state.reserve(&page)
}

#[tauri::command]
pub(crate) async fn isolated_render<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Supervisor>,
    request: ipc::Request<'_>,
) -> Reply<ipc::Response> {
    main_page(&webview)?;
    let ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err(UNAVAILABLE);
    };
    let id = request
        .headers()
        .get("x-buzz-job")
        .and_then(|v| v.to_str().ok())
        .filter(|s| s.len() == 36)
        .ok_or(UNAVAILABLE)?;
    state
        .run(id.to_owned(), bytes)
        .await
        .map(ipc::Response::new)
}

#[tauri::command]
pub(crate) fn isolated_cancel(state: State<Supervisor>, id: String) {
    state.cancel(&id);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn cancelled_and_previous_page_jobs_cannot_deliver() {
        let host = Supervisor::default();
        let page = host.pool.lock().unwrap().page.clone();
        let cancelled = host.reserve(&page).unwrap().unwrap();
        for _ in 0..3 {
            assert!(host.reserve(&page).unwrap().is_some());
        }
        host.cancel(&cancelled);
        // Cancellation returns capacity before the page goes away.
        let pending = host.reserve(&page).unwrap().unwrap();
        host.reset();
        assert!(host.reserve(&page).is_err());
        assert!(host.run(pending, b"\0\0\0\x01x\0\0\0\x010").await.is_err());
        host.shutdown();
        let closed = host.pool.lock().unwrap().page.clone();
        assert!(host.reserve(&closed).is_err());
    }

    #[test]
    fn reservations_are_bounded_even_across_reload_and_cancellation() {
        let host = Supervisor::default();
        for _ in 0..3 {
            let page = host.pool.lock().unwrap().page.clone();
            let ids: Vec<_> = (0..4)
                .map(|_| host.reserve(&page).unwrap().unwrap())
                .collect();
            assert!(host.reserve(&page).unwrap().is_none());
            for id in ids {
                host.cancel(&id);
            }
            host.reset();
        }
        let page = host.pool.lock().unwrap().page.clone();
        assert!(host.reserve(&page).unwrap().is_none());
    }
}
