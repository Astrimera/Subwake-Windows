use super::wide;
use crate::error::{Fault, Result};
use std::ffi::{OsStr, c_void};
use std::io;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
use std::path::Path;
use std::ptr::{null, null_mut};
use windows_sys::Win32::{
    Foundation::*,
    Security::Authorization::ConvertSidToStringSidW,
    Security::Isolation::{
        CreateAppContainerProfile, DeleteAppContainerProfile, GetAppContainerFolderPath,
    },
    Security::*,
    System::JobObjects::*,
    System::Threading::*,
};

fn win_error(stage: &str) -> Fault {
    Fault::invalid(format!(
        "read-only sandbox {stage}: {}",
        io::Error::last_os_error()
    ))
}

pub(super) struct Profile(Vec<u16>);
impl Drop for Profile {
    fn drop(&mut self) {
        unsafe {
            DeleteAppContainerProfile(self.0.as_ptr());
        }
    }
}
pub(super) struct Sid(PSID);
impl Sid {
    pub fn new() -> Result<(Self, Profile)> {
        let name = format!("Subwake.Review.{}", uuid::Uuid::new_v4().simple());
        let mut sid = null_mut();
        let name = wide(OsStr::new(&name));
        let label = wide(OsStr::new("Subwake read-only review"));
        let hr = unsafe {
            CreateAppContainerProfile(
                name.as_ptr(),
                label.as_ptr(),
                label.as_ptr(),
                null(),
                0,
                &mut sid,
            )
        };
        if hr < 0 {
            return Err(Fault::invalid(format!(
                "cannot create review AppContainer: {hr:#x}"
            )));
        }
        Ok((Self(sid), Profile(name)))
    }
    pub fn folder(&self) -> Result<std::path::PathBuf> {
        let mut path = null_mut();
        let id = wide(OsStr::new(&self.text()?));
        let hr = unsafe { GetAppContainerFolderPath(id.as_ptr(), &mut path) };
        if hr < 0 {
            return Err(Fault::invalid(format!(
                "cannot open review profile: {hr:#x}"
            )));
        }
        let mut len = 0;
        unsafe {
            while *path.add(len) != 0 {
                len += 1;
            }
        }
        let value = unsafe { std::ffi::OsString::from_wide(std::slice::from_raw_parts(path, len)) };
        unsafe {
            windows_sys::Win32::System::Com::CoTaskMemFree(path.cast());
        }
        Ok(value.into())
    }

    pub fn text(&self) -> Result<String> {
        sid_text(self.0)
    }
}

pub(crate) fn sid_text(sid: PSID) -> Result<String> {
    let mut s = null_mut();
    if unsafe { ConvertSidToStringSidW(sid, &mut s) } == 0 {
        return Err(win_error("SID"));
    }
    let mut n = 0;
    unsafe {
        while *s.add(n) != 0 {
            n += 1;
        }
    }
    let out = unsafe { std::ffi::OsString::from_wide(std::slice::from_raw_parts(s, n)) }
        .to_string_lossy()
        .into_owned();
    unsafe {
        LocalFree(s.cast());
    }
    Ok(out)
}

pub(crate) fn owner_sid() -> Result<String> {
    let mut token = null_mut();
    if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
        return Err(win_error("owner token"));
    }
    let token = unsafe { OwnedHandle::from_raw_handle(token) };
    let mut size = 0u32;
    unsafe {
        GetTokenInformation(token.as_raw_handle(), TokenUser, null_mut(), 0, &mut size);
    }
    if size == 0 {
        return Err(win_error("owner information"));
    }
    let mut buf = vec![0usize; (size as usize).div_ceil(size_of::<usize>())];
    if unsafe {
        GetTokenInformation(
            token.as_raw_handle(),
            TokenUser,
            buf.as_mut_ptr().cast(),
            size,
            &mut size,
        )
    } == 0
    {
        return Err(win_error("owner information"));
    }
    sid_text(unsafe { (*buf.as_ptr().cast::<TOKEN_USER>()).User.Sid })
}
impl Drop for Sid {
    fn drop(&mut self) {
        unsafe {
            FreeSid(self.0);
        }
    }
}

