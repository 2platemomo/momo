package com.twoplatemomo.momo;

import android.content.Context;
import android.os.Handler;
import android.os.Looper;

import com.yausername.youtubedl_android.YoutubeDL;
import com.yausername.youtubedl_android.YoutubeDLException;
import com.yausername.youtubedl_android.YoutubeDLRequest;
import org.json.JSONArray;

import java.io.BufferedReader;
import java.io.File;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Map;
import java.util.Scanner;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.Executor;
import kotlin.Unit;
import kotlin.jvm.functions.Function3;

/** At most one idle, single-use interpreter. Normal library execution stays available. */
final class WarmEngine {
    private final Executor pool;
    private final Handler timer = new Handler(Looper.getMainLooper());
    private final Map<String, Process> active = new ConcurrentHashMap<>();
    private boolean preparing;
    private int generation;
    private Slot idle;
    private volatile File engine;
    private boolean closed;
    private static boolean cleaned;

    // The library replaces its zip in-place during updates. Every interpreter
    // needs a stable path for lazy imports throughout its entire lifetime.
    synchronized void snapshot(Context ctx) {
        File source = new File(ctx.getNoBackupFilesDir(), "youtubedl-android/yt-dlp/yt-dlp");
        File dir = new File(ctx.getCacheDir(), "momo-engines");
        if (!dir.isDirectory() && !dir.mkdirs()) return;
        synchronized (WarmEngine.class) {
            if (!cleaned) {
                File[] old = dir.listFiles((d, name) -> name.startsWith("worker-") && name.endsWith(".zip"));
                if (old != null) for (File item : old) item.delete();
                cleaned = true;
            }
        }
        File target = null;
        try {
            target = File.createTempFile("worker-", ".zip", dir);
            try (InputStream input = new java.io.FileInputStream(source);
                 OutputStream output = new java.io.FileOutputStream(target)) {
                byte[] buffer = new byte[65536];
                int n;
                while ((n = input.read(buffer)) != -1) output.write(buffer, 0, n);
            }
            // yt-dlp is a Python executable zip with a shebang prefix, which
            // Android's ZipFile parser can reject even though zipimport works.
            if (target.length() == 0 || target.length() != source.length())
                throw new java.io.IOException("Incomplete engine snapshot");
            engine = target;
            reset();
        } catch (Exception e) {
            if (target != null) target.delete();
        }
    }
    synchronized void close() {
        closed = true;
        reset();
    }

    private static final class Slot {
        final Process process;
        final BufferedReader lines;
        final String bin;
        Slot(Process process, String bin) {
            this.process = process;
            this.bin = bin;
            lines = new BufferedReader(new InputStreamReader(process.getInputStream(), StandardCharsets.UTF_8));
        }
        void close() {
            process.destroy();
            try { lines.close(); } catch (Exception ignored) { }
        }
    }

    WarmEngine(Executor pool) { this.pool = pool; }

    synchronized void prepare(Context ctx) {
        if (closed || idle != null || preparing) return;
        preparing = true;
        int version = generation;
        pool.execute(() -> {
            Slot slot = null;
            try {
                slot = launch(ctx);
                Slot current = slot;
                Runnable timeout = current.process::destroy;
                timer.postDelayed(timeout, 20000);
                boolean ready;
                try {
                    ready = "MOMO_READY".equals(current.lines.readLine());
                } finally {
                    timer.removeCallbacks(timeout);
                }
                synchronized (this) {
                    if (!ready || generation != version) return;
                    idle = slot;
                    slot = null;
                    timer.postDelayed(() -> expire(current), 120000);
                }
            } catch (Exception ignored) {
                // A changed package layout or binary simply disables warm starts.
            } finally {
                if (slot != null) slot.close();
                synchronized (this) {
                    preparing = false;
                    notifyAll();
                    if (generation != version) prepare(ctx);
                }
            }
        });
    }

