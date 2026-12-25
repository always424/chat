const ADJECTIVES = [
  'Quiet', 'Silver', 'Amber', 'Calm', 'Misty', 'Cedar', 'Velvet', 'Lunar',
  'North', 'Soft', 'Drift', 'Echo', 'Hollow', 'Frost', 'Clear', 'Warm',
  'Kind', 'Moss', 'River', 'Cloud', 'Pine', 'Slate', 'Crisp', 'Bright',
];

const NOUNS = [
  'Otter', 'Fox', 'Sparrow', 'Pine', 'Harbor', 'Lantern', 'Pebble', 'Owl',
  'Willow', 'Finch', 'Meadow', 'Comet', 'Breeze', 'Badger', 'Shell', 'Heron',
  'Cedar', 'Brook', 'Starling', 'Maple', 'Crane', 'Acorn', 'Ripple', 'Lark',
];

const PALETTES = [
  ['#e6f4f2', '#0f766e', '#14b8a6'],
  ['#eef2ff', '#4338ca', '#818cf8'],
  ['#fef3c7', '#b45309', '#f59e0b'],
  ['#fce7f3', '#be185d', '#f472b6'],
  ['#e0f2fe', '#0369a1', '#38bdf8'],
  ['#ecfdf5', '#047857', '#34d399'],
  ['#f3e8ff', '#7e22ce', '#c084fc'],
  ['#f1f5f9', '#334155', '#64748b'],
];

function hashSeed(seed = 'veil') {
  let h = 2166136261;
  const s = String(seed);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function generateIdentity() {
  const rand = new Uint32Array(3);
  if (window.crypto && window.crypto.getRandomValues) {
    window.crypto.getRandomValues(rand);
  } else {
    rand[0] = Math.floor(Math.random() * 1e9);
    rand[1] = Math.floor(Math.random() * 1e9);
    rand[2] = Math.floor(Math.random() * 1e9);
  }
  const adj = ADJECTIVES[rand[0] % ADJECTIVES.length];
  const noun = NOUNS[rand[1] % NOUNS.length];
  const seed = rand[2].toString(36);
  return { alias: `${adj}${noun}`, seed };
}

/**
 * Generates a clean, minimal geometric SVG avatar deterministically from seed.
 */
export function renderAvatarSvg(seed) {
  const h = hashSeed(seed);
  const [bg, c1, c2] = PALETTES[h % PALETTES.length];
  const cx = 14 + (h % 14);
  const cy = 14 + ((h >> 4) % 14);
  const r = 10 + ((h >> 8) % 6);
  const shapeType = (h >> 12) % 3;
  const rot = (h >> 15) % 360;

  let accentShape = '';
  if (shapeType === 0) {
    accentShape = `<circle cx="${40 - cx * 0.45}" cy="${40 - cy * 0.45}" r="${Math.max(7, r - 3)}" fill="${c2}" opacity="0.72"/>`;
  } else if (shapeType === 1) {
    accentShape = `<rect x="18" y="18" width="18" height="18" rx="6" transform="rotate(${rot} 27 27)" fill="${c2}" opacity="0.72"/>`;
  } else {
    accentShape = `<polygon points="20,9 33,31 7,31" transform="rotate(${rot} 20 22)" fill="${c2}" opacity="0.62"/>`;
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40" width="100%" height="100%">
    <rect width="40" height="40" fill="${bg}"/>
    <circle cx="${cx}" cy="${cy}" r="${r}" fill="${c1}" opacity="0.9"/>
    ${accentShape}
  </svg>`;
}

export const CIRCLE_ICONS = {
  coffee: '☕',
  moon: '🌙',
  code: '💻',
  palette: '🎨',
  book: '📚',
  compass: '🧭',
  lock: '🔒',
};
