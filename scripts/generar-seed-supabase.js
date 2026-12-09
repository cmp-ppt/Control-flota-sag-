// Convierte los Excel reales (flota, conductores y viajes) en un archivo SQL para cargar en Supabase.
// Los datos reales NO se guardan en el repositorio: el SQL se escribe en datos-reales/ (ignorado por git).
//
// Uso:
//   node scripts/generar-seed-supabase.js <Vehiculos_Conductores.xlsx> [<RECOGE_borrador.xlsx>] [--salida datos-reales/seed-real.sql]
//
// - Vehiculos_Conductores.xlsx : hojas "Vehículos" (Área, Patente, Tipo, Marca, Modelo, Cuenta en el área, Nota) y "Conductores" (Área, RUT, Conductor)
// - RECOGE_borrador.xlsx (opcional): una hoja por vehículo (nombre = patente) con los viajes; aporta el "Rol" de cada patente y el historial.
const fs = require('fs');
const path = require('path');
const ExcelJS = require('exceljs');

const args = process.argv.slice(2);
const flag = (n) => { const i = args.indexOf(n); return i >= 0 ? args.splice(i, 2)[1] : null; };
const salida = flag('--salida') || path.join('datos-reales', 'seed-real.sql');
const [fFlota, fRecoge] = args;
if (!fFlota) { console.error('Uso: node scripts/generar-seed-supabase.js <Vehiculos_Conductores.xlsx> [<RECOGE_borrador.xlsx>]'); process.exit(1); }

