// ===== 매트로 카메라 각도 추정 =====
// 실외 타석 매트는 직사각형 → 테두리는 바닥 위 직선 두 묶음(타깃 방향 ∥, 옆 방향 ∥).
// 같은 묶음의 직선은 화면에서 한 점(소실점)으로 모임 → 소실점 방향 = 그 묶음의 3D 방향(카메라 좌표).
//  · 두 묶음이 다 보이면: 바닥 법선 = 두 방향의 외적 → 방위·숙임·기울기 모두 결정(초점거리도 검산)
//  · 한 묶음만 보이면: 카메라 가로축이 수평(기울기 0)이라고 보고 결정
// 매트 크기는 몰라도 됨(직사각형이기만 하면 됨).
const MatPose = (() => {
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const norm = a => { const n = Math.hypot(a[0], a[1], a[2]) || 1; return [a[0] / n, a[1] / n, a[2] / n]; };

  // 1) 직선 찾기: 그래디언트 방향을 이용한 허프(ρ,θ) → 봉우리 → 실제로 이어진 선분 길이 측정
  function lines(f, opts = {}) {
    const sc = Math.max(1, Math.round(f.w / 320));
    const w = Math.floor(f.w / sc), h = Math.floor(f.h / sc), g = new Float32Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let s = 0; for (let dy = 0; dy < sc; dy++) for (let dx = 0; dx < sc; dx++) s += f.gray[(y * sc + dy) * f.w + x * sc + dx];
      g[y * w + x] = s / (sc * sc);
    }
    // 잔디 결 같은 잔무늬를 줄이려고 5×5 평균 두 번
    const blur = (a) => {
      const t = new Float32Array(w * h), o = new Float32Array(w * h), R = 2;
      for (let y = 0; y < h; y++) { let acc = 0; for (let x = -R; x <= R; x++) acc += a[y * w + Math.min(w - 1, Math.max(0, x))]; for (let x = 0; x < w; x++) { t[y * w + x] = acc / (2 * R + 1); acc += a[y * w + Math.min(w - 1, x + R + 1)] - a[y * w + Math.max(0, x - R)]; } }
      for (let x = 0; x < w; x++) { let acc = 0; for (let y = -R; y <= R; y++) acc += t[Math.min(h - 1, Math.max(0, y)) * w + x]; for (let y = 0; y < h; y++) { o[y * w + x] = acc / (2 * R + 1); acc += t[Math.min(h - 1, y + R + 1) * w + x] - t[Math.max(0, y - R) * w + x]; } }
      return o;
    };
    const b = blur(blur(g));
    const mag = new Float32Array(w * h), ang = new Float32Array(w * h);
    const hist = new Uint32Array(256);
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const gx = b[i + 1] - b[i - 1], gy = b[i + w] - b[i - w];
      const m = Math.hypot(gx, gy); mag[i] = m; ang[i] = Math.atan2(gy, gx);
      hist[Math.min(255, m * 4 | 0)]++;
    }
    let acc = 0, T = 2; const tot = (w - 2) * (h - 2);
    for (let k = 255; k >= 0; k--) { acc += hist[k]; if (acc >= tot * 0.1) { T = Math.max(1.5, k / 4); break; } }
    const NT = 180, D = Math.ceil(Math.hypot(w, h)), A = new Float32Array(NT * (2 * D + 1));
    const ex = [], ey = [], et = [];
    for (let y = 2; y < h - 2; y++) for (let x = 2; x < w - 2; x++) {
      const i = y * w + x, m = mag[i]; if (m < T) continue;
      // 그래디언트 방향 이웃보다 작으면 건너뜀(가는 경계)
      const ux = Math.round(Math.cos(ang[i])), uy = Math.round(Math.sin(ang[i]));
      if (mag[i + uy * w + ux] > m || mag[i - uy * w - ux] > m) continue;
      let th = ang[i]; if (th < 0) th += Math.PI; // 직선 법선 방향 = 그래디언트 방향
      ex.push(x); ey.push(y); et.push(th);
      const k0 = Math.round(th / Math.PI * NT);
      for (let dk = -3; dk <= 3; dk++) {
        let k = k0 + dk, flip = 1; if (k < 0) { k += NT; flip = -1; } if (k >= NT) { k -= NT; flip = -1; }
        const t = k / NT * Math.PI, rho = flip * (x * Math.cos(t) + y * Math.sin(t));
        A[k * (2 * D + 1) + Math.round(rho) + D] += Math.min(1, m / (3 * T));
      }
    }
    // 봉우리(겹치지 않게)
    const peaks = [];
    for (let k = 0; k < NT; k++) for (let r = 1; r < 2 * D; r++) { const v = A[k * (2 * D + 1) + r]; if (v > Math.min(w, h) * 0.12) peaks.push([v, k, r - D]); }
    peaks.sort((p, q) => q[0] - p[0]);
    const chosen = [];
    for (const [v, k, rho] of peaks) {
      if (chosen.length >= 24) break;
      const t = k / NT * Math.PI;
      if (chosen.some(c => { let dt = Math.abs(c.t - t); dt = Math.min(dt, Math.PI - dt); return dt < 0.06 && Math.abs(c.rho - rho * (Math.abs(c.t - t) > Math.PI / 2 ? -1 : 1)) < 8; })) continue;
      chosen.push({ t, rho, v });
    }
    // 각 직선 위 경계점 → 가장 긴 연속 구간(틈 8px 허용)
    const out = [];
    for (const c of chosen) {
      const nx = Math.cos(c.t), ny = Math.sin(c.t), dx = -ny, dy = nx;
      const ss = [];
      for (let j = 0; j < ex.length; j++) {
        if (Math.abs(ex[j] * nx + ey[j] * ny - c.rho) > 1.6) continue;
        let dt = Math.abs(et[j] - c.t); dt = Math.min(dt, Math.PI - dt); if (dt > 0.12) continue;
        ss.push(ex[j] * dx + ey[j] * dy);
      }
      if (ss.length < 10) continue;
      ss.sort((p, q) => p - q);
      let best = [0, 0], s0 = ss[0], prev = ss[0], cnt = 1, bc = 0;
      for (let j = 1; j <= ss.length; j++) {
        if (j === ss.length || ss[j] - prev > 8) { if (prev - s0 > best[1] - best[0]) { best = [s0, prev]; bc = cnt; } if (j < ss.length) { s0 = ss[j]; cnt = 0; } }
        if (j < ss.length) { prev = ss[j]; cnt++; }
      }
      const len = best[1] - best[0];
      if (len < Math.min(w, h) * 0.18 || bc < len * 0.45) continue; // 짧거나 듬성듬성하면 버림
      const p0 = [c.rho * nx + best[0] * dx, c.rho * ny + best[0] * dy], p1 = [c.rho * nx + best[1] * dx, c.rho * ny + best[1] * dy];
      out.push({ a: [p0[0] * sc, p0[1] * sc], b: [p1[0] * sc, p1[1] * sc], len: len * sc, fill: bc / len });
    }
    return out;
  }

  // 2) 소실점 묶기(RANSAC): 직선 쌍의 교점 → 다른 직선들이 그 점을 향하는지(각도 2° 이내)
  function homLine(L) { return cross([L.a[0], L.a[1], 1], [L.b[0], L.b[1], 1]); }
  function towards(L, V) { // 직선 L이 소실점 V(동차)를 향하는 정도: 선분 방향과 '중점→V' 방향 사이 각
    const mx = (L.a[0] + L.b[0]) / 2, my = (L.a[1] + L.b[1]) / 2, ldx = L.b[0] - L.a[0], ldy = L.b[1] - L.a[1];
    const vx = V[0] - mx * V[2], vy = V[1] - my * V[2]; // V가 무한원점(V[2]=0)이면 방향 그대로
    const c = Math.abs(ldx * vx + ldy * vy) / (Math.hypot(ldx, ldy) * Math.hypot(vx, vy) + 1e-12);
    return Math.acos(Math.min(1, c));
  }
  function fitVP(Ls) { // 가중 최소제곱(동차): 각 직선 l·V=0
    const M = [[0, 0, 0], [0, 0, 0], [0, 0, 0]];
    for (const L of Ls) { const l = norm(homLine(L)), wgt = L.len; for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) M[i][j] += wgt * l[i] * l[j]; }
    // 가장 작은 고유값의 고유벡터(거듭제곱법: (tr·I − M) 최대 고유벡터)
    const tr = M[0][0] + M[1][1] + M[2][2], B = M.map((r, i) => r.map((v, j) => (i === j ? tr : 0) - v));
    let v = [0.3, 0.5, 0.8];
    for (let k = 0; k < 80; k++) { v = norm([dot(B[0], v), dot(B[1], v), dot(B[2], v)]); }
    return v;
  }
  function vanish(Ls, tolDeg = 2) {
    const tol = tolDeg * Math.PI / 180;
    let best = null;
    for (let i = 0; i < Ls.length; i++) for (let j = i + 1; j < Ls.length; j++) {
      const V = cross(homLine(Ls[i]), homLine(Ls[j]));
      if (Math.hypot(V[0], V[1], V[2]) < 1e-9) continue;
      let sc = 0; const inl = [];
      for (const L of Ls) if (towards(L, V) < tol) { sc += L.len; inl.push(L); }
      if (inl.length >= 2 && (!best || sc > best.sc)) best = { sc, inl };
    }
    if (!best) return null;
    const V = fitVP(best.inl);
    return { V, lines: Ls.filter(L => towards(L, V) < tol * 1.5), score: best.sc };
  }

  // 3) 자세: 카메라 숙임·기울기 후보를 훑으며, 각 후보에서 모든 직선을 바닥 위 방향(각 α)으로 되돌림
  //    → 직선들이 '서로 직각인 두 방향'에 가장 잘 모이는 후보 = 정답(매트 모서리 하나만 보여도 됨)
  //    f: 초점거리(px), 주점 = 화면 중앙. opts.side: 측면 촬영(타깃 방향이 광축에 수직에 가까움, 기본 true)
  function rotPR(pitch, roll) { // 카메라 좌표에서 본 위쪽(바닥 법선)
    const p = pitch * Math.PI / 180, r = roll * Math.PI / 180;
    // 숙임 p(아래로 +): 위쪽 = (0, −cos p, −sin p)... 카메라 y는 아래, z는 앞
    const up0 = [0, -Math.cos(p), -Math.sin(p)];
    // 기울기 r: 광축(z) 둘레 회전
    return [up0[0] * Math.cos(r) - up0[1] * Math.sin(r), up0[0] * Math.sin(r) + up0[1] * Math.cos(r), up0[2]];
  }
  function lineAngles(Ls, up, fpx, cx, cy) {
    // 지평선(화면) h = K^{-T} up
    const h = [up[0] / fpx, up[1] / fpx, up[2] - (up[0] * cx + up[1] * cy) / fpx];
    const hn = Math.hypot(h[0], h[1]);
    const e1 = norm([1 - up[0] * up[0], -up[0] * up[1], -up[0] * up[2]]), e2 = cross(up, e1);
    const out = [];
    for (const L of Ls) {
      // 바닥 직선은 지평선 아래(화면에서 −h 쪽이 아래가 되게 부호 맞춤). 지평선에 붙은 직선은 정보 없음
      const da = (h[0] * L.a[0] + h[1] * L.a[1] + h[2]) / hn, db = (h[0] * L.b[0] + h[1] * L.b[1] + h[2]) / hn;
      out.push(null);
      // up이 위를 향하면 바닥은 h<0 쪽. 지평선에서 2° 이내(먼 경계·하늘선)는 바닥 방향 정보가 없어 제외
      const mg = Math.max(4, fpx * 0.035);
      if (!(da < -mg && db < -mg)) continue;
      const V = cross(homLine(L), h);
      const d = norm([V[0] - cx * V[2], V[1] - cy * V[2], fpx * V[2]]);
      let al = Math.atan2(dot(d, e2), dot(d, e1)); if (al < 0) al += Math.PI; if (al >= Math.PI) al -= Math.PI;
      out[out.length - 1] = { al, d, L };
    }
    return out;
  }
  function scoreHyp(A, tolR) {
    // 두 직각 방향(α0, α0+90°)에 모이는 정도. α0 후보 = 각 직선의 α
    let best = { s: -1 };
    for (const c of A) {
      if (!c) continue;
      const a0 = c.al % (Math.PI / 2);
      let s = 0, n1 = 0, n2 = 0;
      for (const q of A) {
        if (!q) continue;
        let d = Math.abs(q.al - a0) % (Math.PI / 2); d = Math.min(d, Math.PI / 2 - d);
        if (d < tolR) {
          s += q.L.len * (1 - (d / tolR) ** 2);
          let e = Math.abs(q.al - a0); e = Math.min(e, Math.PI - e);
          if (e < Math.PI / 4) n1 += q.L.len; else n2 += q.L.len;
        }
      }
      if (s > best.s) best = { s, a0, n1, n2 };
    }
    return best;
  }
  // 테두리가 3개 이상(한 방향에 2개 이상)이면 기울기까지 계산, 2개(모서리 하나)뿐이면 기울기 0으로(평평한 매트에 둔 카메라)
  function estimate(f, opts = {}) {
    if (opts.level != null) return estimate1(f, opts);
    const free = estimate1(f, Object.assign({}, opts, { level: false }));
    if (free.ok && free.two && free.tLines.length + free.lLines.length >= 3 && Math.min(free.tLines.length, free.lLines.length) >= 1) { free.mode = 'free'; return free; }
    const lv = estimate1(f, Object.assign({}, opts, { level: true, lines: free.lines || opts.lines }));
    lv.mode = 'level';
    return lv.ok ? lv : free;
  }
  function estimate1(f, opts = {}) {
    const W = f.w, H = f.h, cx = W / 2, cy = H / 2;
    let fpx = opts.fpx || W * 0.785;
    let all = (opts.lines || lines(f)).filter(L => {
      if (opts.ball) { const b = opts.ball, mx = (L.a[0] + L.b[0]) / 2, my = (L.a[1] + L.b[1]) / 2; if (Math.hypot(mx - b.cx, my - b.cy) < b.r * 1.5 && L.len < b.r * 6) return false; }
      return true;
    });
    if (all.length < 1) return { ok: false, why: '매트 테두리 직선을 찾지 못함', lines: all };
    const tolR = 1.5 * Math.PI / 180, total = all.reduce((s, L) => s + L.len, 0);
    const rollPen = opts.rollPen == null ? 0.004 : opts.rollPen;
    let best = null;
    const tryH = (pitch, roll) => {
      const up = rotPR(pitch, roll), A = lineAngles(all, up, fpx, cx, cy), sc = scoreHyp(A, tolR);
      if (sc.s < 0) return;
      const two = sc.n1 > 0 && sc.n2 > 0;
      const v = sc.s * (two ? 1 : 0.5) - total * rollPen * Math.abs(roll);
      if (!best || v > best.v) best = { v, pitch, roll, up, A, sc, two };
    };
    const level = opts.level === true; // true면 기울기 0 고정(기본은 기울기도 추정, 작은 기울기 선호)
    const RR = level ? [0] : (() => { const a = []; for (let r = -10; r <= 10; r += 1) a.push(r); return a; })();
    for (let p = -15; p <= 70; p += 0.5) for (const r of RR) tryH(p, r);
    if (!best) return { ok: false, why: '바닥 위 직선이 없음(모두 지평선 위)', lines: all };
    // 정밀화: 거친 탐색에서 모인 직선들로 '직각 오차 제곱합'을 연속 최소화(숙임, 기울기)
    if (best.two) {
      const inl = best.A.map((q, i) => q ? i : -1).filter(i => i >= 0 && (() => { const q = best.A[i]; let d = Math.abs(q.al - best.sc.a0) % (Math.PI / 2); d = Math.min(d, Math.PI / 2 - d); return d < tolR; })()).map(i => all[i]);
      const J = (p, r) => {
        const A = lineAngles(inl, rotPR(p, r), fpx, cx, cy); let sx = 0, sy = 0, sw = 0;
        for (const q of A) { if (!q) return 1e9; sx += q.L.len * Math.cos(4 * q.al); sy += q.L.len * Math.sin(4 * q.al); sw += q.L.len; }
        const a0 = Math.atan2(sy, sx) / 4; let e = 0;
        for (const q of A) { let d = Math.abs(q.al - a0) % (Math.PI / 2); d = Math.min(d, Math.PI / 2 - d); e += q.L.len * d * d; }
        return e / sw + (level ? 0 : 1e-6 * r * r);
      };
      let p = best.pitch, r = best.roll, step = 0.5, cur = J(p, r);
      for (let it = 0; it < 200 && step > 0.002; it++) {
        let moved = false;
        for (const [dp, dr] of level ? [[step, 0], [-step, 0]] : [[step, 0], [-step, 0], [0, step], [0, -step]]) { const v = J(p + dp, r + dr); if (v < cur) { cur = v; p += dp; r += dr; moved = true; break; } }
        if (!moved) step /= 2;
      }
      const keep = best; best = null; tryH(p, r); if (!best || !best.two) best = keep;
    }
    // 한 방향 직선뿐이면 숙임·기울기를 정할 수 없음 → 설정의 숙임(opts.pitch)과 기울기 0으로
    if (!best.two) {
      best = null;
      const p0 = opts.pitch || 0;
      tryH(p0, 0);
      if (!best) return { ok: false, why: '매트 테두리가 한 방향만 보이고, 바닥 위 직선이 없음', lines: all };
    }
    const { up, A, sc } = best;
    const e1 = norm([1 - up[0] * up[0], -up[0] * up[1], -up[0] * up[2]]), e2 = cross(up, e1);
    const dirA = a => norm([0, 1, 2].map(i => e1[i] * Math.cos(a) + e2[i] * Math.sin(a)));
    const dA = dirA(sc.a0), dB = dirA(sc.a0 + Math.PI / 2);
    const fam = (a) => A.filter(q => q).filter(q => { let d = Math.abs(q.al - a); d = Math.min(d, Math.PI - d); return d < tolR; }).map(q => q.L);
    let linesA = fam(sc.a0), linesB = fam(sc.a0 + Math.PI / 2);
    // 어느 방향이 타깃? 측면 촬영이면 광축(z)에 더 수직인 방향, 후방이면 반대
    const side = opts.side !== false;
    let dT = dA, tLines = linesA, lLines = linesB;
    if ((side && Math.abs(dB[2]) < Math.abs(dA[2])) || (!side && Math.abs(dB[2]) > Math.abs(dA[2]))) { dT = dB; tLines = linesB; lLines = linesA; }
    if (dT[0] < 0 || (Math.abs(dT[0]) < 1e-6 && dT[2] < 0)) dT = dT.map(v => -v); // 기본: 화면 오른쪽으로 진행(샷 때 실제 방향으로 맞춤)
    const right = cross(dT, up);
    const M = [right, dT, up]; // 행 = 월드 축(x 오른쪽, y 타깃, z 위)의 카메라 좌표 → world = M·cam
    const zc = [M[0][2], M[1][2], M[2][2]], xc = [M[0][0], M[1][0], M[2][0]];
    const phi = Math.atan2(zc[0], zc[1]) * 180 / Math.PI, pitch = -Math.asin(Math.max(-1, Math.min(1, zc[2]))) * 180 / Math.PI;
    const roll = -Math.asin(Math.max(-1, Math.min(1, xc[2]))) * 180 / Math.PI; // camPose와 같은 부호
    const lenT = tLines.reduce((s, L) => s + L.len, 0), lenL = lLines.reduce((s, L) => s + L.len, 0);
    const conf = Math.min(1, (lenT + lenL) / (0.8 * Math.max(W, H))) * (best.two ? 1 : 0.5);
    const vpT = [fpx * dT[0] + cx * dT[2], fpx * dT[1] + cy * dT[2], dT[2]];
    return { ok: true, M, phi, pitch, roll, fpx, two: best.two, conf, tLines, lLines, lines: all, vpT };
  }

  // 공(화면 bx,by)을 지나 타깃 방향으로 가는 기준선(화면 선분, 화면 끝까지)
  function targetLine(est, bx, by, W, H) {
    const V = est.vpT; let dx, dy;
    if (Math.abs(V[2]) < 1e-9) { dx = V[0]; dy = V[1]; } else { dx = V[0] / V[2] - bx; dy = V[1] / V[2] - by; if (V[2] < 0) { dx = -dx; dy = -dy; } }
    const n = Math.hypot(dx, dy) || 1; dx /= n; dy /= n;
    const T = Math.hypot(W, H);
    return [[bx - dx * T, by - dy * T], [bx + dx * T, by + dy * T]];
  }
  return { lines, vanish, estimate, targetLine };
})();
if (typeof module !== 'undefined') module.exports = MatPose;
