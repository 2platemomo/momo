# MOMO 2.0.0 website verification

## Local verification

- Frontend: 32 tests passed, typecheck and production build passed.
- Backend: 70 tests passed, including guarded VP8-to-H.264 MP4 conversion.
- Generated-media API smoke: MP4 and MP3 completed and decoded. MP4 matched the source checksum.
- Generated-media regression: 12/12 direct, HLS, DASH and platform fixtures passed. These are loopback measurements.
- Browser smoke passed against the production build with the Cloudflare headers applied locally. Inspection and download initiation used intercepted fixtures. Desktop and mobile screenshots are in [docs/screenshots](../../screenshots/).
- Security smoke: 15/15 passed. Gitleaks found no matches in the scanned history, working tree and build. npm audit reported zero vulnerabilities and pip-audit reported zero in 28 packages.

## Performance

The [five-run A/B comparison](latency-comparison.json) alternated the previous local HEAD and this candidate using the same generated loopback MP4. Median cold inspection was 348.57 ms versus 330.75 ms, cached inspection 3.43 ms versus 2.39 ms, and queue acknowledgment 19.86 ms versus 5.14 ms. The candidate's median first-byte timing was 1,151 ms. The baseline did not expose that metric. These small samples do not establish internet speed.

The [live download](live-download.json) used NASA's explicitly silent [magnetic-field visualization](https://svs.gsfc.nasa.gov/20068), credited to NASA/Goddard Space Flight Center Conceptual Image Lab. Inspection took 2,054 ms and queue acknowledgment 18 ms. The source was downloaded and converted to MP4, and the output fully decoded. The server reported 1,664 ms to first byte and 5.631 MB/s for its measured transfer interval. The local file-delivery rate is not internet throughput.

[Network timings](network.json) were measured from one local machine against the public site, Render health, NASA HEAD and a Cloudflare synthetic 1 MB endpoint. No extra regions were provisioned. Proxy or redirect timings can make individual phases unavailable. Synthetic throughput is not source throughput.

## Source limitations

Two live Pimpbunny metadata inspections took 11.58 s and 17.90 s. The second trace spent 10.29 s fetching the source and 1.76 s probing it. A full Pimpbunny download was not verified. Leakporner's exact screenshot URL was truncated. The public homepage and three sampled HTML pages exposed no typed direct candidates in the inspected HTML. No media was downloaded for that check. Compatibility for the missing exact URL remains unverified. Access controls and protected media are not bypassed.

## Production

Production version, CI and a real production download must be verified after the release deployment. The production hosts may retain their previous versions until their respective integrations deploy the commit.
