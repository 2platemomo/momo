package com.twoplatemomo.momo;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;

/** Only progressive, combined MP4 files. DASH, HLS and split tracks stay with yt-dlp. */
final class DirectMp4 {
    interface Listener {
        boolean cancelled();
        void progress(long downloaded, long total, long bytesPerSecond);
    }

    static JSONObject select(JSONObject info, String format) throws Exception {
        if (!info.optBoolean("momo_progressive", false)) return null;
        int limit = "best".equals(format) ? Integer.MAX_VALUE :
                format.startsWith("height:") ? Integer.parseInt(format.substring(7)) : -1;
        JSONArray formats = info.getJSONArray("formats");
        JSONObject best = null;
        for (int i = 0; i < formats.length(); i++) {
            JSONObject f = formats.getJSONObject(i);
            int h = f.optInt("height", 0);
            if (h > limit || (h == 0 && limit != Integer.MAX_VALUE) ||
                    !"mp4".equals(f.optString("ext")) || !"https".equals(f.optString("protocol")) ||
                    !PlayerWindow.safe(f.optString("url")) || "none".equals(f.optString("acodec")) ||
                    "none".equals(f.optString("vcodec")) || f.optBoolean("has_drm")) continue;
            if (best == null || h > best.optInt("height")) best = f;
        }
        return best;
    }

    static String fileName(JSONObject data) {
        String title = data.optString("title", "video").replaceAll("[^a-zA-Z0-9._() -]", "_");
        return title.substring(0, Math.min(96, title.length())) + " [" +
            data.optString("id").replaceAll("[^a-zA-Z0-9_-]", "") + "].mp4";
    }

    interface Opener { HttpURLConnection connect(URL url) throws IOException; }
    private final Opener opener;
    DirectMp4() { this(url -> (HttpURLConnection)url.openConnection()); }
    DirectMp4(Opener opener) { this.opener = opener; }
    private volatile HttpURLConnection current;
    private volatile boolean stopped;

    void cancel() {
        stopped = true;
        HttpURLConnection c = current;
        if (c != null) c.disconnect();
    }

    private HttpURLConnection open(JSONObject format, long offset, String validator) throws Exception {
        String url = format.getString("url");
        JSONObject headers = format.getJSONObject("http_headers");
        for (int redirects = 0; redirects <= 4; redirects++) {
            if (stopped || !PlayerWindow.safe(url)) throw new IOException("Unavailable stream");
            HttpURLConnection c = opener.connect(new URL(url));
            current = c;
            c.setInstanceFollowRedirects(false);
            c.setConnectTimeout(5500);
            c.setReadTimeout(12000);
            c.setRequestProperty("Accept-Encoding", "identity");
            c.setRequestProperty("User-Agent", headers.getString("User-Agent"));
            c.setRequestProperty("Referer", headers.getString("Referer"));
            if (offset > 0) {
                c.setRequestProperty("Range", "bytes=" + offset + "-");
                c.setRequestProperty("If-Range", validator);
            }
            int status = c.getResponseCode();
            if (status == 200 || status == 206) return c;
            String next = c.getHeaderField("Location");
            c.disconnect();
            if (status < 300 || status >= 400 || next == null) throw new IOException("HTTP " + status);
            url = new URL(new URL(url), next).toString();
        }
        throw new IOException("Redirect limit");
    }

    static boolean mp4Header(byte[] first) {
        return first.length >= 12 && first[4]=='f' && first[5]=='t' && first[6]=='y' && first[7]=='p';
    }

    File fetch(JSONObject info, String formatId, File dir, Listener listener) throws Exception {
        JSONObject format = select(info, formatId);
        if (format == null) return null;
        File target = new File(dir, fileName(info));
        File partial = new File(dir, target.getName() + ".part");
        long offset = 0, total = 0, start = 0, last = 0;
        String validator = null;
        byte[] buf = new byte[128 * 1024];
        try {
            for (int attempt = 0; attempt < 3; attempt++) {
                if (stopped || listener.cancelled()) throw new IOException("Cancelled");
                try {
                    HttpURLConnection c = open(format, offset, validator);
                    long length = c.getContentLengthLong();
                    if (length < 12 || c.getContentEncoding() != null &&
                            !"identity".equalsIgnoreCase(c.getContentEncoding())) return null;
                    if (offset == 0) {
                        if (c.getResponseCode() != 200) return null;
                        total = length;
                        validator = c.getHeaderField("ETag");
                        if (validator == null || validator.startsWith("W/")) validator = c.getLastModified() > 0
                                ? c.getHeaderField("Last-Modified") : null;
                    } else if (c.getResponseCode() != 206 || length != total - offset ||
                            !("bytes " + offset + "-" + (total-1) + "/" + total).equals(c.getHeaderField("Content-Range"))) {
                        return null;
                    }
                    try (InputStream in = c.getInputStream(); FileOutputStream out = new FileOutputStream(partial, offset > 0)) {
                        if (offset == 0) {
                            byte[] first = new byte[12];
                            new java.io.DataInputStream(in).readFully(first);
                            if (!mp4Header(first)) return null;
                            out.write(first);
                            offset = first.length;
                            start = last = System.nanoTime();
                            listener.progress(offset, total, 0);
                        }
                        int n;
                        while ((n = in.read(buf)) != -1) {
                            if (stopped || listener.cancelled()) throw new IOException("Cancelled");
                            out.write(buf, 0, n);
                            offset += n;
                            long now = System.nanoTime();
                            if (now - last >= 250000000L) {
                                listener.progress(offset, total, (long)(offset * 1e9 / (now-start)));
                                last = now;
                            }
                        }
                    }
                    if (offset != total) throw new IOException("Incomplete file");
                    if (stopped || listener.cancelled() || !partial.renameTo(target)) return null;
                    return target;
                } catch (IOException e) {
                    if (stopped || listener.cancelled() || validator == null || offset == 0 || offset >= total) throw e;
                } finally {
                    if (current != null) current.disconnect();
                    current = null;
                }
            }
            return null;
        } finally {
            if (partial.exists()) partial.delete();
        }
    }
}
