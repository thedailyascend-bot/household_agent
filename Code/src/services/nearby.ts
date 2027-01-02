// What is near a place: stations, bus stands, hospitals, schools, markets, malls, metro and lakes around Ambattur.
// A fixed, hand-picked list (no lookups while chatting). Positions © OpenStreetMap contributors, ODbL
// (openstreetmap.org/copyright), read on 27 Dec 2026. Distances are in a straight line and rounded, so they are
// always said with "about", and they never give away the exact place of a house or a worker.
import type { Lang } from '../i18n.js';
import { areaOf } from './places.js';

export type SpotKind = 'station' | 'bus' | 'metro' | 'hospital' | 'school' | 'market' | 'mall' | 'lake';
export interface Spot { kind: SpotKind; en: string; ta: string; lat: number; lng: number; aka?: string[] }

const S = (kind: SpotKind, en: string, ta: string, lat: number, lng: number, aka?: string[]): Spot => ({ kind, en, ta, lat, lng, aka });
export const SPOTS: Spot[] = [
  S('station', 'Ambattur railway station', 'அம்பத்தூர் ரயில் நிலையம்', 13.1141, 80.1529),
  S('station', 'Pattaravakkam railway station', 'பட்டரவாக்கம் ரயில் நிலையம்', 13.1144, 80.1664),
  S('station', 'Korattur railway station', 'கொரட்டூர் ரயில் நிலையம்', 13.1131, 80.1842),
  S('station', 'Villivakkam railway station', 'வில்லிவாக்கம் ரயில் நிலையம்', 13.1103, 80.2092),
  S('station', 'Thirumullaivoyal railway station', 'திருமுல்லைவாயல் ரயில் நிலையம்', 13.1153, 80.1371),
  S('station', 'Annanur railway station', 'அன்னனூர் ரயில் நிலையம்', 13.1164, 80.1269),
  S('station', 'Avadi railway station', 'ஆவடி ரயில் நிலையம்', 13.1183, 80.1015),
  S('bus', 'Ambattur OT bus stand', 'அம்பத்தூர் ஓடி பேருந்து நிலையம்', 13.1196, 80.1502, ['ot bus']),
  S('bus', 'Ambattur Estate bus stand', 'அம்பத்தூர் எஸ்டேட் பேருந்து நிலையம்', 13.0995, 80.1696, ['estate bus']),
  S('bus', 'Mogappair West bus stand', 'முகப்பேர் மேற்கு பேருந்து நிலையம்', 13.0822, 80.1704, ['mogappair bus']),
  S('bus', 'Korattur bus stand', 'கொரட்டூர் பேருந்து நிலையம்', 13.1116, 80.1842),
  S('bus', 'Villivakkam bus stand', 'வில்லிவாக்கம் பேருந்து நிலையம்', 13.1054, 80.2084),
  S('bus', 'Anna Nagar West bus stand', 'அண்ணா நகர் மேற்கு பேருந்து நிலையம்', 13.0938, 80.1985),
  S('bus', 'Avadi bus stand', 'ஆவடி பேருந்து நிலையம்', 13.1201, 80.1021),
  S('bus', 'Koyambedu bus stand (CMBT)', 'கோயம்பேடு பேருந்து நிலையம்', 13.067, 80.2056, ['koyambedu', 'cmbt']),
  S('metro', 'Thirumangalam metro', 'திருமங்கலம் மெட்ரோ', 13.0853, 80.2015),
  S('metro', 'Koyambedu metro', 'கோயம்பேடு மெட்ரோ', 13.0734, 80.1948),
  S('hospital', 'Sir Ivan Stedeford Hospital', 'சர் ஐவன் ஸ்டெட்போர்டு மருத்துவமனை', 13.1254, 80.1438, ['stedeford', 'stedford']),
  S('hospital', 'Om Shakthi Hospital', 'ஓம் சக்தி மருத்துவமனை', 13.1184, 80.1508),
  S('hospital', 'Madras Medical Mission Hospital', 'மெட்ராஸ் மெடிக்கல் மிஷன் மருத்துவமனை', 13.086, 80.1871, ['medical mission', 'mmm']),
  S('hospital', 'SKS Hospital', 'SKS மருத்துவமனை', 13.0897, 80.1877),
  S('hospital', 'DRJ Hospital', 'DRJ மருத்துவமனை', 13.1218, 80.1996),
  S('hospital', 'Apollo Hospital, Vanagaram', 'அப்போலோ மருத்துவமனை, வானகரம்', 13.0705, 80.1506, ['apollo']),
  S('hospital', 'Avadi Government Hospital', 'ஆவடி அரசு மருத்துவமனை', 13.1174, 80.0979),
  S('school', 'Sir Ramaswamy Mudaliar School', 'சர் ராமசாமி முதலியார் பள்ளி', 13.1169, 80.1494),
  S('school', 'Nathella Vidyodaya School', 'நாதெள்ளா வித்யோதயா பள்ளி', 13.1194, 80.1593),
  S('school', 'Velammal Vidhyashram, Ambattur', 'வேலம்மாள் வித்யாஷ்ரம், அம்பத்தூர்', 13.1283, 80.1494),
  S('school', 'Birla Open Minds School', 'பிர்லா ஓபன் மைண்ட்ஸ் பள்ளி', 13.0925, 80.1516),
  S('school', 'Velammal School, Mogappair', 'வேலம்மாள் பள்ளி, முகப்பேர்', 13.0864, 80.1827),
  S('school', 'DAV School, Mogappair', 'DAV பள்ளி, முகப்பேர்', 13.0887, 80.1818),
  S('school', 'SBOA School', 'SBOA பள்ளி', 13.0921, 80.1952),
  S('school', 'Bakthavachalam Vidhyashram, Korattur', 'பக்தவத்சலம் வித்யாஷ்ரம், கொரட்டூர்', 13.1091, 80.183),
  S('school', 'Kendriya Vidyalaya, Avadi', 'கேந்திரிய வித்யாலயா, ஆவடி', 13.1244, 80.1012),
  S('market', 'Ambattur Market', 'அம்பத்தூர் மார்க்கெட்', 13.1167, 80.1541),
  S('market', 'Avadi Market', 'ஆவடி மார்க்கெட்', 13.1168, 80.1034),
  S('market', 'Koyambedu Market', 'கோயம்பேடு மார்க்கெட்', 13.0704, 80.1932),
  S('mall', 'VR Mall', 'VR மால்', 13.0811, 80.1966),
  S('lake', 'Ambattur Lake', 'அம்பத்தூர் ஏரி', 13.1063, 80.1423),
  S('lake', 'Korattur Lake', 'கொரட்டூர் ஏரி', 13.1235, 80.1814),
  S('lake', 'Paruthipattu Eco Park', 'பருத்திப்பட்டு பூங்கா', 13.1031, 80.1052),
];

