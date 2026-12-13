"""Checks of what build.mjs bundles for Native in dist/installer/native/.

With a bundled source package, the TeamHub binaries (teamhub-<target>/) and
the services with Node.js (runtime-<target>/) built from it must be there and
match their manifests and that package; scripts/build-teamhub.mjs and
scripts/build-native-runtime.mjs write them. Every package script runs these
before staging the app.
"""
import json
import os
import shutil
import sys

from archive import extract_tar_safe, sha256

DESKTOP = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
NATIVE = os.path.join(DESKTOP, "dist", "installer", "native")
COMPUTER_TOOLS = os.path.join(DESKTOP, "dist", "computer-tools")
SOURCE = os.path.join(DESKTOP, "dist", "installer", "source")
SEED = os.path.join(DESKTOP, "dist", "seed")
TEAMHUB_COMMANDS = ("teamhub", "migrate", "account")
V2_SEED_MODULES = ("web", "backend", "node-native-deps")
FLATTENED_MANIFEST_NAME = ".linger-bundle.json"
FLATTENED_MANIFEST_SCHEMA = 1
FLATTENED_FORBIDDEN_MEMBERS = (".simplex-files.json", FLATTENED_MANIFEST_NAME)


def check_seed_manifest(target, seed_dir=SEED):
    """Validates a V2 seed folder (`dist/seed/seed-manifest.json`).

    Supports both lightweight `mode: "shell-baseline"` manifests (~1 KB JSON
    with no duplicate archives) and legacy offline archive seeds whose
    referenced `.tar.zst` files are verified directly by size and sha256.
    """
    manifest_path = os.path.join(seed_dir, "seed-manifest.json")
    if not os.path.exists(manifest_path):
        return None
    with open(manifest_path) as file:
        manifest = json.load(file)
    if manifest.get("schema") != 1:
        sys.exit(f"{manifest_path}: unsupported seed manifest schema {manifest.get('schema')}")
    bundles = manifest.get("bundles")
    if not isinstance(bundles, dict):
        sys.exit(f"{manifest_path}: missing bundles map")
    if manifest.get("mode") == "shell-baseline":
        if not manifest.get("appVersion"):
            sys.exit(f"{manifest_path}: shell-baseline seed missing appVersion")
        compat = manifest.get("compat")
        if not isinstance(compat, dict) or not compat.get("minNativeDepsHash"):
            sys.exit(f"{manifest_path}: shell-baseline seed missing compat.minNativeDepsHash")
        for name in V2_SEED_MODULES:
            item = bundles.get(name)
            if not isinstance(item, dict) or not item.get("artifactId") or not item.get("inputHash"):
                sys.exit(f"{manifest_path}: missing required shell-baseline bundle '{name}'")
        return manifest
    if manifest.get("target") != target:
        sys.exit(f"{manifest_path}: seed target is {manifest.get('target')}, expected {target}")
    for name in V2_SEED_MODULES:
        item = bundles.get(name)
        if not isinstance(item, dict) or not item.get("file"):
            sys.exit(f"{manifest_path}: missing required seed bundle '{name}'")
        rel = item["file"]
        if rel.startswith("/") or ".." in rel.split("/"):
            sys.exit(f"{manifest_path}: unsafe bundle path '{rel}'")
        full = os.path.join(seed_dir, rel)
        if not matches(full, item):
            sys.exit(f"{full} does not match {manifest_path} for '{name}'")
    return manifest
MACHO_MAGIC = {b"\xcf\xfa\xed\xfe", b"\xca\xfe\xba\xbe"}


def _is_macho(path):
    with open(path, "rb") as source:
        return source.read(4) in MACHO_MAGIC


def matches(path, item):
    return os.path.isfile(path) and os.path.getsize(path) == item["bytes"] and sha256(path) == item["sha256"]


