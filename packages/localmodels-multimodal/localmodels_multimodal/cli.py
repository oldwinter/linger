"""CLI entrypoint matching localmodels JSON/JSONL subcommand conventions."""

from __future__ import annotations

import argparse
import json
import os
import sys
from pathlib import Path
from typing import Any, Dict, List, Optional

from . import SCHEMA_ACTION, SCHEMA_EVENT, SCHEMA_STATUS, VERSION
from .custom_models import (
    cancel_custom_model,
    import_custom_local,
    install_custom_remote,
    probe_all_custom_models,
    probe_custom_repo,
    remove_custom_model,
)
from .engines import (
    MultimodalError,
    cancel_engine,
    install_engine,
    probe_all_engines,
    uninstall_engine,
)
from .mflux_preflight import preflight_mflux_model
from .models import (
    cancel_model,
    download_model,
    probe_all_models,
    remove_model,
)
from .state import (
    RuntimePaths,
    detect_hardware_accel,
    detect_platform,
    utc_now_iso,
    write_hardware_accel_pref,
)


def _emit_json(payload: Dict[str, Any]) -> None:
    sys.stdout.write(json.dumps(payload, separators=(",", ":")) + "\n")
    sys.stdout.flush()


def _lexical_abs_path(raw: str) -> Path:
    """Expand ~ and normalize . / .. lexically without dereferencing symlinks."""
    return Path(os.path.abspath(os.path.expanduser(raw)))


def _build_paths(args: argparse.Namespace) -> RuntimePaths:
    base_dir = _lexical_abs_path(args.base_dir)
    state_dir = _lexical_abs_path(args.state_dir) if args.state_dir else (base_dir / "state")
    tools_dir = _lexical_abs_path(args.tools_dir) if args.tools_dir else (state_dir.parent / "tools")
    omlx_model_dir = _lexical_abs_path(args.omlx_model_dir) if args.omlx_model_dir else None
    home_dir = _lexical_abs_path(args.home_dir) if args.home_dir else None
    return RuntimePaths(
        base_dir=base_dir,
        state_dir=state_dir,
        tools_dir=tools_dir,
        omlx_model_dir=omlx_model_dir,
        home_dir=home_dir,
    )


def build_status_document(
    paths: RuntimePaths,
    platform_info: Dict[str, Any],
    extra_path_dirs: Optional[List[Path]] = None,
) -> Dict[str, Any]:
    return {
        "schema": SCHEMA_STATUS,
        "version": VERSION,
        "observed_at": utc_now_iso(),
        "platform": platform_info,
        "hardware_accel": detect_hardware_accel(paths, platform_info),
        "engines": probe_all_engines(paths, platform_info, extra_path_dirs),
        "models": probe_all_models(paths, platform_info),
        "custom_models": probe_all_custom_models(paths, platform_info),
    }


