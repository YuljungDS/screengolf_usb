import asyncio, base64
from playwright.async_api import async_playwright
RAW = base64.b64encode(open('/tmp/matframe.raw','rb').read()).decode()
JS = """
([B64]) => new Promise(res => {
  const raw = Uint8Array.from(atob(B64), c => c.charCodeAt(0)); const W=640,H=400;
  const ch = new MessageChannel(); const nat = ch.port1; let inflight=0, i=0;
  nat.onmessage = e => { const d=e.data; if (d==='ack') { inflight--; return; } const m=JSON.parse(d);
    if (m.cmd==='list'||m.cmd==='hello') nat.postMessage(JSON.stringify({type:'status',state:'idle',device:'FAKE',sizes:['640x400'],modes:[{w:640,h:400,type:7,fps:120,fpsList:[120]}]}));
    if (m.cmd==='start') { nat.postMessage(JSON.stringify({type:'status',state:'open',device:'FAKE',size:'640x400',modeFps:120,modeType:'MJPEG',msg:'열림'})); tick(); } };
  const tick = () => {
    if (i >= 120) { setTimeout(() => {
        const before = document.getElementById('poseInfo').textContent, mode = document.getElementById('sCamMode').value;
        document.getElementById('matBtn').click();
        setTimeout(() => res({ autoMode: mode, autoPose: before, msg: document.getElementById('camMsg').textContent, pose: document.getElementById('poseInfo').textContent, swapVisible: document.getElementById('matSwap').style.display }), 300);
      }, 300); return; }
    if (inflight>=3) { setTimeout(tick,2); return; }
    const buf = new ArrayBuffer(16+W*H), dv=new DataView(buf); dv.setUint16(0,W,true); dv.setUint16(2,H,true); dv.setBigInt64(4, BigInt(1e12 + i*8333333), true); dv.setInt32(12,i,true);
    new Uint8Array(buf,16).set(raw); nat.postMessage(buf,[buf]); inflight++; i++; setTimeout(tick, 5);
  };
  window.postMessage('psg-native-init','*',[ch.port2]);
  setTimeout(()=>{ const m=document.getElementById('sCamMode'); m.value='mat'; m.dispatchEvent(new Event('change')); document.getElementById('camStart').click(); }, 400);
})
"""
async def main():
    async with async_playwright() as p:
        b=await p.chromium.launch(executable_path='/usr/bin/google-chrome',args=['--allow-file-access-from-files'])
        pg=await b.new_page(viewport={'width':420,'height':1100}); errs=[]; pg.on('pageerror',lambda e:errs.append(str(e)))
        await pg.goto('file:///home/claude/dist/screengolf.html'); await pg.wait_for_timeout(500)
        r=await pg.evaluate(JS,[RAW])
        for k,v in r.items(): print(k,':',v)
        el=await pg.query_selector('#preview'); await el.screenshot(path='/tmp/matprev.png')
        print('errors', errs); await b.close()
asyncio.run(main())
