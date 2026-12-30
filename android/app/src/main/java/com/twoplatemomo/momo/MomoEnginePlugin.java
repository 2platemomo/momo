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

import java.io.BufferedInputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Arrays;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

import kotlin.Unit;
import kotlin.jvm.functions.Function3;

@CapacitorPlugin(name = "MomoEngine")
public class MomoEnginePlugin extends Plugin {
    private static final int MAX_URL_LEN = 2048;
    private static final long AUTO_UPDATE_INTERVAL_MS = 12L * 60L * 60L * 1000L; // 12 hours
    private static final String PREFS_NAME = "momo_engine_prefs";
    private static final String PREF_LAST_UPDATE = "yt_dlp_last_auto_update_ms";
    private static final String TRUSTED_RELEASE_PREFIX =
            "https://github.com/2platemomo/momo/releases/download/";
    private static final long MAX_UPDATE_APK_BYTES = 260L * 1024L * 1024L;

    private static final Pattern FORMAT_ID_PATTERN =
            Pattern.compile("^(best|bestaudio|height:\\d{3,4}|id:[a-zA-Z0-9._-]+)$");
    private static final Pattern SUBTITLE_LANG_PATTERN =
            Pattern.compile("^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?(,[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})?)*$");
    private static final Pattern RAW_PROGRESS_PATTERN = Pattern.compile(
            "\\[download\\]\\s+([0-9.]+)%\\s+of\\s+~?\\s*([0-9.]+)\\s*([KMGTP]?i?B)(?:\\s+at\\s+([0-9.]+\\s*[KMGTP]?i?B/s))?(?:\\s+ETA\\s+([0-9:]+))?",
            Pattern.CASE_INSENSITIVE
    );
    private static final Set<String> VIDEO_CONTAINERS =
            new HashSet<>(Arrays.asList("mp4", "mkv", "webm"));
    private static final Set<String> AUDIO_CONTAINERS =
            new HashSet<>(Arrays.asList("mp3", "m4a", "flac", "opus", "wav"));

    private final ExecutorService executor = Executors.newCachedThreadPool();
    private final ConcurrentHashMap<String, DirectMp4> transfers = new ConcurrentHashMap<>();
    private final WarmEngine warm = new WarmEngine(executor);
    private final Object initLock = new Object();
    private final Object updateLock = new Object();
    private final ConcurrentHashMap<String, String> activeProcessIds = new ConcurrentHashMap<>();

    private volatile boolean ytDlpReady = false;
    private volatile boolean ffmpegReady = false;
    private volatile boolean aria2cReady = false;

    @Override
    public void load() {
        super.load();
        // Pre-warm engine immediately AND auto-update yt-dlp to latest nightly in background (zero manual steps).
        executor.execute(() -> {
            try {
                ensureInitialized();
                warm.prepare(getContext());
                autoUpdateIfDue();
            } catch (Exception ignored) {
            }
        });
    }

    @Override protected void handleOnDestroy() {
        warm.close();
        super.handleOnDestroy();
    }

    @Override protected void handleOnResume() {
        super.handleOnResume();
        if (ytDlpReady) warm.prepare(getContext());
    }