def _add_common_flags(parser: argparse.ArgumentParser) -> None:
    parser.add_argument("--base-dir", required=True, help="Root models directory.")
    parser.add_argument("--state-dir", default="", help="Owner-only runtime state directory.")
    parser.add_argument("--tools-dir", default="", help="Isolated managed engine venv directory.")
    parser.add_argument("--omlx-model-dir", default="", help="Managed oMLX model directory.")
    parser.add_argument("--home-dir", default="", help="Override home directory (primarily for tests).")
    parser.add_argument(
        "--extra-path-dir",
        action="append",
        default=[],
        help="Additional binary lookup directory.",
    )
    parser.add_argument(
        "--allow-unsupported-platform",
        action="store_true",
        help="Allow running install/download flows on non-Apple-Silicon hosts (tests).",
    )
    parser.add_argument("--json", action="store_true", help="Emit single JSON object.")
    parser.add_argument("--jsonl", action="store_true", help="Emit streaming JSONL events.")


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="localmodels-multimodal",
        description="Manage local non-LLM multimodal engines and models.",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    status_cmd = sub.add_parser("status", help="Report engine and model status.")
    _add_common_flags(status_cmd)

    engine_cmd = sub.add_parser("engine", help="Install, uninstall, or cancel an engine.")
    engine_sub = engine_cmd.add_subparsers(dest="action", required=True)
    for act in ("install", "uninstall", "cancel"):
        p = engine_sub.add_parser(act)
        p.add_argument("engine_id")
        _add_common_flags(p)
        if act == "install":
            p.add_argument("--python-bin", default="")
            p.add_argument("--package-override", default="")
            p.add_argument("--disable-uv", action="store_true")
            p.add_argument("--job-id", default="")

    model_cmd = sub.add_parser("model", help="Download, remove, or cancel a model.")
    model_sub = model_cmd.add_subparsers(dest="action", required=True)
    for act in ("download", "remove", "cancel"):
        p = model_sub.add_parser(act)
        p.add_argument("model_id")
        _add_common_flags(p)
        if act == "download":
            p.add_argument("--region", default="")
            p.add_argument("--hf-endpoint", default="")
            p.add_argument("--job-id", default="")

    accel_cmd = sub.add_parser("hardware-accel", help="Get or set hardware acceleration preference.")
    accel_sub = accel_cmd.add_subparsers(dest="action", required=True)
    accel_get = accel_sub.add_parser("get")
    _add_common_flags(accel_get)
    accel_set = accel_sub.add_parser("set")
    accel_set.add_argument("--enabled", required=True, choices=("true", "false"))
    _add_common_flags(accel_set)

    custom_cmd = sub.add_parser("custom", help="Manage custom local or remote models.")
    custom_sub = custom_cmd.add_subparsers(dest="action", required=True)

    custom_list = custom_sub.add_parser("list")
    _add_common_flags(custom_list)

    custom_probe = custom_sub.add_parser("probe")
    custom_probe.add_argument("repo_id")
    custom_probe.add_argument("--source", default="auto")
    custom_probe.add_argument("--region", default="")
    custom_probe.add_argument("--hf-endpoint", default="")
    _add_common_flags(custom_probe)

    custom_install = custom_sub.add_parser("install")
    custom_install.add_argument("repo_id")
    custom_install.add_argument("--source", default="auto")
    custom_install.add_argument("--category", default="")
    custom_install.add_argument("--name", default="")
    custom_install.add_argument("--model-id", default="")
    custom_install.add_argument("--region", default="")
    custom_install.add_argument("--hf-endpoint", default="")
    custom_install.add_argument("--job-id", default="")
    _add_common_flags(custom_install)

    custom_import = custom_sub.add_parser("import")
    custom_import.add_argument("local_path")
    custom_import.add_argument("--category", default="")
    custom_import.add_argument("--name", default="")
    custom_import.add_argument("--model-id", default="")
    _add_common_flags(custom_import)

    custom_remove = custom_sub.add_parser("remove")
    custom_remove.add_argument("model_id")
    _add_common_flags(custom_remove)

    custom_cancel = custom_sub.add_parser("cancel")
    custom_cancel.add_argument("model_id")
    _add_common_flags(custom_cancel)

    preflight_cmd = sub.add_parser(
        "mflux-preflight",
        help="Check local huggingface_hub cache readiness and memory-tier quantization for an mflux model.",
    )
    preflight_cmd.add_argument("model_id")
    preflight_cmd.add_argument("--host-memory-bytes", type=int, default=0)
    preflight_cmd.add_argument("--quant-bits", type=int, default=0)
    preflight_cmd.add_argument("--small-text-encoder", choices=("auto", "true", "false"), default="auto")
    preflight_cmd.add_argument("--mflux-v025-capable", choices=("true", "false"), default="true")
    preflight_cmd.add_argument("--offline", action="store_true")
    preflight_cmd.add_argument("--managed-model-path", default="")
    preflight_cmd.add_argument("--cache-dir", default="")
    _add_common_flags(preflight_cmd)

    return parser


