package com.twoplatemomo.momo;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.webkit.MimeTypeMap;

import androidx.core.content.FileProvider;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.yausername.aria2c.Aria2c;
import com.yausername.ffmpeg.FFmpeg;
import com.yausername.youtubedl_android.YoutubeDL;
import com.yausername.youtubedl_android.YoutubeDLException;
import com.yausername.youtubedl_android.YoutubeDLRequest;
import com.yausername.youtubedl_android.YoutubeDLResponse;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Pattern;

import kotlin.Unit;
import kotlin.jvm.functions.Function3;

@CapacitorPlugin(name = "MomoEngine")
public class MomoEnginePlugin extends Plugin {
    private static final int MAX_FEED_BYTES = 2 * 1024 * 1024; // 2 MB cap
    private static final int MAX_URL_LEN = 2048;
    private static final long AUTO_UPDATE_INTERVAL_MS = 12L * 60L * 60L * 1000L; // 12 hours
    private static final String PREFS_NAME = "momo_engine_prefs";
    private static final String PREF_LAST_UPDATE = "yt_dlp_last_auto_update_ms";

    private static final Pattern FORMAT_ID_PATTERN =
            Pattern.compile("^(best|bestaudio|height:\\d{3,4}|id:[a-zA-Z0-9._-]+)$");
    private static final Pattern SUBTITLE_LANG_PATTERN =
            Pattern.compile("^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?(,[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?)*$");
    private static final Set<String> VIDEO_CONTAINERS =
            new HashSet<>(Arrays.asList("mp4", "mkv", "webm"));
    private static final Set<String> AUDIO_CONTAINERS =
            new HashSet<>(Arrays.asList("mp3", "m4a", "flac", "opus", "wav"));

    private final ExecutorService executor = Executors.newCachedThreadPool();
    private final Object initLock = new Object();
    private final Object updateLock = new Object();
    private final ConcurrentHashMap<String, String> activeProcessIds = new ConcurrentHashMap<>();

    private volatile boolean ytDlpReady = false;
    private volatile boolean ffmpegReady = false;
    private volatile boolean aria2cReady = false;

    @Override
    public void load() {
        super.load();
        // Pre-warm engine immediately AND auto-update yt-dlp to latest nightly in the background (zero user action).
        executor.execute(() -> {
            try {
                ensureInitialized();
                autoUpdateIfDue();
            } catch (Exception ignored) {
                // Reported via engineStatus if initialization fails.
            }
        });
    }

    private void ensureInitialized() throws YoutubeDLException {
        synchronized (initLock) {
            Context ctx = getContext().getApplicationContext();
            if (!ytDlpReady) {
                YoutubeDL.getInstance().init(ctx);
                ytDlpReady = true;
            }
            if (!ffmpegReady) {
                try {
                    FFmpeg.getInstance().init(ctx);
                    ffmpegReady = true;
                } catch (Exception ignored) {
                    ffmpegReady = false;
                }
            }
            if (!aria2cReady) {
                try {
                    Aria2c.getInstance().init(ctx);
                    aria2cReady = true;
                } catch (Exception ignored) {
                    aria2cReady = false;
                }
            }
        }
    }

    private void autoUpdateIfDue() {
        synchronized (updateLock) {
            Context ctx = getContext().getApplicationContext();
            SharedPreferences prefs = ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
            long last = prefs.getLong(PREF_LAST_UPDATE, 0L);
            long now = System.currentTimeMillis();
            if (now - last < AUTO_UPDATE_INTERVAL_MS) {
                return;
            }
            try {
                performUpdate(ctx, "nightly");
                prefs.edit().putLong(PREF_LAST_UPDATE, now).apply();
            } catch (Exception ignored) {
                // Retry next launch if offline.
            }
        }
    }

