#!/usr/bin/env node
// Genera los Excel de la entrega mensual desde Supabase (sin dependencias extra: usa fetch).
// Uso:
//   SUPABASE_URL=https://xxxx.supabase.co SUPABASE_ANON_KEY=... \
//   FLOTA_EMAIL=usuario@servicio.cl FLOTA_PASSWORD=... \
//   node scripts/entrega-supabase.js 2026-11 [--salida entrega] [--bitacoras]
// La anon key es pública; la sesión es la del usuario (RLS limita lo que ve: un supervisor solo su área).
// NO use la service_role key aquí.
const fs = require('fs');
const path = require('path');
const INF = require('../server/informes');

const { SUPABASE_URL: URL_, SUPABASE_ANON_KEY: KEY, FLOTA_EMAIL: EMAIL, FLOTA_PASSWORD: PASS } = process.env;
const mes = process.argv[2];
const salida = process.argv.includes('--salida') ? process.argv[process.argv.indexOf('--salida') + 1] : 'entrega';
const conBitacoras = process.argv.includes('--bitacoras');
if (!/^\d{4}-\d{2}$/.test(mes || '') || !URL_ || !KEY || !EMAIL || !PASS) {
  console.error('Uso: SUPABASE_URL, SUPABASE_ANON_KEY, FLOTA_EMAIL y FLOTA_PASSWORD definidos; node scripts/entrega-supabase.js AAAA-MM [--salida carpeta] [--bitacoras]');
  process.exit(1);
}
const [anio, m] = mes.split('-').map(Number);

(async () => {
  const lg = await fetch(`${URL_}/auth/v1/token?grant_type=password`, {
    method: 'POST', headers: { apikey: KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ email: EMAIL, password: PASS }),
  });
  if (!lg.ok) throw new Error('Login rechazado (' + lg.status + ')');
  const { access_token: jwt } = await lg.json();
  const H = { apikey: KEY, Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' };
  const rpc = async (fn, args) => {
    const r = await fetch(`${URL_}/rest/v1/rpc/${fn}`, { method: 'POST', headers: H, body: JSON.stringify(args) });
    if (!r.ok) throw new Error(`${fn}: ${r.status} ${await r.text()}`);
    return r.json();
  };
  fs.mkdirSync(salida, { recursive: true });
  const res = await rpc('resumen_bitacoras', { p_anio: anio, p_mes: m });
  const tal = await rpc('resumen_taller', { p_anio: anio, p_mes: m });
  const sin = await rpc('resumen_siniestros', { p_anio: anio, p_mes: m });
  fs.writeFileSync(path.join(salida, `resumen_bitacoras_${mes}.xlsx`), await INF.resumenMensualXlsx(anio, m, res, { taller: tal, siniestros: sin }));
  console.log(`Resumen: ${res.length} vehículos, ${tal.length} ingresos a taller, ${sin.length} siniestros`);
  if (conBitacoras) {
    for (const v of res.filter((r) => r['Km del'] !== null)) {
      const rows = await rpc('bitacora_oficial', { p_patente: v.Patente, p_anio: anio, p_mes: m });
      fs.writeFileSync(path.join(salida, `bitacora_${v.Patente}_${mes}.xlsx`), await INF.bitacoraOficialXlsx({ patente: v.Patente, rol: v.Rol }, anio, m, rows));
    }
    console.log('Bitácoras oficiales generadas en ' + salida + '/');
  }
})().catch((e) => { console.error('❌', e.message); process.exit(1); });
