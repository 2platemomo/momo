"""Run yt-dlp with the same destination restrictions as metadata inspection."""
import os
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from network_guard import install_network_guard, restrict_yt_dlp

install_network_guard(allow_private=os.environ.get("MOMO_ALLOW_PRIVATE_HOSTS", "").lower() == "true")

import yt_dlp

if __name__ == "__main__":
    class GuardedYoutubeDL(yt_dlp.YoutubeDL):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            restrict_yt_dlp(self)
            self._loading_cached_info = False

        def download_with_info_file(self, info_filename):
            self._loading_cached_info = True
            try:
                return super().download_with_info_file(info_filename)
            finally:
                self._loading_cached_info = False

        def download(self, url_list):
            if self._loading_cached_info:
                from yt_dlp.utils import DownloadError
                raise DownloadError("Cached source unavailable. Inspect again to refresh the link.")
            return super().download(url_list)

    yt_dlp.YoutubeDL = GuardedYoutubeDL
    yt_dlp.main()