/** The landmark everyone knows in each area: said for a worker or shop, whose own place is never given before a match. */
const AREA_MARK: Record<string, { en: string; ta: string; name: string }> = {
  'Ambattur OT': { en: 'Ambattur OT bus stand', ta: 'அம்பத்தூர் ஓடி பேருந்து நிலையம்', name: 'அம்பத்தூர் ஓடி' },
  'Ambattur Estate': { en: 'Ambattur Estate bus stand', ta: 'அம்பத்தூர் எஸ்டேட் பேருந்து நிலையம்', name: 'அம்பத்தூர் எஸ்டேட்' },
  Mogappair: { en: 'Mogappair West bus stand', ta: 'முகப்பேர் மேற்கு பேருந்து நிலையம்', name: 'முகப்பேர்' },
  Korattur: { en: 'Korattur railway station', ta: 'கொரட்டூர் ரயில் நிலையம்', name: 'கொரட்டூர்' },
  Padi: { en: 'Padi flyover', ta: 'பாடி மேம்பாலம்', name: 'பாடி' },
  Pattaravakkam: { en: 'Pattaravakkam railway station', ta: 'பட்டரவாக்கம் ரயில் நிலையம்', name: 'பட்டரவாக்கம்' },
  Avadi: { en: 'Avadi railway station', ta: 'ஆவடி ரயில் நிலையம்', name: 'ஆவடி' },
  Ambattur: { en: 'Ambattur railway station', ta: 'அம்பத்தூர் ரயில் நிலையம்', name: 'அம்பத்தூர்' },
};
/** The area of a worker or shop, and the landmark of that AREA (not of their own street). */
export function sideOf(lat: number, lng: number, lang: Lang): { area: string; mark: string } | undefined {
  const area = areaOf(lat, lng), m = area ? AREA_MARK[area] : undefined;
  return m && area ? { area: lang === 'ta' ? m.name : area, mark: m[lang] } : undefined;
}

