// The landing page's dark room (WebGL 2): glass task cards and the lines between them, lit by one
// lamp that moves around by itself.
import { NOISE } from '../launch/shaders';
import { NOTES } from './cards';

const LAMP = 'const vec3 LAMP = vec3(0.52, 0.70, 1.00);';

/** The air in the room, which the lamp shines through. */
export const AIR = `#version 300 es
precision highp float;
uniform vec2 res, lamp; /* the lamp on the screen, y from -1 to 1 */
uniform float t, power;
out vec4 o;
${NOISE}
${LAMP}
void main() {
  vec2 p = (gl_FragCoord.xy * 2.0 - res) / res.y;
  vec2 d = p - lamp;
  float r = length(d);
  float haze = fbm(vec3(p * 1.1 + vec2(t * 0.03, 0.0), t * 0.05), 3);
  float beam = exp(-r * r * 3.2) * 0.060 + exp(-r * 1.8) * 0.024;
  /* Shafts of light through the haze, turning slowly around the lamp. */
  vec2 way = d / max(r, 1e-4);
  float rays = noise(vec3(way * 3.0, t * 0.06)) * noise(vec3(way * 8.0 + 5.0, -t * 0.04));
  beam += rays * exp(-r * 0.9) * smoothstep(0.05, 0.6, r) * 0.085;
  o = vec4(vec3(0.0016, 0.0022, 0.0050) + vec3(0.004, 0.010, 0.032) * haze * haze + LAMP * vec3(0.55, 0.8, 1.0) * beam * power * (0.35 + haze), 1.0);
}`;

/** A line between two cards, as a ribbon that faces the camera. */
export const LINE_V = `#version 300 es
layout(location = 0) in vec2 spot; /* along, across */
uniform mat4 view;
uniform vec3 a, b, c, d;
uniform float ratio;
out vec2 uv, seen;
out float depth;
vec3 curve(float s) {
  float r = 1.0 - s;
  return r * r * r * a + 3.0 * r * r * s * b + 3.0 * r * s * s * c + s * s * s * d;
}
void main() {
  vec3 p = curve(spot.x);
  vec2 way = normalize((curve(min(spot.x + 0.01, 1.0)) - curve(max(spot.x - 0.01, 0.0))).xy + 1e-5);
  uv = spot;
  gl_Position = view * vec4(p + vec3(-way.y, way.x, 0.0) * spot.y * 0.34, 1.0);
  depth = gl_Position.w;
  seen = gl_Position.xy / depth * vec2(ratio, 1.0);
}`;

export const LINE_F = `#version 300 es
precision highp float;
in vec2 uv, seen;
in float depth;
uniform vec2 lamp;
uniform vec3 from, to; /* seconds since each of the last runs passed either end; below 0: not yet */
uniform float size, speed, t, power, show;
uniform float reach, live; /* how far the line has reached yet; 1 for a line that streams */
uniform float cut, seed; /* how broken it is */
out vec4 o;
${NOISE}
${LAMP}
void main() {
  float px = fwidth(uv.y);
  float near = exp(-dot(seen - lamp, seen - lamp) * 5.0) * power;
  float thin = smoothstep(0.030 + px, 0.030, abs(uv.y)) * min(1.0, 0.060 / px + 0.2);
  float run = uv.x * size;
  float dash = smoothstep(0.36, 0.48, abs(fract(run * 2.4 - t * (0.35 + live * 2.6)) - 0.5) * 2.0);
  vec3 col = (vec3(0.018, 0.026, 0.055) + LAMP * (near * 1.3 + live * 1.6)) * thin * mix(dash, 0.55 + 0.45 * dash, live);
  col += LAMP * live * (0.10 * exp(-uv.y * uv.y * 14.0) + 0.9 * exp(-uv.y * uv.y * 700.0));
  for (int i = 0; i < 3; i++) {
    /* The run comes in from whichever end it reached first. */
    float age = max(from[i] - run / speed, to[i] - (size - run) / speed);
    if (age < 0.0) continue;
    float head = exp(-age * 9.0), tail = exp(-age * 1.3);
    float v = uv.y;
    float core = exp(-v * v * 900.0), soft = exp(-v * v * 22.0);
    col += burn(core * (2.2 * head + 0.75 * tail) + soft * (1.0 * head + 0.10 * tail)) * smoothstep(0.0, 0.012, age);
  }
  float tip = smoothstep(reach, reach - 0.03, uv.x);
  /* Snapped somewhere along it, with the ends hanging loose and flickering. */
  float snap = 0.35 + 0.3 * fract(seed * 0.618);
  float gap = abs(uv.x - snap);
  tip *= mix(1.0, smoothstep(0.03, 0.16, gap) * (0.55 + 0.45 * step(0.5, noise(vec3(seed, t * 9.0, 0.0)))), cut);
  o = vec4(col * smoothstep(1.0, 0.7, abs(uv.y)) * smoothstep(19.0, 8.0, depth) * show * tip, 0.0);
}`;

