import gamesData from '../../games/games.json';

export interface MomoGame {
  id: string;
  name: string;
  series: 'puzzle' | 'arcade';
  tagline: string;
  orientation: string;
  sizeMb: number;
  apkFile: string;
  apkReleaseUrl: string;
  webUrl: string;
  itchUrl: string;
  repoUrl: string;
  privacyUrl: string;
}

export const MOMO_GAMES: MomoGame[] = gamesData as MomoGame[];
