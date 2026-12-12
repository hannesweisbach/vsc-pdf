// Writes the icon of PDF Live as SVG: a sheet with "PDF", circled by two
// arrows that chase each other (the live reload). The sheet is turned about a
// vertical axis: its left side is further away, its right side closer. On the
// left the arrows run in front of the sheet, on the right behind it.
//
//   node images/make-icon.mjs images/icon.svg
//   rsvg-convert -w 256 -h 256 images/icon.svg -o images/icon.png
import { writeFileSync } from "node:fs";

const out = process.argv[2];
if (!out) {
  console.error("Usage: node make-icon.mjs <file.svg>");
  process.exit(1);
}

// Blue and orange stay different for all types of colour blindness (colours
// of the Okabe-Ito palette). The far side of the sheet is darker.
const SHEET_FAR = "#004F7C";
const SHEET_NEAR = "#0072B2";
const FOLD_COLOUR = "#8CC8EE";
const FOLD_SHADOW = "#000000", FOLD_SHADOW_OPACITY = 0.35;
const ARROWS = "#E69F00";
const LETTERS = "#FFFFFF";

// The ring: centre and radius. An arrow gets narrower from TAIL_W at its tail
// to NECK_W at its head. The head reaches HEAD_OUT outwards and HEAD_IN
// inwards from the ring, where there is less room next to the sheet. Its
// length is an angle. GAP: the space between an arrow and the sheet where
// they cross.
const C = 128, R = 101;
const TAIL_W = 24, NECK_W = 9, HEAD_OUT = 25, HEAD_IN = 20, HEAD_ANGLE = 24, GAP = 4;
// The arrows, from the tail to the head, as angles in degrees, clockwise
// from 3 o'clock.
const UPPER = [208, 348], LOWER = [28, 168];

// The flat sheet, centred on the origin: half width, half height, corner
// radius, size of the folded corner, radius of its inner corner, and the
// offset of its shadow. If the sheet comes nearer to the ring than GAP, the
// gap cuts a dent into the ring.
const HW = 68, HH = 76, CR = 12, FOLD = 30, FOLD_R = 6, SHADOW = 3;
// The turn about the vertical axis, the distance of the camera, the size of
// the turned sheet on the canvas, and a shift that puts it in the middle of
// the ring: a little lower, so that the top edge stays clear of the ring
// next to the fold. The sheet is as large as fits: it comes to within 1.5 px
// of the gap at the fold, at the right edge and at the bottom. Larger or
// moved, and the gap cuts a dent into an arrow or a step into the sheet:
// zoom in to check.
const TURN = (17 * Math.PI) / 180, CAMERA = 300, SCALE = 1.08, SHIFT_X = -7.5, SHIFT_Y = 3.75;

const num = (v) => +v.toFixed(2);

/** A point of the flat sheet on the canvas. */
function project([x, y]) {
  const xr = x * Math.cos(TURN);
  const zr = -x * Math.sin(TURN); // the left side (x < 0) goes away
  const k = (SCALE * CAMERA) / (CAMERA + zr);
  return [C + SHIFT_X + xr * k, C + SHIFT_Y + y * k];
}

/** A closed path through points of the flat sheet. */
function path(points) {
  return "M" + points.map((p) => project(p).map(num).join(" ")).join(" L") + " Z";
}

/** Points of a quadratic curve, without p0. */
function quad(p0, p1, p2, n = 8) {
  const points = [];
  for (let i = 1; i <= n; i++) {
    const t = i / n;
    const a = (1 - t) ** 2, b = 2 * (1 - t) * t, c = t * t;
    points.push([a * p0[0] + b * p1[0] + c * p2[0], a * p0[1] + b * p1[1] + c * p2[1]]);
  }
  return points;
}

const [x0, y0, x1, y1] = [-HW, -HH, HW, HH];
const sheet = path([
  [x0 + CR, y0], [x1 - FOLD, y0], [x1, y0 + FOLD], [x1, y1 - CR],
  ...quad([x1, y1 - CR], [x1, y1], [x1 - CR, y1]),
  [x0 + CR, y1],
  ...quad([x0 + CR, y1], [x0, y1], [x0, y1 - CR]),
  [x0, y0 + CR],
  ...quad([x0, y0 + CR], [x0, y0], [x0 + CR, y0]).slice(0, -1),
]);
/** The folded corner, moved by dx and dy on the flat sheet. */
function fold(dx = 0, dy = 0) {
  const p = ([x, y]) => [x + dx, y + dy];
  return path([
    p([x1 - FOLD, y0]), p([x1 - FOLD, y0 + FOLD - FOLD_R]),
    ...quad(p([x1 - FOLD, y0 + FOLD - FOLD_R]), p([x1 - FOLD, y0 + FOLD]), p([x1 - FOLD + FOLD_R, y0 + FOLD])),
    p([x1, y0 + FOLD]),
  ]);
}
const corner = fold();
// The shadow of the fold falls down and to the left, on the sheet only.
const shadow = fold(-SHADOW, SHADOW);

// The letters: strokes of width S with round ends, as outlines, so that the
// turn also makes the strokes on the far side thinner.
const S = 15, H = S / 2;

