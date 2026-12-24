// The launch's shaders (WebGL 2). Fire only adds light, so nothing here needs sorting; the sum is
// bloomed and graded like film at the end.

export const NOISE = `
float hash(vec3 p) {
  p = fract(p * 0.3183099 + 0.1);
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}
float noise(vec3 x) {
  vec3 i = floor(x), f = fract(x);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(mix(hash(i), hash(i + vec3(1, 0, 0)), f.x), mix(hash(i + vec3(0, 1, 0)), hash(i + vec3(1, 1, 0)), f.x), f.y),
    mix(mix(hash(i + vec3(0, 0, 1)), hash(i + vec3(1, 0, 1)), f.x), mix(hash(i + vec3(0, 1, 1)), hash(i + vec3(1, 1, 1)), f.x), f.y),
    f.z);
}
float fbm(vec3 p, int n) {
  float v = 0.0, a = 0.5;
  for (int i = 0; i < n; i++) { v += a * noise(p); p = p * 2.03 + 11.7; a *= 0.5; }
  return v;
}
/* The colour of something this hot: deep blue, blue, ice, white. */
const vec3 FLASH = vec3(0.50, 0.70, 1.00);
vec3 burn(float x) {
  x = max(x, 0.0);
  return vec3(0.022, 0.070, 0.500) * x + vec3(0.090, 0.230, 0.580) * x * x + vec3(0.230, 0.250, 0.270) * x * x * x;
}`;

export const QUAD = `#version 300 es
void main() {
  gl_Position = vec4(vec2((gl_VertexID << 1) & 2, gl_VertexID & 2) * 2.0 - 1.0, 0.0, 1.0);
}`;

/** The smoke everything burns in, lit by how much is burning. */
export const SMOKE = `#version 300 es
precision highp float;
uniform vec2 res, shift, lens;
uniform float t, energy, roll, ahead;
out vec4 o;
${NOISE}
void main() {
  vec2 p = gl_FragCoord.xy / res * 2.0 - 1.0 - shift;
  vec3 d = normalize(vec3(p * lens, -1.0));
  float c = cos(roll), s = sin(roll);
  d.xy = vec2(c * d.x - s * d.y, s * d.x + c * d.y);
  float r = length(d.xy);
  float n = fbm(vec3(d.xy * 2.6 / (0.35 + r), ahead * 0.05 + t * 0.15), 4);
  float m = fbm(vec3(d.xy * 5.0 / (0.3 + r) + n * 2.0, ahead * 0.11), 3);
  float cloud = n * n * m * 3.0;
  o = vec4(vec3(0.003, 0.004, 0.007) + vec3(0.010, 0.026, 0.042) * n * m + burn(cloud * (0.10 + energy * 0.22)) * 0.5, 1.0);
}`;

/** A trail: a ribbon of fire along a curve, facing the camera. */
export const TRAIL_V = `#version 300 es
layout(location = 0) in vec2 at; /* along, across */
uniform mat4 view;
uniform vec3 eye, a, b, c, d;
uniform float wide;
out vec2 uv;
out float depth, run;
vec3 curve(float s) {
  float r = 1.0 - s;
  return r * r * r * a + 3.0 * r * r * s * b + 3.0 * r * s * s * c + s * s * s * d;
}
void main() {
  vec3 p = curve(at.x);
  vec3 way = normalize(curve(min(at.x + 0.01, 1.0)) - curve(max(at.x - 0.01, 0.0)));
  vec3 side = normalize(cross(way, eye - p) + 1e-5);
  uv = at;
  run = at.x * distance(a, d);
  gl_Position = view * vec4(p + side * at.y * wide, 1.0);
  depth = gl_Position.w;
}`;

