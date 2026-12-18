use std::io::{self, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::net::UnixStream;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

pub const LIMIT: usize = 256 * 1024;
const RSS: u64 = 96 * 1024 * 1024;

extern "C" {
    fn buzz_launch_isolated(fd: libc::c_int) -> libc::pid_t;
}

struct Child(libc::pid_t);

impl Drop for Child {
    fn drop(&mut self) {
        if self.0 > 0 {
            // SAFETY: the supervisor is the sole waiter. A live or unreaped
            // child pins its pid. No watchdog thread races pid reuse.
            unsafe {
                libc::kill(self.0, libc::SIGKILL);
                while libc::waitpid(self.0, std::ptr::null_mut(), 0) < 0
                    && io::Error::last_os_error().kind() == io::ErrorKind::Interrupted
                {
                }
            }
        }
    }
}

fn resident_size(pid: libc::pid_t) -> Option<u64> {
    let mut info: libc::proc_taskinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of_val(&info) as i32;
    // SAFETY: sized, writable out-parameter for our own child.
    let read =
        unsafe { libc::proc_pidinfo(pid, libc::PROC_PIDTASKINFO, 0, (&raw mut info).cast(), size) };
    (read == size).then_some(info.pti_resident_size)
}

enum Direction {
    Read,
    Write,
}

struct Budget<'a> {
    deadline: Instant,
    cancel: &'a AtomicBool,
}

impl Budget<'_> {
    fn check(&self) -> Option<()> {
        (Instant::now() < self.deadline && !self.cancel.load(Ordering::Acquire)).then_some(())
    }

    fn transfer(
        &self,
        child: &Child,
        stream: &UnixStream,
        mut bytes: &mut [u8],
        direction: Direction,
    ) -> Option<()> {
        let mut poll = libc::pollfd {
            fd: stream.as_raw_fd(),
            events: match direction {
                Direction::Write => libc::POLLOUT,
                Direction::Read => libc::POLLIN,
            },
            revents: 0,
        };
        let mut socket = stream;
        while !bytes.is_empty() {
            self.check()?;
            // SAFETY: poll borrows one live socket for at most 10ms. The
            // following I/O is nonblocking even on a spurious wakeup.
            match unsafe { libc::poll(&mut poll, 1, 10) } {
                -1 => return None,
                0 => {
                    // The allocator hard-limits VM memory. Also stop a process
                    // whose total resident set grows while the VM is busy.
                    // Exited children can disappear here, so check peak RSS
                    // again via wait4 before delivering even a short frame.
                    if resident_size(child.0).is_some_and(|size| size > RSS) {
                        return None;
                    }
                    continue;
                }
                _ => {}
            }
            let n = match direction {
                Direction::Write => socket.write(bytes),
                Direction::Read => socket.read(bytes),
            };
            match n {
                Ok(0) => return None,
                Ok(n) => bytes = &mut bytes[n..],
                Err(e) if e.kind() == io::ErrorKind::WouldBlock => continue,
                Err(_) => return None,
            }
        }
        Some(())
    }

    fn finish(&self, mut child: Child) -> Option<()> {
        loop {
            self.check()?;
            let mut status = 0;
            // SAFETY: these are writable out-parameters for our own child.
            let mut usage: libc::rusage = unsafe { std::mem::zeroed() };
            let result = unsafe { libc::wait4(child.0, &mut status, libc::WNOHANG, &mut usage) };
            if result < 0 {
                if io::Error::last_os_error().raw_os_error() == Some(libc::ECHILD) {
                    child.0 = 0;
                }
                return None;
            }
            if result > 0 {
                child.0 = 0;
                self.check()?;
                let micros = |t: libc::timeval| t.tv_sec * 1_000_000 + i64::from(t.tv_usec);
                return (status == 0
                    && usage.ru_maxrss as u64 <= RSS
                    && micros(usage.ru_utime) + micros(usage.ru_stime) < 1_000_000)
                    .then_some(());
            }
            std::thread::sleep(Duration::from_millis(1));
        }
    }
}

pub fn execute(request: Vec<u8>, deadline: Instant, cancel: &AtomicBool) -> Option<Vec<u8>> {
    let budget = Budget { deadline, cancel };
    budget.check()?;
    let (host, peer) = UnixStream::pair().ok()?;
    host.set_nonblocking(true).ok()?;
    // SAFETY: launch borrows the peer until spawn and returns only a validated
    // live child. It reaps any child it cannot hand off.
    let pid = unsafe { buzz_launch_isolated(peer.as_raw_fd()) };
    if pid <= 0 {
        return None;
    }
    drop(peer);
    exchange(Child(pid), host, budget, request)
}

