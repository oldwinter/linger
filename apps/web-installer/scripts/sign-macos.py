#!/usr/bin/env python3
"""Signs and optionally notarizes the macOS Web Installer .app and ULMO .dmg.

When neither --developer-id nor --self-signed-cert is supplied, exits 0 without
modifying the existing ad-hoc bundle or DMG so fork releases without Apple
credentials succeed cleanly.
"""
import argparse
import importlib.util
import os
import shutil
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(os.path.dirname(os.path.dirname(HERE)))
MAC_PACKAGE_PY = os.path.join(REPO_ROOT, "apps", "desktop", "packaging", "mac", "package.py")


def load_mac_packaging():
    spec = importlib.util.spec_from_file_location("linger_mac_package", MAC_PACKAGE_PY)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def build_installer_dmg(mac_pkg, app_bundle, output_dmg, volume_name="LingerX Installer"):
    stage = tempfile.mkdtemp(prefix="linger-web-installer-dmg-")
    try:
        dest_app = os.path.join(stage, os.path.basename(app_bundle.rstrip(os.sep)))
        shutil.copytree(app_bundle, dest_app, symlinks=True)
        os.makedirs(os.path.dirname(os.path.abspath(output_dmg)), exist_ok=True)
        mac_pkg.build_dmg_ulmo(stage, stage, output_dmg, volume_name)
    finally:
        shutil.rmtree(stage, ignore_errors=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--app-bundle", required=True, help="Path to LingerX Installer.app")
    parser.add_argument("--output-dmg", required=True, help="Destination ULMO DMG path")
    parser.add_argument("--rcodesign", default=shutil.which("rcodesign") or "rcodesign")
    parser.add_argument("--developer-id", help="Developer ID Application .p12 file")
    parser.add_argument("--developer-id-password", help="File holding the .p12 password")
    parser.add_argument("--notary-key", help="App Store Connect API key JSON for notarization")
    parser.add_argument("--self-signed-cert", help="Persistent self-signed Code Signing .p12")
    parser.add_argument("--self-signed-password", help="File holding the self-signed .p12 password")
    args = parser.parse_args()

    if not os.path.isdir(args.app_bundle):
        sys.exit(f"web-installer sign-macos: app bundle not found: {args.app_bundle}")

    if not args.developer_id and not args.self_signed_cert:
        print("web-installer sign-macos: no Apple signing certificate configured; keeping ad-hoc ULMO DMG.")
        return

    mac_pkg = load_mac_packaging()
    signing = mac_pkg.Signing(
        args.rcodesign,
        developer_id=args.developer_id,
        password_file=args.developer_id_password,
        notary_key=args.notary_key,
        self_signed_cert=args.self_signed_cert,
        self_signed_password=args.self_signed_password,
    )

    sign_cmd = [args.rcodesign, "sign", *signing._identity()]
    if signing.developer_id:
        if signing.notary_key:
            sign_cmd.append("--for-notarization")
        sign_cmd += ["--code-signature-flags", "runtime"]
    sign_cmd.append(args.app_bundle)
    mac_pkg.run(*sign_cmd)

    if signing.notary_key:
        signing.notarize(args.app_bundle)
        ticket = os.path.join(args.app_bundle, "Contents", "CodeResources")
        if not os.path.isfile(ticket) or os.path.getsize(ticket) <= 0:
            sys.exit(f"web-installer sign-macos: missing stapled ticket at {ticket}")

    build_installer_dmg(mac_pkg, args.app_bundle, args.output_dmg)
    signing.sign_dmg(args.output_dmg)
    signing.notarize(args.output_dmg)
    mac_pkg.run("hdiutil", "verify", args.output_dmg)
    print(
        f"web-installer sign-macos: signed {args.output_dmg} "
        f"({os.path.getsize(args.output_dmg)} bytes, sha256={mac_pkg.sha256(args.output_dmg)})",
        flush=True,
    )


if __name__ == "__main__":
    main()