export const TRAIL_F = `#version 300 es
precision highp float;
in vec2 uv;
in float depth, run;
uniform float t, head, size, seed, heat, ghost;
out vec4 o;
${NOISE}
void main() {
  float behind = (head - uv.x) * size;
  if (behind < 0.0) {
    /* Not burnt yet: the thin dashed line the app draws. */
    float px = fwidth(uv.y);
    float thin = smoothstep(0.022 + px, 0.022, abs(uv.y)) * min(1.0, 0.044 / px + 0.25);
    float dash = smoothstep(0.42, 0.5, abs(fract(run * 2.2) - 0.5) * 2.0);
    o = vec4(vec3(0.16, 0.21, 0.34) * thin * dash * ghost * smoothstep(0.4, 3.0, depth), 0.0);
    return;
  }
  float fresh = exp(-behind * 0.22);
  float lick = fbm(vec3(run * 0.9 - t * 5.0, uv.y * 2.6, seed * 9.0 + t * 1.6), 4);
  /* A white-hot thread, in flames that widen and tear behind the head. */
  float v = uv.y + (lick - 0.5) * 0.35 * (1.0 - fresh * 0.6);
  float tip = smoothstep(0.0, 0.5, behind);
  float core = exp(-v * v * 700.0) * (0.9 + 2.0 * fresh);
  float flame = exp(-v * v * mix(16.0, 60.0, fresh)) * smoothstep(0.30, 0.75, lick + fresh * 0.25);
  float x = core * 0.7 + flame * (0.35 + 0.8 * fresh);
  float end = smoothstep(1.0, 0.75, abs(uv.y));
  o = vec4(burn(x * heat) * end * tip * smoothstep(0.4, 3.0, depth), 0.0);
}`;

/** One explosion, on a square that faces the camera. */
export const BLAST_V = `#version 300 es
uniform mat4 view;
uniform vec3 at, right, up;
uniform float reach;
out vec2 q;
void main() {
  q = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 2.0 - 1.0;
  gl_Position = view * vec4(at + (right * q.x + up * q.y) * reach, 1.0);
}`;

export const BLAST_F = `#version 300 es
precision highp float;
in vec2 q;
uniform float age, seed, fade, fine, shock, sun;
out vec4 o;
${NOISE}
void main() {
  float r = length(q);
  if (r > 1.0) discard;
  vec2 dir = q / max(r, 1e-4);
  float b = age;
  float heat = exp(-b * 2.1);
  float front = 0.66 * (1.0 - exp(-b * 5.5));
  int n4 = fine > 0.5 ? 5 : 3;
  vec3 col = vec3(0.0);
  if (heat > 0.02) {
    float n = fbm(vec3(dir * 1.9 + seed * 7.0, r * 2.2 - b * 1.7), n4);
    float m = fbm(vec3(q * 4.6 / (0.30 + front) + n * 1.9 + seed * 3.0, b * 0.9 + seed), n4);
    float body = smoothstep(front, front * 0.25, r + (n - 0.5) * 1.5 * front);
    float veins = pow(1.0 - abs(2.0 * m - 1.0), 7.0);
    float shell = exp(-pow((r + (n - 0.5) * 0.35 * front - front * 0.8) / (0.05 + b * 0.09), 2.0));
    col += burn((m * m * 2.0 + veins * 1.5) * body * heat * 1.5 + shell * m * heat * 0.9);
    /* Beams through the gas, and the shock running ahead of it, split like light through glass. */
    float beam = pow(noise(vec3(dir * 6.0 + seed * 5.0, b * 2.5)), 5.0);
    col += burn(beam * 2.6 * heat * heat * exp(-r * 2.4));
    for (int i = 0; i < 3; i++) {
      float c = float(i);
      float ring = (r - 0.97 * (1.0 - exp(-b * 4.2)) * (1.0 - c * 0.022)) / (0.010 + b * 0.030 + n * 0.02);
      vec3 tint = vec3(i == 0 ? 0.35 : 0.08, i == 1 ? 0.55 : 0.20, i == 2 ? 0.90 : 0.35);
      col += tint * exp(-ring * ring) * heat * n * n * 1.6 * shock;
    }
    col += FLASH * exp(-b * 13.0) * 0.035 / (r * r + 0.012) * smoothstep(1.0, 0.1, r);
  }
  /* What is left is a small sun. */
  float left = sun * smoothstep(0.0, 0.12, b);
  float skin = fbm(vec3(q * 60.0, b * 2.0 + seed), 3);
  col += burn(smoothstep(0.050, 0.040, r) * (0.9 + skin * 1.1)) * left;
  col += FLASH * left * 0.0007 / (r * r + 0.0016);
  o = vec4(col * smoothstep(1.0, 0.85, r) * fade, 0.0);
}`;