/** A task's card, as the app draws it, in pixels of the app. */
export const GLASS_V = `#version 300 es
uniform mat4 view;
uniform vec3 at, right, up;
uniform float scale;
out vec2 px;
out vec3 world;
void main() {
  vec2 q = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 2.0 - 1.0;
  px = q * vec2(116.0 + 70.0, 38.0 + 70.0);
  world = at + (right * px.x + up * px.y) * scale;
  gl_Position = view * vec4(world, 1.0);
}`;

export const GLASS_F = `#version 300 es
precision highp float;
in vec2 px;
in vec3 world;
uniform sampler2D words, notes;
uniform vec4 cell; /* where the title is in the picture of titles */
uniform vec3 right, up, eye, lamp, tint;
uniform float note, on, hit, blur, power, show, dim;
out vec4 o;
${NOISE}
${LAMP}
/* Words out of focus: many soft looks around a point, as a lens takes them. */
float print(sampler2D page, vec2 at, vec2 size, float lod) {
  if (blur < 0.5) return texture(page, at).r;
  float sum = 0.0;
  for (int i = 0; i < 12; i++) {
    float a = float(i) * 2.39996, r = sqrt((float(i) + 0.5) / 12.0) * blur * 0.75;
    sum += texture(page, at + vec2(cos(a), sin(a)) * r * size / vec2(180.0, 28.0), lod - 1.0).r;
  }
  return sum / 12.0;
}
void main() {
  vec2 b = abs(px) - vec2(116.0, 38.0) + 12.0;
  float d = length(max(b, 0.0)) + min(max(b.x, b.y), 0.0) - 12.0;
  float soft = max(fwidth(d), blur);
  float inside = smoothstep(soft * 0.5, -soft * 0.5, d);
  /* The glass is ground round at its edge, so the edge catches the lamp from the side. */
  vec2 g = b.x > 0.0 && b.y > 0.0 ? normalize(b) : b.x > b.y ? vec2(1, 0) : vec2(0, 1);
  g *= sign(px);
  vec3 out3 = right * g.x + up * g.y;
  vec3 N = normalize(cross(right, up) + out3 * smoothstep(-5.0, 0.5, d) * 1.3);
  vec3 L = lamp - world;
  float far = length(L);
  L /= far;
  float reach = far * 0.40;
  float fall = power / (1.0 + reach * reach * reach * reach);
  vec3 H = normalize(L + normalize(eye - world));
  float shine = pow(max(dot(N, H), 0.0), 70.0);
  float gloss = pow(max(dot(N, H), 0.0), 9.0);
  float line = (d + 0.9) / (0.7 + soft * 0.55);
  float edge = exp(-line * line) * 1.3 / (0.8 + soft * 0.28);
  vec3 c = mix(vec3(0.0035, 0.0045, 0.0085), vec3(0.0075, 0.0095, 0.0170), smoothstep(-38.0, 38.0, px.y));
  c += LAMP * fall * (0.030 + 0.16 * gloss + 0.60 * shine) + tint * 0.022 * on;
  vec2 q = vec2(px.x + 116.0, 38.0 - px.y);
  float lod = log2(max(blur * 1.6, 1.0));
  float k = length(q - vec2(24.0, 30.0));
  float seen = clamp(0.04 + fall * 1.5 + on * 0.5, 0.0, 1.15);
  c = mix(c, mix(vec3(0.20, 0.23, 0.30) * seen, tint * 1.6, on), smoothstep(5.0 + soft, 5.0 - soft * 0.3, k)) + tint * 0.12 * on * exp(-k * 0.10);
  vec2 w = (q - vec2(42.0, 14.0)) / vec2(180.0, 28.0);
  float title = print(words, cell.xy + clamp(w, 0.0, 1.0) * cell.zw, cell.zw, lod);
  if (w == clamp(w, 0.0, 1.0)) c += vec3(0.86, 0.92, 1.0) * title * seen;
  w = (q - vec2(42.0, 43.0)) / vec2(180.0, 20.0);
  float small = print(notes, vec2(clamp(w.x, 0.0, 1.0), (clamp(w.y, 0.0, 1.0) + note) / ${NOTES.length}.0), vec2(1.0, 0.2), lod);
  if (w == clamp(w, 0.0, 1.0)) c += mix(vec3(0.34, 0.40, 0.52), tint, 0.75 * on) * small * seen;
  c += edge * (vec3(0.012, 0.017, 0.034) + LAMP * fall * (0.25 + 2.2 * max(dot(out3, L), 0.0)) + tint * 0.20 * on);
  /* A run has just reached it. */
  float lick = fbm(vec3(px * 0.03, hit * 2.0), 3);
  c += burn(hit * (exp(d * 0.10) * (0.35 + lick) + edge));
  float halo = exp(-max(d, 0.0) * 0.075) * (1.0 - inside) * smoothstep(70.0, 20.0, d);
  vec3 around = tint * 0.035 * on + burn(hit * (0.4 + lick) * 0.6) + LAMP * fall * edge * 0.2;
  o = vec4((c * inside + around * halo) * dim, inside * 0.99) * show;
}`;

