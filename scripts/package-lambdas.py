"""Create deployment ZIPs locally; never call AWS."""
from argparse import ArgumentParser
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZipFile

ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / "infrastructure" / "lambda"
DEFAULT_OUT = ROOT / "dist" / "lambdas"
PACKAGES = {
    "AWSSBGAdminEvents": ("events/admin", ("index.mjs",)),
    "AWSSBGListEvents": ("events/public", ("index.mjs",)),
    "AWSSBGAdminOfficers": ("officers/admin", ("lambda_function.py",)),
    "AWSSBGListOfficers": ("officers/public", ("lambda_function.py",)),
    "AWSSBGAdminRecovery": ("admin-recovery", ("index.mjs",)),
    "AWSSBG-EmailForwarder": ("email-forwarder", ("index.mjs", "forwarder.mjs")),
}
RECOVERY_DEPS = ("client-cognito-identity-provider", "client-dynamodb", "client-ses",
                 "client-secrets-manager", "lib-dynamodb")


def main():
    parser = ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=DEFAULT_OUT)
    parser.add_argument("--bundle-recovery-deps", action="store_true")
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    if args.bundle_recovery_deps:
        dependencies = SOURCE / "admin-recovery" / "node_modules" / "@aws-sdk"
        if not all((dependencies / name / "package.json").is_file() for name in RECOVERY_DEPS):
            parser.error("Install the locked production dependencies with npm ci --omit=dev first.")
    for name, (folder, entries) in PACKAGES.items():
        origin = SOURCE / folder
        path = args.output / f"{name}.zip"
        pending = path.with_suffix(".zip.tmp")
        with ZipFile(pending, "w", ZIP_DEFLATED) as out:
            for entry in entries:
                out.write(origin / entry, entry)
            if name == "AWSSBGAdminRecovery" and args.bundle_recovery_deps:
                for file in sorted((origin / "node_modules").rglob("*")):
                    if file.is_file() and not file.is_symlink() and file.name != ".package-lock.json":
                        out.write(file, file.relative_to(origin).as_posix())
        pending.replace(path)
        with ZipFile(path) as out:
            if out.testzip() is not None or any(entry not in out.namelist() for entry in entries):
                raise RuntimeError(f"Package failed validation: {path}")
        print(path)


if __name__ == "__main__":
    main()