    private String performUpdate(Context ctx, String channelArg) throws Exception {
        YoutubeDL.UpdateChannel primary = "stable".equalsIgnoreCase(channelArg)
                ? YoutubeDL.UpdateChannel._STABLE
                : YoutubeDL.UpdateChannel._NIGHTLY;
        YoutubeDL.UpdateStatus status;
        String label;
        try {
            status = YoutubeDL.getInstance().updateYoutubeDL(ctx, primary);
            label = primary == YoutubeDL.UpdateChannel._NIGHTLY ? "nightly" : "stable";
        } catch (Exception firstErr) {
            if (primary == YoutubeDL.UpdateChannel._NIGHTLY) {
                status = YoutubeDL.getInstance().updateYoutubeDL(ctx, YoutubeDL.UpdateChannel._STABLE);
                label = "stable";
            } else {
                throw firstErr;
            }
        }
        return status == YoutubeDL.UpdateStatus.DONE
                ? "yt-dlp updated to latest " + label + " release."
                : "yt-dlp (" + label + ") is already up to date.";
    }

    private String validateHttpUrl(String raw) {
        if (raw == null) return null;
        String trimmed = raw.trim();
        if (trimmed.isEmpty() || trimmed.length() > MAX_URL_LEN || trimmed.startsWith("-")) {
            return null;
        }
        for (int i = 0; i < trimmed.length(); i++) {
            char c = trimmed.charAt(i);
            if (c < 0x20 || c == 0x7F) return null;
        }
        try {
            URI uri = new URI(trimmed);
            String scheme = uri.getScheme();
            if (scheme == null || (!scheme.equalsIgnoreCase("http") && !scheme.equalsIgnoreCase("https"))) {
                return null;
            }
            if (uri.getUserInfo() != null || uri.getHost() == null || uri.getHost().isEmpty()) {
                return null;
            }
            return uri.toString();
        } catch (Exception e) {
            return null;
        }
    }

    private String sanitizeContainer(String kind, String raw) {
        String c = raw == null ? "" : raw.trim().toLowerCase();
        if ("audio".equals(kind)) {
            return AUDIO_CONTAINERS.contains(c) ? c : "mp3";
        }
        return VIDEO_CONTAINERS.contains(c) ? c : "mp4";
    }

    private String sanitizeFormatId(String kind, String raw) {
        String f = raw == null ? "" : raw.trim();
        if (FORMAT_ID_PATTERN.matcher(f).matches()) {
            return f;
        }
        return "audio".equals(kind) ? "bestaudio" : "best";
    }

    private String sanitizeSubtitleLang(String raw) {
        String s = raw == null ? "en" : raw.trim();
        return SUBTITLE_LANG_PATTERN.matcher(s).matches() ? s : "en";
    }

    private String buildVideoSelector(String formatId, String container) {
        if ("best".equals(formatId)) {
            if ("mp4".equals(container)) {
                return "bestvideo*[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/bestvideo*+bestaudio/best";
            }
            return "bestvideo*+bestaudio/best";
        }
        if (formatId.startsWith("height:")) {
            String h = formatId.substring("height:".length());
            return "bestvideo*[height<=" + h + "]+bestaudio/best[height<=" + h + "]/bestvideo*+bestaudio/best";
        }
        if (formatId.startsWith("id:")) {
            String id = formatId.substring("id:".length());
            return id + "+bestaudio/" + id + "/best";
        }
        return "bestvideo*+bestaudio/best";
    }

    private static boolean isLikelyPlaylistUrl(String url) {
        String lower = url.toLowerCase();
        return lower.contains("list=") || lower.contains("/playlist") || lower.contains("/channel/") || lower.contains("/@");
    }

    private JSObject buildStatusObject() {
        String version = null;
        try {
            if (ytDlpReady) {
                version = YoutubeDL.getInstance().version(getContext().getApplicationContext());
            }
        } catch (Exception ignored) {
            version = null;
        }

        JSObject yt = new JSObject();
        yt.put("name", "yt-dlp");
        yt.put("available", ytDlpReady);
        yt.put("version", version);

        JSObject ff = new JSObject();
        ff.put("name", "ffmpeg");
        ff.put("available", ffmpegReady);

        JSObject ar = new JSObject();
        ar.put("name", "aria2c");
        ar.put("available", aria2cReady);

        JSObject res = new JSObject();
        res.put("ytDlp", yt);
        res.put("ffmpeg", ff);
        res.put("aria2c", ar);
        res.put("appVersion", "1.2.1");
        res.put("platform", "android");
        return res;
    }