/** A task's card, as the app draws it, in pixels of the app. */
export const CARD_V = `#version 300 es
uniform mat4 view;
uniform vec3 at, right, up;
uniform float scale;
out vec2 px;
void main() {
  vec2 q = vec2(gl_VertexID & 1, gl_VertexID >> 1) * 2.0 - 1.0;
  px = q * vec2(116.0 + 60.0, 38.0 + 60.0);
  gl_Position = view * vec4(at + (right * px.x + up * px.y) * scale, 1.0);
}`;

export const CARD_F = `#version 300 es
precision highp float;
in vec2 px;
uniform sampler2D words, notes;
uniform vec4 cell; /* where the title is in the picture of titles */
uniform float stage, fire, show; /* 0 waiting, 1 running, 2 merged */
out vec4 o;
${NOISE}
void main() {
  vec2 b = abs(px) - vec2(116.0, 38.0) + 12.0;
  float d = length(max(b, 0.0)) + min(max(b.x, b.y), 0.0) - 12.0;
  float aa = max(fwidth(d), 0.01);
  float inside = smoothstep(aa * 0.5, -aa * 0.5, d);
  float edge = smoothstep(aa, 0.0, abs(d + 0.7) - 0.8) * min(1.0, 1.6 / aa + 0.3);
  vec3 state = stage < 0.5 ? vec3(0.20, 0.22, 0.26) : stage < 1.5 ? vec3(0.22, 0.42, 1.0) : vec3(0.08, 0.72, 0.34);
  float on = step(0.5, stage);
  vec3 c = mix(vec3(0.011, 0.013, 0.019), vec3(0.020, 0.023, 0.032), smoothstep(-38.0, 38.0, px.y)) + state * 0.035 * on;
  vec2 q = vec2(px.x + 116.0, 38.0 - px.y);
  float k = length(q - vec2(24.0, 30.0));
  c = mix(c, state * 1.5, smoothstep(5.0 + aa, 5.0, k)) + state * 0.10 * on * exp(-k * 0.12);
  vec2 w = (q - vec2(42.0, 14.0)) / vec2(180.0, 28.0);
  float title = texture(words, cell.xy + clamp(w, 0.0, 1.0) * cell.zw).r;
  if (w == clamp(w, 0.0, 1.0)) c += vec3(0.95) * title * (0.55 + 0.45 * on);
  w = (q - vec2(42.0, 43.0)) / vec2(180.0, 20.0);
  float note = texture(notes, vec2(clamp(w.x, 0.0, 1.0), (clamp(w.y, 0.0, 1.0) + stage) / 3.0)).r;
  if (w == clamp(w, 0.0, 1.0)) c += mix(vec3(0.40), state, 0.55) * note;
  c = mix(c, mix(vec3(0.10, 0.11, 0.14), state * 0.9, 0.75 * on), edge);
  /* Where it goes off, it glows through from its edges and cools. */
  float lick = fbm(vec3(px * 0.035, fire * 3.0), 3);
  c += burn(fire * (exp(d * 0.10) * (0.5 + lick) + edge * 1.2));
  float halo = exp(-max(d, 0.0) * 0.10) * (1.0 - inside) * smoothstep(60.0, 20.0, d);
  o = vec4(c * inside + (state * 0.16 * on + burn(fire * (0.5 + lick) * 0.8)) * halo, inside * 0.94) * show;
}`;

