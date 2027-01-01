"""Run local audits without printing secret values or saving raw scanner output."""
import argparse
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]


def run(args):
    return subprocess.run(args, cwd=ROOT, capture_output=True, text=True, encoding="utf-8",
                          errors="replace", timeout=300, check=False)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--gitleaks", default=shutil.which("gitleaks"))
    parser.add_argument("--pip-audit", default=shutil.which("pip-audit"))
    args = parser.parse_args()
    cache = ROOT / ".cache"
    cache.mkdir(exist_ok=True)
    report = {}
    if args.gitleaks:
        with tempfile.TemporaryDirectory(dir=cache) as temp:
            config = Path(temp) / "gitleaks.toml"
            config.write_text('[extend]\nuseDefault = true\n[[allowlists]]\npaths = ['
                              "'(^|/)(node_modules|\\.cache|\\.npm-cache|\\.git|dist)(/|$)'"
                              ']\n', encoding="utf-8")
            for name, target in (("history", ["git", "--log-opts=--all", "."]),
                                 ("working_tree", ["dir", "."]), ("build", ["dir", "dist"])):
                result = run([args.gitleaks, *target, "--config", str(config), "--redact=100",
                              "--no-banner", "--report-format=json", "--report-path=-", "--exit-code=2"])
                try:
                    findings = json.loads(result.stdout or "[]") or []
                    report[name] = {"exit": result.returncode, "findings": [
                        {"rule": f.get("RuleID"), "file": f.get("File"), "line": f.get("StartLine"),
                         "commit": f.get("Commit")} for f in findings]}
                except (ValueError, TypeError):
                    report[name] = {"exit": result.returncode, "error": "Scanner output could not be parsed."}
    else:
        report["gitleaks"] = "unavailable"
    npm = shutil.which("npm.cmd" if os.name == "nt" else "npm")
    if npm:
        result = run([npm, "audit", "--json"])
        try:
            report["npm"] = {"exit": result.returncode,
                             "vulnerabilities": json.loads(result.stdout)["metadata"]["vulnerabilities"]}
        except (ValueError, KeyError):
            report["npm"] = {"exit": result.returncode, "error": "Audit output unavailable."}
    if args.pip_audit:
        result = run([args.pip_audit, "-r", "server/requirements.txt", "-f", "json", "--progress-spinner", "off"])
        try:
            data = json.loads(result.stdout)
            dependencies = data.get("dependencies", []) if isinstance(data, dict) else data
            report["pip"] = {"exit": result.returncode, "packages": len(dependencies),
                             "vulnerabilities": sum(len(d.get("vulns", [])) for d in dependencies)}
        except (ValueError, TypeError):
            report["pip"] = {"exit": result.returncode, "error": "Audit output unavailable."}
    else:
        report["pip"] = "unavailable"
    print(json.dumps(report, indent=2))


if __name__ == "__main__":
    main()