    @PluginMethod
    public void engineStatus(PluginCall call) {
        executor.execute(() -> {
            try {
                ensureInitialized();
            } catch (Exception ignored) {
            }
            call.resolve(buildStatusObject());
        });
    }

    @PluginMethod
    public void updateYtDlp(PluginCall call) {
        String channelArg = call.getString("channel", "nightly");
        executor.execute(() -> {
            try {
                ensureInitialized();
                String msg;
                synchronized (updateLock) {
                    Context ctx = getContext().getApplicationContext();
                    msg = performUpdate(ctx, channelArg);
                    ctx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
                            .edit()
                            .putLong(PREF_LAST_UPDATE, System.currentTimeMillis())
                            .apply();
                }
                JSObject res = new JSObject();
                res.put("message", msg);
                call.resolve(res);
            } catch (Exception e) {
                call.reject("Could not update yt-dlp: " + safeMessage(e));
            }
        });
    }

    @PluginMethod
    public void inspectUrl(PluginCall call) {
        String safeUrl = validateHttpUrl(call.getString("url"));
        if (safeUrl == null) {
            call.reject("Enter a valid http:// or https:// URL without embedded credentials.");
            return;
        }
        boolean playlist = isLikelyPlaylistUrl(safeUrl);
        executor.execute(() -> {
            try {
                ensureInitialized();
                YoutubeDLRequest req = new YoutubeDLRequest(safeUrl);
                req.addOption("--dump-single-json");
                req.addOption("--no-warnings");
                req.addOption("--no-check-formats");
                req.addOption("--geo-bypass");
                req.addOption("--socket-timeout", "15");
                req.addOption("--extractor-retries", "3");
                req.addOption("--skip-download");
                req.addOption(playlist ? "--flat-playlist" : "--no-playlist");
                YoutubeDLResponse resp = YoutubeDL.getInstance().execute(req, "inspect_" + System.currentTimeMillis(), null);
                JSObject out = new JSObject();
                out.put("json", resp.getOut());
                call.resolve(out);
            } catch (Exception e) {
                call.reject("Could not inspect URL: " + safeMessage(e));
            }
        });
    }

    @PluginMethod
    public void startDownload(PluginCall call) {
        String id = call.getString("id", "");
        String safeUrl = validateHttpUrl(call.getString("url"));
        if (id == null || id.isEmpty() || safeUrl == null) {
            call.reject("Invalid download request.");
            return;
        }

        String kind = "audio".equals(call.getString("kind")) ? "audio" : "video";
        String formatId = sanitizeFormatId(kind, call.getString("formatId"));
        String container = sanitizeContainer(kind, call.getString("container"));
        int fragments = Math.max(1, Math.min(16, call.getInt("concurrentFragments", 16)));
        boolean embedMetadata = Boolean.TRUE.equals(call.getBoolean("embedMetadata", true));
        boolean embedSubtitles = Boolean.TRUE.equals(call.getBoolean("embedSubtitles", false));
        String subtitleLang = sanitizeSubtitleLang(call.getString("subtitleLang"));

        JSObject started = new JSObject();
        started.put("started", true);
        started.put("outputDir", "Downloads/MOMO");
        call.resolve(started);

        executor.execute(() -> runDownload(
                id, safeUrl, kind, formatId, container,
                fragments, embedMetadata, embedSubtitles, subtitleLang
        ));
    }

    private File getTempRoot() {
        File ext = getContext().getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
        if (ext != null) return new File(ext, "momo-tmp");
        return new File(getContext().getFilesDir(), "momo-tmp");
    }

