// A run that finishes while you watch it: a short burst of light from its graph. Once per run, and
// never over a click: the canvas lets the pointer through.
import { prefersReducedMotion } from '../../effects/motion';

const SECONDS = 1.7;
const SPARKS = 190;

export function celebrate(from: Element | null): void {
  if (!from || document.hidden || prefersReducedMotion()) return;
  const r = from.getBoundingClientRect();
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const ratio = Math.min(window.devicePixelRatio || 1, 2);
  canvas.width = window.innerWidth * ratio;
  canvas.height = window.innerHeight * ratio;
  canvas.setAttribute('aria-hidden', 'true');
  canvas.style.cssText =
    'position:fixed;inset:0;width:100%;height:100%;z-index:40;pointer-events:none';
  document.body.append(canvas);
  ctx.scale(ratio, ratio);
  ctx.lineCap = 'round';

  const css = getComputedStyle(document.documentElement);
  const colors = ['--ok', '--accent', '--fg'].map((name) =>
    css.getPropertyValue(name).trim(),
  );
  // The middle of what is on screen of it.
  const x = r.left + r.width / 2;
  const y = (Math.max(0, r.top) + Math.min(window.innerHeight, r.bottom)) / 2;
  const reach = Math.max(260, Math.min(720, r.width * 0.62));
  const sparks = Array.from({ length: SPARKS }, (_, i) => ({
    angle: (i / SPARKS) * Math.PI * 2 + Math.random() * 0.4,
    far: reach * (0.2 + Math.pow(Math.random(), 0.7) * 0.95),
    width: 0.8 + Math.pow(Math.random(), 3) * 2.4,
    life: 0.6 + Math.random() * 0.4,
    color: colors[i % colors.length]!,
  }));
  const out = (k: number) => 1 - Math.pow(1 - k, 4);

  let start: number | null = null;
  const draw = (now: number) => {
    start ??= now;
    const t = (now - start) / 1000 / SECONDS;
    if (t >= 1) return canvas.remove();
    ctx.clearRect(0, 0, window.innerWidth, window.innerHeight);
    // One thin wave, its edge fading into nothing on both sides.
    const wave = reach * 1.2 * out(Math.min(1, t * 1.15));
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(1, 0.6);
    const edge = ctx.createRadialGradient(0, 0, wave * 0.72, 0, 0, wave);
    edge.addColorStop(0, 'transparent');
    edge.addColorStop(0.85, colors[2]!);
    edge.addColorStop(1, 'transparent');
    ctx.globalAlpha = 0.34 * Math.pow(1 - t, 1.6);
    ctx.fillStyle = edge;
    ctx.beginPath();
    ctx.arc(0, 0, wave, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
    for (const s of sparks) {
      const k = t / s.life;
      if (k >= 1) continue;
      const head = s.far * out(k);
      const tail = s.far * out(Math.max(0, k - 0.03));
      const dx = Math.cos(s.angle);
      const dy = Math.sin(s.angle) * 0.68;
      ctx.globalAlpha = 1 - k * k;
      ctx.strokeStyle = s.color;
      ctx.lineWidth = s.width;
      ctx.beginPath();
      ctx.moveTo(x + dx * tail, y + dy * tail);
      ctx.lineTo(x + dx * head, y + dy * head);
      ctx.stroke();
    }
    requestAnimationFrame(draw);
  };
  requestAnimationFrame(draw);
}