fn exchange(
    child: Child,
    host: UnixStream,
    budget: Budget,
    mut request: Vec<u8>,
) -> Option<Vec<u8>> {
    let mut ready = [0];
    budget.transfer(&child, &host, &mut ready, Direction::Read)?;
    if ready != *b"R" {
        return None;
    }
    budget.transfer(&child, &host, &mut request, Direction::Write)?;
    let mut header = [0; 4];
    budget.transfer(&child, &host, &mut header, Direction::Read)?;
    let n = u32::from_be_bytes(header) as usize;
    if !(1..=LIMIT).contains(&n) {
        return None;
    }
    let mut result = vec![0; n];
    budget.transfer(&child, &host, &mut result, Direction::Read)?;
    budget.finish(child)?;
    let mut eof = [0];
    if (&host).read(&mut eof).ok()? != 0 {
        return None;
    }
    Some(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::fd::OwnedFd;
    use std::process::{Command, Stdio};

    #[test]
    fn unsigned_host_cannot_execute() {
        assert!(execute(
            vec![],
            Instant::now() + Duration::from_secs(1),
            &AtomicBool::new(false)
        )
        .is_none());
    }

    // This test launches only the disposable, ad hoc signed helper. Its
    // launcher deliberately supplies no production identity.
    #[test]
    #[ignore = "run scripts/test-isolated-js.sh on macOS"]
    fn sandboxed_frames() {
        let run = |source: &str, input: &str, wall: Duration, cancel: bool| {
            let (host, peer) = UnixStream::pair().unwrap();
            host.set_nonblocking(true).unwrap();
            let mut child = Command::new(std::env::var_os("TEST_ISOLATED_JS").unwrap())
                .env_clear()
                .current_dir("/")
                .stdin(OwnedFd::from(peer.try_clone().unwrap()))
                .stdout(OwnedFd::from(peer))
                .stderr(Stdio::null())
                .spawn()
                .unwrap();
            let pid = child.id() as i32;
            let mut request = Vec::new();
            for bytes in [source, input] {
                request.extend((bytes.len() as u32).to_be_bytes());
                request.extend(bytes.as_bytes());
            }
            let stop = AtomicBool::new(false);
            let result = std::thread::scope(|scope| {
                if cancel {
                    scope.spawn(|| {
                        std::thread::sleep(Duration::from_millis(50));
                        stop.store(true, Ordering::Release);
                    });
                }
                let budget = Budget {
                    deadline: Instant::now() + wall,
                    cancel: &stop,
                };
                exchange(Child(pid), host, budget, request)
            });
            // The supervisor already collected the exit status on every path.
            assert_eq!(child.wait().unwrap_err().raw_os_error(), Some(libc::ECHILD));
            result
        };
        let wall = Duration::from_millis(1500);
        let guest = r#"function render(s) {
            for (const k of ["fetch","document","window","process","require","std","os","Date",
              "performance","setTimeout","localStorage","WebSocket","__TAURI_INTERNALS__"])
                if (k in globalThis) throw 1;
            return JSON.stringify(JSON.parse(s));
        }"#;
        let data = format!("\"月{}\"", "x".repeat(LIMIT - 5));
        assert_eq!(run(guest, &data, wall, false).unwrap(), data.as_bytes());
        for invalid in [
            "function render(){return {}}",
            "function render(){return '月'.repeat(100000)}",
            "function render(){try { return String('x'.repeat(32000000).length) } catch {return '1'}}",
            "function render(){throw 42}",
            "import {x} from 'file:///no-module'; function render(){return '1'}",
            "for(;;){}",
        ] {
            assert!(run(invalid, "0", wall, false).is_none(), "{invalid}");
        }
        let hang = "function render(){for(;;){}}";
        for (deadline, cancel) in [(Duration::from_millis(80), false), (wall, true)] {
            let start = Instant::now();
            assert!(run(hang, "0", deadline, cancel).is_none());
            assert!(start.elapsed() < Duration::from_secs(1));
        }
        assert_eq!(run(guest, "42", wall, false).unwrap(), b"42");
    }
}