    private void runDownload(
            String id,
            String url,
            String kind,
            String formatId,
            String container,
            int fragments,
            boolean embedMetadata,
            boolean embedSubtitles,
            String subtitleLang
    ) {
        File workDir = new File(getTempRoot(), sanitizeId(id));
        String pid1 = sanitizeId(id);
        String pid2 = pid1 + "_fb";
        try {
            ensureInitialized();
            if (!workDir.exists() && !workDir.mkdirs()) {
                emitProgress(id, "failed", 0, null, null, null, null, null, "Could not create temporary download directory.");
                return;
            }

            Function3<Float, Long, String, Unit> callback = (progress, etaSeconds, line) -> {
                float pct = progress != null ? Math.max(0f, Math.min(100f, progress)) : 0f;
                String eta = (etaSeconds != null && etaSeconds >= 0) ? formatEta(etaSeconds) : null;
                String status = (line != null && (line.contains("[Merger]") || line.contains("[ExtractAudio]") || line.contains("[EmbedThumbnail]")))
                        ? "merging"
                        : (pct >= 99.5f ? "merging" : "downloading");
                emitProgress(id, status, pct, null, eta, null, null, null, null);
                return Unit.INSTANCE;
            };

            // Attempt 1: Native yt-dlp multi-fragment download (no aria2c crash on HLS/403, no mutagen thumbnail crash).
            try {
                activeProcessIds.put(id, pid1);
                YoutubeDLRequest req = buildDownloadRequest(
                        url, workDir, kind, formatId, container, fragments,
                        embedMetadata, embedSubtitles, subtitleLang, false
                );
                YoutubeDL.getInstance().execute(req, pid1, callback);
            } catch (YoutubeDL.CanceledException e) {
                throw e;
            } catch (Exception firstErr) {
                // Attempt 2: Maximum-compatibility fallback (zero postprocessors, universal best selector, unique process ID).
                File producedAlready = findLargestMediaFile(workDir);
                if (producedAlready == null) {
                    activeProcessIds.put(id, pid2);
                    YoutubeDLRequest fallback = buildDownloadRequest(
                            url, workDir, kind, "best", container, Math.min(8, fragments),
                            false, false, subtitleLang, true
                    );
                    try {
                        YoutubeDL.getInstance().execute(fallback, pid2, callback);
                    } catch (YoutubeDL.CanceledException e) {
                        throw e;
                    } catch (Exception secondErr) {
                        throw new RuntimeException(safeMessage(secondErr));
                    }
                }
            }

            File produced = findLargestMediaFile(workDir);
            if (produced == null) {
                emitProgress(id, "failed", 0, null, null, null, null, null, "Download finished but output file was not found.");
                return;
            }

            long size = produced.length();
            String savedUri = saveToPublicDownloads(produced);
            emitProgress(id, "completed", 100f, null, null, size, size, savedUri, null);
        } catch (YoutubeDL.CanceledException e) {
            emitProgress(id, "cancelled", 0f, null, null, null, null, null, null);
        } catch (Exception e) {
            emitProgress(id, "failed", 0f, null, null, null, null, null, safeMessage(e));
        } finally {
            activeProcessIds.remove(id);
            deleteRecursive(workDir);
        }
    }

    private YoutubeDLRequest buildDownloadRequest(
            String url,
            File workDir,
            String kind,
            String formatId,
            String container,
            int fragments,
            boolean embedMetadata,
            boolean embedSubtitles,
            String subtitleLang,
            boolean relaxedFallback
    ) {
        YoutubeDLRequest req = new YoutubeDLRequest(url);
        req.addOption("--newline");
        req.addOption("--no-warnings");
        req.addOption("--no-mtime");
        req.addOption("--no-playlist");
        req.addOption("--geo-bypass");
        req.addOption("--socket-timeout", "20");
        req.addOption("--concurrent-fragments", String.valueOf(Math.max(1, Math.min(16, fragments))));
        req.addOption("--retries", "10");
        req.addOption("--fragment-retries", "10");
        req.addOption("--restrict-filenames");
        req.addOption("-o", new File(workDir, "%(title).100s [%(id)s].%(ext)s").getAbsolutePath());

        if ("audio".equals(kind)) {
            String f = formatId.startsWith("id:") ? formatId.substring(3) : "bestaudio/best";
            req.addOption("-f", f);
            if (!relaxedFallback && ffmpegReady) {
                req.addOption("-x");
                req.addOption("--audio-format", container);
                req.addOption("--audio-quality", "0");
            }
        } else {
            if (relaxedFallback) {
                req.addOption("-f", "bestvideo*+bestaudio/best");
            } else {
                req.addOption("-f", buildVideoSelector(formatId, container));
                if (ffmpegReady) {
                    req.addOption("--merge-output-format", container);
                }
            }
        }

        if (!relaxedFallback && embedMetadata && ffmpegReady) {
            req.addOption("--embed-metadata");
        }
        if (!relaxedFallback && embedSubtitles && "video".equals(kind) && ffmpegReady) {
            req.addOption("--write-auto-subs");
            req.addOption("--write-subs");
            req.addOption("--sub-langs", subtitleLang);
            req.addOption("--embed-subs");
        }
        return req;
    }

