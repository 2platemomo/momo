package com.twoplatemomo.momo;

import org.json.JSONArray;
import org.json.JSONObject;
import org.jsoup.Connection;
import org.jsoup.Jsoup;
import org.jsoup.nodes.Document;
import org.jsoup.nodes.Element;

import java.net.URI;
import java.util.Locale;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Fast inspection of public player metadata. Never executes page scripts. */
final class PlayerSources {
    static final String UA = "Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
    private static final Pattern ID = Pattern.compile("^/(?:video-|hd-porn/|embed/)([a-zA-Z0-9_]+)");
    private static final Pattern HASH = Pattern.compile("\\bhash[\"']?\\s*[:=]\\s*[\"']([a-fA-F0-9]{32})[\"']");
    private static final Pattern HEIGHT = Pattern.compile("(?i)(?<!\\d)(\\d{3,4})(?:p|$)");
    private static final Pattern SOURCE = Pattern.compile(
        "(?i)\\b(?:video_(?:alt_)?url\\d*|file|contentUrl|videoSrc|src)[\"']?\\s*[:=]\\s*[\"']([^\"'\\s]{1,2048}\\.mp4(?:\\?[^\"'\\s]*)?)[\"']");
    private static String site(String url) {
        String host = URI.create(url).getHost();
        if (host == null) return "";
        return host.toLowerCase(Locale.ROOT).replaceFirst("^(www|m|tv)\\.", "");
    }

    static boolean supports(String url) {
        String host = site(url);
        return host.equals("eporner.com") || host.equals("pimpbunny.com") ||
                host.equals("leakporner.com") || host.equals("leakporner.net");
    }

    static class BrowserNeeded extends Exception { }

    static String inspect(String page) throws Exception {
        if (!supports(page)) return null;
        String secure = page.replaceFirst("(?i)^http:", "https:");
        Connection session = Jsoup.newSession().userAgent(UA).timeout(5500).maxBodySize(3_000_000);
        Document doc = session.newRequest().url(secure).get();
        if (!site(secure).equals(site(doc.location())) || !doc.location().startsWith("https://")) return null;
        if (doc.selectFirst("#kauvideo[data-post-id] .change-video") != null) {
            throw new BrowserNeeded();
        }
        JSONObject api = null;
        if (site(page).equals("eporner.com")) {
            String endpoint = endpoint(doc.location(), doc.html());
            if (endpoint != null) {
                try {
                    String body = session.newRequest().url(endpoint).referrer(doc.location())
                        .header("X-Requested-With", "XMLHttpRequest").header("Accept", "application/json")
                        .ignoreContentType(true).execute().body().trim();
                    if (body.startsWith("{")) api = new JSONObject(body);
                } catch (Exception ignored) {
                    // Some networks return an HTML interstitial in place of JSON.
                }
            }
        }
        return parse(page, doc, api);
    }

    static String endpoint(String url, String html) {
        Matcher id = ID.matcher(URI.create(url).getPath());
        Matcher hash = HASH.matcher(html);
        if (!id.find() || !hash.find()) return null;
        StringBuilder encoded = new StringBuilder();
        for (int i = 0; i < 32; i += 8) {
            encoded.append(Long.toString(Long.parseLong(hash.group(1).substring(i, i + 8), 16), 36));
        }
        return "https://www.eporner.com/xhr/video/" + id.group(1) + "?hash=" + encoded
                + "&device=generic&domain=www.eporner.com&fallback=false";
    }

    private static void add(Map<String,Integer> links, String src, String label) {
        if (src.length() > 2048) return;
        try {
            URI uri = URI.create(src);
            if (!"https".equalsIgnoreCase(uri.getScheme()) || uri.getUserInfo() != null ||
                    uri.getHost() == null || !uri.getHost().contains(".") ||
                    uri.getHost().matches("[0-9.]+") || uri.getHost().endsWith(".local")) return;
            String path = uri.getPath().toLowerCase(Locale.ROOT);
            if (!path.endsWith(".mp4") || path.contains("preview") || path.contains("trailer")) return;
            Matcher h = HEIGHT.matcher(label);
            int height = 0;
            if (h.find() || (h = HEIGHT.matcher(path)).find()) height = Integer.parseInt(h.group(1));
            links.put(src, Math.max(height, links.getOrDefault(src, 0)));
        } catch (IllegalArgumentException ignored) { }
    }

    static String parse(String page, Document doc, JSONObject api) throws Exception {
        Map<String,Integer> links = new LinkedHashMap<>();
        if (api != null && !api.optBoolean("available", true)) return null;
        JSONObject sources = api == null ? null : api.optJSONObject("sources");
        if (sources != null) {
            for (java.util.Iterator<String> it = sources.keys(); it.hasNext();) {
                JSONObject group = sources.optJSONObject(it.next());
                if (group == null) continue;
                for (java.util.Iterator<String> keys = group.keys(); keys.hasNext();) {
                    String label = keys.next();
                    JSONObject f = group.optJSONObject(label);
                    if (f != null) add(links, f.optString("src"), label);
                }
            }
        }
        if (links.isEmpty()) {
            for (Element el : doc.select("video[src], video source[src], meta[property^=og:video][content], a[download][href], a[href*=/download/]")) {
                String attr = el.hasAttr("src") ? "src" : el.hasAttr("content") ? "content" : "href";
                try {
                    String resolved = URI.create(doc.location()).resolve(el.attr(attr)).toString();
                    add(links, resolved, el.attr("label") + " " + el.text() + " " + el.attr("size"));
                } catch (IllegalArgumentException ignored) { }
            }
        }
        if (links.isEmpty()) {
            for (Element script : doc.select("script:not([src])")) {
                Matcher m = SOURCE.matcher(script.data().replace("\\/", "/").replace("\\u0026", "&"));
                while (m.find()) {
                    try {
                        add(links, URI.create(doc.location()).resolve(m.group(1)).toString(), "");
                    } catch (IllegalArgumentException ignored) { }
                }
            }
        }
        if (links.isEmpty()) return null;
        JSONArray formats = new JSONArray();
        JSONObject headers = new JSONObject().put("Referer", doc.location()).put("User-Agent", UA);
        for (Map.Entry<String,Integer> entry : links.entrySet()) {
            JSONObject f = new JSONObject().put("url", entry.getKey()).put("ext", "mp4")
                .put("protocol", "https").put("format_id", "mp4-" + formats.length()).put("http_headers", headers);
            if (entry.getValue() > 0) f.put("height", entry.getValue());
            formats.put(f);
        }
        String title = doc.select("meta[property=og:title]").attr("content");
        if (title.isEmpty()) title = doc.title();
        String host = site(page);
        return new JSONObject().put("id", Integer.toHexString(page.hashCode()))
            .put("title", title.isEmpty() ? host : title).put("webpage_url", page)
            .put("extractor", host)
            .put("thumbnail", doc.select("meta[property=og:image]").attr("abs:content"))
            .put("momo_progressive", true).put("formats", formats).toString();
    }
}
