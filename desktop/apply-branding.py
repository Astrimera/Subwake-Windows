"""Brand the copied Owl desktop and retain its original ASAR for repeatable updates.

Run with Python 3 after closing the CodeY desktop. Icon artwork comes from
assets/, which build-icons.py regenerates.
"""

import ctypes
from ctypes import wintypes
import hashlib
import json
from pathlib import Path
import re
import shutil
import struct
import uuid


DESKTOP = Path(__file__).resolve().parent
APP = DESKTOP / "app"
RESOURCES = APP / "resources"
ASSETS = DESKTOP / "assets"
BACKUP = DESKTOP / "branding-backup"
TRAY_GUID = str(uuid.uuid5(uuid.NAMESPACE_DNS, "codey.desktop.tray.rainbow"))
APP_ID = "CodeY.Desktop"
CUSTOM_MODEL_ID = rb'/^codey-custom-[0-9a-f]{32}$/'


def files_in(directory, prefix=""):
    for name, entry in directory.items():
        path = prefix + name
        if "files" in entry:
            yield from files_in(entry["files"], path + "/")
        else:
            yield path, entry


def read_header(stream):
    _, header_size, _, json_size = struct.unpack("<4I", stream.read(16))
    return json.loads(stream.read(json_size)), 8 + header_size


def replace_once(data, before, after):
    if data.count(before) != 1:
        raise ValueError(f"Desktop version mismatch for {before!r}")
    return data.replace(before, after)


def dot_integration():
    script = (DESKTOP / "codey-dot.js").read_bytes()
    for name, svg in (("SMALL", "codey-mark-small.svg"), ("LARGE", "codey-mark.svg")):
        markup = json.dumps((ASSETS / svg).read_text(encoding="utf8").strip()).encode()
        script = replace_once(script, f'"__CODEY_LOGO_{name}__"'.encode(), markup)
    editor_style = (DESKTOP / "svg-editor.css").read_text(encoding="utf8")
    return b"\n".join([
        (DESKTOP / "svg-canvas.js").read_bytes(),
        ("globalThis.CodeYSvgEditorStyles = " + json.dumps(editor_style) + ";").encode("utf8"),
        (DESKTOP / "svg-editor.js").read_bytes(),
        script,
    ])


# Logo slots of the original desktop. Every inline copy of the blossom path gets the
# CodeY glyph on the same 21-unit grid; bitmap logos are swapped for rendered assets.
BLOSSOM_SVG = "webview/assets/openai-blossom-31ad67e73c52.svg"
BITMAPS = {
    "webview/assets/chatgpt-iris-vibrant-dark.a8a4fb3f24.png": "mark-white-224.png",
    "webview/assets/chatgpt-iris-vibrant-light.a3fddfcb0e.png": "mark-navy-224.png",
    "webview/assets/chatgpt.473b27e6dc.png": "app-1024.png",
    "webview/assets/desktop-app-icon.59d4711184.png": "app-240.png",
    "webview/assets/codex-app-ga-logo.dfddfb85d7.png": "app-104.png",
    "webview/assets/codex-home-hero-dark-still.f796a6dd82.png": "hero-dark.png",
    "webview/assets/codex-home-hero-light-still.1af17254e3.png": "hero-light.png",
    "webview/assets/codex-home-hero-dark.fb0c50c87c.mp4": "hero-dark.mp4",
    "webview/assets/codex-home-hero-light.b51a66c1b5.mp4": "hero-light.mp4",
}
LOGO_MEMBERS = (".vite/build/early-bootstrap-480-", "webview/index.html",
                "webview/assets/async/182735.", "webview/assets/async/189497.")
blossom_path = None


def glyph():
    svg = (ASSETS / "codey-glyph-21.svg").read_bytes()
    return svg, re.search(rb' d="([^"]+)"', svg).group(1)