    private File findLargestMediaFile(File dir) {
        File[] files = dir.listFiles();
        if (files == null) return null;
        File best = null;
        for (File f : files) {
            String n = f.getName().toLowerCase();
            if (f.isFile() && f.length() > 0 && !n.endsWith(".part") && !n.endsWith(".ytdl") && !n.endsWith(".temp")) {
                if (best == null || f.length() > best.length()) {
                    best = f;
                }
            }
        }
        return best;
    }

    private String saveToPublicDownloads(File source) throws Exception {
        String name = source.getName().replaceAll("[^a-zA-Z0-9._()\\- \\[\\]]", "_");
        if (name.isEmpty()) name = "momo-video.mp4";
        String mime = guessMimeType(name);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ContentResolver resolver = getContext().getContentResolver();
            Uri uri = null;
            try {
                ContentValues values = new ContentValues();
                values.put(MediaStore.Downloads.DISPLAY_NAME, name);
                values.put(MediaStore.Downloads.MIME_TYPE, mime);
                values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/MOMO");
                values.put(MediaStore.Downloads.IS_PENDING, 1);
                uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            } catch (Exception ignored) {
                // Retry with generic octet-stream MIME if device rejects exotic container (e.g., mkv/webm).
                ContentValues values = new ContentValues();
                values.put(MediaStore.Downloads.DISPLAY_NAME, name);
                values.put(MediaStore.Downloads.MIME_TYPE, "application/octet-stream");
                values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/MOMO");
                values.put(MediaStore.Downloads.IS_PENDING, 1);
                uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            }
            if (uri == null) {
                throw new IllegalStateException("Could not create MediaStore entry in Downloads/MOMO.");
            }
            try (InputStream in = new FileInputStream(source);
                 OutputStream out = resolver.openOutputStream(uri)) {
                if (out == null) throw new IllegalStateException("Could not open output stream.");
                copyStream(in, out);
            }
            ContentValues done = new ContentValues();
            done.put(MediaStore.Downloads.IS_PENDING, 0);
            resolver.update(uri, done, null, null);
            return uri.toString();
        } else {
            File targetDir = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "MOMO");
            if (!targetDir.exists() && !targetDir.mkdirs()) {
                throw new IllegalStateException("Could not create Downloads/MOMO folder.");
            }
            File dest = new File(targetDir, name);
            try (InputStream in = new FileInputStream(source);
                 OutputStream out = new FileOutputStream(dest)) {
                copyStream(in, out);
            }
            return dest.getAbsolutePath();
        }
    }

    @PluginMethod
    public void cancelDownload(PluginCall call) {
        String id = call.getString("id", "");
        if (id != null && !id.isEmpty()) {
            String activePid = activeProcessIds.remove(id);
            for (String pid : new String[]{activePid, sanitizeId(id), sanitizeId(id) + "_fb"}) {
                if (pid == null) continue;
                try {
                    YoutubeDL.getInstance().destroyProcessById(pid);
                } catch (Exception ignored) {
                }
            }
        }
        call.resolve();
    }

    @PluginMethod
    public void openFile(PluginCall call) {
        String path = call.getString("path", "");
        if (path == null || path.isEmpty()) {
            call.reject("Missing file path.");
            return;
        }
        try {
            Uri uri;
            String mime;
            if (path.startsWith("content://")) {
                uri = Uri.parse(path);
                mime = getContext().getContentResolver().getType(uri);
                if (mime == null) mime = "*/*";
            } else {
                File f = new File(path);
                uri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".fileprovider", f);
                mime = guessMimeType(f.getName());
            }
            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(uri, mime);
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve();
        } catch (Exception e) {
            call.reject("Could not open file: " + safeMessage(e));
        }
    }

    @PluginMethod
    public void fetchFeed(PluginCall call) {
        String safeUrl = validateHttpUrl(call.getString("url"));
        if (safeUrl == null) {
            call.reject("Enter a valid RSS or Atom feed URL.");
            return;
        }
        executor.execute(() -> {
            HttpURLConnection conn = null;
            try {
                URL url = new URL(safeUrl);
                conn = (HttpURLConnection) url.openConnection();
                conn.setRequestMethod("GET");
                conn.setConnectTimeout(15000);
                conn.setReadTimeout(15000);
                conn.setInstanceFollowRedirects(true);
                conn.setRequestProperty("User-Agent", "MOMO/1.2 (+https://github.com/2platemomo/momo)");

                int code = conn.getResponseCode();
                if (code < 200 || code >= 300) {
                    call.reject("Feed returned HTTP " + code);
                    return;
                }
                String finalUrl = conn.getURL().toString();
                if (validateHttpUrl(finalUrl) == null) {
                    call.reject("Feed redirected to an unsupported URL.");
                    return;
                }

                try (InputStream in = new BufferedInputStream(conn.getInputStream());
                     ByteArrayOutputStream out = new ByteArrayOutputStream()) {
                    byte[] buf = new byte[8192];
                    int total = 0;
                    int n;
                    while ((n = in.read(buf)) != -1) {
                        total += n;
                        if (total > MAX_FEED_BYTES) {
                            call.reject("Feed response exceeded 2 MB limit.");
                            return;
                        }
                        out.write(buf, 0, n);
                    }
                    JSObject res = new JSObject();
                    res.put("xml", out.toString(StandardCharsets.UTF_8.name()));
                    call.resolve(res);
                }
            } catch (Exception e) {
                call.reject("Could not fetch feed: " + safeMessage(e));
            } finally {
                if (conn != null) conn.disconnect();
            }
        });
    }

    private void emitProgress(
            String id,
            String status,
            float progress,
            String speed,
            String eta,
            Long downloadedBytes,
            Long totalBytes,
            String outputPath,
            String error
    ) {
        JSObject data = new JSObject();
        data.put("id", id);
        data.put("status", status);
        data.put("progress", Math.round(progress * 10f) / 10f);
        if (speed != null) data.put("speed", speed);
        if (eta != null) data.put("eta", eta);
        if (downloadedBytes != null) data.put("downloadedBytes", downloadedBytes);
        if (totalBytes != null) data.put("totalBytes", totalBytes);
        if (outputPath != null) data.put("outputPath", outputPath);
        if (error != null) data.put("error", error);
        notifyListeners("downloadProgress", data);
    }

    private static String guessMimeType(String filename) {
        String ext = "";
        int dot = filename.lastIndexOf('.');
        if (dot >= 0 && dot < filename.length() - 1) {
            ext = filename.substring(dot + 1).toLowerCase();
        }
        String mapped = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
        return mapped != null ? mapped : "*/*";
    }

    private static String formatEta(long seconds) {
        long h = seconds / 3600;
        long m = (seconds % 3600) / 60;
        long s = seconds % 60;
        if (h > 0) return String.format("%d:%02d:%02d", h, m, s);
        return String.format("%02d:%02d", m, s);
    }

    private static String sanitizeId(String raw) {
        return raw.replaceAll("[^a-zA-Z0-9_-]", "_");
    }

    private static String safeMessage(Exception e) {
        String m = e.getMessage();
        if (m == null || m.trim().isEmpty()) return "Unexpected error.";
        String[] lines = m.trim().split("\\r?\\n");
        String last = lines[lines.length - 1];
        return last.length() > 240 ? last.substring(0, 240) : last;
    }

    private static void copyStream(InputStream in, OutputStream out) throws Exception {
        byte[] buf = new byte[16384];
        int n;
        while ((n = in.read(buf)) != -1) {
            out.write(buf, 0, n);
        }
        out.flush();
    }

    private static void deleteRecursive(File f) {
        if (f == null || !f.exists()) return;
        File[] children = f.listFiles();
        if (children != null) {
            for (File c : children) deleteRecursive(c);
        }
        //noinspection ResultOfMethodCallIgnored
        f.delete();
    }
}