const q = (v) => (v === null || v === undefined || v === '' ? 'null' : `'${String(v).replace(/'/g, "''")}'`);
const norm = (s) => String(s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const cell = (c) => { const v = c && c.value; if (v && typeof v === 'object') { if ('result' in v) return v.result; if ('richText' in v) return v.richText.map((x) => x.text).join(''); } return v; };
const slug = (s) => norm(s).toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
const titulo = (s) => (clean(s).length <= 5 ? clean(s).toUpperCase() : clean(s).toLowerCase().replace(/(^|\s)\S/g, (m) => m.toUpperCase()));  // siglas (CIIMS, SPOT) en mayúscula
const MESES = { enero: 1, febrero: 2, marzo: 3, abril: 4, mayo: 5, junio: 6, julio: 7, agosto: 8, septiembre: 9, octubre: 10, noviembre: 11, diciembre: 12 };
const pad = (n) => String(n).padStart(2, '0');
const patenteHoja = (n) => clean(n).toUpperCase().replace(/_/g, '-');   // 'ABCD_12' → 'ABCD-12'
const sheetRows = (ws) => { const out = []; ws.eachRow({ includeEmpty: false }, (row, i) => out.push({ i, v: Array.from({ length: row.cellCount }, (_, k) => cell(row.getCell(k + 1))) })); return out; };

(async () => {
  const informe = [];
  const sql = ['-- Datos reales generados por scripts/generar-seed-supabase.js — NO subir al repositorio', 'begin;'];

  // ---------- flota ----------
  const wb = new ExcelJS.Workbook(); await wb.xlsx.readFile(fFlota);
  const vRows = sheetRows(wb.getWorksheet('Vehículos')).slice(1).map((r) => r.v).filter((r) => r[1]);
  const cRows = sheetRows(wb.getWorksheet('Conductores')).slice(1).map((r) => r.v).filter((r) => r[2]);

  const areas = new Map();
  for (const r of [...vRows, ...cRows]) { const n = clean(r[0]); if (n) areas.set(slug(n), titulo(n)); }
  sql.push('-- áreas');
  for (const [cod, nom] of areas) sql.push(`insert into areas (codigo, nombre) values (${q(cod)}, ${q(nom)}) on conflict (codigo) do nothing;`);
  const areaId = (n) => `(select id from areas where codigo = ${q(slug(n))})`;

  // Rol interno por patente (desde las hojas del RECOGE, si se entrega)
  const rolPorPatente = new Map();
  const wr = new ExcelJS.Workbook();
  if (fRecoge) {
    await wr.xlsx.readFile(fRecoge);
    for (const ws of wr.worksheets) {
      const rows = sheetRows(ws).slice(1);
      const rol = rows.map((r) => clean(r.v[1])).find(Boolean);
      if (rol) rolPorPatente.set(patenteHoja(ws.name), rol);
    }
  }

  sql.push('-- vehículos');
  const titulares = new Map(); const prestamos = [];
  for (const r of vRows) {
    const [area, pat, tipo, marca, modelo, cuenta, nota] = r.map((x) => (typeof x === 'string' ? clean(x) : x));
    const patente = String(pat).toUpperCase();
    if (cuenta === 'Sí') titulares.set(patente, { area, tipo, marca, modelo, nota });
    else prestamos.push({ patente, area, nota });
  }
  let sinTipo = 0, sinRol = 0;
  for (const [patente, v] of titulares) {
    const rol = rolPorPatente.get(patente) || null;
    if (!v.tipo) sinTipo++; if (!rol) sinRol++;
    sql.push(`insert into vehiculos (patente, rol, area_id, tipo, marca, modelo, nota) values (${q(patente)}, ${q(rol)}, ${areaId(v.area)}, ${q(v.tipo)}, ${q(v.marca)}, ${q(v.modelo)}, ${q(v.nota)}) on conflict (patente) do nothing;`);
  }
  for (const p of prestamos) {
    if (!titulares.has(p.patente)) { informe.push(`Préstamo sin vehículo titular: ${p.patente}`); continue; }
    sql.push(`insert into vehiculo_prestamos (vehiculo_id, area_id, nota) select id, ${areaId(p.area)}, ${q(p.nota)} from vehiculos where patente = ${q(p.patente)};`);
  }

  // ---------- conductores ----------
  sql.push('-- conductores (sin correo ni PIN: se crean los usuarios de acceso después)');
  const nombres = new Map(); let sinRut = 0;
  for (const r of cRows) {
    const [area, rut, nombre] = r.map((x) => (typeof x === 'string' ? clean(x) : x));
    if (!rut) sinRut++;
    nombres.set(norm(nombre), nombre);
    sql.push(`insert into personas (rol, nombre_completo, rut, area_id) values ('CONDUCTOR', ${q(nombre)}, ${q(rut)}, ${areaId(area)}) on conflict (rut) do nothing;`);
  }

  // El historial usa nombres abreviados ("Juan Pérez"); se enlazan con la nómina si hay UN solo candidato
  const tok = (n) => norm(n).split(' ').filter(Boolean);
  const resolverNombre = (n) => {
    if (nombres.has(norm(n))) return n;
    const t = tok(n); if (!t.length) return n;
    const cand = [...nombres.values()].filter((o) => { const to = tok(o); return t.every((x) => to.includes(x)); });
    return cand.length === 1 ? cand[0] : n;
  };

  // ---------- historial de viajes (RECOGE) ----------
  let viajes = 0, omitidos = 0, extras = 0; const motivos = {};
  if (fRecoge) {
    sql.push('-- historial de viajes (origen IMPORTADO)');
    const destinos = new Set(), noNomina = new Map(), buf = [];
    for (const ws of wr.worksheets) {
      const patente = patenteHoja(ws.name);
      if (!titulares.has(patente)) {
        const n = sheetRows(ws).slice(1).filter((x) => x.v[2]).length;
        if (n) informe.push(`Hoja del historial "${ws.name}" no coincide con ninguna patente de la flota actual: ${n} viajes sin importar`);
        continue;
      }
      for (const { v: r } of sheetRows(ws).slice(1)) {
        let [, , cond, pas, origen, destino, d1, m1, a1, h1, k1, d2, m2, a2, h2, k2, , , litros] = r;
        if (!cond) continue;
        // Si falta la fecha de término (viaje de un solo día) se asume la misma fecha de salida
        if (!d2 && !m2 && !a2) { d2 = d1; m2 = m1; a2 = a1; } else { m2 = m2 || m1; a2 = a2 || a1; d2 = d2 || d1; }
        const mes1 = MESES[norm(m1)], mes2 = MESES[norm(m2)];
        const hh = (h) => (h instanceof Date ? `${pad(h.getUTCHours())}:${pad(h.getUTCMinutes())}` : (h && h.result instanceof Date ? `${pad(h.result.getUTCHours())}:${pad(h.result.getUTCMinutes())}` : null));
        const num = (x) => (x === null || x === undefined || x === '' ? NaN : +x);
        const falta = !(mes1 && mes2 && d1 && a1) ? 'fecha' : !(hh(h1) && hh(h2)) ? 'hora' : !(Number.isFinite(num(k1)) && Number.isFinite(num(k2))) ? 'km' : num(k2) < num(k1) ? 'km_llegada_menor' : (pas === null || pas === undefined || pas === '') ? 'pasajeros' : null;
        if (falta) { omitidos++; motivos[falta] = (motivos[falta] || 0) + 1; continue; }
        const ini = `${a1}-${pad(mes1)}-${pad(d1)} ${hh(h1)}`, fin = `${a2}-${pad(mes2)}-${pad(d2)} ${hh(h2)}`;
        if (fin < ini) { omitidos++; motivos.llegada_antes_de_salida = (motivos.llegada_antes_de_salida || 0) + 1; continue; }
        const nombre = clean(cond);
        const oficial = resolverNombre(nombre);
        const key = norm(oficial);
        if (!nombres.has(key)) { noNomina.set(key, nombre); }
        const dest = clean(destino); if (dest) destinos.add(dest);
        const obs = litros ? `Combustible histórico: ${litros} L` : null;
        buf.push({ patente, nombre: nombres.get(key) || nombre,  pas: +pas, origen: clean(origen), dest, ini, fin, k1: +k1, k2: +k2, obs, area: titulares.get(patente).area });
      }
    }
    for (const [, nombre] of noNomina) {
      extras++;
      sql.push(`insert into personas (rol, nombre_completo, area_id, activo, nota) values ('CONDUCTOR', ${q(nombre)}, null, false, 'Aparece en el historial RECOGE pero no en la nómina actual') on conflict do nothing;`);
    }
    for (const d of destinos) sql.push(`insert into destinos (nombre, estado) values (${q(d)}, 'POR_REVISAR') on conflict do nothing;`);
    // Errores de digitación del odómetro: se descartan los viajes con km muy lejos de la mediana del vehículo
    const porPatente = new Map();
    for (const t of buf) { if (!porPatente.has(t.patente)) porPatente.set(t.patente, []); porPatente.get(t.patente).push(t.k1, t.k2); }
    const mediana = (a) => { const b = [...a].sort((x, y) => x - y); const m = b.length >> 1; return b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2; };
    const meds = new Map([...porPatente].map(([k, v]) => [k, mediana(v)]));
    const validos = [];
    for (const t of buf) {
      const m = meds.get(t.patente);
      if (Math.abs(t.k1 - m) > 3000 || Math.abs(t.k2 - m) > 3000) { omitidos++; motivos.odometro_fuera_de_rango = (motivos.odometro_fuera_de_rango || 0) + 1; informe.push(`Odómetro fuera de rango en ${t.patente} (${t.ini.slice(0, 10)}): km ${t.k1}→${t.k2}, mediana del vehículo ${Math.round(m)}`); continue; }
      validos.push(t);
    }
    for (const t of validos) {
      viajes++;
      sql.push(`insert into viajes (vehiculo_id, conductor_id, pasajeros, origen_texto, destino_id, destino_texto, inicio_at, inicio_km, termino_at, termino_km, estado, origen_registro, observaciones, registrado_por) ` +
        `select v.id, p.id, ${t.pas}, ${q(t.origen)}, (select id from destinos where lower(nombre) = lower(${q(t.dest)})), ${q(t.dest)}, ` +
        `${q(t.ini)}::timestamp at time zone 'America/Santiago', ${t.k1}, ${q(t.fin)}::timestamp at time zone 'America/Santiago', ${t.k2}, 'CERRADO', 'IMPORTADO', ${q(t.obs)}, null ` +
        `from vehiculos v, personas p where v.patente = ${q(t.patente)} and p.nombre_completo = ${q(t.nombre)} limit 1;`);
    }
    // el odómetro actual del vehículo = mayor km registrado
    sql.push('-- (el trigger viajes_km actualiza vehiculos.km_actual con cada viaje importado)');
  }
  sql.push('commit;');

  fs.mkdirSync(path.dirname(salida), { recursive: true });
  fs.writeFileSync(salida, sql.join('\n') + '\n');
  console.log(`SQL generado: ${salida}`);
  console.log(`  áreas: ${areas.size} · vehículos: ${titulares.size} · préstamos: ${prestamos.length} · conductores: ${cRows.length}`);
  if (fRecoge) console.log(`  viajes importados: ${viajes} · omitidos por datos incompletos: ${omitidos} ${JSON.stringify(motivos)} · conductores del historial fuera de nómina: ${extras}`);
  console.log(`  vehículos sin tipo/marca: ${sinTipo} · sin Rol interno: ${sinRol} · conductores sin RUT: ${sinRut}`);
  informe.forEach((x) => console.log('  ⚠', x));
})().catch((e) => { console.error('❌', e.message); process.exit(1); });
