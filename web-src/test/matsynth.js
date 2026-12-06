// 매트 장면 합성: 실외 타석 매트(인조잔디 결 + 검은 고무 테두리)와 바닥, 공 — 카메라 자세를 알고 그림
// 월드: x 오른쪽, y 타깃, z 위. 공 (0,0,R). 매트 x∈[x0,x1], y∈[y0,y1]
const R = 0.021335;
function render(o) {
  const W = o.W || 640, H = o.H || 400;
  const f = o.fpx || W * 0.5; // 광각(사용자 카메라)
  const phi = o.phi * Math.PI / 180, pit = (o.pitch || 0) * Math.PI / 180, rl = (o.roll || 0) * Math.PI / 180;
  // 카메라 축(월드): z 앞, x 오른쪽, y 아래
  const z = [Math.sin(phi) * Math.cos(pit), Math.cos(phi) * Math.cos(pit), -Math.sin(pit)];
  const cr = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const nz = v => { const n = Math.hypot(...v); return v.map(x => x / n); };
  const x0 = nz(cr(z, [0, 0, 1])), y0 = cr(z, x0);
  const xa = x0.map((v, i) => v * Math.cos(rl) + y0[i] * Math.sin(rl)), ya = x0.map((v, i) => -v * Math.sin(rl) + y0[i] * Math.cos(rl));
  // 카메라 위치: 공에서 dist만큼 뒤(바라보는 반대쪽), 높이 hcam
  const dist = o.dist || 0.4, hc = o.hcam || 0.06;
  const C = [-z[0] / Math.hypot(z[0], z[1]) * dist, -z[1] / Math.hypot(z[0], z[1]) * dist, hc];
  const mat = o.mat || { x0: -1.0, x1: 0.5, y0: -0.75, y1: 0.75 }, bw = o.border == null ? 0.03 : o.border;
  let rng = o.seed || 3; const rnd = () => (rng = (rng * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const g = new Uint8Array(W * H);
  const hash = (a, b) => { let s = Math.sin(a * 127.1 + b * 311.7) * 43758.5; return s - Math.floor(s); };
  for (let v = 0; v < H; v++) for (let u = 0; u < W; u++) {
    const dc = [(u - W / 2) / f, (v - H / 2) / f, 1];
    const d = [0, 1, 2].map(i => xa[i] * dc[0] + ya[i] * dc[1] + z[i] * dc[2]);
    let val;
    // 공
    const oc = [C[0], C[1], C[2] - R], bb = 2 * (d[0] * oc[0] + d[1] * oc[1] + d[2] * oc[2]), aa = d[0] ** 2 + d[1] ** 2 + d[2] ** 2, cc = oc[0] ** 2 + oc[1] ** 2 + oc[2] ** 2 - R * R;
    const disc = bb * bb - 4 * aa * cc;
    if (disc > 0 && (-bb - Math.sqrt(disc)) > 0) { const t = (-bb - Math.sqrt(disc)) / (2 * aa), p = [C[0] + d[0] * t, C[1] + d[1] * t, C[2] + d[2] * t - R]; val = 150 + 80 * Math.max(0, (p[2] / R + 0.3)) ; }
    else if (d[2] < -1e-6) {
      const t = -C[2] / d[2], X = C[0] + d[0] * t, Y = C[1] + d[1] * t;
      const inM = X > mat.x0 && X < mat.x1 && Y > mat.y0 && Y < mat.y1;
      const inB = inM && (X < mat.x0 + bw || X > mat.x1 - bw || Y < mat.y0 + bw || Y > mat.y1 - bw);
      if (inB) val = 40 + 10 * hash(X * 300, Y * 300);
      else if (inM) val = 95 + 40 * (hash(X * 400 | 0, Y * 400 | 0) - 0.5) + 12 * Math.sin(X * 250); // 인조잔디 결
      else val = (o.ground || 150) + 30 * (hash(X * 60 | 0, Y * 60 | 0) - 0.5);
      if (t > 25) val = 170;
    } else val = 200 - 30 * Math.min(1, -d[2] * 3);
    g[v * W + u] = Math.max(0, Math.min(255, Math.round(val + (rnd() - 0.5) * 8)));
  }
  // 공 화면 위치
  const Pc = [0 - C[0], 0 - C[1], R - C[2]];
  const cc2 = [Pc[0] * xa[0] + Pc[1] * xa[1] + Pc[2] * xa[2], Pc[0] * ya[0] + Pc[1] * ya[1] + Pc[2] * ya[2], Pc[0] * z[0] + Pc[1] * z[1] + Pc[2] * z[2]];
  const ball = { cx: W / 2 + f * cc2[0] / cc2[2], cy: H / 2 + f * cc2[1] / cc2[2], r: f * R / cc2[2] };
  return { gray: g, w: W, h: H, fpx: f, ball };
}
module.exports = { render };
if (require.main === module) {
  const fs = require('fs'); const s = render({ phi: -60, pitch: 3, dist: 0.4, hcam: 0.06 });
  fs.writeFileSync('/tmp/mat.pgm', Buffer.concat([Buffer.from(`P5 ${s.w} ${s.h} 255\n`), Buffer.from(s.gray)]));
  console.log(s.ball);
}
// 매트 테두리를 화면에 정확히 투영한 선분(시험용: 직선 찾기를 빼고 자세 계산만 검증)
function edges(o) {
  const W = o.W || 640, H = o.H || 400, f = o.fpx || W * 0.5;
  const phi = o.phi * Math.PI / 180, pit = (o.pitch || 0) * Math.PI / 180, rl = (o.roll || 0) * Math.PI / 180;
  const z = [Math.sin(phi) * Math.cos(pit), Math.cos(phi) * Math.cos(pit), -Math.sin(pit)];
  const cr = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const nz = v => { const n = Math.hypot(...v); return v.map(x => x / n); };
  const x0 = nz(cr(z, [0, 0, 1])), y0 = cr(z, x0);
  const xa = x0.map((v, i) => v * Math.cos(rl) + y0[i] * Math.sin(rl)), ya = x0.map((v, i) => -v * Math.sin(rl) + y0[i] * Math.cos(rl));
  const dist = o.dist || 0.4, hc = o.hcam || 0.06;
  const C = [-z[0] / Math.hypot(z[0], z[1]) * dist, -z[1] / Math.hypot(z[0], z[1]) * dist, hc];
  const m = o.mat || { x0: -1.0, x1: 0.5, y0: -0.75, y1: 0.75 };
  const proj = P => { const d = [P[0] - C[0], P[1] - C[1], P[2] - C[2]]; const c = [d[0] * xa[0] + d[1] * xa[1] + d[2] * xa[2], d[0] * ya[0] + d[1] * ya[1] + d[2] * ya[2], d[0] * z[0] + d[1] * z[1] + d[2] * z[2]]; return c[2] > 0.05 ? [W / 2 + f * c[0] / c[2], H / 2 + f * c[1] / c[2]] : null; };
  const segs = [[[m.x0, m.y0], [m.x0, m.y1]], [[m.x1, m.y0], [m.x1, m.y1]], [[m.x0, m.y0], [m.x1, m.y0]], [[m.x0, m.y1], [m.x1, m.y1]]];
  const out = [];
  for (const [A, B] of segs) {
    const pts = []; for (let k = 0; k <= 200; k++) { const t = k / 200; const p = proj([A[0] + (B[0] - A[0]) * t, A[1] + (B[1] - A[1]) * t, 0]); if (p && p[0] >= 0 && p[0] < W && p[1] >= 0 && p[1] < H) pts.push(p); }
    if (pts.length > 20) { const a = pts[0], b = pts[pts.length - 1]; out.push({ a, b, len: Math.hypot(b[0] - a[0], b[1] - a[1]), fill: 1 }); }
  }
  return out.filter(L => L.len > 30);
}
module.exports.edges = edges;