def patch_logo(path, data):
    if path == BLOSSOM_SVG:
        return glyph()[0]
    if path in BITMAPS:
        return (ASSETS / "webview" / BITMAPS[path]).read_bytes()
    if path.startswith(LOGO_MEMBERS):
        if blossom_path not in data:
            raise ValueError(f"Desktop version mismatch: blossom logo missing in {path}")
        data = data.replace(blossom_path, glyph()[1])
    return data


def patch_member(path, data):
    data = patch_logo(path, data)
    if path == ".vite/build/early-bootstrap.js":
        data = (
            b'if(process.env.CODEY_LOGIN_MODULE)require(process.env.CODEY_LOGIN_MODULE).prepare();\n'
            + data
        )
    if path.startswith(".vite/build/early-bootstrap-824-"):
        data = replace_once(
            data, b'...h?["-c","features.windows_sandbox_service=true"]:[]],env:(0,m.I)(_)',
            b'...h?["-c","features.windows_sandbox_service=true"]:[],'
            b'...("local"===e.hostConfig.kind&&"override"===c.source&&process.env.CODEY_LOGIN_MODULE'
            b'?require(process.env.CODEY_LOGIN_MODULE).apiOverrides().flatMap(e=>["-c",e]):[])],env:(0,m.I)(_)',
        )
    if path == "package.json":
        data = replace_once(data, b'"productName": "Codex"', b'"productName": "CodeY"')
    if path.startswith(".vite/build/early-bootstrap-339-"):
        data = replace_once(
            data, b"r.app.setName((0,g.V)(W))",
            b'r.app.setName("CodeY"),process.env.CODEY_MENU_MODULE&&require(process.env.CODEY_MENU_MODULE).install(r)',
        )
        data = replace_once(
            data, b"r.app.setAppUserModelId((0,h.m)(W))",
            b'r.app.setAppUserModelId("CodeY.Desktop")',
        )
    if path.startswith(".vite/build/early-bootstrap-480-"):
        # Supply the route before loading the primary renderer, including on cold start.
        # Explicit destinations (for example detached conversations) still take precedence.
        data = replace_once(
            data, b'async createPrimaryWindow(e={}){return this.createWindow({...e,appearance:"primary",appServerEvents:"all"})}',
            b'async createPrimaryWindow(e={}){return this.createWindow({...e,initialRoute:e.initialRoute??"/dots/home",appearance:"primary",appServerEvents:"all"})}',
        )
        data = replace_once(
            data, b'case"dotsHome":return void l(e,"/dots");',
            b'case"dotsHome":return void l(e,"/dots/home");',
        )
        data = replace_once(
            data, b"e5768d8b-6936-4f45-b1ad-4c5fb414cb35", TRAY_GUID.encode(),
        )
        data = replace_once(
            data,
            b'{dark:"chatgpt-tray-dark.ico",light:"chatgpt-tray-light.ico"}',
            b'{dark:"codey-tray-dark.ico",light:"codey-tray-light.ico"}',
        )
        data = replace_once(
            data,
            b'let n=t?"chatgpt-app-dark.ico":"chatgpt-app-light.ico"',
            b'let n=t?"codey-app.ico":"codey-app.ico"',
        )
    if path.startswith("webview/") and path.endswith((".js", ".json")):
        # Localized recovery strings and the English fallback use the same message IDs.
        recovery_messages = (
            rb'(?:appServerCrash\.(?:recoveryTitle|recoveryDescription)|appUpdate\.recovery\.updateChatGPT)'
        )
        data = re.sub(
            rb'("' + recovery_messages + rb'"(?::|,defaultMessage:))("(?:[^"\\]|\\.)*")',
            lambda match: match[1] + match[2].replace(b"ChatGPT", b"CodeY"),
            data,
        )
        data = data.replace(
            b'"sidebarElectron.productMode.codex":"Codex"',
            b'"sidebarElectron.productMode.codex":"CodeY"',
        )
        data = data.replace(
            b'id:"sidebarElectron.productMode.codex",defaultMessage:"Codex"',
            b'id:"sidebarElectron.productMode.codex",defaultMessage:"CodeY"',
        )
    if path.startswith("webview/assets/async/366057.") and path.endswith(".js"):
        # CodeY owns first-run model setup. Keep the native account checks and
        # skip the optional profile-personalization screen in this desktop.
        data = replace_once(
            data, b"projectlessOnboardingCompleted:F,workspaceRootsData:$",
            b"projectlessOnboardingCompleted:!!globalThis.codeyBridge||F,workspaceRootsData:$",
        )
    if path.startswith("webview/assets/async/499225.") and path.endswith(".js"):
        # The selected mode renders an SVG wordmark independently of its label.
        data = replace_once(
            data,
            b'(0,r.jsx)(u8,{"aria-hidden":"true",className:"h-[1em] w-auto overflow-visible","data-no-autosize":!0})',
            b'(0,r.jsx)("span",{"aria-hidden":"true",className:"font-openai-sans font-semibold leading-none","data-no-autosize":!0,children:(0,r.jsx)(t1.A,{...hn.codex})})',
        )
        data = replace_once(
            data, b'let{primaryDestinations:J,standalonePrimaryDestinations:X,exploreDestinations:ee}=',
            b'Y=globalThis.CodeYDot.destinations(Y,T,M,az.Qn,n);let{primaryDestinations:J,standalonePrimaryDestinations:X,exploreDestinations:ee}=',
        )
        data = replace_once(
            data, b'(0,sd.k)(Y,"disabled"===L,R,I)',
            b'globalThis.CodeYDot.classify((0,sd.k)(Y,"disabled"===L,R,I),Y)',
        )
        data = replace_once(
            data, b'(0,r.jsx)(dF,{item:tC})',
            b'(0,r.jsxs)(r.Fragment,{children:[(0,r.jsx)(dF,{item:tC}),(0,r.jsx)(dM,{item:tv.find(e=>e.id==="codey:coordinator"),showCustomizeSidebarAction:!1,sidebarCustomizationEnabled:!1})]})',
        )
        data = replace_once(
            data, b'(0,r.jsx)(d$,{orbitDestination:tC,sidebarMode:ta})',
            b'(0,r.jsxs)(r.Fragment,{children:[(0,r.jsx)(d$,{orbitDestination:tC,sidebarMode:ta}),(0,r.jsx)(sO.sR,{children:(0,r.jsx)(dM,{item:tv.find(e=>e.id==="codey:coordinator"),showCustomizeSidebarAction:!1,sidebarCustomizationEnabled:!1})})]})',
        )
        # Keep the native Home destination implementation, but redirect its action to CodeY.
        data = replace_once(
            data,
            b'f={id:iq.Ke.home.destinationId,peekProductMode:v,label:t,icon:nO.EHm,largeIcon:nO.EHm,railIcons:a,visibleByDefault:!0,isCurrentDestination:B,hasUnreadActivity:z,onSelect:i}',
            b'f={id:iq.Ke.home.destinationId,peekProductMode:v,label:t,icon:nO.EHm,largeIcon:nO.EHm,railIcons:a,visibleByDefault:!0,isCurrentDestination:!1,hasUnreadActivity:z,onSelect:()=>R("/dots/home?codey=1")}',
        )

        if data.count(b'availableDestinations:tv') != 2:
            raise ValueError("Native navigation rail targets changed")
        data = replace_once(data, b'children:[Y,J]', b'children:[Y,globalThis.CodeYDot.sidebar(null,{items:tv,panel:J})]')
        data = dot_integration() + b"\n" + data
    if path.startswith("webview/assets/async/898577.") and path.endswith(".js"):
        data = replace_once(
            data, b'function nF(){',
            b'function nF(){let location=(0,c.zy)();return(0,i.jsx)(location.pathname==="/dots/home"?globalThis.CodeYDot.Route:codeyOriginalDotsPage,{nativeRequire:n})}function codeyOriginalDotsPage(){',
        )
        data = ((DESKTOP / "custom-model-settings.js").read_bytes() + b"\n"
                + dot_integration() + b"\n" + data)
    if path.startswith("webview/assets/async/869810.") and path.endswith(".js"):
        data = replace_once(
            data, b'function J(e){let t,n=(0,a.c)(18)',
            b'function J(e){return(0,r.jsx)(e.codey?globalThis.CodeYDot.Page:codeyOriginalMessagingRoom,{...e,nativeRequire:n})}function codeyOriginalMessagingRoom(e){let t,n=(0,a.c)(18)',
        )
    if path.startswith("webview/assets/async/248246.") and path.endswith(".js"):
        data = replace_once(data, b'n.d(t,{ConfigurationPanel:()=>eH});',
                            b'n.d(t,{ConfigurationPanel:()=>eH});function codeyCustomModelSection(){return globalThis.CodeYCustomModels.render(n)}')
        data = replace_once(data, b'(0,s.jsxs)(ee.P,{title:t,subtitle:n,children:[r,o,d]})',
                            b'(0,s.jsxs)(ee.P,{title:t,subtitle:n,children:[!g?.selected&&(0,s.jsx)(codeyCustomModelSection,{}),r,o,d]})')
        data = (DESKTOP / "custom-model-settings.js").read_bytes() + b"\n" + data
    if b'Xvtr(e,t,n){' in data and path.startswith("webview/assets/") and path.endswith(".js"):
        # Admit visible entries from the local model registry alongside the built-in list.
        data = replace_once(data, b'e?.has(s.model)===!0||"codex-auto-review"!==s.model',
                            b'e?.has(s.model)===!0||!s.hidden&&' + CUSTOM_MODEL_ID + b'.test(s.model)||"codex-auto-review"!==s.model')
    if path.startswith("webview/assets/async/104066.") and path.endswith(".js"):
        # A draft's local model choice must not set a shared Codex or account default.
        data = replace_once(data, b':nP(o0(e),l,o,n)};function o0(',
                            b':nP(o0(e),l,o,' + CUSTOM_MODEL_ID + b'.test(e)?{...n,persistAsDefault:!1}:n)};function o0(')
    if path.startswith("webview/") and path.endswith(".js") and b"CodexComposerAdapter" in data:
        pattern = rb'(let\{handleNewWorktreeConversation:(\w+),handleSubmitLocal:(\w+),queuedFollowUpSubmission:\w+\}=\w+;)'
        data = re.sub(pattern, lambda match: match[1] + match[3] + b'=e.codeySubmit??' + match[3] + b',' + match[2] + b'=e.codeySubmit??' + match[2] + b';', data)
    if path == ".vite/build/preload.js":
        data = replace_once(
            data, b'r.contextBridge.exposeInMainWorld("codexWindowType",a)',
            b'r.contextBridge.exposeInMainWorld("codeyBridge",{request:e=>r.ipcRenderer.invoke("codey:coordinator",e)}),r.contextBridge.exposeInMainWorld("codexWindowType",a)',
        )
    return data


