#!/usr/bin/env node
/**
 * Side-by-side C7 / C8 BPMN comparison viewer.
 *   node .claude/skills/migrate-pipeline/scripts/viewer/compare.js <c7.bpmn> <c8.bpmn> [--output <file.html>] [--no-open]
 * Writes a self-contained HTML page (bpmn-js from unpkg) with both diagrams, synchronized zoom,
 * and a list of the element ids that differ in type between the two files.
 */
const fs = require('fs');
const path = require('path');
const safety = require('../../../orkest-core/scripts/viewer-safety');

const args = process.argv.slice(2);
const files = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--output');
if (files.length !== 2) {
  console.error('Usage: node compare.js <c7.bpmn> <c8.bpmn> [--output <file.html>] [--no-open]');
  process.exit(2);
}
const [c7, c8] = files.map((f) => fs.readFileSync(path.resolve(f), 'utf8'));
const outIdx = args.indexOf('--output');
const out = path.resolve(outIdx >= 0 ? args[outIdx + 1] : files[1].replace(/\.bpmn$/i, '') + '-compare.html');
const embed = safety.toScriptJson;
const esc = safety.escapeHtml;
if (path.extname(out).toLowerCase() !== '.html' || files.some((f) => path.resolve(f) === out)) {
  console.error('Refusing output path: it must be a new .html file, not one of the inputs');
  process.exit(2);
}
const CSP = "default-src 'none'; script-src 'unsafe-inline' https://unpkg.com; style-src 'unsafe-inline' https://unpkg.com; img-src data: blob:; font-src https://unpkg.com data:; base-uri 'none'; form-action 'none'";

const html = `<!doctype html><html><head><meta charset="utf-8">${safety.cspMeta(CSP)}<title>C7 vs C8 – ${esc(path.basename(files[1]))}</title>
<link rel="stylesheet" href="https://unpkg.com/bpmn-js@17.11.1/dist/assets/bpmn-js.css">
<style>body{margin:0;font-family:system-ui,sans-serif}header{padding:8px 12px;background:#222;color:#fff}
main{display:flex;height:calc(100vh - 140px)}section{flex:1;display:flex;flex-direction:column;border-right:1px solid #ccc}
h2{margin:0;padding:6px 10px;font-size:14px;background:#f2f2f2}.canvas{flex:1}#diff{height:96px;overflow:auto;padding:6px 12px;font-size:12px;border-top:1px solid #ccc}</style>
</head><body><header>Camunda 7 (left) → Camunda 8 (right): ${esc(path.basename(files[0]))} → ${esc(path.basename(files[1]))}</header>
<main><section><h2>Camunda 7</h2><div id="c7" class="canvas"></div></section><section><h2>Camunda 8</h2><div id="c8" class="canvas"></div></section></main>
<div id="diff"></div>
<script src="https://unpkg.com/bpmn-js@17.11.1/dist/bpmn-navigated-viewer.production.min.js"></script>
<script>
const xml7=${embed(c7)}, xml8=${embed(c8)};
const v7=new BpmnJS({container:'#c7'}), v8=new BpmnJS({container:'#c8'});
Promise.all([v7.importXML(xml7), v8.importXML(xml8)]).then(()=>{
  for (const v of [v7,v8]) v.get('canvas').zoom('fit-viewport');
  let syncing=false;
  const sync=(a,b)=>a.on('canvas.viewbox.changed',e=>{ if(syncing) return; syncing=true; b.get('canvas').viewbox(e.viewbox); syncing=false; });
  sync(v7,v8); sync(v8,v7);
  const types=v=>Object.fromEntries(v.get('elementRegistry').getAll().filter(e=>e.businessObject&&e.businessObject.id).map(e=>[e.businessObject.id,e.type]));
  const t7=types(v7), t8=types(v8), rows=[];
  for (const id of Object.keys(t7)) { if(!(id in t8)) rows.push(id+': removed'); else if(t7[id]!==t8[id]) rows.push(id+': '+t7[id]+' → '+t8[id]); }
  for (const id of Object.keys(t8)) if(!(id in t7)) rows.push(id+': added');
  const canvas8=v8.get('canvas'); rows.forEach(r=>{const id=r.split(':')[0]; try{canvas8.addMarker(id,'highlight')}catch(e){}});
  document.getElementById('diff').textContent = rows.length ? 'Differences: '+rows.join(' | ') : 'Same elements and types in both diagrams (ids and structure preserved).';
}).catch(e=>{document.getElementById('diff').textContent='Render error: '+e.message});
</script><style>.highlight .djs-visual>:nth-child(1){stroke:#e8590c!important;stroke-width:3px!important}</style></body></html>`;
fs.writeFileSync(out, html);
console.log(`Wrote ${out}`);
if (!args.includes('--no-open')) {
  safety.openInBrowser(out);
}
