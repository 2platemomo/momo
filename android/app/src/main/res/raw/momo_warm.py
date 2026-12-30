"""One private stdin request per process, so sites never share extractor state."""
import json
import sys

sys.path.insert(0, sys.argv[1])
import yt_dlp
from yt_dlp.extractor import gen_extractor_classes

# Pay module import and extractor registry costs before the user taps Download.
gen_extractor_classes()
print("MOMO_READY", flush=True)
line = sys.stdin.buffer.readline()
if line:
    args = json.loads(line)
    sys.argv = [sys.argv[1], *args]
    yt_dlp.main(args)
