"""Build local Windows packages without changing or launching any host."""
import argparse
import hashlib
import json
from pathlib import Path
import shutil
import zipfile


NAME = "subwake-desktop"
BASE = {"name": NAME, "version": "1.0.0",
        "description": "Link this conversation to Subwake through an opt-in MCP Apps card."}
SERVER = "server/subwake-backend.exe"


def dump(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def export(binary, root, out):
    if out.exists():
        raise FileExistsError("Use a new output directory to avoid overwriting existing packages")
    out.mkdir(parents=True)
    root = root.resolve(strict=True)
    binary = binary.resolve(strict=True)

    def args(kind):
        return ["--desktop-mcp", kind + "-desktop", "--data-dir", str(root)]

    marketplace = out / "ChatGPT"
    plugin = marketplace / "plugins" / NAME
    dump(marketplace / ".agents/plugins/marketplace.json", {
        "name": "subwake-local",
        "plugins": [{"name": NAME, "source": {"source": "local", "path": "./plugins/" + NAME},
                     "policy": {"installation": "AVAILABLE", "authentication": "ON_INSTALL"},
                     "category": "Productivity"}],
    })
    schema = "https://agent-plugins.org/schemas/1.0.0/"
    dump(plugin / "plugin.json", {"$schema": schema + "plugin.schema.json", **BASE,
        "extensions": {"com.openai": {"requires_local_executor": True}}})
    dump(plugin / "mcp.json", {
        "$schema": schema + "mcp.schema.json",
        "mcpServers": {"subwake_desktop": {"type": "stdio", "command": "${PLUGIN_ROOT}/" + SERVER,
                                          "args": args("chatgpt")}},
    })
    (plugin / SERVER).parent.mkdir()
    shutil.copyfile(binary, plugin / SERVER)

    manifest = {"manifest_version": "0.3", **BASE, "display_name": "Subwake",
        "author": {"name": "Subwake"}, "compatibility": {"platforms": ["win32"]},
        "server": {"type": "binary", "entry_point": SERVER,
                   "mcp_config": {"command": "${__dirname}/" + SERVER, "args": args("claude")}}}
    with zipfile.ZipFile(out / "Subwake-Claude.mcpb", "w", zipfile.ZIP_DEFLATED) as package:
        package.writestr("manifest.json", json.dumps(manifest, indent=2))
        package.write(binary, SERVER)
    with zipfile.ZipFile(out / "Subwake-Claude.mcpb") as package:
        assert package.testzip() is None
        assert hashlib.sha256(package.read(SERVER)).digest() == hashlib.sha256(binary.read_bytes()).digest()

    folder = out / "Antigravity"
    folder.mkdir()
    target = folder / "subwake-backend.exe"
    shutil.copyfile(binary, target)
    dump(folder / "mcp_config.json", {"mcpServers": {"subwake_desktop":
         {"command": str(target.resolve()), "args": args("antigravity")}}})


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--backend", type=Path, required=True)
    parser.add_argument("--data-dir", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    export(args.backend, args.data_dir, args.output)