/** Sparks, drawn as the streak each one flies in a moment. */
export const SPARK_V = `#version 300 es
layout(location = 0) in vec3 from;
layout(location = 1) in vec3 way;
layout(location = 2) in vec3 born; /* when, for how long, how thick */
uniform mat4 view;
uniform float t, ratio;
out float life, across;
vec3 fly(float age) { return from + way * (1.0 - exp(-age * 2.2)) / 2.2; }
void main() {
  float age = t - born.x;
  life = 1.0 - age / born.y;
  float end = float(gl_VertexID & 1), side = float(gl_VertexID >> 1) * 2.0 - 1.0;
  across = side;
  vec4 a = view * vec4(fly(max(age - 0.045, 0.0)), 1.0);
  vec4 b = view * vec4(fly(max(age, 0.0)), 1.0);
  if (age < 0.0 || life <= 0.0 || a.w < 0.3 || b.w < 0.3) { gl_Position = vec4(2.0, 2.0, 2.0, 1.0); return; }
  vec2 pa = a.xy / a.w * vec2(ratio, 1.0), pb = b.xy / b.w * vec2(ratio, 1.0);
  vec2 d = pb - pa;
  d = length(d) > 1e-5 ? normalize(d) : vec2(1.0, 0.0);
  vec2 p = mix(pa, pb, end);
  float w = clamp(born.z / mix(a.w, b.w, end), 0.0010, 0.0052) * (0.35 + 0.65 * end);
  p += vec2(-d.y, d.x) * side * w + d * (end * 2.0 - 1.0) * w;
  gl_Position = vec4(p / vec2(ratio, 1.0), 0.0, 1.0);
}`;

export const SPARK_F = `#version 300 es
precision highp float;
in float life, across;
out vec4 o;
void main() {
  float x = life * (1.0 - across * across);
  o = vec4((vec3(0.50, 0.70, 1.00) * (x + x * x * 2.0)) * 0.9, 0.0);
}`;

/** Halves the picture, and the first time keeps only its light. */
export const DOWN = `#version 300 es
precision highp float;
uniform sampler2D src;
uniform vec2 px;
uniform float first;
out vec4 o;
void main() {
  vec2 uv = gl_FragCoord.xy * 2.0 * px;
  vec3 c = texture(src, uv).rgb * 0.5;
  c += texture(src, uv + px * vec2(1.0, 1.0)).rgb * 0.125;
  c += texture(src, uv + px * vec2(-1.0, 1.0)).rgb * 0.125;
  c += texture(src, uv + px * vec2(1.0, -1.0)).rgb * 0.125;
  c += texture(src, uv + px * vec2(-1.0, -1.0)).rgb * 0.125;
  if (first > 0.5) { float l = max(c.r, max(c.g, c.b)); c *= smoothstep(0.3, 1.2, l); c = min(c, vec3(5.0)); }
  o = vec4(c, 1.0);
}`;

export const UP = `#version 300 es
precision highp float;
uniform sampler2D src;
uniform vec2 px, res;
out vec4 o;
void main() {
  vec2 uv = gl_FragCoord.xy / res;
  vec3 c = texture(src, uv).rgb * 4.0;
  for (int i = 0; i < 4; i++) {
    float a = float(i) * 1.5707963;
    vec2 d = vec2(cos(a), sin(a)) * px;
    c += texture(src, uv + d).rgb * 2.0;
    c += texture(src, uv + vec2(d.x - d.y, d.x + d.y)).rgb;
  }
  o = vec4(c / 16.0, 1.0);
}`;