/** The pane under a card that is being written: the agent's code, as lines of marks. */
export const CODE_V = `#version 300 es
uniform mat4 view;
uniform vec3 at, right, up;
uniform float scale, code;
out vec2 px;
void main() {
  vec2 q = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 2.0 - 1.0;
  px = q * vec2(116.0, 46.0);
  /* It hangs just under the card, and drops into place. */
  float y = px.y - 38.0 - 7.0 - 46.0 + (1.0 - code) * 12.0;
  gl_Position = view * vec4(at + (right * px.x + up * y) * scale, 1.0);
}`;

export const CODE_F = `#version 300 es
precision highp float;
in vec2 px;
uniform vec3 tint;
uniform float code, typed, seed, blur, dim, show;
out vec4 o;
${NOISE}
void main() {
  vec2 b = abs(px) - vec2(116.0, 46.0) + 10.0;
  float d = length(max(b, 0.0)) + min(max(b.x, b.y), 0.0) - 10.0;
  float soft = max(fwidth(d), blur);
  float inside = smoothstep(soft * 0.5, -soft * 0.5, d);
  vec2 q = vec2(px.x + 116.0, 46.0 - px.y);
  /* Seven lines a second; once the pane is full, they scroll. */
  float line = typed * 7.0;
  float y = (q.y - 9.0) / 13.0 + max(line - 5.0, 0.0);
  float row = floor(y), fy = fract(y);
  float h1 = hash(vec3(row, seed, 1.0)), h2 = hash(vec3(row, seed, 2.0)), h3 = hash(vec3(row, seed, 3.0));
  float indent = 22.0 + floor(h1 * 3.0) * 11.0;
  float len = (36.0 + h2 * 130.0) * clamp(line - row, 0.0, 1.0);
  float x = q.x - indent;
  float thin = smoothstep(0.24 + soft / 13.0, 0.24, abs(fy - 0.5)) / (1.0 + blur * 0.25);
  float words = smoothstep(0.10, 0.16, fract(x / (16.0 + h3 * 24.0)));
  float mark = step(0.0, x) * smoothstep(len + 1.0 + blur, len - blur, x) * words * thin;
  float within = step(6.0, q.y) * step(q.y, 87.0);
  /* A new line is green, with its plus in the margin; the rest is what was there. */
  float added = step(0.38, h3);
  vec3 ink = mix(vec3(0.30, 0.36, 0.52), vec3(0.16, 0.80, 0.46), added);
  vec3 c = vec3(0.0030, 0.0040, 0.0085) + vec3(0.02, 0.10, 0.05) * added * step(row, line) * within * 0.10;
  c += ink * mark * within * 0.85;
  c += vec3(0.16, 0.80, 0.46) * added * step(row, line) * within * thin * smoothstep(3.0, 2.0, abs(q.x - 11.0)) * 0.8;
  /* The caret, where the agent is writing. */
  float here = step(row, line) * step(line, row + 1.0);
  c += vec3(0.75, 0.86, 1.0) * here * within * thin * smoothstep(4.0, 3.0, abs(x - len - 5.0)) * 1.6;
  float rim = (d + 0.9) / (0.7 + soft * 0.55);
  c += exp(-rim * rim) * (vec3(0.012, 0.017, 0.034) + tint * 0.30);
  o = vec4(c * inside * dim, inside * 0.94) * show * code;
}`;

