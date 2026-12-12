// Drawing of a section's outline with its dimensions, as an SVG string.  Only the
// outline is known (height along the element's orientation direction, width across
// it); reinforcement bar positions are not decoded, so bars are not drawn.

const num = (v) => String(+(+v).toPrecision(4));
const W = 280, H = 214, PAD = 48;

function dimH(xa, xb, y, text) {
  return `<line class="dim" x1="${xa}" y1="${y}" x2="${xb}" y2="${y}"/>` +
    `<line class="dim" x1="${xa}" y1="${y - 5}" x2="${xa}" y2="${y + 5}"/>` +
    `<line class="dim" x1="${xb}" y1="${y - 5}" x2="${xb}" y2="${y + 5}"/>` +
    `<text class="dimt" x="${(xa + xb) / 2}" y="${y + 16}" text-anchor="middle">${text}</text>`;
}

function dimV(x, ya, yb, text) {
  const ym = (ya + yb) / 2;
  return `<line class="dim" x1="${x}" y1="${ya}" x2="${x}" y2="${yb}"/>` +
    `<line class="dim" x1="${x - 5}" y1="${ya}" x2="${x + 5}" y2="${ya}"/>` +
    `<line class="dim" x1="${x - 5}" y1="${yb}" x2="${x + 5}" y2="${yb}"/>` +
    `<text class="dimt" x="${x + 14}" y="${ym}" text-anchor="middle" transform="rotate(-90 ${x + 14} ${ym})">${text}</text>`;
}

const cross = (x, y) => `<path class="axis" d="M${x - 6} ${y}H${x + 6}M${x} ${y - 6}V${y + 6}"/>`;

// pr: {shape: 'rect', h, b, cy?, cz?} or {shape: 'circle', d, cy?, cz?}
export function sectionSvg(pr, unit = '') {
  if (!pr) return '';
  const u = unit ? ' ' + unit : '';
  let body;
  const cy = pr.cy || 0, cz = pr.cz || 0;
  if (pr.shape === 'circle') {
    const r = (Math.min(W, H) - 2 * PAD) / 2, x = W / 2, y = H / 2 - 8, s = r / (pr.d / 2);
    body = `<circle class="sec" cx="${x}" cy="${y}" r="${r}"/>` + dimH(x - r, x + r, y + r + 16, `d = ${num(pr.d)}${u}`) +
      cross(x - cz * s, y + cy * s);
  } else {
    const s = Math.min((W - 2 * PAD) / pr.b, (H - 2 * PAD) / pr.h);
    const w = Math.max(3, pr.b * s), h = Math.max(3, pr.h * s);
    const x0 = (W - w) / 2, y0 = (H - h) / 2 - 8;
    body = `<rect class="sec" x="${x0}" y="${y0}" width="${w}" height="${h}"/>` +
      dimH(x0, x0 + w, y0 + h + 14, `width ${num(pr.b)}${u}`) +
      dimV(x0 + w + 14, y0, y0 + h, `height ${num(pr.h)}${u}`) +
      cross(x0 + w / 2 - cz * s, y0 + h / 2 + cy * s);
  }
  return `<svg class="secsvg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" ` +
    `aria-label="section outline">${body}</svg>`;
}
