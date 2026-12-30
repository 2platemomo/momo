package com.twoplatemomo.momo;

import org.json.JSONObject;
import org.jsoup.Jsoup;
import org.junit.Test;
import org.junit.Rule;
import org.junit.rules.TemporaryFolder;

import java.io.*;
import java.net.*;
import java.nio.file.Files;
import java.util.Arrays;
import java.util.concurrent.atomic.AtomicInteger;

import static org.junit.Assert.*;

public class SpeedTest {
    @Rule public TemporaryFolder folder = new TemporaryFolder();
    private static final String SITE = "https://www.eporner.com/video-sample/";
    private JSONObject sample() throws Exception {
        String html = "<video><source label='1080p' src='/h.mp4'><source label='720p' src='/m.mp4'></video>";
        return new JSONObject(PlayerSources.parse(SITE, Jsoup.parse(html, SITE), null));
    }

    @Test public void quickSelectionMustIncludeHdAndAudio() throws Exception {
        String json = "{formats:[{url:'https://example.org/v',height:1080,vcodec:'avc1'},{url:'https://example.org/a',acodec:'aac'}]}";
        assertTrue(YoutubeFast.supports("https://youtu.be/test"));
        assertFalse(YoutubeFast.supports("https://youtube.com.example.org/test"));
        assertTrue(YoutubeFast.usable(json));
        assertFalse(YoutubeFast.usable(json.replace("1080","360")));
        assertFalse(YoutubeFast.usable(json.replace("aac","none")));
    }

    @Test public void selectedResolution() throws Exception {
        assertEquals(1080, DirectMp4.select(sample(), "best").getInt("height"));
        assertEquals(720, DirectMp4.select(sample(), "height:720").getInt("height"));
        assertNull(DirectMp4.select(sample(), "height:360"));
        assertNull(DirectMp4.select(sample().put("momo_progressive", false), "best"));
    }

    @Test public void playerSourceLimits() {
        assertTrue(PlayerSources.supports("https://tv.leakporner.com/sample/"));
        assertTrue(PlayerWindow.media("https://cdn.example.com/video.m3u8?token=abc"));
        assertFalse(PlayerWindow.media("https://cdn.example.com/preview.mp4"));
        assertFalse(PlayerWindow.media("http://cdn.example.com/file.mp4"));
        assertFalse(PlayerWindow.media("https://127.0.0.1/file.mp4"));
        assertFalse(PlayerWindow.media("https://name:key@example.com/file.mp4"));
        assertFalse(PlayerWindow.media("https://localhost/file.mp4"));
        assertFalse(PlayerWindow.media("file:///data/file.mp4"));
    }

    @Test public void publicManifestOnly() throws Exception {
        assertNull(PublicManifest.endpoint("https://vimeo.com.other.com/123"));
        assertNull(PublicManifest.endpoint("https://vimeo.com/123/private"));
        String ep = PublicManifest.endpoint("https://vimeo.com/123");
        assertEquals("https://player.vimeo.com/video/123/config",ep);
        String json = "{request:{files:{hls:{default_cdn:'first',cdns:{first:{url:'https://cdn.example.org/movie.m3u8'}}}}},video:{title:'Demo'}}";
        assertEquals("Demo", PublicManifest.read(ep,new JSONObject(json))[1]);
    }

    private static class Response extends HttpURLConnection {
        final byte[] data;
        final int start;
        Response(URL url, byte[] data, int start) { super(url); this.data = data; this.start = start; }
        public boolean usingProxy() { return false; }
        public void connect() {}
        public void disconnect() {}
        public int getResponseCode() { return start == 0 ? 200 : 206; }
        public long getContentLengthLong() { return 64-start; }
        public String getHeaderField(String key) {
            if (key.equals("ETag")) return "\"file1\"";
            if (key.equals("Content-Range")) return "bytes " + start + "-63/64";
            return null;
        }
        public InputStream getInputStream() { return new ByteArrayInputStream(data); }
    }
    private final DirectMp4.Listener listener = new DirectMp4.Listener() {
        public boolean cancelled() { return false; }
        public void progress(long bytes,long total,long speed) { assertTrue(bytes <= total); }
    };
    private byte[] film() {
        byte[] data = new byte[64];
        System.arraycopy(new byte[]{'f','t','y','p'},0,data,4,4);
        data[63] = 42;
        return data;
    }

    @Test public void singleRequest() throws Exception {
        AtomicInteger count = new AtomicInteger();
        DirectMp4 transfer = new DirectMp4(url -> {
            count.incrementAndGet();
            assertEquals("/m.mp4",url.getPath());
            return new Response(url,film(),0);
        });
        File result = transfer.fetch(sample(),"height:720",folder.getRoot(),listener);
        assertArrayEquals(film(),Files.readAllBytes(result.toPath()));
        assertEquals(1,count.get());
    }

    @Test public void resumeDoesNotDuplicateBytes() throws Exception {
        AtomicInteger count = new AtomicInteger();
        DirectMp4 transfer = new DirectMp4(url -> count.incrementAndGet()==1
            ? new Response(url,Arrays.copyOf(film(),32),0)
            : new Response(url,Arrays.copyOfRange(film(),32,64),32) {
                @Override public InputStream getInputStream() {
                    assertEquals("bytes=32-",getRequestProperty("Range"));
                    assertEquals("\"file1\"",getRequestProperty("If-Range"));
                    return super.getInputStream();
                }
            });
        File result = transfer.fetch(sample(),"best",folder.getRoot(),listener);
        assertArrayEquals(film(),Files.readAllBytes(result.toPath()));
        assertEquals(2,count.get());
    }

    @Test public void rejectHtmlAndCancel() throws Exception {
        DirectMp4 transfer = new DirectMp4(url -> new Response(url,new byte[64],0));
        assertNull(transfer.fetch(sample(),"best",folder.getRoot(),listener));
        transfer.cancel();
        assertThrows(IOException.class, () -> transfer.fetch(sample(),"best",folder.getRoot(),listener));
        assertEquals(0,folder.getRoot().list().length);
    }
}