def build_archive(source, destination):
    global blossom_path
    replacements = {}
    changed = []
    with source.open("rb") as stream:
        header, data_start = read_header(stream)
        rows = list(files_in(header["files"]))
        blossom = next_entry(header, BLOSSOM_SVG)
        stream.seek(data_start + int(blossom["offset"]))
        blossom_path = re.search(rb'\bd="([^"]+)"', stream.read(blossom["size"])).group(1)
        for path, entry in rows:
            if entry.get("unpacked") or "offset" not in entry:
                continue
            if (path == "package.json" or path in BITMAPS or path in (BLOSSOM_SVG, "webview/index.html")
                    or path.startswith((".vite/build/", "webview/")) and path.endswith((".js", ".json"))):
                stream.seek(data_start + int(entry["offset"]))
                original = stream.read(entry["size"])
                patched = patch_member(path, original)
                if patched != original:
                    replacements[path] = patched
                    changed.append(path)
                    block_size = entry.get("integrity", {}).get("blockSize", 4194304)
                    entry["integrity"] = {
                        "algorithm": "SHA256",
                        "hash": hashlib.sha256(patched).hexdigest(),
                        "blockSize": block_size,
                        "blocks": [hashlib.sha256(patched[i:i + block_size]).hexdigest()
                                   for i in range(0, len(patched), block_size)],
                    }

        required = ["package.json", "early-bootstrap-339-", "early-bootstrap-480-",
                    BLOSSOM_SVG, *BITMAPS, *LOGO_MEMBERS]
        for name in required:
            if not any(name in path for path in changed):
                raise ValueError(f"Required branding target missing: {name}")
        if not any(path.startswith("webview/") for path in changed):
            raise ValueError("Sidebar product label missing")

        # Preserve physical payload ordering and every unpacked/link record.
        packed = sorted((int(entry["offset"]), path, entry.copy())
                        for path, entry in rows if "offset" in entry and not entry.get("unpacked"))
        offset = 0
        for _, path, old in packed:
            entry = next_entry(header, path)
            entry["offset"] = str(offset)
            entry["size"] = len(replacements[path]) if path in replacements else old["size"]
            offset += entry["size"]
        raw_header = json.dumps(header, separators=(",", ":"), ensure_ascii=False).encode()
        padding = b"\0" * (-(4 + len(raw_header)) % 4)
        payload_size = 4 + len(raw_header) + len(padding)
        with destination.open("wb") as output:
            output.write(struct.pack("<4I", 4, 4 + payload_size, payload_size, len(raw_header)))
            output.write(raw_header)
            output.write(padding)
            for old_offset, path, old in packed:
                if path in replacements:
                    output.write(replacements[path])
                else:
                    stream.seek(data_start + old_offset)
                    remaining = old["size"]
                    while remaining:
                        chunk = stream.read(min(remaining, 8 * 1024 * 1024))
                        if not chunk:
                            raise ValueError(f"Truncated member: {path}")
                        output.write(chunk)
                        remaining -= len(chunk)
    return hashlib.sha256(raw_header).hexdigest(), changed


