//! Isolated, single-environment N-API interoperability probe.
//!
//! Ordinary N-API/libuv exports are PE forwarders to the actual Node host.
//! QQ's registration entry is adapted to the host's documented registration ABI.
//! This DLL does not implement account authentication or invoke a QQ client.

use std::ffi::c_void;
use std::sync::atomic::{AtomicBool, AtomicPtr, Ordering};

type Register = unsafe extern "C" fn(*mut c_void, *mut c_void) -> *mut c_void;

#[repr(C)]
struct NapiModule {
    version: i32,
    flags: u32,
    filename: *const u8,
    register: Register,
    module_name: *const u8,
    private: *mut c_void,
    reserved: [*mut c_void; 4],
}

static ORIGINAL_REGISTER: AtomicPtr<c_void> = AtomicPtr::new(std::ptr::null_mut());
static ENVIRONMENT: AtomicPtr<c_void> = AtomicPtr::new(std::ptr::null_mut());
static STOPPING: AtomicBool = AtomicBool::new(false);

#[link(name = "kernel32")]
unsafe extern "system" {
    fn GetModuleHandleW(module: *const u16) -> *mut c_void;
    fn GetProcAddress(module: *mut c_void, name: *const u8) -> *mut c_void;
}

unsafe fn host_function(name: &[u8]) -> *mut c_void {
    let module = unsafe { GetModuleHandleW(std::ptr::null()) };
    let address = unsafe { GetProcAddress(module, name.as_ptr()) };
    if address.is_null() {
        eprintln!("QQ probe host is missing a required N-API function");
        std::process::abort();
    }
    address
}

unsafe extern "C" fn cleanup(_: *mut c_void) {
    STOPPING.store(true, Ordering::SeqCst);
}

unsafe extern "C" fn register_environment(env: *mut c_void, exports: *mut c_void) -> *mut c_void {
    // The private QQ predicate has no documented multi-Isolate contract. This
    // experiment supports exactly one environment and refuses worker-thread reuse.
    if ENVIRONMENT
        .compare_exchange(
            std::ptr::null_mut(),
            env,
            Ordering::SeqCst,
            Ordering::SeqCst,
        )
        .is_err()
    {
        eprintln!("QQ probe permits exactly one Node environment");
        std::process::abort();
    }
    type AddCleanup =
        unsafe extern "C" fn(*mut c_void, unsafe extern "C" fn(*mut c_void), *mut c_void) -> i32;
    let add_cleanup: AddCleanup =
        unsafe { std::mem::transmute(host_function(b"napi_add_env_cleanup_hook\0")) };
    let original = ORIGINAL_REGISTER.load(Ordering::SeqCst);
    let register: Register = unsafe { std::mem::transmute(original) };
    let result = unsafe { register(env, exports) };
    // Node executes cleanup hooks in reverse registration order. Register after
    // the addon has initialized so the stop flag is set before its own cleanup.
    if unsafe { add_cleanup(env, cleanup, std::ptr::null_mut()) } != 0 {
        eprintln!("QQ probe could not register an environment cleanup hook");
        std::process::abort();
    }
    result
}

#[unsafe(no_mangle)]
unsafe extern "C" fn codey_register_module(original: *const NapiModule) {
    if original.is_null() {
        std::process::abort();
    }
    let original = unsafe { &*original };
    if ORIGINAL_REGISTER
        .compare_exchange(
            std::ptr::null_mut(),
            original.register as *mut c_void,
            Ordering::SeqCst,
            Ordering::SeqCst,
        )
        .is_err()
    {
        eprintln!("QQ probe registration has already been used");
        std::process::abort();
    }
    let module = Box::new(NapiModule {
        version: original.version,
        flags: original.flags,
        filename: original.filename,
        register: register_environment,
        module_name: original.module_name,
        private: original.private,
        reserved: original.reserved,
    });
    type ModuleRegister = unsafe extern "C" fn(*mut NapiModule);
    let register: ModuleRegister =
        unsafe { std::mem::transmute(host_function(b"napi_module_register\0")) };
    // Registration descriptors must outlive require() and the registered callback.
    unsafe { register(Box::into_raw(module)) };
}

#[unsafe(no_mangle)]
extern "C" fn codey_is_environment_stopping(_: *mut c_void) -> bool {
    STOPPING.load(Ordering::SeqCst)
}