struct Attributes {
    storage: Vec<usize>,
}
impl Attributes {
    fn new(count: u32) -> Result<Self> {
        let mut size = 0;
        unsafe {
            InitializeProcThreadAttributeList(null_mut(), count, 0, &mut size);
        }
        if size == 0 {
            return Err(win_error("attribute sizing"));
        }
        let mut storage = vec![0usize; size.div_ceil(size_of::<usize>())];
        if unsafe {
            InitializeProcThreadAttributeList(storage.as_mut_ptr().cast(), count, 0, &mut size)
        } == 0
        {
            return Err(win_error("attribute initialization"));
        }
        Ok(Self { storage })
    }
    fn ptr(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
        self.storage.as_mut_ptr().cast()
    }
    // The values remain alive in start() until CreateProcessW returns.
    fn set<T>(&mut self, key: u32, value: &T) -> Result<()> {
        if unsafe {
            UpdateProcThreadAttribute(
                self.ptr(),
                0,
                key as usize,
                std::ptr::from_ref(value).cast::<c_void>(),
                size_of::<T>(),
                null_mut(),
                null(),
            )
        } == 0
        {
            return Err(win_error("process restrictions"));
        }
        Ok(())
    }
}
impl Drop for Attributes {
    fn drop(&mut self) {
        unsafe {
            DeleteProcThreadAttributeList(self.ptr());
        }
    }
}

fn verify_token(process: &OwnedHandle, sid: &Sid) -> Result<()> {
    let mut token = null_mut();
    if unsafe { OpenProcessToken(process.as_raw_handle(), TOKEN_QUERY, &mut token) } == 0 {
        return Err(win_error("verifying job token"));
    }
    let token = unsafe { OwnedHandle::from_raw_handle(token) };
    let mut size = 0u32;
    unsafe {
        GetTokenInformation(
            token.as_raw_handle(),
            TokenAppContainerSid,
            null_mut(),
            0,
            &mut size,
        );
    }
    if size == 0 {
        return Err(win_error("verifying AppContainer token"));
    }
    let mut buf = vec![0usize; (size as usize).div_ceil(size_of::<usize>())];
    if unsafe {
        GetTokenInformation(
            token.as_raw_handle(),
            TokenAppContainerSid,
            buf.as_mut_ptr().cast(),
            size,
            &mut size,
        )
    } == 0
    {
        return Err(win_error("reading AppContainer token"));
    }
    let info = unsafe { &*buf.as_ptr().cast::<TOKEN_APPCONTAINER_INFORMATION>() };
    if info.TokenAppContainer.is_null() || unsafe { EqualSid(info.TokenAppContainer, sid.0) } == 0 {
        return Err(Fault::invalid(
            "Windows did not assign the requested read-only AppContainer",
        ));
    }
    Ok(())
}

pub(super) struct Child {
    pub job: OwnedHandle,
    pub process: OwnedHandle,
    pub stdout: io::PipeReader,
    pub stderr: io::PipeReader,
}

