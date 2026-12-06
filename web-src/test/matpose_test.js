const MS=require('./matsynth.js'), MP=require('../src/matpose.js'); const fs=require('fs');
const rows=[];
for (const hcam of [0.05,0.15,0.3]) for (const phi of [-90,-70,-50]) {
  const pitch = Math.atan2(hcam - 0.02, 0.4)*180/Math.PI; // 공을 바라보도록 숙임
  for (const roll of [0, 3]) {
    const s=MS.render({phi,pitch,roll,hcam,dist:0.4,seed:5});
    const t0=Date.now(); const e=MP.estimate(s,{fpx:s.fpx,ball:s.ball}); const ms=Date.now()-t0;
    if (process.env.SAVE && hcam===+process.env.SAVE && phi===-70 && roll===0) fs.writeFileSync('/tmp/m.pgm',Buffer.concat([Buffer.from(`P5 ${s.w} ${s.h} 255\n`),Buffer.from(s.gray)]));
    rows.push(`높이 ${hcam}m 방위 ${phi}° 숙임 ${pitch.toFixed(0)}° 기울기 ${roll}° → `+(e.ok?`방위 ${e.phi.toFixed(1)} (오차 ${(e.phi-phi).toFixed(1)}) 숙임 ${e.pitch.toFixed(1)} 기울기 ${e.roll.toFixed(1)} 두묶음 ${e.two} 직선 ${e.tLines.length}/${e.lLines.length} 신뢰 ${e.conf.toFixed(2)} f ${e.fEst?e.fEst.toFixed(0):'-'}/${s.fpx}`:`실패: ${e.why} (직선 ${e.lines.length})`)+` ${ms}ms`);
  }
}
console.log(rows.join('\n'));
