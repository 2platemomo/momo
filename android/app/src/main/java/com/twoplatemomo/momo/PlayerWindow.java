package com.twoplatemomo.momo;

import android.app.Activity;
import android.app.Dialog;
import android.graphics.Color;
import android.view.ViewGroup;
import android.view.Window;
import android.webkit.WebResourceRequest;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.webkit.WebSettings;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.net.URI;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/** User-opened public player. No JS bridge, cookie export or injected scripts. */
final class PlayerWindow {
    interface Result {
        void selected(String media, String referer, String userAgent, String title);
        void closed();
    }

    static boolean safe(String raw) {
        try {
            URI u = URI.create(raw);
            String h = u.getHost();
            if (!"https".equalsIgnoreCase(u.getScheme()) || u.getUserInfo() != null ||
                    (u.getPort() != -1 && u.getPort() != 443) || h == null || raw.length() > 4096) return false;
            h = h.toLowerCase(Locale.ROOT);
            return h.matches("[a-z0-9.-]+\\.[a-z]{2,}") && !h.endsWith(".local") &&
                    !h.endsWith(".localhost") && !h.endsWith(".internal");
        } catch (Exception e) { return false; }
    }

    static boolean media(String url) {
        if (!safe(url)) return false;
        String path = URI.create(url).getPath().toLowerCase(Locale.ROOT);
        return !path.contains("preview") && !path.contains("trailer") && !path.contains("/ads/") &&
                (path.endsWith(".mp4") || path.endsWith(".m3u8") || path.endsWith(".webm"));
    }

    static void show(Activity activity, String page, Result result) {
        if (!safe(page) || activity.isFinishing()) { result.closed(); return; }
        Dialog dialog = new Dialog(activity, android.R.style.Theme_Material_Light_NoActionBar);
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE);
        LinearLayout layout = new LinearLayout(activity);
        layout.setOrientation(LinearLayout.VERTICAL);
        TextView text = new TextView(activity);
        text.setTextColor(Color.DKGRAY);
        text.setPadding(22, 18, 22, 16);
        text.setText(URI.create(page).getHost() + " · Play a public video to detect sources. Don't sign in.");
        layout.addView(text);
        WebView web = new WebView(activity);
        layout.addView(web, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1));
        LinearLayout row = new LinearLayout(activity);
        Button back = new Button(activity), use = new Button(activity);
        back.setText("Close");
        use.setText("Waiting for video");
        use.setEnabled(false);
        row.addView(back);
        row.addView(use, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1));
        layout.addView(row);
        List<String> links = new ArrayList<>(), refs = new ArrayList<>();
        boolean[] picked = {false};
        WebSettings settings = web.getSettings();
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(true);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                String target = request.getUrl().toString();
                return !safe(target) || (request.isForMainFrame() &&
                        !URI.create(page).getHost().equalsIgnoreCase(URI.create(target).getHost()));
            }
            @Override public android.webkit.WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest req) {
                String url = req.getUrl().toString();
                if ("GET".equals(req.getMethod()) && media(url)) {
                    String ref = req.getRequestHeaders().get("Referer");
                    activity.runOnUiThread(() -> {
                        if (!dialog.isShowing() || links.contains(url) || links.size() >= 12) return;
                        links.add(url);
                        refs.add(safe(ref) ? ref : page);
                        use.setText("Choose source (" + links.size() + ")");
                        use.setEnabled(true);
                    });
                }
                return null;
            }
        });
        back.setOnClickListener(v -> dialog.dismiss());
        use.setOnClickListener(v -> {
            String[] labels = new String[links.size()];
            for (int i = 0; i < labels.length; i++) {
                URI u = URI.create(links.get(i));
                String name = u.getPath().substring(u.getPath().lastIndexOf('/') + 1);
                labels[i] = u.getHost() + "\n" + name.substring(Math.max(0, name.length() - 42));
            }
            new android.app.AlertDialog.Builder(activity).setTitle("Inspect video source")
                .setItems(labels, (d, i) -> {
                    picked[0] = true;
                    result.selected(links.get(i), refs.get(i), settings.getUserAgentString(), web.getTitle());
                    dialog.dismiss();
                }).show();
        });
        dialog.setOnDismissListener(d -> {
            web.stopLoading();
            layout.removeView(web);
            web.destroy();
            if (!picked[0]) result.closed();
        });
        dialog.setContentView(layout);
        dialog.show();
        web.loadUrl(page);
    }
}
