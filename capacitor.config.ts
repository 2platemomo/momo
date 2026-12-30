import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.twoplatemomo.momo',
  appName: 'MOMO',
  webDir: 'dist',
  server: {
    androidScheme: 'https',
    iosScheme: 'capacitor',
    // Keep the WebView locked to local bundled assets only; external links open in system browser.
    allowNavigation: [],
  },
  android: {
    allowMixedContent: false,
    webContentsDebuggingEnabled: false,
    captureInput: true,
    backgroundColor: '#F5F3EE',
  },
  ios: {
    contentInset: 'automatic',
    backgroundColor: '#F5F3EE',
    allowsLinkPreview: false,
  },
};

export default config;