/** Outline of a stroke along the points `centre`, with their unit normals. */
function stroke(centre, normal) {
  const side = (sign) => centre.map(([x, y], i) => [x + sign * H * normal[i][0], y + sign * H * normal[i][1]]);
  const cap = ([x, y], [nx, ny]) => {
    // The normal is the tangent turned by +90 degrees: from the left side over
    // the end to the right side, and back over the start, the angle decreases.
    const a = Math.atan2(ny, nx);
    const points = [];
    for (let i = 1; i < 10; i++) points.push([x + H * Math.cos(a - (Math.PI * i) / 10), y + H * Math.sin(a - (Math.PI * i) / 10)]);
    return points;
  };
  const last = centre.length - 1;
  return path([
    ...side(1), ...cap(centre[last], normal[last]),
    ...side(-1).reverse(), ...cap(centre[0], [-normal[0][0], -normal[0][1]]),
  ]);
}

function line(a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const n = Math.hypot(dx, dy);
  return stroke([a, b], [[-dy / n, dx / n], [-dy / n, dx / n]]);
}

/** Elliptical arc from angle start to end, in degrees, clockwise on the canvas. */
function arc(cx, cy, rx, ry, start, end, steps = 24) {
  const points = [], normals = [];
  for (let i = 0; i <= steps; i++) {
    const t = ((start + ((end - start) * i) / steps) * Math.PI) / 180;
    points.push([cx + rx * Math.cos(t), cy + ry * Math.sin(t)]);
    const tx = -rx * Math.sin(t), ty = ry * Math.cos(t);
    const n = Math.hypot(tx, ty);
    normals.push([-ty / n, tx / n]);
  }
  return stroke(points, normals);
}

// Three letters of width LW with the space G between them, on the flat sheet.
const LW = 36, G = 3;
const left = x0 + 12;
const top = -26, bottom = 54;
const middle = (top + bottom) / 2 - 1;
const [P, D, F] = [0, 1, 2].map((i) => left + i * (LW + G) + H);
const bowl = (middle - top) / 2; // radius of the bowl of P
const pBowl = P + LW - S - bowl;
const dRadius = 16; // horizontal radius of the curve of D
const dCurve = D + LW - S - dRadius;
const letters = [
  line([P, bottom], [P, top]), line([P, top], [pBowl, top]), arc(pBowl, top + bowl, bowl, bowl, -90, 90), line([pBowl, middle], [P, middle]),
  line([D, top], [D, bottom]), line([D, top], [dCurve, top]), arc(dCurve, (top + bottom) / 2, dRadius, (bottom - top) / 2, -90, 90), line([dCurve, bottom], [D, bottom]),
  line([F, bottom], [F, top]), line([F, top], [F + LW - S, top]), line([F, middle], [F + LW - S - 6, middle]),
];

/** A point at an angle in degrees, at a distance from the centre of the ring. */
function ring(deg, r = R) {
  const a = (deg * Math.PI) / 180;
  return [C + r * Math.cos(a), C + r * Math.sin(a)];
}

/** Outline of an arrow from its tail to its head, clockwise. */
function arrowPath([start, end]) {
  const steps = 48, outer = [], inner = [];
  for (let i = 0; i <= steps; i++) {
    const deg = start + ((end - start) * i) / steps;
    const w = TAIL_W + ((NECK_W - TAIL_W) * i) / steps;
    outer.push(ring(deg, R + w / 2));
    inner.push(ring(deg, R - w / 2));
  }
  const head = [ring(end, R + HEAD_OUT), ring(end + HEAD_ANGLE), ring(end, R - HEAD_IN)];
  return "M" + [...outer, ...head, ...inner.reverse()].map((p) => p.map(num).join(" ")).join(" L") + " Z";
}

/** Both arrows. `extra` makes them wider, for a gap. */
function arrows(colour, extra = 0) {
  return [UPPER, LOWER]
    .map((a) => `<path d="${arrowPath(a)}" fill="${colour}"` + (extra ? ` stroke="${colour}" stroke-width="${extra}" stroke-linejoin="round"` : "") + "/>")
    .join("");
}

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="256" height="256">
<!-- Written by make-icon.mjs. Change the script, not this file. -->
<defs>
<linearGradient id="shade" x1="0" x2="1" y1="0" y2="0"><stop offset="0" stop-color="${SHEET_FAR}"/><stop offset="1" stop-color="${SHEET_NEAR}"/></linearGradient>
<clipPath id="left"><rect width="${C}" height="256"/></clipPath>
<mask id="behind"><rect width="256" height="256" fill="white"/>
<path d="${sheet}" fill="black" stroke="black" stroke-width="${2 * GAP}" stroke-linejoin="round"/></mask>
<mask id="front"><rect width="256" height="256" fill="white"/><g clip-path="url(#left)">${arrows("black", 2 * GAP)}</g></mask>
</defs>
<g mask="url(#behind)">${arrows(ARROWS)}</g>
<g mask="url(#front)">
<path d="${sheet}" fill="url(#shade)"/>
<path d="${shadow}" fill="${FOLD_SHADOW}" fill-opacity="${FOLD_SHADOW_OPACITY}"/>
<path d="${corner}" fill="${FOLD_COLOUR}"/>
<g fill="${LETTERS}">${letters.map((d) => `<path d="${d}"/>`).join("")}</g>
</g>
<g clip-path="url(#left)">${arrows(ARROWS)}</g>
</svg>
`;
writeFileSync(out, svg);
