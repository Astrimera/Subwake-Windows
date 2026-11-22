# CodeY 源码快照

快照日期为 2026-11-20。Git 基线为 `95dcd1e8378021080bf380e42587ef891f611897`，此包包含打包时工作区里的源码修改。

- Rust 核心与 CLI 在 `codex-rs/`。
- Windows 启动器、桌面集成脚本、协调器、模型接入代码与测试在 `desktop/`。
- 构建依赖和使用说明见 `README.md` 与 `CODEY.md`，Windows 启动器可通过 `desktop/build-launcher.ps1` 构建。
- 构建桌面端还需提供与 `desktop/apply-branding.py` 匹配的原始桌面安装文件。运行目录、会话、模型配置、API 密钥和编译产物需在目标环境单独准备。