/** The finished picture: the words of the page stay readable, then film. */
export const DEVELOP = `#version 300 es
precision highp float;
uniform sampler2D picture, bloom;
uniform vec2 res;
uniform vec4 quiet; /* where the page's words are: left, bottom, right, top, from 0 to 1 */
uniform float t, hush, flash;
out vec4 o;
${NOISE}
void main() {
  vec2 uv = gl_FragCoord.xy / res;
  vec2 off = (uv - 0.5) * dot(uv - 0.5, uv - 0.5) * 0.008;
  vec3 c = vec3(texture(picture, uv + off).r, texture(picture, uv).g, texture(picture, uv - off).b);
  c += texture(bloom, uv).rgb * 0.22;
  /* What glows also streaks sideways, as it does through a film lens. */
  vec3 streak = vec3(0.0);
  float shift = hash(vec3(gl_FragCoord.xy, fract(t * 3.1) * 173.0)) - 0.5;
  for (int i = -9; i <= 9; i++) {
    float k = float(i) + shift;
    streak += max(textureLod(bloom, uv + vec2(k * 0.015, 0.0), 0.0).rgb - 0.05, 0.0) * exp(-k * k * 0.045);
  }
  c += streak * vec3(0.30, 0.50, 1.00) * 0.036;
  vec2 mid = (quiet.xy + quiet.zw) * 0.5, half2 = (quiet.zw - quiet.xy) * 0.5;
  vec2 q = max(abs(uv - mid) - half2, 0.0) * vec2(res.x / res.y, 1.0);
  c *= 1.0 - hush * 0.82 * exp(-dot(q, q) * 26.0);
  vec2 p = (uv * 2.0 - 1.0);
  c *= 1.0 - 0.4 * smoothstep(0.5, 1.9, length(p));
  /* The room comes on: a soft flash, and a streak of light across the lens. */
  c += FLASH * flash * (0.12 / (dot(p, p) + 0.25) + 0.05 / (p.x * p.x * 0.05 + p.y * p.y * 9.0 + 0.02));
  c = (c * (2.51 * c + 0.03)) / (c * (2.43 * c + 0.59) + 0.14);
  c = pow(clamp(c, 0.0, 1.0), vec3(1.0 / 2.2));
  c += (hash(vec3(gl_FragCoord.xy, fract(t * 7.3) * 311.0)) - 0.5) * 0.022;
  o = vec4(c, 1.0);
}`;
