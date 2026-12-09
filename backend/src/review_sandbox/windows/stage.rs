use super::wide;
use crate::error::{Fault, Result};
use std::ffi::OsStr;
use std::io;
use std::path::{Path, PathBuf};
use windows_sys::Win32::{
    Foundation::LocalFree,
    Security::{
        Authorization::{ConvertStringSecurityDescriptorToSecurityDescriptorW, SDDL_REVISION_1},
        SECURITY_ATTRIBUTES,
    },
    Storage::FileSystem::CreateDirectoryW,
};

pub(super) struct Stage(PathBuf);

impl Stage {
    pub fn path(&self) -> &Path {
        &self.0
    }

    pub fn create(parent: &Path, owner: &str, container: &str) -> Result<Self> {
        let path = dunce::canonicalize(parent)
            .map_err(Fault::internal)?
            .join(format!("subwake-sandbox-{}", uuid::Uuid::new_v4().simple()));
        let descriptor = wide(OsStr::new(&format!(
            "D:P(A;OICI;FA;;;{owner})(A;OICI;FA;;;SY)(A;OICI;GRGX;;;{container})"
        )));
        let mut security = std::ptr::null_mut();
        if unsafe {
            ConvertStringSecurityDescriptorToSecurityDescriptorW(
                descriptor.as_ptr(),
                SDDL_REVISION_1,
                &mut security,
                std::ptr::null_mut(),
            )
        } == 0
        {
            return Err(Fault::internal(io::Error::last_os_error()));
        }
        let attributes = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: security,
            bInheritHandle: 0,
        };
        let name = wide(path.as_os_str());
        // Set the protected DACL at creation, before staging any project content.
        let created = unsafe { CreateDirectoryW(name.as_ptr(), &attributes) };
        let result = if created != 0 {
            Ok(Self(path))
        } else {
            Err(Fault::internal(io::Error::last_os_error()))
        };
        unsafe { LocalFree(security) };
        result
    }
}

impl Drop for Stage {
    fn drop(&mut self) {
        if let Err(error) = std::fs::remove_dir_all(&self.0)
            && error.kind() != io::ErrorKind::NotFound
        {
            tracing::warn!(kind = ?error.kind(), "could not remove private sandbox directory");
        }
    }
}