export function metres(aLat: number, aLng: number, bLat: number, bLng: number): number {
  const r = Math.PI / 180, dLat = (bLat - aLat) * r, dLng = (bLng - aLng) * r;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(aLat * r) * Math.cos(bLat * r) * Math.sin(dLng / 2) ** 2;
  return Math.round(6371000 * 2 * Math.asin(Math.sqrt(a)));
}
/** "under 1 km", "about 1.5 km": to the half kilometre, never closer. */
export function roughly(m: number, lang: Lang): string {
  if (m < 900) return lang === 'ta' ? '1 கி.மீ.க்குள்' : 'under 1 km';
  const km = Math.round(m / 500) / 2;
  return lang === 'ta' ? `சுமார் ${km} கி.மீ.` : `about ${km} km`;
}
export const spotName = (s: Spot, lang: Lang): string => (lang === 'ta' ? s.ta : s.en);

export interface Near { spot: Spot; m: number }
export const nearestOf = (lat: number, lng: number, kinds: readonly SpotKind[]): Near | undefined =>
  SPOTS.filter((s) => kinds.includes(s.kind)).map((spot) => ({ spot, m: metres(lat, lng, spot.lat, spot.lng) })).sort((a, b) => a.m - b.m)[0];

const FURTHEST = 4000;
/** One place of each kind near a house, the useful ones first: travel, hospital, school, then shopping and open air. */
export function nearbyOf(lat: number, lng: number, n = 6): Near[] {
  const kinds: SpotKind[][] = [['station', 'metro'], ['hospital'], ['school'], ['bus'], ['market', 'mall'], ['lake']];
  return kinds.map((k) => nearestOf(lat, lng, k)).filter((x): x is Near => !!x && x.m <= FURTHEST).slice(0, n);
}
export const nearLine = (list: Near[], lang: Lang): string => list.map((x) => `${spotName(x.spot, lang)} (${roughly(x.m, lang)})`).join(', ');

const KIND_WORDS: Array<[RegExp, SpotKind[]]> = [
  [/\b(railway|rail|train|local train)\b|ரயில்/i, ['station']], [/\bmetro\b|மெட்ரோ/i, ['metro']], [/\bstation\b|நிலையம்/i, ['station', 'metro']],
  [/\bbus\b|பேருந்து|பஸ்/i, ['bus']], [/\b(hospital|clinic|doctor)s?\b|மருத்துவமனை|ஆஸ்பத்திரி/i, ['hospital']], [/\b(school|college)s?\b|பள்ளி|ஸ்கூல்/i, ['school']],
  [/\b(market|vegetables?)\b|மார்க்கெட்|சந்தை/i, ['market']], [/\bmall\b|மால்/i, ['mall']], [/\b(park|lake|walking)\b|ஏரி|பூங்கா/i, ['lake']],
];
/** The place a question is about: one we know by name ("SKS hospital", "koyambedu"), else a kind ("the hospital"). */
export function spotAsked(text: string): { spot?: Spot; kinds?: SpotKind[] } | undefined {
  const low = text.toLowerCase();
  const generic = /^(railway|station|bus|stand|hospital|school|market|metro|mall|lake|park|eco|sir|west|estate|the|government|open)$/;
  let best: { spot: Spot; n: number } | undefined;
  for (const s of SPOTS) {
    if (s.aka?.some((a) => new RegExp(`\\b${a}\\b`).test(low))) { if (!best || best.n < 9) best = { spot: s, n: 9 }; continue; }
    const words = s.en.toLowerCase().replace(/[(),]/g, ' ').split(/\s+/).filter(Boolean);
    const own = words.filter((w) => !generic.test(w));
    const kindSaid = KIND_WORDS.some(([re, k]) => k.includes(s.kind) && re.test(low));
    const hit = own.filter((w) => new RegExp(`\\b${w}\\b`).test(low)).length;
    if (!kindSaid || !hit) continue;
    const n = hit + (words.filter((w) => new RegExp(`\\b${w}\\b`).test(low)).length) / 10;
    if (!best || n > best.n) best = { spot: s, n };
  }
  const kinds = KIND_WORDS.find(([re]) => re.test(low))?.[1];
  return best ? { spot: best.spot, kinds } : kinds ? { kinds } : undefined;
}
