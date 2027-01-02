// Localities of the launch area, for requests that name an area instead of sharing a pin.
// Coordinates are APPROXIMATE centres (for matching by distance only): confirm with the field team.
export interface Place { name: string; lat: number; lng: number; aliases: string[] }

export const PLACES: Place[] = [
  { name: 'Ambattur OT', lat: 13.1143, lng: 80.1548, aliases: ['ambattur ot', 'ot', 'ambattur o.t', 'அம்பத்தூர் ஓடி'] },
  { name: 'Ambattur Estate', lat: 13.0982, lng: 80.1689, aliases: ['ambattur estate', 'industrial estate', 'estate', 'அம்பத்தூர் எஸ்டேட்'] },
  { name: 'Mogappair', lat: 13.0837, lng: 80.17, aliases: ['mogappair', 'mugappair', 'mogappair west', 'mogappair east', 'முகப்பேர்'] },
  { name: 'Korattur', lat: 13.1086, lng: 80.184, aliases: ['korattur', 'korator', 'koratoor', 'கொரட்டூர்'] },
  { name: 'Padi', lat: 13.097, lng: 80.187, aliases: ['padi', 'paadi', 'paady', 'பாடி'] },
  { name: 'Pattaravakkam', lat: 13.1035, lng: 80.164, aliases: ['pattaravakkam', 'பட்டரவாக்கம்'] },
  { name: 'Avadi', lat: 13.1149, lng: 80.101, aliases: ['avadi', 'ஆவடி'] },
  { name: 'Ambattur', lat: 13.1143, lng: 80.1548, aliases: ['ambattur', 'அம்பத்தூர்'] },
];

/**
 * The area name for a shared pin: the nearest known locality within 3 km, else undefined.
 * A pin's own label/address (it can be a street address) is never used as the "area".
 */
export function areaOf(lat: number, lng: number): string | undefined {
  const km = (p: Place) => {
    const dLat = ((p.lat - lat) * Math.PI) / 180, dLng = ((p.lng - lng) * Math.PI) / 180;
    const a = Math.sin(dLat / 2) ** 2 + Math.cos((lat * Math.PI) / 180) * Math.cos((p.lat * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
    return 6371 * 2 * Math.asin(Math.sqrt(a));
  };
  const best = PLACES.map((p) => ({ p, d: km(p) })).sort((a, b) => a.d - b.d)[0];
  return best && best.d <= 3 ? best.p.name : undefined;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// PIN codes and landmarks people type instead of the area. APPROXIMATE: confirm with the field team.
const PINS: Record<string, string> = {
  '600053': 'Ambattur', '600058': 'Ambattur Estate', '600037': 'Mogappair', '600050': 'Padi', '600080': 'Korattur',
  '600098': 'Pattaravakkam', '600054': 'Avadi', '600062': 'Avadi',
};
const LANDMARKS: Array<[string, string]> = [
  ['ambattur bus depot', 'Ambattur OT'], ['ot bus stand', 'Ambattur OT'], ['ambattur bus stand', 'Ambattur OT'], ['ambattur market', 'Ambattur OT'],
  ['ambattur railway station', 'Ambattur'], ['ambattur station', 'Ambattur'], ['ambattur lake', 'Ambattur'],
  ['estate bus stop', 'Ambattur Estate'], ['dunlop', 'Ambattur Estate'], ['sidco', 'Ambattur Estate'], ['industrial area', 'Ambattur Estate'],
  ['golden flats', 'Mogappair'], ['mogappair eri', 'Mogappair'], ['nolambur', 'Mogappair'],
  ['padi flyover', 'Padi'], ['lucas', 'Padi'], ['britannia', 'Padi'], ['korattur lake', 'Korattur'], ['korattur station', 'Korattur'],
  ['avadi station', 'Avadi'], ['avadi bus depot', 'Avadi'], ['hvf', 'Avadi'],
];
const byName = (name: string) => PLACES.find((p) => p.name === name);

/** Edit distance, for typed misspellings ("mogapair", "korathur"). */
export function distance(a: string, b: string): number {
  const d = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = d[0]!; d[0] = i;
    for (let j = 1; j <= b.length; j++) { const tmp = d[j]!; d[j] = Math.min(d[j]! + 1, d[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1)); prev = tmp; }
  }
  return d[b.length]!;
}

/**
 * Finds a locality in free text: its name, a PIN code, a landmark, or a near-miss spelling of the name.
 * Longest alias wins ("ambattur estate" over "ambattur").
 */
export function findPlace(text: string): Place | undefined {
  return findExact(text) ?? findByPin(text) ?? findByLandmark(text) ?? findBySpelling(text);
}
function findByPin(text: string): Place | undefined {
  const pin = text.match(/\b(6000\d{2})\b/)?.[1];
  return pin && PINS[pin] ? byName(PINS[pin]!) : undefined;
}
function findByLandmark(text: string): Place | undefined {
  const lower = ` ${text.toLowerCase()} `;
  const hit = LANDMARKS.filter(([w]) => new RegExp(`(^|[^a-z0-9])${escape(w)}([^a-z0-9]|$)`).test(lower)).sort((a, b) => b[0].length - a[0].length)[0];
  return hit ? byName(hit[1]) : undefined;
}
function findBySpelling(text: string): Place | undefined {
  const words = text.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
  let best: { place: Place; d: number; len: number } | undefined;
  for (const place of PLACES) for (const a of place.aliases) {
    if (!/^[a-z ]+$/.test(a) || a.length < 5) continue; // short names ("ot", "padi") must be typed right
    const n = a.split(' ').length, allowed = a.length >= 9 ? 2 : 1;
    for (let i = 0; i + n <= words.length; i++) {
      const d = distance(words.slice(i, i + n).join(' '), a);
      if (d <= allowed && (!best || d < best.d || (d === best.d && a.length > best.len))) best = { place, d, len: a.length };
    }
  }
  return best?.place;
}
function findExact(text: string): Place | undefined {
  const lower = ` ${text.toLowerCase()} `;
  let best: { place: Place; len: number } | undefined;
  for (const place of PLACES) {
    for (const a of place.aliases) {
      const latin = /^[a-z0-9 .]+$/.test(a);
      const stem = a.replace(/ம்$|்$/, ''); // Tamil endings: அம்பத்தூர் -> அம்பத்தூரில், பட்டரவாக்கம் -> பட்டரவாக்கத்தில்
      const hit = latin ? new RegExp(`(^|[^a-z0-9])${escape(a)}([^a-z0-9]|$)`).test(lower) : lower.includes(stem);
      if (hit && (!best || a.length > best.len)) best = { place, len: a.length };
    }
  }
  return best?.place;
}
