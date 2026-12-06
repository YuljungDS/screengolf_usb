const MS=require('./matsynth.js'), MP=require('../src/matpose.js');
for (const hcam of [0.05,0.15,0.3]) for (const phi of [-90,-70,-50]) for (const roll of [0,3]) {
  const pitch=Math.atan2(hcam-0.02,0.4)*180/Math.PI, o={phi,pitch,roll,hcam,dist:0.4,W:640,H:400,fpx:320};
  const L=MS.edges(o); const e=MP.estimate({w:640,h:400},{fpx:320,lines:L,level:process.env.FREE?false:true});
  console.log(`높이 ${hcam} 방위 ${phi} 숙임 ${pitch.toFixed(1)} 기울기 ${roll} | 테두리 ${L.length}개 →`, e.ok?`방위 ${e.phi.toFixed(1)} 숙임 ${e.pitch.toFixed(1)} 기울기 ${e.roll.toFixed(1)} 두방향 ${e.two}`:e.why);
}
