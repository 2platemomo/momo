import { readFileSync, writeFileSync } from 'node:fs';
const files = [
  ['DM Sans', '@fontsource-variable/dm-sans/LICENSE'],
  ['Instrument Serif', '@fontsource/instrument-serif/LICENSE'],
  ['JetBrains Mono', '@fontsource/jetbrains-mono/LICENSE'],
  ['React', 'react/LICENSE'],
  ['React DOM', 'react-dom/LICENSE'],
  ['Scheduler', 'scheduler/LICENSE'],
  ['Lucide React', 'lucide-react/LICENSE'],
  ['Capacitor', '@capacitor/core/LICENSE'],
  ['Capacitor Browser', '@capacitor/browser/LICENSE'],
  ['Capacitor Clipboard', '@capacitor/clipboard/LICENSE'],
  ['Tauri API and plugins', '@tauri-apps/api/LICENSE-MIT'],
];
const notices = files.map(([name, path]) => name + '\n\n' + readFileSync('node_modules/' + path, 'utf8').trim().split('\n').map(line => line.trimEnd()).join('\n'));
writeFileSync('public/third-party-notices.txt', notices.join('\n\n----------------------------------------\n\n') + '\n');
