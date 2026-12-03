use crate::error::{Fault, Result};
use crate::store::Store;
use crate::types::digest;
use std::path::PathBuf;

const SDK_SHA: &str = "69377a3bf19fd858d5b665c368abb2e31e0b836d0e2d55d77856501555cfe75f";
const COPY_SHA: &str = "bb713a5734f60b27495fcade93f9a05cbde610373b9f266aa3fd87eba5547b8b";

pub(super) struct Prepared {
    pub directory: tempfile::TempDir,
    pub profile: PathBuf,
}

pub(super) fn prepare(store: &Store) -> Result<Prepared> {
    if !cfg!(all(windows, target_arch = "x86_64")) {
        return Err(Fault::invalid("原生 QQ 连接器目前支持 Windows x64"));
    }
    let program_files = std::env::var_os("ProgramFiles")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("C:/Program Files"));
    let source =
        program_files.join("Tencent/QQNT/versions/9.9.19-35469/resources/app/wrapper.node");
    let mut module = std::fs::read(&source)
        .map_err(|_| Fault::invalid("未找到已验证的 QQ 9.9.19-35469 原生组件"))?;
    if digest(&module) != SDK_SHA {
        return Err(Fault::invalid("QQ 原生组件版本或哈希不匹配，已停止加载"));
    }
    let node = program_files.join("nodejs/node.exe");
    let host = std::fs::read(&node)
        .map_err(|_| Fault::invalid("未找到独立 Node.js 运行时，请安装 Node.js 20 x64"))?;
    verify_node_exports(&host)?;
    let pe = Pe::new(&module)?;
    let imports = pe.directory(1)?;
    let mut replacement = None;
    for index in 0..256 {
        let entry = imports + index * 20;
        let name = pe.u32(entry + 12)?;
        if name == 0 {
            break;
        }
        let offset = pe.rva(name)?;
        if pe.name(offset)? == "QQNT.dll" {
            if replacement.replace(offset).is_some() {
                return Err(Fault::invalid("QQ 运行时导入表不唯一"));
            }
        }
    }
    let offset = replacement.ok_or_else(|| Fault::invalid("QQ 运行时导入表缺失"))?;
    module
        .get_mut(offset..offset + 9)
        .ok_or_else(|| Fault::invalid("QQ 导入表越界"))?
        .copy_from_slice(b"CYQQ.dll\0");
    if digest(&module) != COPY_SHA {
        return Err(Fault::invalid("QQ 适配副本的校验失败"));
    }
    let root = store.root.join("qq-bridge/native");
    std::fs::create_dir_all(&root).map_err(Fault::internal)?;
    let directory = tempfile::Builder::new()
        .prefix("runtime-")
        .tempdir_in(&root)
        .map_err(Fault::internal)?;
    let output = directory.path();
    std::fs::write(output.join("wrapper.node"), module).map_err(Fault::internal)?;
    std::fs::write(output.join("node.exe"), host).map_err(Fault::internal)?;
    let sdk_root = program_files.join("Tencent/QQNT/versions/9.9.19-35469");
    let dependencies: Vec<Dependency> = serde_json::from_str(include_str!("dependencies.json"))?;
    for dependency in dependencies {
        let data = std::fs::read(sdk_root.join(&dependency.relative)).map_err(Fault::internal)?;
        if digest(&data) != dependency.sha256 {
            return Err(Fault::invalid(format!(
                "QQ 原生依赖校验失败: {}",
                dependency.name
            )));
        }
        std::fs::write(output.join(dependency.name), data).map_err(Fault::internal)?;
    }
    #[cfg(all(windows, target_arch = "x86_64"))]
    std::fs::write(
        output.join("CYQQ.dll"),
        include_bytes!(concat!(env!("OUT_DIR"), "/CYQQ.dll")),
    )
    .map_err(Fault::internal)?;
    for (name, content) in [
        ("driver.cjs", include_str!("driver.cjs")),
        ("sdk.cjs", include_str!("sdk.cjs")),
        ("session.cjs", include_str!("session.cjs")),
        ("transfers.cjs", include_str!("transfers.cjs")),
    ] {
        std::fs::write(output.join(name), content).map_err(Fault::internal)?;
    }
    let profile = root.join("account");
    std::fs::create_dir_all(profile.join("downloads")).map_err(Fault::internal)?;
    Ok(Prepared { directory, profile })
}

