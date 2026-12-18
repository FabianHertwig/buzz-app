use rquickjs_core::{allocator::Allocator, context::intrinsic::*, Context, Function, Runtime};
use std::io::{Read, Write};

const LIMIT: usize = 256 * 1024;
const HEAP: usize = 16 * 1024 * 1024;

// A JS exception is catchable. End the process on allocation failure, even if
// the guest would otherwise recover and return a plausible partial result.
struct Heap(usize);

fn exhausted() -> ! {
    // SAFETY: one-shot child. Don't unwind across the interpreter.
    unsafe { libc::_exit(2) }
}

impl Heap {
    fn charge(&mut self, bytes: usize) {
        self.0 = self.0.checked_sub(bytes).unwrap_or_else(|| exhausted());
    }

    fn account(&mut self, p: *mut libc::c_void, requested: usize) -> *mut u8 {
        if p.is_null() {
            exhausted();
        }
        // SAFETY: fresh Darwin malloc allocation.
        self.charge(unsafe { libc::malloc_size(p) } - requested);
        p.cast()
    }
}

// SAFETY: all allocations use the same system allocator, alignment and size
// query. The heap is confined to one interpreter thread.
unsafe impl Allocator for Heap {
    fn alloc(&mut self, size: usize) -> *mut u8 {
        self.charge(size);
        self.account(unsafe { libc::malloc(size) }, size)
    }

    fn calloc(&mut self, count: usize, size: usize) -> *mut u8 {
        let bytes = count.checked_mul(size).unwrap_or_else(|| exhausted());
        self.charge(bytes);
        self.account(unsafe { libc::calloc(count, size) }, bytes)
    }

    unsafe fn dealloc(&mut self, p: *mut u8) {
        self.0 += Self::usable_size(p);
        libc::free(p.cast());
    }

    unsafe fn realloc(&mut self, p: *mut u8, size: usize) -> *mut u8 {
        self.0 += Self::usable_size(p);
        self.charge(size);
        self.account(libc::realloc(p.cast(), size), size)
    }

    unsafe fn usable_size(p: *mut u8) -> usize {
        if p.is_null() {
            0
        } else {
            libc::malloc_size(p.cast())
        }
    }
}

fn frame(input: &mut impl Read) -> Option<String> {
    let mut header = [0; 4];
    input.read_exact(&mut header).ok()?;
    let n = u32::from_be_bytes(header) as usize;
    if !(1..=LIMIT).contains(&n) {
        return None;
    }
    let mut bytes = vec![0; n];
    input.read_exact(&mut bytes).ok()?;
    String::from_utf8(bytes).ok()
}

pub fn run() -> Option<()> {
    // SAFETY: only this process is affected. Also bound time spent waiting
    // for the parent and disable core dumps before reading any data.
    unsafe {
        libc::alarm(3);
        for (resource, limit) in [(libc::RLIMIT_CPU, 1), (libc::RLIMIT_CORE, 0)] {
            if libc::setrlimit(
                resource,
                &libc::rlimit {
                    rlim_cur: limit,
                    rlim_max: limit,
                },
            ) != 0
            {
                return None;
            }
        }
    }
    // Require actual kernel denial in addition to the parent's signature
    // checks. A successful bind or an unrelated error is a failed probe.
    if std::net::TcpListener::bind(("127.0.0.1", 0))
        .err()?
        .raw_os_error()?
        != libc::EPERM
    {
        return None;
    }
    let mut output = std::io::stdout().lock();
    output.write_all(b"R").ok()?;
    output.flush().ok()?;
    let mut input = std::io::stdin().lock();
    let source = frame(&mut input)?;
    let data = frame(&mut input)?;
    let runtime = Runtime::new_with_alloc(Heap(HEAP)).ok()?;
    runtime.set_max_stack_size(512 * 1024);
    // No module loader, job pump, host functions, Date, performance or I/O.
    type Builtins = (Eval, Json, MapSet, RegExpCompiler, RegExp, Promise);
    let context = Context::custom::<Builtins>(&runtime).ok()?;
    context.with(|ctx| {
        // Check primitive type and UTF-16 length before UTF-8 conversion
        // (also charged to the VM). Never coerce a guest object.
        let call: Function = ctx
            .eval(
                r#"(fn, data) => {
            const s = fn(data);
            if (typeof s !== "string" || s.length > 262144) throw 0;
            return s;
        }"#,
            )
            .ok()?;
        ctx.eval::<(), _>(source).ok()?;
        let render: Function = ctx.globals().get("render").ok()?;
        let result: rquickjs_core::String = call.call((render, data)).ok()?;
        let bytes = result.to_cstring().ok()?.validate().ok()?;
        if !(1..=LIMIT).contains(&bytes.len()) {
            return None;
        }
        output.write_all(&(bytes.len() as u32).to_be_bytes()).ok()?;
        output.write_all(bytes.as_bytes()).ok()?;
        output.flush().ok()
    })
}