/** The finished frame over the page: the button heating up, the film, and the fire burning away. */
export const FINAL = `#version 300 es
precision highp float;
uniform sampler2D picture, bloom;
uniform vec2 res, at, goal;
uniform float t, bang, meet, clear; /* how long the ending takes */
uniform bool bare; /* nothing was shot: only the ending plays */
out vec4 o;
${NOISE}
/* The film as it was shot, at p. */
vec3 shot(vec2 p) {
  vec2 uv = p * vec2(res.y / res.x, 1.0) * 0.5 + 0.5;
  return texture(picture, uv).rgb + texture(bloom, uv).rgb * 0.22;
}
vec3 film(vec3 c) {
  c = (c * (2.51 * c + 0.03)) / (c * (2.43 * c + 0.59) + 0.14);
  return pow(clamp(c, 0.0, 1.0), vec3(1.0 / 2.2));
}
void main() {
  vec2 uv = gl_FragCoord.xy / res;
  vec2 p = (gl_FragCoord.xy * 2.0 - res) / res.y;
  float grain = hash(vec3(gl_FragCoord.xy, fract(t * 7.3) * 311.0)) - 0.5;
  vec2 q = p - at;
  float r = length(q);
  vec2 dir = q / max(r, 1e-4);
  if (bang < 0.0) {
    /* The page goes dim and the light runs into the button, until it can't hold it. */
    float k = clamp(t / (t - bang), 0.0, 1.0);
    float lines = pow(noise(vec3(dir * 9.0, log(r + 0.05) * 2.2 + k * k * 9.0)), 5.0);
    float x = k * k * (0.014 / (r * r + 0.010) + lines * 4.0 * exp(-r * 1.2)) + k * k * k * k * 0.05 / (r * r + 0.014);
    vec3 c = film(burn(x));
    o = vec4(c, max(max(c.r, c.g), clamp(k * 0.9 * smoothstep(0.0, 0.9, r + 0.25), 0.0, 1.0)));
    return;
  }
  if (meet < 0.0) {
    vec2 off = (uv - 0.5) * dot(uv - 0.5, uv - 0.5) * 0.014;
    vec3 c = vec3(texture(picture, uv + off).r, texture(picture, uv).g, texture(picture, uv - off).b);
    c += texture(bloom, uv).rgb * 0.22;
    c *= 1.0 - 0.35 * smoothstep(0.6, 2.0, length(p * vec2(0.8, 1.0)));
    c += FLASH * (5.0 * exp(-bang * 34.0) + 0.5 * exp(-bang * 11.0) / (r * r * 5.0 + 0.4));
    /* Everything running into one point, brighter and brighter. */
    float last = smoothstep(-0.32, 0.0, meet);
    c += FLASH * last * last * last * (0.08 / (dot(p - goal, p - goal) + 0.02));
    float a = smoothstep(r - 0.25, r, bang * 24.0);
    o = vec4((film(c) + grain * 0.03) * a, a);
    return;
  }
  /* The ending opens onto the next page. */
  float hold = bare ? 0.07 : 0.0; /* while the next page gets ready */
  float k = clamp((meet - hold) / (clear - hold), 0.0, 1.0);
  float far = length(vec2(res.x / res.y, 1.0)) + length(goal);
  p -= goal;
  r = length(p);
  dir = p / max(r, 1e-4);
  /* One clean ring of light sweeps out, and the film rushes away ahead of it. */
  float edge = (far + 0.5) * (1.0 - pow(1.0 - k, 2.2));
  vec3 c = vec3(0.0);
  for (int i = 0; i < 10; i++) c += shot(goal + p * (1.0 - k * 0.45 - float(i) * 0.035 * smoothstep(0.0, 0.2, k)));
  c = c * 0.1 + FLASH * (0.08 / (r * r + 0.02) + 0.45 * exp(-meet * 14.0));
  if (bare) {
    float lines = pow(noise(vec3(dir * 9.0, log(r + 0.05) * 1.6 - meet * 7.0)), 4.0);
    c += burn(0.12 + lines * 3.2 * exp(-r * 0.35) + 0.16 / (r * r + 0.25));
  }
  float soft = 0.014 + 0.03 * k;
  float outside = k > 0.0 ? smoothstep(edge - soft, edge, r) : 1.0;
  float x = (r - edge) / soft;
  vec3 ring = mix(FLASH, vec3(1.0), 0.6) * exp(-x * x);
  /* Its glow, with fine streaks torn off it, stays close behind. */
  float behind = max(edge - r, 0.0);
  float streaks = pow(noise(vec3(dir * 34.0, 3.0)), 3.0) * exp(-behind * 7.0) * step(r, edge) * smoothstep(0.1, 0.5, r);
  float halo = 0.16 * exp(-abs(r - edge) * 7.0);
  vec3 glow = film((ring * 1.3 + FLASH * (halo + streaks * 1.1)) * (1.0 - k * k));
  vec3 seen = (film(c) + grain * 0.03) * outside + glow;
  o = vec4(seen, clamp(max(outside, max(glow.r, max(glow.g, glow.b))), 0.0, 1.0));
}`;
