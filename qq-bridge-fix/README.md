# QQ 原生桥接修复

基于 `d7ac539`，补丁范围限于 QQ 桥接相关的五个文件。

QQ SDK 在登录后可能向标准输出写入普通文本。旧后端会将这些文本当作协议消息解析，报 `native_protocol_error` 并关闭连接器。修复将协议输出移到独立的 Windows 命名管道，保留进程等待期间的输入句柄，并继续校验安装包自带的 QQ 组件。

## 应用补丁

将 `subwake-qq-bridge.patch` 保存到目标分支的仓库根目录，再从该目录运行下面两条命令。检查后按团队流程提交合并即可。

```sh
git apply --check subwake-qq-bridge.patch
git apply subwake-qq-bridge.patch
```

## 验证

- 补丁已在 `d7ac539` 的干净源码上应用，5 项 QQ 回归测试通过。
- Windows 发布版后端构建成功，使用安装包自带组件通过独立管道生成二维码。
- 修复版的真实扫码后持续在线和收发消息还需复测。
