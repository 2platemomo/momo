package com.twoplatemomo.momo;

import org.json.JSONObject;
import org.jsoup.Jsoup;
import java.net.URI;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

final class PublicManifest {
    private static final Pattern VIMEO = Pattern.compile("^/(?:video/)?([0-9]+)/?$");
    private static final Pattern DAILY = Pattern.compile("^/video/([a-zA-Z0-9]+)(?:_[^/]*)?/?$");

    static String endpoint(String page) {
        URI uri = URI.create(page);
        String host = uri.getHost();
        Matcher m = VIMEO.matcher(uri.getPath());
        if (("vimeo.com".equals(host) || "www.vimeo.com".equals(host) || "player.vimeo.com".equals(host)) && m.matches())
            return "https://player.vimeo.com/video/" + m.group(1) + "/config";
        m = DAILY.matcher(uri.getPath());
        if (("www.dailymotion.com".equals(host) || "dailymotion.com".equals(host)) && m.matches())
            return "https://www.dailymotion.com/player/metadata/video/" + m.group(1);
        return null;
    }

    static String[] read(String url, JSONObject data) throws Exception {
        String media, title;
        if (url.startsWith("https://player.vimeo.com/")) {
            JSONObject hls = data.getJSONObject("request").getJSONObject("files").getJSONObject("hls");
            media = hls.getJSONObject("cdns").getJSONObject(hls.getString("default_cdn")).getString("url");
            title = data.getJSONObject("video").optString("title");
        } else {
            media = data.getJSONObject("qualities").getJSONArray("auto").getJSONObject(0).getString("url");
            title = data.optString("title");
        }
        if (!PlayerWindow.safe(media)) return null;
        return new String[]{media, title};
    }

    static String[] lookup(String page) throws Exception {
        String url = endpoint(page);
        if (url == null) return null;
        String body = Jsoup.connect(url).ignoreContentType(true).userAgent(PlayerSources.UA)
            .timeout(4500).maxBodySize(1_000_000).execute().body();
        return read(url, new JSONObject(body));
    }
}