def _manifest(directory, target, what):
    """The manifest in directory, checked against target and the bundled source."""
    path = os.path.join(directory, "manifest.json")
    if not os.path.exists(path):
        if os.path.isdir(SOURCE):
            sys.exit(f"dist/ bundles a source package but no {what} for {target}; "
                     "run build.mjs with LINGER_SOURCE_ARCHIVE_FILE again")
        return None
    with open(path) as file:
        manifest = json.load(file)
    if manifest.get("target") != target:
        sys.exit(f"{path} is for {manifest.get('target')}")
    archives = os.listdir(SOURCE) if os.path.isdir(SOURCE) else []
    if archives and manifest.get("sourceArchiveSha256") != sha256(os.path.join(SOURCE, archives[0])):
        sys.exit(f"{path} was built from another source package than {archives[0]}")
    return manifest


def check_teamhub(target, native=NATIVE):
    """Exits unless the TeamHub binaries match their manifest and the bundled source."""
    directory = os.path.join(native, f"teamhub-{target}")
    manifest = _manifest(directory, target, "TeamHub binaries")
    if manifest is None:
        return
    for command in TEAMHUB_COMMANDS:
        binary = manifest["binaries"][command]
        if not matches(os.path.join(directory, binary["file"]), binary):
            sys.exit(f"{directory}/{binary['file']} does not match its manifest")


def _shared_node_parts(node, manifest_path):
    binary = node.get("binary")
    parts = binary.split("/") if isinstance(binary, str) else []
    if (
        not isinstance(binary, str)
        or not binary
        or "\\" in binary
        or os.path.isabs(binary)
        or any(part in ("", ".", "..") for part in parts)
    ):
        sys.exit(f"{manifest_path} has an invalid shared node binary path")
    return parts


def check_runtime(target, native=NATIVE, computer_tools_dir=None):
    """Exits unless the bundled services and Node.js match their manifest and
    the bundled source; in the folder layout, every file of the services too."""
    directory = os.path.join(native, f"runtime-{target}")
    manifest = _manifest(directory, target, "Native runtime")
    if manifest is None:
        return
    folder = manifest.get("layout") == "directory"
    items = [manifest["directory" if folder else "archive"]]
    node = manifest["node"]
    if node.get("shared"):
        parts = _shared_node_parts(node, os.path.join(directory, "manifest.json"))
        tools_root = (
            computer_tools_dir
            if computer_tools_dir is not None
            else os.path.join(COMPUTER_TOOLS, target)
        )
        node_file = os.path.join(tools_root, *parts)
        if not matches(node_file, node):
            sys.exit(f"{node_file} does not match {directory}/manifest.json")
    else:
        items.append(node)
    if folder:
        runtime = os.path.dirname(manifest["directory"]["file"])
        with open(os.path.join(directory, manifest["directory"]["file"])) as file:
            files = json.load(file)["files"]
        items += [dict(item, file=f"{runtime}/{name}") for name, item in files.items()]
    for item in items:
        if not matches(os.path.join(directory, item["file"]), item):
            sys.exit(f"{directory}/{item['file']} does not match its manifest")


def _write_json(path, value, indent):
    with open(path + ".tmp", "w", encoding="utf-8") as out:
        json.dump(value, out, indent=indent)
    os.replace(path + ".tmp", path)


def _collect_file_digests(root):
    """Returns {posix_rel_path: {bytes, sha256}} for every regular file under root."""
    files = {}
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames.sort()
        for name in sorted(filenames):
            full = os.path.join(dirpath, name)
            rel = os.path.relpath(full, root).replace(os.sep, "/")
            if rel == FLATTENED_MANIFEST_NAME:
                continue
            if os.path.islink(full) or not os.path.isfile(full):
                sys.exit(f"{full} is not a regular file in flattened native bundle")
            files[rel] = {
                "bytes": os.path.getsize(full),
                "sha256": sha256(full),
            }
    return files