#[derive(serde::Deserialize)]
struct Dependency {
    name: String,
    relative: String,
    sha256: String,
}

fn verify_node_exports(bytes: &[u8]) -> Result<()> {
    let pe = Pe::new(bytes)?;
    let exports = pe.directory(0)?;
    let count = pe.u32(exports + 24)? as usize;
    if count > 100_000 {
        return Err(Fault::invalid("Node 导出表数量异常"));
    }
    let names = pe.rva(pe.u32(exports + 32)?)?;
    let mut found = std::collections::HashSet::new();
    for index in 0..count {
        found.insert(pe.name(pe.rva(pe.u32(names + index * 4)?)?)?);
    }
    for line in include_str!("../../../qq-native-shim/forwards.def").lines() {
        if let Some((_, name)) = line.trim().split_once("=node.exe.") {
            if !found.contains(name) {
                return Err(Fault::invalid("Node 运行时缺少 QQ 所需的原生导出"));
            }
        }
    }
    Ok(())
}

struct Pe<'a> {
    bytes: &'a [u8],
    optional: usize,
    sections: usize,
    count: usize,
}
impl<'a> Pe<'a> {
    fn new(bytes: &'a [u8]) -> Result<Self> {
        let mut pe = Self {
            bytes,
            optional: 0,
            sections: 0,
            count: 0,
        };
        let header = pe.u32(0x3c)? as usize;
        if pe.bytes.get(header..header.saturating_add(4)) != Some(b"PE\0\0")
            || pe.u16(header + 4)? != 0x8664
        {
            return Err(Fault::invalid("需要 Windows x64 PE 文件"));
        }
        pe.optional = header + 24;
        if pe.u16(pe.optional)? != 0x20b {
            return Err(Fault::invalid("需要 PE32+ 文件"));
        }
        pe.count = usize::from(pe.u16(header + 6)?);
        if pe.count > 96 {
            return Err(Fault::invalid("PE 节区数量异常"));
        }
        pe.sections = pe.optional + usize::from(pe.u16(header + 20)?);
        Ok(pe)
    }
    fn u16(&self, offset: usize) -> Result<u16> {
        let value = self
            .bytes
            .get(offset..offset.saturating_add(2))
            .ok_or_else(|| Fault::invalid("PE 字段越界"))?;
        Ok(u16::from_le_bytes(value.try_into().unwrap()))
    }
    fn u32(&self, offset: usize) -> Result<u32> {
        let value = self
            .bytes
            .get(offset..offset.saturating_add(4))
            .ok_or_else(|| Fault::invalid("PE 字段越界"))?;
        Ok(u32::from_le_bytes(value.try_into().unwrap()))
    }
    fn rva(&self, rva: u32) -> Result<usize> {
        for index in 0..self.count {
            let section = self.sections + index * 40;
            let start = self.u32(section + 12)?;
            if let Some(delta) = rva.checked_sub(start) {
                if delta < self.u32(section + 16)? {
                    let offset = u64::from(self.u32(section + 20)?) + u64::from(delta);
                    if offset < self.bytes.len() as u64 {
                        return Ok(offset as usize);
                    }
                }
            }
        }
        Err(Fault::invalid("PE RVA 没有对应文件数据"))
    }
    fn directory(&self, index: usize) -> Result<usize> {
        self.rva(self.u32(self.optional + 112 + index * 8)?)
    }
    fn name(&self, offset: usize) -> Result<&'a str> {
        let tail = self
            .bytes
            .get(offset..)
            .ok_or_else(|| Fault::invalid("PE 名称越界"))?;
        let end = tail
            .iter()
            .take(4096)
            .position(|byte| *byte == 0)
            .ok_or_else(|| Fault::invalid("PE 名称未结束"))?;
        std::str::from_utf8(&tail[..end]).map_err(|_| Fault::invalid("PE 名称无效"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_truncated_and_non_pe_hosts() {
        assert!(Pe::new(&[]).is_err());
        assert!(Pe::new(&[0u8; 256]).is_err());
    }
}