    private synchronized void expire(Slot slot) {
        if (idle == slot) { idle = null; pool.execute(slot::close); }
    }

    synchronized void reset() {
        generation++;
        if (idle != null) expire(idle);
    }

    void cancel(String id) {
        Process process = active.remove(id);
        if (process != null) process.destroy();
    }

    private Slot launch(Context ctx) throws Exception {
        String root = new File(ctx.getNoBackupFilesDir(), "youtubedl-android").getAbsolutePath();
        String bin = ctx.getApplicationInfo().nativeLibraryDir;
        File engine = this.engine;
        if (engine == null || !engine.exists()) engine = new File(root, "yt-dlp/yt-dlp");
        if (!engine.isFile()) throw new java.io.IOException("Engine not ready");
        String script;
        try (InputStream in = ctx.getResources().openRawResource(R.raw.momo_warm);
             Scanner scanner = new Scanner(in, "UTF-8")) {
            script = scanner.useDelimiter("\\A").next();
        }
        ProcessBuilder pb = new ProcessBuilder(bin + "/libpython.so", "-u", "-c", script, engine.getAbsolutePath());
        pb.redirectErrorStream(true);
        Map<String, String> env = pb.environment();
        String packages = root + "/packages/";
        String home = packages + "python/usr";
        env.put("PYTHONHOME", home);
        env.put("HOME", home);
        env.put("TMPDIR", ctx.getCacheDir().getAbsolutePath());
        env.put("SSL_CERT_FILE", home + "/etc/tls/cert.pem");
        env.put("LD_LIBRARY_PATH", home + "/lib:" + packages + "ffmpeg/usr/lib:" + packages + "aria2c/usr/lib");
        env.put("PATH", env.get("PATH") + ":" + bin);
        return new Slot(pb.start(), bin);
    }

    String execute(Context ctx, YoutubeDLRequest req, String pid,
                   Function3<Float, Long, String, Unit> callback) throws Exception {
        req.addOption("--cache-dir", new File(ctx.getCacheDir(), "extractors").getAbsolutePath());
        Slot slot;
        synchronized (this) {
            if (preparing && idle == null) wait(3000);
            slot = idle;
            idle = null;
        }
        if (slot == null) {
            try {
                slot = launch(ctx);
            } catch (Exception unavailable) {
                return YoutubeDL.getInstance().execute(req, pid, callback).getOut();
            }
        }
        active.put(pid, slot.process);
        try {
            ArrayList<String> args = new ArrayList<>();
            Collections.addAll(args, "--ignore-config", "--js-runtimes", "quickjs:" + slot.bin + "/libqjs.so",
                    "--ffmpeg-location", slot.bin + "/libffmpeg.so");
            args.addAll(req.buildCommand());
            try (OutputStream stdin = slot.process.getOutputStream()) {
                stdin.write((new JSONArray(args).toString() + "\n").getBytes(StandardCharsets.UTF_8));
            }
            String json = null, error = "Media extraction failed.";
            boolean replenished = false;
            String line;
            while ((line = slot.lines.readLine()) != null) {
                if (line.equals("MOMO_READY")) continue;
                if (callback == null && line.startsWith("{")) json = line;
                if (line.startsWith("ERROR:")) error = line;
                if (callback != null) {
                    callback.invoke(0f, -1L, line);
                    if (!replenished && line.startsWith("MOMO|")) {
                        replenished = true;
                        prepare(ctx);
                    }
                }
            }
            int code = slot.process.waitFor();
            if (code != 0 || (callback == null && json == null)) {
                if (callback == null && error.equals("Media extraction failed.") && active.containsKey(pid))
                    return YoutubeDL.getInstance().execute(req, pid, null).getOut();
                throw new YoutubeDLException(error);
            }
            return json;
        } finally {
            boolean cancelled = active.remove(pid) == null;
            slot.close();
            prepare(ctx);
            if (cancelled) throw new YoutubeDL.CanceledException();
        }
    }
}
