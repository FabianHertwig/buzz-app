//! A page gets an opaque generation after an end-to-end sandbox probe.
//! Reserve before delivering bytes so cancellation can win even if IPC reorders.
mod process;

use process::LIMIT;
use std::collections::{HashMap, VecDeque};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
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
pub(crate) struct Supervisor(Arc<Mutex<Pool>>);

impl Default for Supervisor {
    fn default() -> Self {
        Self(Arc::new(Mutex::new(Pool {
            page: Uuid::new_v4().to_string(),
            jobs: HashMap::new(),
            starts: VecDeque::new(),
            closed: false,
        })))
    }
}

impl Supervisor {
    pub fn reset(&self, shutdown: bool) {
        if let Ok(mut pool) = self.0.lock() {
            pool.closed |= shutdown;
            pool.page = Uuid::new_v4().to_string();
            pool.jobs.retain(|_, job| {
                job.cancel.store(true, Ordering::Release);
                job.running
            });
        }
    }

    fn reserve(&self, page: Option<&str>) -> Reply<Option<(String, String)>> {
        let mut pool = self.0.lock().map_err(|_| UNAVAILABLE)?;
        let now = Instant::now();
        pool.jobs.retain(|_, job| job.running || now < job.deadline);
        pool.starts
            .retain(|t| now.duration_since(*t) < Duration::from_secs(1));
        if pool.closed || page.is_some_and(|p| p != pool.page) {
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
        Ok(Some((pool.page.clone(), id)))
    }

    fn cancel(&self, id: &str) {
        if let Ok(mut pool) = self.0.lock() {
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
            let mut pool = self.0.lock().map_err(|_| UNAVAILABLE)?;
            let job = pool
                .jobs
                .get_mut(&id)
                .filter(|j| !j.running)
                .ok_or(UNAVAILABLE)?;
            job.running = true;
            (job.deadline, job.cancel.clone())
        };
        let pool = self.clone();
        let frame = valid_request(bytes).then(|| bytes.to_vec());
        tauri::async_runtime::spawn_blocking(move || {
            let answer = frame
                .and_then(|request| process::execute(request, deadline, &cancel))
                .filter(|b| json(b));
            let mut locked = pool.0.lock().map_err(|_| UNAVAILABLE)?;
            locked.jobs.remove(&id);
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

fn valid_request(mut bytes: &[u8]) -> bool {
    for source in [true, false] {
        let Some((header, rest)) = bytes.split_first_chunk::<4>() else {
            return false;
        };
        let n = u32::from_be_bytes(*header) as usize;
        if !(1..=LIMIT).contains(&n) || n > rest.len() {
            return false;
        }
        let (data, tail) = rest.split_at(n);
        if std::str::from_utf8(data).is_err() || (!source && !json(data)) {
            return false;
        }
        bytes = tail;
    }
    bytes.is_empty()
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
pub(crate) async fn isolated_probe<R: Runtime>(
    webview: Webview<R>,
    state: State<'_, Supervisor>,
) -> Reply<String> {
    main_page(&webview)?;
    let (page, id) = state.reserve(None)?.ok_or(UNAVAILABLE)?;
    let js = b"function render(s){return s}";
    let mut frame = (js.len() as u32).to_be_bytes().to_vec();
    frame.extend(js);
    frame.extend(b"\0\0\0\x02{}");
    let result = state.run(id, &frame).await?;
    (result == b"{}").then_some(page).ok_or(UNAVAILABLE)
}

#[tauri::command]
pub(crate) fn isolated_begin<R: Runtime>(
    webview: Webview<R>,
    state: State<Supervisor>,
    page: String,
) -> Reply<Option<String>> {
    main_page(&webview)?;
    Ok(state.reserve(Some(&page))?.map(|(_, id)| id))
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
        let (page, cancelled) = host.reserve(None).unwrap().unwrap();
        host.cancel(&cancelled);
        let (_, pending) = host.reserve(Some(&page)).unwrap().unwrap();
        host.reset(false);
        assert!(host.reserve(Some(&page)).is_err());
        for id in [cancelled, pending] {
            assert!(host.run(id, b"\0\0\0\x01x\0\0\0\x010").await.is_err());
        }
        host.reset(true);
        assert!(host.reserve(None).is_err());
    }

    #[test]
    fn reservations_are_bounded_even_across_reload_and_cancellation() {
        let host = Supervisor::default();
        for _ in 0..3 {
            let ids: Vec<_> = (0..4)
                .map(|_| host.reserve(None).unwrap().unwrap().1)
                .collect();
            assert!(host.reserve(None).unwrap().is_none());
            for id in ids {
                host.cancel(&id);
            }
            host.reset(false);
        }
        assert!(host.reserve(None).unwrap().is_none());
    }
}