def next_entry(header, path):
    entry = header
    for name in path.split("/"):
        entry = entry["files"][name]
    return entry


def build_icons():
    """Read the PNG frames of assets/codey.ico (made by build-icons.py) for the exe resource."""
    data = (ASSETS / "codey.ico").read_bytes()
    _, kind, count = struct.unpack_from("<3H", data)
    if kind != 1 or not count:
        raise ValueError("assets/codey.ico is not an icon; run build-icons.py")
    sizes, images = [], []
    for index in range(count):
        width, _, _, _, _, _, length, offset = struct.unpack_from("<4B2H2I", data, 6 + 16 * index)
        sizes.append(width or 256)
        images.append(data[offset:offset + length])
    return sizes, images



def brand_executable(source, destination, header_hash, sizes, images):
    staged = destination.with_suffix(".branding.exe")
    shutil.copy2(source, staged)
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.BeginUpdateResourceW.argtypes = [wintypes.LPCWSTR, wintypes.BOOL]
    kernel.BeginUpdateResourceW.restype = wintypes.HANDLE
    kernel.UpdateResourceW.argtypes = [wintypes.HANDLE, ctypes.c_void_p, ctypes.c_void_p,
                                      wintypes.WORD, ctypes.c_void_p, wintypes.DWORD]
    kernel.UpdateResourceW.restype = wintypes.BOOL
    kernel.EndUpdateResourceW.argtypes = [wintypes.HANDLE, wintypes.BOOL]
    kernel.EndUpdateResourceW.restype = wintypes.BOOL
    handle = kernel.BeginUpdateResourceW(str(staged), False)
    if not handle:
        raise ctypes.WinError(ctypes.get_last_error())

    def resource_identifier(value):
        return ctypes.c_void_p(value) if isinstance(value, int) else ctypes.cast(ctypes.c_wchar_p(value), ctypes.c_void_p)

    def update(kind, name, payload):
        buffer = ctypes.create_string_buffer(payload)
        if not kernel.UpdateResourceW(handle, resource_identifier(kind), resource_identifier(name),
                                      1033, buffer, len(payload)):
            raise ctypes.WinError(ctypes.get_last_error())

    try:
        group = bytearray(struct.pack("<3H", 0, 1, len(sizes)))
        for resource_id, (size, image) in enumerate(zip(sizes, images), 1001):
            update(3, resource_id, image)
            group.extend(struct.pack("<4B2HIH", size % 256, size % 256, 0, 0, 1, 32, len(image), resource_id))
        update(14, "IDR_MAINFRAME", bytes(group))
        integrity = [{"file": "resources\\app.asar", "alg": "SHA256", "value": header_hash}]
        update("INTEGRITY", "ELECTRONASAR", json.dumps(integrity, separators=(",", ":")).encode())
    except BaseException:
        kernel.EndUpdateResourceW(handle, True)
        raise
    if not kernel.EndUpdateResourceW(handle, False):
        raise ctypes.WinError(ctypes.get_last_error())
    staged.replace(destination)


