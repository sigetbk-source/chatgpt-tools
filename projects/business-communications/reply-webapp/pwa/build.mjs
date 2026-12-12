import fs from 'node:fs';
import {fileURLToPath} from 'node:url';
process.chdir(fileURLToPath(new URL('.',import.meta.url)));
const read=p=>fs.readFileSync(p,'utf8');
const html=read('../app/Index.html')
  .replace('<head>',`<head>
  <title>公式LINE返信</title>
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <link rel="manifest" href="/manifest.webmanifest">
  <link rel="apple-touch-icon" href="/icon-192.png">`)
  .replace('<button type="button" id="pair">端末</button>','')
  .replace(/    const call = [\s\S]*?\/\/ GAS_ONLY_END/,()=>read('rpc.js'))
  .replace('</body>','<script src="/client.js"></script></body>');
if (/google\.script|GAS_ONLY/.test(html)) throw Error('Unexpected GAS UI');
const assets={'/':['text/html; charset=utf-8',html],'/register':['text/html; charset=utf-8',read('register.html')]};
for(const name of ['client.js','sw.js','manifest.webmanifest']){
  assets['/'+name]=[name.endsWith('.js')?'text/javascript; charset=utf-8':'application/manifest+json',read(name)];
}
for(const name of fs.readdirSync('.').filter(n=>n.endsWith('.png'))) assets['/'+name]=['image/png',fs.readFileSync(name,'base64')];
for(const icon of JSON.parse(read('manifest.webmanifest')).icons) if (!assets[new URL(icon.src,'https://example.org').pathname]) throw Error(icon.src);
fs.writeFileSync('assets.mjs','export default '+JSON.stringify(assets)+';\n');
fs.writeFileSync('dist.mjs','const assets='+JSON.stringify(assets)+';\n'+read('push.mjs').replace(/^export /gm,'')+'\n'+read('worker.mjs').replace(/^import .*;$/gm,''));