    private void ensureInitialized() throws YoutubeDLException {
        synchronized (initLock) {
            Context ctx = getContext().getApplicationContext();
            if (!ytDlpReady) {
                YoutubeDL.getInstance().init(ctx);
                warm.snapshot(ctx);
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
        if (status == YoutubeDL.UpdateStatus.DONE) {
            warm.snapshot(ctx);
            warm.prepare(ctx);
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
        String c = raw == null ? "" : raw.trim().toLowerCase(Locale.ROOT);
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
        String lower = url.toLowerCase(Locale.ROOT);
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
        res.put("appVersion", "1.3.1");
        res.put("platform", "android");
        return res;
    }

    @PluginMethod
    public void getDeviceAbi(PluginCall call) {
        String abi = (Build.SUPPORTED_ABIS != null && Build.SUPPORTED_ABIS.length > 0)
                ? Build.SUPPORTED_ABIS[0]
                : "arm64-v8a";
        JSObject res = new JSObject();
        res.put("abi", abi);
        call.resolve(res);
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

    // Materialize cached metadata in private storage only while yt-dlp needs it.
    private final android.util.LruCache<String, String> inspections = new android.util.LruCache<String, String>(4 * 1024 * 1024) {
        @Override protected int sizeOf(String key, String value) {
            return 2 * (key.length() + value.length());
        }
    };

    private void remember(String url, String json) {
        try {
            org.json.JSONObject info = new org.json.JSONObject(json);
            org.json.JSONArray formats = info.optJSONArray("formats");
            if (formats == null || formats.length() == 0 || info.optBoolean("is_live")
                    || !"video".equals(info.optString("_type", "video"))) return;
            String value = android.os.SystemClock.elapsedRealtime() + "\n" + json;
            inspections.put(url, value);
            String canonical = validateHttpUrl(info.optString("webpage_url"));
            if (canonical != null && !canonical.equals(url)) inspections.put(canonical, value);
        } catch (Exception ignored) {
            // Cache failures must not block inspection.
        }
    }

    private File preparedInfo(String url) {
        File file = null;
        try {
            String value = inspections.get(url);
            if (value == null) return null;
            int split = value.indexOf('\n');
            if (android.os.SystemClock.elapsedRealtime() - Long.parseLong(value.substring(0, split)) > 300_000) {
                inspections.remove(url);
                return null;
            }
            file = File.createTempFile("momo-", ".info.json", getContext().getCacheDir());
            try (FileOutputStream stream = new FileOutputStream(file)) {
                stream.write(value.substring(split + 1).getBytes(StandardCharsets.UTF_8));
            }
            return file;
        } catch (Exception ignored) {
            if (file != null) file.delete();
            return null;
        }
    }

    private String inspectStream(String page, String media, String referer, String ua, String title) throws Exception {
        ensureInitialized();
        if (!PlayerWindow.safe(media) || !PlayerWindow.safe(referer)) throw new IllegalArgumentException("Unsafe video URL");
        YoutubeDLRequest req = new YoutubeDLRequest(media);
        req.addOption("--dump-single-json");
        req.addOption("--no-playlist");
        req.addOption("--no-warnings");
        req.addOption("--no-check-formats");
        req.addOption("--socket-timeout", "9");
        req.addOption("--extractor-retries", "1");
        req.addOption("--referer", referer);
        req.addOption("--user-agent", ua);
        String raw = warm.execute(getContext(), req, "stream_" + java.util.UUID.randomUUID(), null);
        org.json.JSONObject data = new org.json.JSONObject(raw);
        if (data.optJSONArray("formats") == null || data.getJSONArray("formats").length() == 0)
            throw new IllegalStateException("No public video formats found.");
        data.put("webpage_url", page);
        data.put("original_url", page);
        if (title != null && !title.trim().isEmpty()) data.put("title", title);
        return data.toString();
    }

    private String inspectMedia(String url, boolean playlist) throws Exception {
        ensureInitialized();
        warm.prepare(getContext());
        if (!playlist && PlayerSources.supports(url)) {
            try {
                String direct = PlayerSources.inspect(url);
                if (direct != null) return direct;
            } catch (PlayerSources.BrowserNeeded e) {
                throw new IllegalStateException("Interactive page. Tap Open player, then play the video.");
            } catch (Exception ignored) {
                // Fall through to the full extractor for nonstandard pages.
            }
        }
        if (!playlist && YoutubeFast.supports(url)) {
            try {
                YoutubeDLRequest quick = inspectRequest(url, false);
                quick.addOption("--extractor-args", "youtube:player_skip=initial_data,js");
                String candidate = warm.execute(getContext(), quick, "quick_" + java.util.UUID.randomUUID(), null);
                if (YoutubeFast.usable(candidate)) return candidate;
            } catch (Exception ignored) {
                // Fall back to full player processing if this video needs it.
            }
        }
        YoutubeDLRequest req = inspectRequest(url, playlist);
        try {
            return warm.execute(getContext(), req, "inspect_" + java.util.UUID.randomUUID(), null);
        } catch (YoutubeDLException e) {
            if (!playlist && PublicManifest.endpoint(url) != null) {
                try {
                    String[] source = PublicManifest.lookup(url);
                    if (source != null) return inspectStream(url, source[0], url, PlayerSources.UA, source[1]);
                } catch (Exception ignored) { /* Keep the primary error. */ }
            }
            if (!PlayerSources.supports(url) || !String.valueOf(e.getMessage()).contains("Failed to parse JSON")) throw e;
            req.addOption("--force-generic-extractor");
            return YoutubeDL.getInstance().execute(req, "generic_" + java.util.UUID.randomUUID(), null).getOut();
        }
    }

    private static YoutubeDLRequest inspectRequest(String url, boolean playlist) {
        YoutubeDLRequest req = new YoutubeDLRequest(url);
        req.addOption("--dump-single-json");
        req.addOption("--no-warnings");
        req.addOption("--no-check-formats");
        req.addOption("--geo-bypass");
        boolean alreadyTried = !playlist && PlayerSources.supports(url);
        req.addOption("--socket-timeout", alreadyTried ? "7" : "10");
        req.addOption("--extractor-retries", alreadyTried ? "0" : "1");
        req.addOption("--retries", alreadyTried ? "1" : "2");
        req.addOption("--skip-download");
        req.addOption(playlist ? "--flat-playlist" : "--no-playlist");
        return req;
    }

    @PluginMethod
    public void inspectUrl(PluginCall call) {
        String safeUrl = validateHttpUrl(call.getString("url"));
        if (safeUrl == null) {
            call.reject("Enter a valid http:// or https:// URL without embedded credentials.");
            return;
        }
        if (Boolean.TRUE.equals(call.getBoolean("browser", false))) {
            if (!PlayerWindow.safe(safeUrl)) {
                call.reject("Open player requires a public HTTPS link.");
                return;
            }
            getActivity().runOnUiThread(() -> PlayerWindow.show(getActivity(), safeUrl, new PlayerWindow.Result() {
                @Override public void closed() { call.reject("Player closed."); }
                @Override public void selected(String media, String ref, String ua, String title) {
                    executor.execute(() -> {
                        try {
                            String json = inspectStream(safeUrl, media, ref, ua, title);
                            remember(safeUrl, json);
                            JSObject result = new JSObject();
                            result.put("json", json);
                            call.resolve(result);
                        } catch (Exception e) {
                            call.reject("No downloadable public stream found. Try another source.");
                        }
                    });
                }
            }));
            return;
        }
        boolean playlist = isLikelyPlaylistUrl(safeUrl);
        executor.execute(() -> {
            try {
                String json = inspectMedia(safeUrl, playlist);
                if (!playlist) remember(safeUrl, json);
                JSObject out = new JSObject();
                out.put("json", json);
                call.resolve(out);
            } catch (Exception e) {
                String detail = String.valueOf(e.getMessage());
                if (detail.contains("403 Forbidden") || detail.contains("HTTP Error 403")) {
                    call.reject("The site denied access (403). Check whether the link opens in your browser.");
                } else if (detail.contains("logged-in") || detail.contains("login required") || detail.contains("--cookies-from-browser")) {
                    call.reject("The site requires access or login. Only public videos can be inspected.");
                } else if (detail.contains("Failed to parse JSON") && detail.contains("<")) {
                    call.reject("The site returned a web page instead of video details. Check the link or try again later.");
                } else {
                    call.reject("Could not inspect URL: " + safeMessage(e));
                }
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
        int fragments = Math.max(1, Math.min(16, call.getInt("concurrentFragments", 4)));
        boolean embedMetadata = Boolean.TRUE.equals(call.getBoolean("embedMetadata", true));
        boolean embedSubtitles = Boolean.TRUE.equals(call.getBoolean("embedSubtitles", false));
        String subtitleLang = sanitizeSubtitleLang(call.getString("subtitleLang"));

        JSObject started = new JSObject();
        started.put("started", true);
        started.put("outputDir", "video".equals(kind) ? "Movies/MOMO" : "Downloads/MOMO");
        call.resolve(started);

        activeProcessIds.put(id, sanitizeId(id));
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

    private File tryDirect(String id, String url, String format, File workDir) throws Exception {
        String entry = inspections.get(url);
        if (entry == null || !entry.contains("\"momo_progressive\":true")) return null;
        DirectMp4 transfer = new DirectMp4();
        transfers.put(id, transfer);
        try {
            org.json.JSONObject data = new org.json.JSONObject(entry.substring(entry.indexOf('\n') + 1));
            return transfer.fetch(data, format, workDir, new DirectMp4.Listener() {
                @Override public boolean cancelled() { return !activeProcessIds.containsKey(id); }
                @Override public void progress(long bytes, long total, long rate) {
                    String speed = rate == 0 ? null : rate > 1048576
                        ? String.format(Locale.ROOT, "%.2f MiB/s", rate / 1048576d)
                        : String.format(Locale.ROOT, "%.1f KiB/s", rate / 1024d);
                    emitProgress(id, "downloading", bytes * 100f / total, speed,
                        rate == 0 ? null : formatEta((total - bytes) / rate), bytes, total, null, null);
                }
            });
        } catch (Exception unavailable) {
            if (!activeProcessIds.containsKey(id)) throw new YoutubeDL.CanceledException();
            return null;
        } finally {
            transfers.remove(id);
        }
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

            final long[] lastKnown = new long[]{0L, 0L}; // downloadedBytes, totalBytes
            final long[] lastEmitAt = new long[]{0L};
            final String[] lastStatus = new String[]{""};
            Function3<Float, Long, String, Unit> callback = (progress, etaSeconds, line) -> {
                float pct = progress != null ? Math.max(0f, Math.min(100f, progress)) : 0f;
                String speed = null;
                String eta = (etaSeconds != null && etaSeconds >= 0) ? formatEta(etaSeconds) : null;
                Long dlBytes = null;
                Long totBytes = null;

                if (line != null) {
                    ParsedLine parsed = parseProgressLine(line);
                    if (parsed != null) {
                        pct = Math.max(pct, parsed.progress);
                        if (parsed.speed != null) speed = parsed.speed;
                        if (parsed.eta != null) eta = parsed.eta;
                        if (parsed.downloadedBytes != null) {
                            dlBytes = parsed.downloadedBytes;
                            lastKnown[0] = dlBytes;
                        }
                        if (parsed.totalBytes != null) {
                            totBytes = parsed.totalBytes;
                            lastKnown[1] = totBytes;
                        }
                    }
                }
                if (dlBytes == null && lastKnown[0] > 0) dlBytes = lastKnown[0];
                if (totBytes == null && lastKnown[1] > 0) totBytes = lastKnown[1];

                String status = (line != null && (line.contains("[Merger]") || line.contains("[ExtractAudio]") || line.contains("[EmbedThumbnail]")))
                        ? "merging"
                        : (pct >= 99.5f ? "merging" : "downloading");

                // Throttle WebView bridge emits to ~4/sec so high-speed downloads never lag the UI.
                long now = System.currentTimeMillis();
                boolean statusChanged = !status.equals(lastStatus[0]);
                if (statusChanged || now - lastEmitAt[0] >= 250L || pct >= 100f) {
                    lastEmitAt[0] = now;
                    lastStatus[0] = status;
                    emitProgress(id, status, pct, speed, eta, dlBytes, totBytes, null, null);
                }
                return Unit.INSTANCE;
            };

            try {
                if (!activeProcessIds.containsKey(id)) throw new YoutubeDL.CanceledException();
                File info = preparedInfo(url);
                try {
                    File direct = info != null && "video".equals(kind) && "mp4".equals(container) && !embedSubtitles
                        ? tryDirect(id, url, formatId, workDir) : null;
                    if (!activeProcessIds.containsKey(id)) throw new YoutubeDL.CanceledException();
                    if (direct == null) {
                        YoutubeDLRequest req = buildDownloadRequest(
                                url, workDir, kind, formatId, container, fragments,
                                embedMetadata, embedSubtitles, subtitleLang, false, info
                        );
                        warm.execute(getContext(), req, pid1, callback);
                    } else if (embedMetadata && ffmpegReady) {
                        emitProgress(id, "merging", 100f, null, null, direct.length(), direct.length(), null, null);
                        // Only tag the completed file. Never fetch another copy for metadata.
                        YoutubeDLRequest tag = new YoutubeDLRequest(java.util.Collections.emptyList());
                        tag.addOption("--load-info-json", info.getAbsolutePath());
                        tag.addOption("--no-overwrites");
                        tag.addOption("--no-playlist");
                        tag.addOption("--no-warnings");
                        tag.addOption("--embed-metadata");
                        tag.addOption("-f", buildVideoSelector(formatId, container));
                        tag.addOption("-o", direct.getAbsolutePath().replace("%", "%%"));
                        try {
                            warm.execute(getContext(), tag, pid1, callback);
                        } catch (YoutubeDL.CanceledException e) {
                            throw e;
                        } catch (Exception e) {
                            if (!direct.isFile() || direct.length() == 0) throw e;
                        }
                    }
                } catch (YoutubeDL.CanceledException cancelled) {
                    throw cancelled;
                } catch (Exception error) {
                    if (info == null || !activeProcessIds.containsKey(id)) throw error;
                    // Expired CDN URL. Re-inspect once, retaining the chosen quality.
                    inspections.remove(url);
                    File refreshed = null;
                    if (PlayerSources.supports(url)) {
                        remember(url, inspectMedia(url, false));
                        refreshed = preparedInfo(url);
                    }
                    try {
                        if (!activeProcessIds.containsKey(id)) return;
                        YoutubeDLRequest fresh = buildDownloadRequest(url, workDir, kind, formatId,
                                container, fragments, embedMetadata, embedSubtitles, subtitleLang, false, refreshed);
                        YoutubeDL.getInstance().execute(fresh, pid1, callback);
                    } finally {
                        if (refreshed != null) refreshed.delete();
                    }
                } finally {
                    if (info != null) info.delete();
                }
            } catch (YoutubeDL.CanceledException e) {
                throw e;
            } catch (Exception firstErr) {
                if (!activeProcessIds.containsKey(id)) return;
                File producedAlready = findLargestMediaFile(workDir);
                if (producedAlready == null) {
                    activeProcessIds.put(id, pid2);
                    YoutubeDLRequest fallback = buildDownloadRequest(
                            url, workDir, kind, "best", container, Math.min(8, fragments),
                            false, false, subtitleLang, true, null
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

            if (!activeProcessIds.containsKey(id)) throw new YoutubeDL.CanceledException();
            File produced = findLargestMediaFile(workDir);
            if (produced == null) {
                emitProgress(id, "failed", 0, null, null, null, null, null, "Download finished but output file was not found.");
                return;
            }

            long size = produced.length();
            String savedUri = saveToPublicMedia(produced, "video".equals(kind));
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
            boolean relaxedFallback,
            File info
    ) {
        YoutubeDLRequest req = info == null ? new YoutubeDLRequest(url)
                : new YoutubeDLRequest(java.util.Collections.emptyList());
        if (info != null) req.addOption("--load-info-json", info.getAbsolutePath());
        req.addOption("--newline");
        req.addOption("--progress");
        req.addOption("--no-warnings");
        req.addOption("--no-mtime");
        req.addOption("--no-playlist");
        req.addOption("--continue");
        req.addOption("--geo-bypass");
        req.addOption("--socket-timeout", "20");
        req.addOption("--concurrent-fragments", String.valueOf(Math.max(1, Math.min(16, fragments))));
        req.addOption("--retries", "15");
        req.addOption("--fragment-retries", "15");
        req.addOption("--file-access-retries", "5");
        req.addOption("--retry-sleep", "1");
        req.addOption("--progress-template",
                "download:MOMO|%(progress._percent_str)s|%(progress._speed_str)s|%(progress._eta_str)s|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s");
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
            String n = f.getName().toLowerCase(Locale.ROOT);
            if (f.isFile() && !n.matches(".*\\.temp\\.(mp4|mkv|webm|mov|flv|ts|mp3|m4a|flac|opus|wav)$") && f.length() > 0 && !n.endsWith(".part") && !n.endsWith(".ytdl") && !n.endsWith(".temp")) {
                if (best == null || f.length() > best.length()) {
                    best = f;
                }
            }
        }
        return best;
    }

    private String saveToPublicMedia(File source, boolean isVideo) throws Exception {
        String name = source.getName().replaceAll("[^a-zA-Z0-9._()\\- \\[\\]]", "_");
        if (name.isEmpty()) name = isVideo ? "momo-video.mp4" : "momo-audio.mp3";
        String mime = guessMimeType(name);

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            ContentResolver resolver = getContext().getContentResolver();
            Uri uri = null;

            // Prefer Movies/MOMO via MediaStore.Video so downloaded videos immediately appear in Gallery + Photos + Files.
            if (isVideo && mime.startsWith("video/")) {
                try {
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.Video.Media.DISPLAY_NAME, name);
                    values.put(MediaStore.Video.Media.MIME_TYPE, mime);
                    values.put(MediaStore.Video.Media.RELATIVE_PATH, Environment.DIRECTORY_MOVIES + "/MOMO");
                    values.put(MediaStore.Video.Media.IS_PENDING, 1);
                    uri = resolver.insert(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, values);
                } catch (Exception ignored) {
                    uri = null;
                }
            }

            if (uri == null) {
                try {
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.Downloads.DISPLAY_NAME, name);
                    values.put(MediaStore.Downloads.MIME_TYPE, mime);
                    values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/MOMO");
                    values.put(MediaStore.Downloads.IS_PENDING, 1);
                    uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                } catch (Exception ignored) {
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.Downloads.DISPLAY_NAME, name);
                    values.put(MediaStore.Downloads.MIME_TYPE, "application/octet-stream");
                    values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/MOMO");
                    values.put(MediaStore.Downloads.IS_PENDING, 1);
                    uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                }
            }

            if (uri == null) {
                throw new IllegalStateException("Could not save file to device storage.");
            }
            try (InputStream in = new FileInputStream(source);
                 OutputStream out = resolver.openOutputStream(uri)) {
                if (out == null) throw new IllegalStateException("Could not open output stream.");
                copyStream(in, out);
            }
            ContentValues done = new ContentValues();
            done.put(MediaStore.MediaColumns.IS_PENDING, 0);
            resolver.update(uri, done, null, null);
            return uri.toString();
        } else {
            String dirType = isVideo ? Environment.DIRECTORY_MOVIES : Environment.DIRECTORY_DOWNLOADS;
            File targetDir = new File(Environment.getExternalStoragePublicDirectory(dirType), "MOMO");
            if (!targetDir.exists() && !targetDir.mkdirs()) {
                throw new IllegalStateException("Could not create MOMO folder.");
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
    public void downloadAndInstallUpdate(PluginCall call) {
        String urlStr = call.getString("url", "");
        String expectedSha = call.getString("expectedSha256", "");
        String version = call.getString("version", "latest");

        if (urlStr == null || !urlStr.startsWith(TRUSTED_RELEASE_PREFIX) || !urlStr.endsWith(".apk")) {
            call.reject("Blocked untrusted update URL.");
            return;
        }
        if (expectedSha == null || !expectedSha.matches("^[a-fA-F0-9]{64}$")) {
            call.reject("Missing valid SHA-256 verification hash.");
            return;
        }

        executor.execute(() -> {
            File updateDir = new File(getContext().getCacheDir(), "updates");
            File apkFile = new File(updateDir, "momo-update-" + sanitizeId(version) + ".apk");
            HttpURLConnection conn = null;
            try {
                if (!updateDir.exists() && !updateDir.mkdirs()) {
                    call.reject("Could not create update cache folder.");
                    return;
                }
                URL currentUrl = new URL(urlStr);
                int redirects = 0;
                while (true) {
                    if (!"https".equalsIgnoreCase(currentUrl.getProtocol())) {
                        call.reject("Update aborted: non-HTTPS redirect blocked.");
                        return;
                    }
                    conn = (HttpURLConnection) currentUrl.openConnection();
                    conn.setInstanceFollowRedirects(false);
                    conn.setConnectTimeout(15000);
                    conn.setReadTimeout(30000);
                    conn.setRequestProperty("User-Agent", "MOMO-Updater/1.3");
                    int code = conn.getResponseCode();
                    if (code >= 300 && code < 400) {
                        String loc = conn.getHeaderField("Location");
                        conn.disconnect();
                        if (loc == null || ++redirects > 5) {
                            call.reject("Too many redirects downloading update.");
                            return;
                        }
                        currentUrl = new URL(loc);
                        continue;
                    }
                    if (code < 200 || code >= 300) {
                        call.reject("Update download failed (HTTP " + code + ").");
                        return;
                    }
                    break;
                }

                MessageDigest digest = MessageDigest.getInstance("SHA-256");
                long total = 0L;
                try (InputStream in = new BufferedInputStream(conn.getInputStream());
                     OutputStream out = new FileOutputStream(apkFile)) {
                    byte[] buf = new byte[16384];
                    int n;
                    while ((n = in.read(buf)) != -1) {
                        total += n;
                        if (total > MAX_UPDATE_APK_BYTES) {
                            throw new SecurityException("Update APK exceeded safe size limit.");
                        }
                        digest.update(buf, 0, n);
                        out.write(buf, 0, n);
                    }
                    out.flush();
                }

                byte[] actualBytes = digest.digest();
                byte[] expectedBytes = hexToBytes(expectedSha.toLowerCase(Locale.ROOT));
                if (!MessageDigest.isEqual(actualBytes, expectedBytes)) {
                    //noinspection ResultOfMethodCallIgnored
                    apkFile.delete();
                    call.reject("Security check failed: APK SHA-256 mismatch.");
                    return;
                }

                Uri apkUri = FileProvider.getUriForFile(
                        getContext(),
                        getContext().getPackageName() + ".fileprovider",
                        apkFile
                );
                Intent install = new Intent(Intent.ACTION_VIEW);
                install.setDataAndType(apkUri, "application/vnd.android.package-archive");
                install.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
                getContext().startActivity(install);

                JSObject res = new JSObject();
                res.put("installed", true);
                call.resolve(res);
            } catch (Exception e) {
                //noinspection ResultOfMethodCallIgnored
                if (apkFile.exists()) apkFile.delete();
                call.reject("Update failed: " + safeMessage(e));
            } finally {
                if (conn != null) conn.disconnect();
            }
        });
    }

    @PluginMethod
    public void cancelDownload(PluginCall call) {
        String id = call.getString("id", "");
        if (id != null && !id.isEmpty()) {
            String activePid = activeProcessIds.remove(id);
            DirectMp4 transfer = transfers.get(id);
            if (transfer != null) executor.execute(transfer::cancel);
            for (String pid : new String[]{activePid, sanitizeId(id), sanitizeId(id) + "_fb"}) {
                if (pid == null) continue;
                warm.cancel(pid);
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
        call.reject("Feeds removed in MOMO v1.3.");
    }

    private static class ParsedLine {
        final float progress;
        final String speed;
        final String eta;
        final Long downloadedBytes;
        final Long totalBytes;

        ParsedLine(float progress, String speed, String eta, Long downloadedBytes, Long totalBytes) {
            this.progress = progress;
            this.speed = speed;
            this.eta = eta;
            this.downloadedBytes = downloadedBytes;
            this.totalBytes = totalBytes;
        }
    }

    private static ParsedLine parseProgressLine(String line) {
        String trimmed = line.trim();
        if (trimmed.startsWith("MOMO|")) {
            String[] parts = trimmed.substring(5).split("\\|", -1);
            if (parts.length >= 6) {
                try {
                    float pct = Float.parseFloat(parts[0].trim().replace("%", ""));
                    pct = Math.max(0f, Math.min(100f, pct));
                    String speed = cleanMetric(parts[1]);
                    String eta = cleanMetric(parts[2]);
                    Long dl = parseLongSafe(parts[3]);
                    Long tot = parseLongSafe(parts[4]);
                    if (tot == null) tot = parseLongSafe(parts[5]);
                    return new ParsedLine(pct, speed, eta, dl, tot);
                } catch (Exception ignored) {
                }
            }
        }
        Matcher m = RAW_PROGRESS_PATTERN.matcher(trimmed);
        if (m.find()) {
            try {
                float pct = Float.parseFloat(m.group(1));
                double totVal = Double.parseDouble(m.group(2));
                String unit = m.group(3);
                long totBytes = toBytes(totVal, unit);
                long dlBytes = Math.round(totBytes * (pct / 100.0));
                String speed = m.group(4) != null ? m.group(4).trim() : null;
                String eta = m.group(5) != null ? m.group(5).trim() : null;
                return new ParsedLine(Math.max(0f, Math.min(100f, pct)), speed, eta, dlBytes, totBytes);
            } catch (Exception ignored) {
            }
        }
        return null;
    }

    private static long toBytes(double value, String unit) {
        String u = unit.toUpperCase(Locale.ROOT);
        double mult = 1;
        if (u.startsWith("K")) mult = u.contains("I") ? 1024d : 1000d;
        else if (u.startsWith("M")) mult = u.contains("I") ? 1024d * 1024d : 1e6;
        else if (u.startsWith("G")) mult = u.contains("I") ? 1024d * 1024d * 1024d : 1e9;
        else if (u.startsWith("T")) mult = u.contains("I") ? Math.pow(1024d, 4) : 1e12;
        return Math.round(value * mult);
    }

    private static Long parseLongSafe(String raw) {
        try {
            String t = raw.trim();
            if (t.isEmpty() || t.equals("NA") || t.equals("None")) return null;
            return Long.parseLong(t);
        } catch (Exception e) {
            return null;
        }
    }

    private static String cleanMetric(String raw) {
        String t = raw == null ? "" : raw.trim();
        if (t.isEmpty() || t.equals("NA") || t.equals("Unknown") || t.equals("None")) return null;
        return t;
    }

    private static byte[] hexToBytes(String hex) {
        int len = hex.length();
        byte[] data = new byte[len / 2];
        for (int i = 0; i < len; i += 2) {
            data[i / 2] = (byte) ((Character.digit(hex.charAt(i), 16) << 4)
                    + Character.digit(hex.charAt(i + 1), 16));
        }
        return data;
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
            ext = filename.substring(dot + 1).toLowerCase(Locale.ROOT);
        }
        String mapped = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
        return mapped != null ? mapped : "*/*";
    }

    private static String formatEta(long seconds) {
        long h = seconds / 3600;
        long m = (seconds % 3600) / 60;
        long s = seconds % 60;
        if (h > 0) return String.format(Locale.ROOT, "%d:%02d:%02d", h, m, s);
        return String.format(Locale.ROOT, "%02d:%02d", m, s);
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
