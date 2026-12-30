package com.twoplatemomo.momo;

import java.net.URI;
import java.util.Locale;
import org.json.JSONObject;
import org.json.JSONArray;

final class YoutubeFast {
    static boolean supports(String url) {
        String host = URI.create(url).getHost().toLowerCase(Locale.ROOT);
        return host.equals("youtu.be") || host.equals("youtube.com") || host.endsWith(".youtube.com");
    }

    static boolean usable(String json) throws Exception {
        JSONObject data = new JSONObject(json);
        JSONArray list = data.optJSONArray("formats");
        if (list == null || data.optBoolean("is_live")) return false;
        boolean video = false, audio = false;
        for (int i = 0; i < list.length(); i++) {
            JSONObject f = list.getJSONObject(i);
            if (f.optBoolean("has_drm") || !f.optString("url").startsWith("https://")) continue;
            if (!"none".equals(f.optString("vcodec","none")) && f.optInt("height") >= 720) video = true;
            if (!"none".equals(f.optString("acodec","none"))) audio = true;
        }
        return video && audio;
    }
}
