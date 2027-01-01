"""Git bisect predicate for the historical introduction of the cached-info path.

This locates a code change. It does not prove a runtime regression by itself.
"""
import subprocess
import sys

result = subprocess.run(['git', 'show', 'HEAD:server/main.py'], capture_output=True)
if result.returncode:
    sys.exit(125)
sys.exit(1 if b'--load-info-json' in result.stdout else 0)