pub(super) fn start(
    sid: &Sid,
    work: &Path,
    scratch: &Path,
    system: &Path,
    writable: bool,
    encoded: &str,
    stdin: std::fs::File,
    rg: Option<&Path>,
) -> Result<Child> {
    let raw = unsafe { CreateJobObjectW(null(), null()) };
    if raw.is_null() {
        return Err(win_error("job"));
    }
    let job = unsafe { OwnedHandle::from_raw_handle(raw) };
    let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_ACTIVE_PROCESS;
    limits.BasicLimitInformation.ActiveProcessLimit = 64;
    if unsafe {
        SetInformationJobObject(
            raw,
            JobObjectExtendedLimitInformation,
            (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
            size_of_val(&limits) as u32,
        )
    } == 0
    {
        return Err(win_error("job limits"));
    }
    let (stdout, out_w) = io::pipe().map_err(Fault::internal)?;
    let (stderr, err_w) = io::pipe().map_err(Fault::internal)?;
    let handles = [
        stdin.as_raw_handle(),
        out_w.as_raw_handle(),
        err_w.as_raw_handle(),
    ];
    for h in &handles {
        if unsafe { SetHandleInformation(*h, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) } == 0 {
            return Err(win_error("pipe"));
        }
    }
    let caps = SECURITY_CAPABILITIES {
        AppContainerSid: sid.0,
        Capabilities: null_mut(),
        CapabilityCount: 0,
        Reserved: 0,
    };
    let jobs = [raw];
    let mut attrs = Attributes::new(3)?;
    attrs.set(PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, &caps)?;
    attrs.set(PROC_THREAD_ATTRIBUTE_JOB_LIST, &jobs)?;
    attrs.set(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, &handles)?;
    let mut startup = STARTUPINFOEXW::default();
    startup.StartupInfo.cb = size_of_val(&startup) as u32;
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    [
        startup.StartupInfo.hStdInput,
        startup.StartupInfo.hStdOutput,
        startup.StartupInfo.hStdError,
    ] = handles;
    startup.lpAttributeList = attrs.ptr();
    let shell = system
        .join("WindowsPowerShell")
        .join("v1.0")
        .join("powershell.exe");
    let shell_name = wide(shell.as_os_str());
    let cmd =
        format!("powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand {encoded}");
    let mut cmd = wide(OsStr::new(&cmd));
    let windir = system
        .parent()
        .ok_or_else(|| Fault::invalid("invalid Windows system directory"))?;
    let mut path_parts = crate::store::execpolicy::readonly_search_dirs();
    if let Some(dir) = rg.and_then(Path::parent) {
        path_parts.insert(0, dir.to_path_buf());
    }
    if writable && let Some(host_path) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&host_path) {
            let lower = dir.to_string_lossy().to_ascii_lowercase();
            let safe_toolchain = lower.contains("\\git\\")
                || lower.contains("\\nodejs")
                || lower.contains("\\.cargo\\bin")
                || lower.contains("\\.rustup\\")
                || lower.contains("\\python")
                || lower.contains("\\dotnet");
            if safe_toolchain && dir.is_dir() && !path_parts.contains(&dir) {
                path_parts.push(dir);
            }
        }
    }
    let safe_path = std::env::join_paths(&path_parts)
        .unwrap_or_else(|_| system.as_os_str().to_os_string());
    let comspec = system.join("cmd.exe");
    let mut env = Vec::new();
    for (name, value) in [
        ("APPDATA", scratch.as_os_str()),
        ("ComSpec", comspec.as_os_str()),
        ("HOME", scratch.as_os_str()),
        ("LOCALAPPDATA", scratch.as_os_str()),
        ("PATH", safe_path.as_os_str()),
        // Without PATHEXT Windows PowerShell may treat even an absolute
        // .exe as a document. Keep the executable extensions deterministic.
        ("PATHEXT", OsStr::new(".EXE;.COM;.BAT;.CMD")),
        ("SUBWAKE_RG", rg.map(Path::as_os_str).unwrap_or_default()),
        ("SystemDrive", windir.ancestors().last().unwrap_or(windir).as_os_str()),
        ("SystemRoot", windir.as_os_str()),
        ("TEMP", scratch.as_os_str()),
        ("TMP", scratch.as_os_str()),
        ("USERPROFILE", scratch.as_os_str()),
        ("windir", windir.as_os_str()),
    ] {
        env.extend(format!("{name}=").encode_utf16());
        env.extend(value.encode_wide());
        env.push(0);
    }
    env.push(0);
    let cwd = wide(work.as_os_str());
    let mut info = PROCESS_INFORMATION::default();
    if unsafe {
        CreateProcessW(
            shell_name.as_ptr(),
            cmd.as_mut_ptr(),
            null(),
            null(),
            1,
            EXTENDED_STARTUPINFO_PRESENT
                | CREATE_NO_WINDOW
                | CREATE_UNICODE_ENVIRONMENT
                | CREATE_SUSPENDED,
            env.as_ptr().cast(),
            cwd.as_ptr(),
            &startup.StartupInfo,
            &mut info,
        )
    } == 0
    {
        return Err(win_error("AppContainer launch"));
    }
    // The kernel attached the job and assigned the lowbox token before any target instruction.
    let process = unsafe { OwnedHandle::from_raw_handle(info.hProcess) };
    let thread = unsafe { OwnedHandle::from_raw_handle(info.hThread) };
    verify_token(&process, sid)?;
    if unsafe { ResumeThread(thread.as_raw_handle()) } == u32::MAX {
        return Err(win_error("resume"));
    }
    Ok(Child {
        job,
        process,
        stdout,
        stderr,
    })
}

pub(super) fn stop_tree(job: OwnedHandle) -> Result<()> {
    let raw = job.as_raw_handle();
    if unsafe { TerminateJobObject(raw, 1) } == 0 { return Err(win_error("stopping sandbox")); }
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
    loop {
        let mut accounting = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
        if unsafe { QueryInformationJobObject(raw, JobObjectBasicAccountingInformation,
            (&mut accounting as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast(),
            size_of_val(&accounting) as u32, null_mut()) } == 0 {
            return Err(win_error("verifying sandbox shutdown"));
        }
        if accounting.ActiveProcesses == 0 { return Ok(()); }
        if std::time::Instant::now() >= deadline { return Err(Fault::invalid("sandbox shutdown could not be verified")); }
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
}

pub(super) fn wait(process: OwnedHandle, timeout: Option<std::time::Duration>) -> Result<Option<u32>> {
    let status = unsafe {
        WaitForSingleObject(
            process.as_raw_handle(),
            timeout.map_or(INFINITE, |value| value.as_millis().min(u128::from(INFINITE - 1)) as u32),
        )
    };
    if status == WAIT_TIMEOUT {
        return Ok(None);
    }
    if status != WAIT_OBJECT_0 {
        return Err(win_error("wait for exit"));
    }
    let mut exit = 0;
    if unsafe { GetExitCodeProcess(process.as_raw_handle(), &mut exit) } == 0 {
        return Err(win_error("exit code"));
    }
    Ok(Some(exit))
}