def main():
    BACKUP.mkdir(exist_ok=True)
    archive = RESOURCES / "app.asar"
    original = BACKUP / "app.asar"
    if not original.exists():
        shutil.copy2(archive, original)
    original_ini = BACKUP / "owl-app.ini"
    if not original_ini.exists():
        shutil.copy2(RESOURCES / "owl-app.ini", original_ini)
    original_executable = BACKUP / "ChatGPT.exe"
    if not original_executable.exists():
        shutil.copy2(APP / "ChatGPT.exe", original_executable)
    staged_archive = archive.with_suffix(".codey.asar")
    header_hash, changed = build_archive(original, staged_archive)
    sizes, images = build_icons()
    brand_executable(original_executable, APP / "CodeY.exe", header_hash, sizes, images)
    shutil.copy2(APP / "CodeY.exe", APP / "ChatGPT.exe")
    staged_archive.replace(archive)
    icons = {"icon-chatgpt.ico": "codey.ico", "chatgpt-app-dark.ico": "codey.ico",
             "chatgpt-app-light.ico": "codey.ico", "chatgpt-tray-dark.ico": "codey-tray-dark.ico",
             "chatgpt-tray-light.ico": "codey-tray-light.ico"}
    for name, asset in icons.items():
        backup = BACKUP / name
        if not backup.exists():
            shutil.copy2(RESOURCES / name, backup)
        shutil.copy2(ASSETS / asset, RESOURCES / name)
    for name, asset in (("codey-app.ico", "codey.ico"), ("codey-tray-dark.ico", "codey-tray-dark.ico"),
                        ("codey-tray-light.ico", "codey-tray-light.ico")):
        shutil.copy2(ASSETS / asset, RESOURCES / name)
    stale = RESOURCES / "codey-tray.ico"
    if stale.exists():
        stale.unlink()
    ini = original_ini.read_text(encoding="utf8").replace("UserDataDirectoryName=Codex", "UserDataDirectoryName=CodeY")
    (RESOURCES / "owl-app.ini").write_text(ini, encoding="utf8")
    print(json.dumps({"app_id": APP_ID, "tray_guid": TRAY_GUID, "asar_header_sha256": header_hash,
                      "changed_members": len(changed), "sidebar_files": sum(p.startswith("webview/") for p in changed)}, indent=2))


if __name__ == "__main__":
    main()
