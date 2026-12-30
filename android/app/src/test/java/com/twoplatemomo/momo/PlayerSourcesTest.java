package com.twoplatemomo.momo;

import org.json.JSONObject;
import org.jsoup.Jsoup;
import org.junit.Test;

import static org.junit.Assert.*;

public class PlayerSourcesTest {
    @Test public void restrictSites() {
        assertTrue(PlayerSources.supports("https://www.eporner.com/video-123/"));
        assertFalse(PlayerSources.supports("https://eporner.com.other.com/"));
        assertFalse(PlayerSources.supports("https://example.com/?p=pimpbunny.com"));
    }

    @Test public void secureEndpoint() {
        String url = PlayerSources.endpoint("https://www.eporner.com/video-Sample123/test/",
                "hash: '0000000a0000000b0000000c0000000d'");
        assertTrue(url.startsWith("https://www.eporner.com/xhr/video/Sample123?hash=abcd&"));
        assertNull(PlayerSources.endpoint("https://www.eporner.com/video-Sample123/", "<meta name='x'>"));
    }

    @Test public void epornerFormats() throws Exception {
        String url = "https://www.eporner.com/video-Sample123/";
        JSONObject api = new JSONObject("{\"sources\":{\"mp4\":{\"1080p\":{\"src\":\"https://cdn.example.org/clip.mp4?key=123\"}}}}");
        JSONObject info = new JSONObject(PlayerSources.parse(url, Jsoup.parse("<title>Sample</title>",url),api));
        assertEquals("Sample", info.getString("title"));
        JSONObject format = info.getJSONArray("formats").getJSONObject(0);
        assertEquals(1080, format.getInt("height"));
        assertEquals(url, format.getJSONObject("http_headers").getString("Referer"));
        assertEquals("https://cdn.example.org/clip.mp4?key=123",format.getString("url"));
    }

    @Test public void htmlFallback() throws Exception {
        String url = "https://leakporner.com/video/123";
        String html = "<video><source src='/file.mp4' label='720p'></video><script>file:'https://cdn.example.org/preview.mp4'</script>";
        JSONObject info = new JSONObject(PlayerSources.parse(url,Jsoup.parse(html,url),null));
        assertEquals(1, info.getJSONArray("formats").length());
        assertEquals(720,info.getJSONArray("formats").getJSONObject(0).getInt("height"));
    }

    @Test public void escapedScript() throws Exception {
        String url = "https://pimpbunny.com/video/123";
        String html = "<script>var player = {video_url:'https:\\/\\/cdn.example.org\\/480p.mp4'}</script>";
        JSONObject info = new JSONObject(PlayerSources.parse(url,Jsoup.parse(html,url),null));
        assertEquals(480,info.getJSONArray("formats").getJSONObject(0).getInt("height"));
    }

    @Test public void noUnsafeOrUnavailableMedia() throws Exception {
        String url = "https://pimpbunny.com/video/123";
        String html = "<video src='http://example.org/a.mp4'></video><video src='https://u:p@example.org/a.mp4'></video>";
        assertNull(PlayerSources.parse(url,Jsoup.parse(html,url),null));
        assertNull(PlayerSources.parse(url,Jsoup.parse("<video src='/a.mp4'></video>",url),new JSONObject().put("available",false)));
    }
}
