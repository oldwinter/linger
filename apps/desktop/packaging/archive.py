"""Shared archive and digest helpers for desktop packaging scripts."""
from functools import lru_cache
import hashlib
import os
import shutil
import subprocess
import tarfile

ZSTD_DEFAULT_LEVEL = 12
ZSTD_DEFAULT_LONG_LOG = 27
ZSTD_DEFAULT_MAX_THREADS = 16
MAX_EXTRACTED_BYTES = 2 * 1024 ** 3


def _default_zstd_level(level):
    if level is not None:
        return int(level)
    raw = os.environ.get("LINGER_ZSTD_LEVEL", "").strip()
    if raw:
        parsed = int(raw)
        if 1 <= parsed <= 22:
            return parsed
    return ZSTD_DEFAULT_LEVEL


def sha256(path):
    """Streaming SHA-256 hex digest of a file."""
    digest = hashlib.sha256()
    with open(path, "rb") as source:
        for chunk in iter(lambda: source.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _owned_by_root(info):
    info.uid = info.gid = 0
    info.uname = info.gname = "root"
    return info


@lru_cache(maxsize=8)
def _tar_supports_owner_flags(tar_bin):
    try:
        completed = subprocess.run(
            [tar_bin, "--version"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=False,
        )
    except OSError:
        return False
    return "GNU tar" in (completed.stdout or "")


@lru_cache(maxsize=8)
def _zstd_supports_long(zstd_bin):
    try:
        completed = subprocess.run(
            [zstd_bin, "--help"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            check=False,
        )
    except OSError:
        return False
    combined = (completed.stdout or "") + (completed.stderr or "")
    return "--long" in combined


def _default_threads(threads):
    if threads is not None:
        return max(1, int(threads))
    return max(1, min(os.cpu_count() or 1, ZSTD_DEFAULT_MAX_THREADS))


def tar_gz(src_dir, name, output, root_owner=False):
    """Packs src_dir/name into output as a .tar.gz, using pigz when available."""
    pigz = shutil.which("pigz")
    tar_bin = shutil.which("tar")
    if pigz and tar_bin and (not root_owner or _tar_supports_owner_flags(tar_bin)):
        cmd = [tar_bin]
        if root_owner:
            cmd += ["--owner=0", "--group=0", "--numeric-owner"]
        cmd += ["-C", src_dir, "-cf", "-", name]
        with open(output, "wb") as out:
            tar_proc = subprocess.Popen(cmd, stdout=subprocess.PIPE)
            pigz_proc = subprocess.Popen([pigz, "-6"], stdin=tar_proc.stdout, stdout=out)
            tar_proc.stdout.close()
            pigz_rc = pigz_proc.wait()
            tar_rc = tar_proc.wait()
        if tar_rc != 0:
            raise subprocess.CalledProcessError(tar_rc, "tar")
        if pigz_rc != 0:
            raise subprocess.CalledProcessError(pigz_rc, "pigz")
        return
    with tarfile.open(output, "w:gz") as archive:
        archive.add(
            os.path.join(src_dir, name),
            arcname=name,
            filter=_owned_by_root if root_owner else None,
        )


def _stream_tar_into_compressor(
    src_dir, name, root_owner, compressor_cmd, output, exclude=()
):
    """Streams a tar archive of src_dir/name into compressor_cmd's stdin -> output."""
    tar_bin = shutil.which("tar")
    use_tar_cli = bool(tar_bin and (not root_owner or _tar_supports_owner_flags(tar_bin)))
    normalized_excludes = {
        item.lstrip("./").rstrip("/")
        for item in exclude
        if item
    }
    part = f"{output}.part"
    try:
        with open(part, "wb") as out:
            if use_tar_cli:
                tar_cmd = [tar_bin]
                if root_owner:
                    tar_cmd += ["--owner=0", "--group=0", "--numeric-owner"]
                for rel in sorted(normalized_excludes):
                    tar_cmd += [f"--exclude=./{rel}", f"--exclude={rel}"]
                tar_cmd += ["-C", src_dir, "-cf", "-", name]
                tar_proc = subprocess.Popen(tar_cmd, stdout=subprocess.PIPE)
                comp_proc = subprocess.Popen(
                    compressor_cmd,
                    stdin=tar_proc.stdout,
                    stdout=out,
                    stderr=subprocess.PIPE,
                )
                tar_proc.stdout.close()
                _, comp_stderr = comp_proc.communicate()
                if comp_proc.returncode != 0:
                    if tar_proc.poll() is None:
                        tar_proc.terminate()
                    tar_proc.wait()
                    raise subprocess.CalledProcessError(
                        comp_proc.returncode, compressor_cmd, stderr=comp_stderr
                    )
                tar_rc = tar_proc.wait()
                if tar_rc != 0:
                    raise subprocess.CalledProcessError(tar_rc, tar_cmd)
            else:
                comp_proc = subprocess.Popen(
                    compressor_cmd,
                    stdin=subprocess.PIPE,
                    stdout=out,
                    stderr=subprocess.PIPE,
                )
                write_error = None
                def _tar_filter(info):
                    clean = info.name.lstrip("./").rstrip("/")
                    if clean in normalized_excludes:
                        return None
                    return _owned_by_root(info) if root_owner else info
                try:
                    with tarfile.open(fileobj=comp_proc.stdin, mode="w|") as archive:
                        archive.add(
                            os.path.join(src_dir, name),
                            arcname=name,
                            filter=_tar_filter,
                        )
                except BrokenPipeError as error:
                    write_error = error
                finally:
                    if comp_proc.stdin and not comp_proc.stdin.closed:
                        try:
                            comp_proc.stdin.close()
                        except BrokenPipeError:
                            pass
                comp_stderr = comp_proc.stderr.read() if comp_proc.stderr else b""
                if comp_proc.stderr:
                    comp_proc.stderr.close()
                comp_rc = comp_proc.wait()
                if comp_rc != 0:
                    raise subprocess.CalledProcessError(
                        comp_rc, compressor_cmd, stderr=comp_stderr
                    )
                if write_error is not None:
                    raise write_error
        os.replace(part, output)
    except BaseException:
        if os.path.exists(part):
            os.remove(part)
        raise


_NODE_ZSTD_COMPRESS_SCRIPT = (
    "const z=require('node:zlib');"
    "const lvl=Number(process.argv[1]);"
    "const wlog=Number(process.argv[2]);"
    "const workers=Number(process.argv[3]);"
    "const params={[z.constants.ZSTD_c_compressionLevel]:lvl,[z.constants.ZSTD_c_nbWorkers]:workers};"
    "if(wlog>0){params[z.constants.ZSTD_c_windowLog]=wlog;params[z.constants.ZSTD_c_enableLongDistanceMatching]=1;}"
    "const c=z.createZstdCompress({params});"
    "process.stdin.pipe(c).pipe(process.stdout);"
    "c.on('error',(e)=>{process.stderr.write(String(e)+'\\n');process.exit(1);});"
)

_NODE_ZSTD_DECOMPRESS_SCRIPT = (
    "const fs=require('node:fs'),z=require('node:zlib');"
    "const d=z.createZstdDecompress({params:{[z.constants.ZSTD_d_windowLogMax]:27}});"
    "const s=fs.createReadStream(process.argv[1]);"
    "s.on('error',(e)=>{process.stderr.write(String(e)+'\\n');process.exit(1);});"
    "d.on('error',(e)=>{process.stderr.write(String(e)+'\\n');process.exit(1);});"
    "s.pipe(d).pipe(process.stdout);"
)


def tar_zst(
    src_dir,
    name,
    output,
    root_owner=False,
    level=None,
    long_log=ZSTD_DEFAULT_LONG_LOG,
    threads=None,
    exclude=(),
):
    """Packs src_dir/name into output as a solid .tar.zst (default: -12 --long=27).

    Gracefully degrades when the host zstd lacks --long or hits memory limits,
    and falls back to Node's built-in zlib zstd compressor if zstd CLI is absent.
    """
    resolved_level = _default_zstd_level(level)
    workers = _default_threads(threads)
    zstd_bin = shutil.which("zstd")
    candidates = []
    if zstd_bin:
        if long_log and _zstd_supports_long(zstd_bin):
            candidates.append(
                [zstd_bin, f"-{resolved_level}", f"--long={long_log}", f"-T{workers}", "-q", "-c"]
            )
        candidates.append([zstd_bin, f"-{resolved_level}", f"-T{workers}", "-q", "-c"])
        if resolved_level > 9:
            candidates.append([zstd_bin, "-9", f"-T{workers}", "-q", "-c"])
    else:
        node_bin = shutil.which("node")
        if not node_bin:
            raise RuntimeError("zstd or node is required to create .tar.zst archives")
        if long_log:
            candidates.append(
                [node_bin, "-e", _NODE_ZSTD_COMPRESS_SCRIPT, str(resolved_level), str(long_log), str(workers)]
            )
        candidates.append(
            [node_bin, "-e", _NODE_ZSTD_COMPRESS_SCRIPT, str(resolved_level), "0", str(workers)]
        )
        if resolved_level > 9:
            candidates.append(
                [node_bin, "-e", _NODE_ZSTD_COMPRESS_SCRIPT, "9", "0", str(workers)]
            )

    last_error = None
    for cmd in candidates:
        try:
            if exclude:
                _stream_tar_into_compressor(
                    src_dir, name, root_owner, cmd, output, exclude=exclude
                )
            else:
                _stream_tar_into_compressor(src_dir, name, root_owner, cmd, output)
            return
        except subprocess.CalledProcessError as error:
            last_error = error
            continue
    assert last_error is not None
    raise last_error


def _zstd_decompress_cmd(archive_path):
    zstd_bin = shutil.which("zstd")
    if zstd_bin:
        args = [zstd_bin, "-dc", "-q"]
        if _zstd_supports_long(zstd_bin):
            args.append(f"--long={ZSTD_DEFAULT_LONG_LOG}")
        args.append(archive_path)
        return args
    node_bin = shutil.which("node")
    if node_bin:
        return [node_bin, "-e", _NODE_ZSTD_DECOMPRESS_SCRIPT, archive_path]
    raise RuntimeError("zstd or node is required to read .tar.zst archives")


def inspect_tar_zst(archive_path, read_names=()):
    """Returns ({member_name: size}, {wanted_name: bytes}) for a .tar.zst archive."""
    wanted = set(read_names)
    sizes = {}
    contents = {}
    cmd = _zstd_decompress_cmd(archive_path)
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    assert proc.stdout is not None
    try:
        with tarfile.open(fileobj=proc.stdout, mode="r|") as archive:
            for member in archive:
                if not member.isfile():
                    continue
                sizes[member.name] = member.size
                if member.name in wanted:
                    extracted = archive.extractfile(member)
                    contents[member.name] = extracted.read() if extracted else b""
        # Drain any trailing tar padding so zstd/node does not exit with SIGPIPE.
        while proc.stdout.read(65536):
            pass
    except BaseException:
        proc.kill()
        proc.wait()
        raise
    finally:
        proc.stdout.close()
    stderr = proc.stderr.read() if proc.stderr else b""
    if proc.stderr:
        proc.stderr.close()
    rc = proc.wait()
    if rc != 0:
        raise subprocess.CalledProcessError(rc, cmd, stderr=stderr)
    return sizes, contents


def _normalize_safe_tar_path(raw_name):
    """Normalizes a tar member path and rejects traversal, absolute, or unsafe names."""
    if "\\" in raw_name:
        raise ValueError(f"Unsafe tar member path: {raw_name!r}")
    normalized = raw_name
    while normalized.startswith("./"):
        normalized = normalized[2:]
    normalized = normalized.rstrip("/")
    if not normalized or normalized == ".":
        return ""
    if normalized.startswith("/") or ":" in normalized:
        raise ValueError(f"Unsafe tar member path: {raw_name!r}")
    parts = normalized.split("/")
    for part in parts:
        if (
            not part
            or part in (".", "..")
            or any(ord(ch) < 32 or ord(ch) == 127 for ch in part)
        ):
            raise ValueError(f"Unsafe tar member path: {raw_name!r}")
    return "/".join(parts)


def _is_apple_double(relative_path):
    base = relative_path.rsplit("/", 1)[-1]
    return base.startswith("._") and len(base) > 2


def _extract_tar_stream_safe(archive, dest_dir, forbidden_names, max_bytes):
    dest_root = os.path.realpath(dest_dir)
    os.makedirs(dest_root, exist_ok=True)
    forbidden = set(forbidden_names)
    total_bytes = 0
    for member in archive:
        relative = _normalize_safe_tar_path(member.name)
        if not relative:
            if member.isdir():
                continue
            raise ValueError(f"Unsafe tar member path: {member.name!r}")
        if relative in forbidden:
            raise ValueError(f"Forbidden tar member path: {relative!r}")
        if member.isdir():
            target = os.path.realpath(os.path.join(dest_root, *relative.split("/")))
            if target != dest_root and not target.startswith(dest_root + os.sep):
                raise ValueError(f"Tar member escapes destination: {member.name!r}")
            os.makedirs(target, exist_ok=True)
            continue
        if not member.isfile():
            raise ValueError(f"Unsupported tar entry type for {member.name!r}")
        if _is_apple_double(relative):
            continue
        target = os.path.realpath(os.path.join(dest_root, *relative.split("/")))
        if not target.startswith(dest_root + os.sep):
            raise ValueError(f"Tar member escapes destination: {member.name!r}")
        os.makedirs(os.path.dirname(target), exist_ok=True)
        extracted = archive.extractfile(member)
        if extracted is None:
            raise ValueError(f"Could not read tar member {member.name!r}")
        with open(target, "wb") as out:
            while True:
                chunk = extracted.read(1 << 20)
                if not chunk:
                    break
                total_bytes += len(chunk)
                if total_bytes > max_bytes:
                    raise ValueError(f"Archive exceeds extraction limit of {max_bytes} bytes")
                out.write(chunk)
        os.chmod(target, 0o755 if (member.mode & 0o111) else 0o644)


def extract_tar_safe(archive_path, dest_dir, forbidden_names=(), max_bytes=MAX_EXTRACTED_BYTES):
    """Safely extracts a .tar.gz or .tar.zst archive into dest_dir (regular files & dirs only)."""
    lower = archive_path.lower()
    if lower.endswith((".tar.zst", ".tzst")):
        cmd = _zstd_decompress_cmd(archive_path)
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        assert proc.stdout is not None
        try:
            with tarfile.open(fileobj=proc.stdout, mode="r|") as archive:
                _extract_tar_stream_safe(archive, dest_dir, forbidden_names, max_bytes)
            # Drain any trailing tar padding so zstd/node does not exit with SIGPIPE.
            while proc.stdout.read(65536):
                pass
        except BaseException:
            proc.kill()
            proc.wait()
            raise
        finally:
            proc.stdout.close()
        stderr = proc.stderr.read() if proc.stderr else b""
        if proc.stderr:
            proc.stderr.close()
        rc = proc.wait()
        if rc != 0:
            raise subprocess.CalledProcessError(rc, cmd, stderr=stderr)
        return
    if lower.endswith((".tar.gz", ".tgz")):
        with tarfile.open(archive_path, "r:gz") as archive:
            _extract_tar_stream_safe(archive, dest_dir, forbidden_names, max_bytes)
        return
    raise ValueError(f"Unsupported archive format: {archive_path}")