def main(argv: Optional[List[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    paths = _build_paths(args)
    platform_info = detect_platform(allow_unsupported=bool(args.allow_unsupported_platform))
    extra_path_dirs = [Path(p) for p in (args.extra_path_dir or []) if p]

    try:
        if args.command == "status":
            _emit_json(build_status_document(paths, platform_info, extra_path_dirs))
            return 0

        if args.command == "engine":
            if args.action == "install":
                install_engine(
                    args.engine_id,
                    paths,
                    platform_info,
                    _emit_json,
                    python_bin=args.python_bin or None,
                    package_override=args.package_override or None,
                    disable_uv=bool(args.disable_uv),
                    job_id=args.job_id or None,
                )
                return 0
            if args.action == "uninstall":
                engine_view = uninstall_engine(args.engine_id, paths, platform_info)
                _emit_json(
                    {
                        "schema": SCHEMA_ACTION,
                        "ok": True,
                        "target_type": "engine",
                        "target_id": args.engine_id,
                        "action": "uninstall",
                        "engine": engine_view,
                    }
                )
                return 0
            if args.action == "cancel":
                engine_view = cancel_engine(args.engine_id, paths, platform_info)
                _emit_json(
                    {
                        "schema": SCHEMA_ACTION,
                        "ok": True,
                        "target_type": "engine",
                        "target_id": args.engine_id,
                        "action": "cancel",
                        "engine": engine_view,
                    }
                )
                return 0

        if args.command == "model":
            if args.action == "download":
                download_model(
                    args.model_id,
                    paths,
                    platform_info,
                    _emit_json,
                    region=args.region or None,
                    hf_endpoint=args.hf_endpoint or None,
                    job_id=args.job_id or None,
                )
                return 0
            if args.action == "remove":
                model_view = remove_model(args.model_id, paths, platform_info)
                _emit_json(
                    {
                        "schema": SCHEMA_ACTION,
                        "ok": True,
                        "target_type": "model",
                        "target_id": args.model_id,
                        "action": "remove",
                        "model": model_view,
                    }
                )
                return 0
            if args.action == "cancel":
                model_view = cancel_model(args.model_id, paths, platform_info)
                _emit_json(
                    {
                        "schema": SCHEMA_ACTION,
                        "ok": True,
                        "target_type": "model",
                        "target_id": args.model_id,
                        "action": "cancel",
                        "model": model_view,
                    }
                )
                return 0

        if args.command == "hardware-accel":
            if args.action == "get":
                _emit_json(
                    {
                        "schema": SCHEMA_ACTION,
                        "ok": True,
                        "action": "get",
                        "hardware_accel": detect_hardware_accel(paths, platform_info),
                    }
                )
                return 0
            if args.action == "set":
                write_hardware_accel_pref(paths, args.enabled == "true")
                _emit_json(
                    {
                        "schema": SCHEMA_ACTION,
                        "ok": True,
                        "action": "set",
                        "hardware_accel": detect_hardware_accel(paths, platform_info),
                    }
                )
                return 0

        if args.command == "custom":
            if args.action == "list":
                _emit_json(
                    {
                        "schema": SCHEMA_ACTION,
                        "ok": True,
                        "action": "list",
                        "models": probe_all_custom_models(paths, platform_info),
                    }
                )
                return 0
            if args.action == "probe":
                stream_mode = bool(getattr(args, "jsonl", False))
                result = probe_custom_repo(
                    args.repo_id,
                    paths,
                    source=args.source or "auto",
                    region=args.region or None,
                    hf_endpoint=args.hf_endpoint or None,
                    emit=_emit_json if stream_mode else None,
                )
                payload_out: Dict[str, Any] = {
                    "schema": SCHEMA_EVENT if stream_mode else SCHEMA_ACTION,
                    "ok": True,
                    "action": "probe",
                    "probe": result,
                    "transfers": result.get("transfers", []),
                }
                if stream_mode:
                    payload_out["event"] = "result"
                _emit_json(payload_out)
                return 0
            if args.action == "install":
                install_custom_remote(
                    args.repo_id,
                    paths,
                    platform_info,
                    _emit_json,
                    source=args.source or "auto",
                    category=args.category or None,
                    name=args.name or None,
                    model_id=args.model_id or None,
                    region=args.region or None,
                    hf_endpoint=args.hf_endpoint or None,
                    job_id=args.job_id or None,
                )
                return 0
            if args.action == "import":
                model_view = import_custom_local(
                    args.local_path,
                    paths,
                    platform_info,
                    category=args.category or None,
                    name=args.name or None,
                    model_id=args.model_id or None,
                )
                _emit_json(
                    {
                        "schema": SCHEMA_ACTION,
                        "ok": True,
                        "action": "import",
                        "model": model_view,
                        "models": probe_all_custom_models(paths, platform_info),
                    }
                )
                return 0
            if args.action == "remove":
                outcome = remove_custom_model(args.model_id, paths, platform_info)
                _emit_json(
                    {
                        "schema": SCHEMA_ACTION,
                        "ok": True,
                        "action": "remove",
                        "result": outcome,
                        "models": probe_all_custom_models(paths, platform_info),
                    }
                )
                return 0
            if args.action == "cancel":
                outcome = cancel_custom_model(args.model_id, paths, platform_info)
                model_view = outcome.get("model")
                result_doc = {k: v for k, v in outcome.items() if k != "model"}
                _emit_json(
                    {
                        "schema": SCHEMA_ACTION,
                        "ok": True,
                        "action": "cancel",
                        "result": result_doc,
                        "model": model_view,
                        "models": probe_all_custom_models(paths, platform_info),
                    }
                )
                return 0

        if args.command == "mflux-preflight":
            ste_opt: Optional[bool] = None
            if args.small_text_encoder == "true":
                ste_opt = True
            elif args.small_text_encoder == "false":
                ste_opt = False
            quant_opt = int(args.quant_bits) if int(args.quant_bits) > 0 else None
            preflight_res = preflight_mflux_model(
                args.model_id,
                host_memory_bytes=max(0, int(args.host_memory_bytes)),
                requested_quant_bits=quant_opt,
                small_text_encoder=ste_opt,
                mflux_v025_capable=(args.mflux_v025_capable == "true"),
                offline=bool(args.offline),
                managed_model_path=args.managed_model_path or "",
                cache_dir=args.cache_dir or None,
            )
            _emit_json(
                {
                    "schema": SCHEMA_ACTION,
                    "ok": True,
                    "action": "mflux-preflight",
                    "preflight": preflight_res,
                }
            )
            return 0

        raise MultimodalError("INVALID_COMMAND", "Unsupported command.")
    except MultimodalError as exc:
        schema = SCHEMA_EVENT if getattr(args, "jsonl", False) else SCHEMA_ACTION
        payload: Dict[str, Any] = {
            "schema": schema,
            "ok": False,
            "event": "error",
            "code": exc.code,
            "message": exc.message,
        }
        if exc.transfers:
            payload["transfers"] = exc.transfers
        _emit_json(payload)
        return 1
