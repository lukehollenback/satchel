// Draws the assets of the made-up packs for `make-readme-pictures.ts`. Nothing in them is from a
// real pack.
import sharp from "sharp";

type Files = Record<string, Buffer>;

const draw = (svg: string): Promise<Buffer> => sharp(Buffer.from(svg)).png().toBuffer();
const svg = (width: number, height: number, content: string): string =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${content}</svg>`;
const hsl = (hue: number, saturation: number, light: number): string =>
  `hsl(${Math.round(hue) % 360}, ${saturation}%, ${light}%)`;

async function drawAll(pictures: Readonly<Record<string, string>>): Promise<Files> {
  const drawn = await Promise.all(
    Object.entries(pictures).map(async ([path, picture]) => [path, await draw(picture)] as const),
  );
  return Object.fromEntries(drawn);
}

const COLORS = {
  Ruby: 350,
  Amber: 38,
  Olive: 75,
  Jade: 150,
  Sky: 200,
  Indigo: 235,
  Violet: 275,
  Rose: 325,
} as const;

/** A stone with facets, seen from above. */
function gem(hue: number, corners: number): string {
  const at = (index: number, radius: number): readonly [number, number] => {
    const angle = (index / corners) * 2 * Math.PI - Math.PI / 2;
    return [64 + Math.cos(angle) * radius, 64 + Math.sin(angle) * radius];
  };
  const facets = Array.from({ length: corners }, (_, index) => {
    const points = [at(index, 56), at(index + 1, 56), at(index + 1, 30), at(index, 30)];
    const light = 42 + 22 * Math.sin((index / corners) * 2 * Math.PI + 2.4);
    return `<polygon points="${points.join(" ")}" fill="${hsl(hue, 70, light)}"/>`;
  });
  const table = Array.from({ length: corners }, (_, index) => at(index, 30));
  return svg(
    128,
    128,
    `${facets.join("")}<polygon points="${table.join(" ")}" fill="${hsl(hue, 78, 66)}"/>`,
  );
}

export function gems(): Promise<Files> {
  const cuts = { Hexagon: 6, Round: 12 };
  return drawAll(
    Object.fromEntries(
      Object.entries(cuts).flatMap(([cut, corners]) =>
        Object.entries(COLORS).map(([name, hue]) => [
          `Icons/${cut}/${name} ${cut}.png`,
          gem(hue, corners),
        ]),
      ),
    ),
  );
}

function bottle(hue: number, level: number): string {
  const glass = "M52 14h24v26l26 46q8 28-18 30H44q-26-2-18-30l26-46z";
  return svg(
    128,
    128,
    `<clipPath id="glass"><path d="${glass}"/></clipPath>
    <path d="${glass}" fill="#dfe8ee"/>
    <g clip-path="url(#glass)">
      <rect y="${level}" width="128" height="128" fill="${hsl(hue, 68, 48)}"/>
      <ellipse cx="64" cy="${level}" rx="60" ry="5" fill="${hsl(hue, 78, 66)}"/>
      <circle cx="52" cy="96" r="5" fill="${hsl(hue, 80, 74)}"/>
      <circle cx="74" cy="84" r="3.5" fill="${hsl(hue, 80, 74)}"/>
    </g>
    <path d="${glass}" fill="none" stroke="#33404d" stroke-width="5"/>
    <rect x="48" y="6" width="32" height="13" rx="4" fill="#9a6a3c" stroke="#33404d" stroke-width="4"/>`,
  );
}

export function potions(): Promise<Files> {
  const levels = { Small: 90, Full: 52 };
  return drawAll(
    Object.fromEntries(
      Object.entries(levels).flatMap(([size, level]) =>
        Object.entries(COLORS).map(([name, hue]) => [
          `Icons/${size} ${name} Potion.png`,
          bottle(hue, level),
        ]),
      ),
    ),
  );
}

/** A round animal. `step` moves it up and down, for the frames of its walk. */
function critter(hue: number, step: number): string {
  const lift = Math.abs(Math.sin(step * Math.PI)) * 14;
  const y = 70 - lift;
  return svg(
    128,
    128,
    `<ellipse cx="64" cy="116" rx="${34 - lift}" ry="6" fill="#0003"/>
    <ellipse cx="40" cy="${y - 34}" rx="10" ry="18" fill="${hsl(hue, 45, 42)}"/>
    <ellipse cx="88" cy="${y - 34}" rx="10" ry="18" fill="${hsl(hue, 45, 42)}"/>
    <ellipse cx="64" cy="${y}" rx="44" ry="40" fill="${hsl(hue, 55, 56)}"/>
    <ellipse cx="64" cy="${y + 14}" rx="26" ry="22" fill="${hsl(hue, 60, 82)}"/>
    <circle cx="48" cy="${y - 10}" r="6" fill="#26303a"/><circle cx="80" cy="${y - 10}" r="6" fill="#26303a"/>
    <circle cx="50" cy="${y - 12}" r="2" fill="#fff"/><circle cx="82" cy="${y - 12}" r="2" fill="#fff"/>
    <path d="M58 ${y + 4}q6 6 12 0" fill="none" stroke="#26303a" stroke-width="3" stroke-linecap="round"/>`,
  );
}

export function critters(): Promise<Files> {
  const frames = 6;
  return drawAll(
    Object.fromEntries(
      Object.entries(COLORS).flatMap(([name, hue]) => [
        [`Portraits/${name} Critter.png`, critter(hue, 0)],
        ...Array.from({ length: frames }, (_, frame) => [
          `Animations/${name}/${name}_Walk_${frame}.png`,
          critter(hue, frame / frames),
        ]),
      ]),
    ),
  );
}

function landscape(hue: number, sun: number): string {
  const hills = [0, 1, 2, 3].map((layer) => {
    const base = 150 + layer * 46;
    const points = Array.from({ length: 33 }, (_, index) => {
      const x = index * 20;
      const y = base + Math.sin(index / (3.2 - layer * 0.4) + layer * 2 + sun) * (30 - layer * 4);
      return `${x},${y.toFixed(1)}`;
    });
    const color = hsl(hue + layer * 8, 38, 62 - layer * 13);
    return `<polygon points="0,360 ${points.join(" ")} 640,360" fill="${color}"/>`;
  });
  return svg(
    640,
    360,
    `<linearGradient id="sky" x2="0" y2="1"><stop stop-color="${hsl(hue + 40, 60, 72)}"/><stop offset="1" stop-color="${hsl(hue + 10, 70, 90)}"/></linearGradient>
    <rect width="640" height="360" fill="url(#sky)"/>
    <circle cx="${120 + sun * 110}" cy="86" r="34" fill="${hsl(hue + 60, 90, 94)}"/>${hills.join("")}`,
  );
}

export function landscapes(): Promise<Files> {
  const names = { Morning: 20, Noon: 130, Coast: 190, Dusk: 260, Autumn: 345 };
  return drawAll(
    Object.fromEntries(
      Object.entries(names).map(([name, hue], index) => [
        `Backgrounds/${name} Background.png`,
        landscape(hue, index),
      ]),
    ),
  );
}

function tile(hue: number, seed: number): string {
  const marks = Array.from({ length: 22 }, (_, index) => {
    const x = (index * 47 + seed * 31) % 128;
    const y = (index * 71 + seed * 53) % 128;
    const light = 38 + ((index * 13 + seed * 7) % 24);
    return `<rect x="${x}" y="${y}" width="${8 + ((index * 5) % 14)}" height="8" fill="${hsl(hue, 42, light)}"/>`;
  });
  return svg(
    128,
    128,
    `<rect width="128" height="128" fill="${hsl(hue, 40, 46)}"/>${marks.join("")}`,
  );
}

export function tiles(): Promise<Files> {
  const grounds = { Grass: 105, Moss: 80, Sand: 42, Clay: 18, Water: 205, Slate: 225 };
  return drawAll(
    Object.fromEntries(
      Object.entries(grounds).flatMap(([name, hue]) =>
        [1, 2, 3, 4].map((number) => [`Tiles/${name} Tile ${number}.png`, tile(hue, number)]),
      ),
    ),
  );
}

const RATE = 22_050;

/** A tone that fades, as 16-bit mono WAV. */
function tone(pitch: number, seconds: number, beats: number): Buffer {
  const length = Math.floor(RATE * seconds);
  const wav = Buffer.alloc(44 + length * 2);
  wav.write("RIFF", 0);
  wav.writeUInt32LE(36 + length * 2, 4);
  wav.write("WAVEfmt ", 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(RATE, 24);
  wav.writeUInt32LE(RATE * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write("data", 36);
  wav.writeUInt32LE(length * 2, 40);
  for (let index = 0; index < length; index += 1) {
    const at = index / length;
    const beat = 1 - ((at * beats) % 1);
    const value = Math.sin((index / RATE) * pitch * 2 * Math.PI) * beat ** 2 * (1 - at) * 0.9;
    wav.writeInt16LE(Math.round(value * 32_767), 44 + index * 2);
  }
  return wav;
}

export function sounds(): Files {
  const names = ["Chime", "Knock", "Drop", "Bell", "Click", "Spring", "Whistle", "Step"];
  return Object.fromEntries(
    names.map((name, index) => [
      `Sounds/${name}.wav`,
      tone(220 + index * 90, 0.6 + (index % 3) * 0.4, 1 + (index % 4)),
    ]),
  );
}