def _flatten_runtime(native_dir, target):
    """Unpacks runtime-<target>/runtime.tar.zst into runtime-<target>/runtime/."""
    runtime_dir = os.path.join(native_dir, f"runtime-{target}")
    manifest_path = os.path.join(runtime_dir, "manifest.json")
    if not os.path.isfile(manifest_path):
        return False
    with open(manifest_path, encoding="utf-8") as file:
        manifest = json.load(file)
    if manifest.get("layout", "archive") != "archive":
        return False
    archive_item = manifest.get("archive")
    if not isinstance(archive_item, dict) or not isinstance(archive_item.get("file"), str):
        sys.exit(f"{manifest_path}: archive layout missing archive metadata")
    archive_path = os.path.join(runtime_dir, *archive_item["file"].split("/"))
    if not matches(archive_path, archive_item):
        sys.exit(f"{archive_path} does not match {manifest_path}")
    unpacked_root = os.path.join(runtime_dir, "runtime")
    if os.path.exists(unpacked_root):
        shutil.rmtree(unpacked_root)
    extract_tar_safe(archive_path, runtime_dir, forbidden_names=(".simplex-files.json",))
    files_json_path = os.path.join(unpacked_root, "files.json")
    if not os.path.isfile(files_json_path):
        sys.exit(f"{archive_path} did not unpack runtime/files.json")
    with open(files_json_path, encoding="utf-8") as file:
        files_manifest = json.load(file)
    entries = files_manifest.get("files")
    if not isinstance(entries, dict):
        sys.exit(f"{files_json_path}: missing files map")
    for rel, item in entries.items():
        full = os.path.join(unpacked_root, *rel.split("/"))
        if not matches(full, item):
            sys.exit(f"{full} does not match {files_json_path}")
    os.remove(archive_path)
    manifest["layout"] = "directory"
    manifest.pop("archive", None)
    manifest["directory"] = {
        "file": "runtime/files.json",
        "sha256": sha256(files_json_path),
        "bytes": os.path.getsize(files_json_path),
    }
    _write_json(manifest_path, manifest, 2)
    return True


def _flatten_distribution_sources(installer_dir, target):
    """Unpacks bundled postgres and voice-tools archives in staged distribution.json."""
    dist_path = os.path.join(installer_dir, "distribution.json")
    if not os.path.isfile(dist_path):
        return []
    with open(dist_path, encoding="utf-8") as file:
        distribution = json.load(file)
    flattened = []
    sections = (
        ("nativeSources", "postgres", "native/postgres", ("postgresVersion", "pgvectorVersion")),
        ("voiceTools", "voice-tools", "native/voice-tools", ("livekitVersion", "ffmpegVersion")),
    )
    for section_key, kind, base_dir, version_keys in sections:
        entries = distribution.get(section_key)
        if not isinstance(entries, list):
            continue
        matching = [
            entry
            for entry in entries
            if isinstance(entry, dict)
            and entry.get("target") == target
            and isinstance(entry.get("file"), str)
        ]
        for entry in matching:
            archive_rel = entry["file"]
            archive_path = os.path.join(installer_dir, *archive_rel.split("/"))
            if not matches(archive_path, entry):
                sys.exit(f"{archive_path} does not match {dist_path}")
            rel_dir = base_dir if len(matching) == 1 else f"{base_dir}-{entry['sha256'][:12]}"
            dest_dir = os.path.join(installer_dir, *rel_dir.split("/"))
            if os.path.exists(dest_dir):
                shutil.rmtree(dest_dir)
            extract_tar_safe(archive_path, dest_dir, forbidden_names=FLATTENED_FORBIDDEN_MEMBERS)
            files = _collect_file_digests(dest_dir)
            manifest_data = {
                "schema": FLATTENED_MANIFEST_SCHEMA,
                "kind": kind,
                "target": target,
                "archiveSha256": entry["sha256"],
                "archiveBytes": entry["bytes"],
                "versions": {key: entry[key] for key in version_keys if key in entry},
                "files": files,
            }
            manifest_path = os.path.join(dest_dir, FLATTENED_MANIFEST_NAME)
            _write_json(manifest_path, manifest_data, 1)
            os.remove(archive_path)
            entry.pop("file", None)
            entry["directory"] = rel_dir
            entry["manifestFile"] = f"{rel_dir}/{FLATTENED_MANIFEST_NAME}"
            entry["manifestSha256"] = sha256(manifest_path)
            entry["manifestBytes"] = os.path.getsize(manifest_path)
            flattened.append(rel_dir)
    if flattened:
        _write_json(dist_path, distribution, 2)
    return flattened


def flatten_staged_native(installer_dir, target):
    """Flattens nested runtime.tar.zst, postgres, and voice-tools archives in staged dist/installer/."""
    runtime_flattened = _flatten_runtime(os.path.join(installer_dir, "native"), target)
    directories = _flatten_distribution_sources(installer_dir, target)
    return {
        "runtime_flattened": runtime_flattened,
        "directories": directories,
    }


def _refresh_flattened_distribution(native, target):
    """Updates .linger-bundle.json and distribution.json digests after macOS Mach-O signing."""
    installer_dir = os.path.dirname(native)
    dist_path = os.path.join(installer_dir, "distribution.json")
    if not os.path.isfile(dist_path):
        return
    with open(dist_path, encoding="utf-8") as file:
        distribution = json.load(file)
    changed = False
    for section_key in ("nativeSources", "voiceTools"):
        entries = distribution.get(section_key)
        if not isinstance(entries, list):
            continue
        for entry in entries:
            if (
                not isinstance(entry, dict)
                or entry.get("target") != target
                or not isinstance(entry.get("directory"), str)
                or not isinstance(entry.get("manifestFile"), str)
            ):
                continue
            root = os.path.join(installer_dir, *entry["directory"].split("/"))
            manifest_path = os.path.join(installer_dir, *entry["manifestFile"].split("/"))
            if not os.path.isfile(manifest_path):
                continue
            with open(manifest_path, encoding="utf-8") as file:
                bundle_manifest = json.load(file)
            files = bundle_manifest.get("files")
            if not isinstance(files, dict):
                continue
            for name, item in files.items():
                full = os.path.join(root, *name.split("/"))
                size = os.path.getsize(full)
                if size != item["bytes"] or _is_macho(full):
                    item["sha256"] = sha256(full)
                    item["bytes"] = size
            _write_json(manifest_path, bundle_manifest, 1)
            entry["manifestSha256"] = sha256(manifest_path)
            entry["manifestBytes"] = os.path.getsize(manifest_path)
            changed = True
    if changed:
        _write_json(dist_path, distribution, 2)


def refresh(native, target, shared_node=None):
    """Records the bytes signing changed (macOS) in the manifests of the copy
    in native/, so the desktop's checks of the copies it installs pass."""
    teamhub = os.path.join(native, f"teamhub-{target}")
    path = os.path.join(teamhub, "manifest.json")
    if os.path.exists(path):
        with open(path) as file:
            manifest = json.load(file)
        for binary in manifest["binaries"].values():
            binary["sha256"] = sha256(os.path.join(teamhub, binary["file"]))
            binary["bytes"] = os.path.getsize(os.path.join(teamhub, binary["file"]))
        _write_json(path, manifest, 2)
    _refresh_flattened_distribution(native, target)
    runtime = os.path.join(native, f"runtime-{target}")
    path = os.path.join(runtime, "manifest.json")
    if not os.path.exists(path):
        return
    with open(path) as file:
        manifest = json.load(file)
    if manifest.get("layout") != "directory":
        return
    files_path = os.path.join(runtime, manifest["directory"]["file"])
    root = os.path.dirname(files_path)
    with open(files_path) as file:
        files = json.load(file)
    for name, item in files["files"].items():
        full = os.path.join(root, name)
        size = os.path.getsize(full)
        # rcodesign only rewrites Mach-O files; skip re-hashing untouched JS/data files.
        if size != item["bytes"] or _is_macho(full):
            item["sha256"] = sha256(full)
            item["bytes"] = size
    _write_json(files_path, files, 1)
    directory_item = manifest["directory"]
    directory_item["sha256"] = sha256(os.path.join(runtime, directory_item["file"]))
    directory_item["bytes"] = os.path.getsize(os.path.join(runtime, directory_item["file"]))
    node_item = manifest["node"]
    if node_item.get("shared"):
        parts = _shared_node_parts(node_item, path)
        node_path = shared_node or os.path.normpath(
            os.path.join(native, "..", "..", "..", "..", *parts)
        )
    else:
        node_path = os.path.join(runtime, node_item["file"])
    node_item["sha256"] = sha256(node_path)
    node_item["bytes"] = os.path.getsize(node_path)
    _write_json(path, manifest, 2)
