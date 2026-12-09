// Generadores de los tres documentos de la entrega mensual. Reciben filas "planas" con las mismas
// columnas que devuelven las funciones SQL de Supabase (control_vehiculos, bitacora_oficial,
// resumen_bitacoras, resumen_taller, resumen_siniestros), de modo que sirven igual para el
// prototipo (archivo JSON) y para la base real.
const ExcelJS = require('exceljs');

const MESES = ['enero', 'febrero', 'marzo', 'abril', 'mayo', 'junio', 'julio', 'agosto', 'septiembre', 'octubre', 'noviembre', 'diciembre'];
const AZUL = 'FF1F4E78';
const thin = { style: 'thin', color: { argb: 'FF999999' } };
const BORDE = { top: thin, left: thin, bottom: thin, right: thin };

const fmtFecha = (v) => {
  if (!v) return '';
  const s = v instanceof Date ? v.toISOString().slice(0, 10) : String(v).slice(0, 10);
  const [y, m, d] = s.split('-');
  return d ? `${d}-${m}-${y}` : s;
};

function encabezado(ws, cols, rowNum) {
  const row = ws.getRow(rowNum);
  cols.forEach((c, i) => {
    const cell = row.getCell(i + 1);
    cell.value = c.header;
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: AZUL } };
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    cell.border = BORDE;
  });
  row.height = 32;
  cols.forEach((c, i) => { ws.getColumn(i + 1).width = c.width; });
}

function filas(ws, cols, rows, desde, { altura } = {}) {
  rows.forEach((r, i) => {
    const row = ws.getRow(desde + i);
    cols.forEach((c, j) => {
      const cell = row.getCell(j + 1);
      let v = r[c.key];
      if (c.fecha) v = fmtFecha(v);
      cell.value = v === null || v === undefined ? '' : v;
      cell.border = BORDE;
      cell.alignment = { vertical: 'middle', wrapText: true, horizontal: c.num ? 'right' : 'left' };
      if (c.fmt && v !== '' && v !== null && v !== undefined) cell.numFmt = c.fmt;
    });
    if (altura) row.height = altura;
  });
  return desde + rows.length;
}

function hoja(wb, nombre) {
  const ws = wb.addWorksheet(nombre, { pageSetup: { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0, paperSize: 9 } });
  return ws;
}

async function aBuffer(wb) { return Buffer.from(await wb.xlsx.writeBuffer()); }

// 1) Hoja de control diaria
const COLS_CONTROL = [
  { header: 'Fecha', key: 'Fecha', width: 12, fecha: true },
  { header: 'Hora salida', key: 'Hora salida', width: 11 },
  { header: 'Responsable', key: 'Responsable', width: 28 },
  { header: 'Patente', key: 'Patente', width: 11 },
  { header: 'Área de trabajo', key: 'Área de trabajo', width: 26 },
  { header: 'Ruta / Sector', key: 'Ruta/Sector', width: 30 },
  { header: 'Hora llegada', key: 'Hora llegada', width: 12 },
  { header: 'Firma', key: 'Firma', width: 18 },
];
async function controlXlsx(rows, fecha) {
  const wb = new ExcelJS.Workbook();
  const ws = hoja(wb, 'Control de vehículos');
  ws.mergeCells(1, 1, 1, COLS_CONTROL.length);
  ws.getCell('A1').value = `CONTROL DE VEHÍCULOS — ${fmtFecha(fecha)}`;
  ws.getCell('A1').font = { bold: true, size: 14 };
  encabezado(ws, COLS_CONTROL, 3);
  const datos = rows.length ? rows : [{}];
  filas(ws, COLS_CONTROL, datos.map((r) => ({ ...r, Fecha: r.Fecha || (rows.length ? '' : fecha) })), 4, { altura: 30 });
  ws.views = [{ state: 'frozen', ySplit: 3 }];
  return aBuffer(wb);
}

// 2) Bitácora oficial F-GF-AF-IS-003 (una por vehículo y mes)
const COLS_BIT = [
  { header: 'Día', key: 'Día', width: 6, num: true },
  { header: 'Nombre conductor', key: 'Nombre conductor', width: 26 },
  { header: 'Unidad', key: 'Unidad', width: 9 },
  { header: 'Prog-Subprod-Prod. Esp.', key: 'Prog-Subprod-Prod. Esp.', width: 14 },
  { header: 'N° pasajeros', key: 'N° pasajeros', width: 10, num: true },
  { header: 'Km salida', key: 'Km salida', width: 10, num: true, fmt: '#,##0' },
  { header: 'Hora salida', key: 'Hora salida', width: 9 },
  { header: 'Km llegada', key: 'Km llegada', width: 10, num: true, fmt: '#,##0' },
  { header: 'Hora llegada', key: 'Hora llegada', width: 9 },
  { header: 'Origen', key: 'Origen', width: 22 },
  { header: 'Destino', key: 'Destino', width: 26 },
  { header: 'Litros cargados', key: 'Litros cargados', width: 10, num: true, fmt: '0.00' },
  { header: 'Valor ($)', key: 'Valor ($)', width: 11, num: true, fmt: '#,##0' },
  { header: 'Boleta N°', key: 'Boleta N°', width: 14 },
  { header: 'Firma', key: 'Firma', width: 16 },
  { header: 'Observaciones', key: 'Observaciones', width: 36 },
];
// veh = { patente, rol }. firmas: opcional { [fila]: Buffer png } para incrustar la firma.
async function bitacoraOficialXlsx(veh, anio, mes, rows, { firmas = {} } = {}) {
  const wb = new ExcelJS.Workbook();
  const ws = hoja(wb, `Bitácora ${veh.patente}`);
  const n = COLS_BIT.length;
  ws.mergeCells(1, 1, 1, n);
  ws.getCell('A1').value = 'BITÁCORA DE VEHÍCULOS FISCALES — F-GF-AF-IS-003';
  ws.getCell('A1').font = { bold: true, size: 14 };
  ws.getCell('A2').value = 'Mes:'; ws.getCell('B2').value = MESES[mes - 1].toUpperCase();
  ws.getCell('D2').value = 'Año:'; ws.getCell('E2').value = anio;
  ws.getCell('G2').value = 'Patente:'; ws.getCell('H2').value = veh.patente;
  ws.getCell('J2').value = 'Rol:'; ws.getCell('K2').value = veh.rol || '';
  ['A2', 'D2', 'G2', 'J2'].forEach((a) => { ws.getCell(a).font = { bold: true }; });
  encabezado(ws, COLS_BIT, 4);
  const fin = filas(ws, COLS_BIT, rows, 5, { altura: 34 });
  const iFirma = COLS_BIT.findIndex((c) => c.key === 'Firma');
  rows.forEach((r, i) => {
    const buf = firmas[i];
    if (!buf) return;
    try {
      const id = wb.addImage({ buffer: buf, extension: 'png' });
      ws.addImage(id, { tl: { col: iFirma + 0.05, row: 4 + i + 0.05 }, ext: { width: 90, height: 40 } });
      ws.getCell(5 + i, iFirma + 1).value = '';
    } catch (e) { /* firma ilegible: se deja el texto */ }
  });
  // Totales con fórmulas, para que el Excel se pueda corregir a mano
  const t = fin + 1;
  ws.getCell(t, 10).value = 'TOTAL'; ws.getCell(t, 10).font = { bold: true };
  const colL = (k) => ws.getColumn(COLS_BIT.findIndex((c) => c.key === k) + 1).letter;
  const sum = (k, fmt) => {
    const cell = ws.getCell(t, COLS_BIT.findIndex((c) => c.key === k) + 1);
    cell.value = { formula: `SUM(${colL(k)}5:${colL(k)}${Math.max(fin, 5)})` };
    cell.numFmt = fmt; cell.font = { bold: true };
  };
  sum('Litros cargados', '0.00'); sum('Valor ($)', '#,##0');
  ws.getCell(t + 3, 2).value = 'Firma jefatura: ______________________';
  ws.views = [{ state: 'frozen', ySplit: 4 }];
  return aBuffer(wb);
}

// 3) Resumen mensual de bitácoras (el archivo que se envía)
const COLS_RES = [
  { header: 'Rol', key: 'Rol', width: 9 },
  { header: 'Tipo', key: 'Tipo', width: 12 },
  { header: 'Marca', key: 'Marca', width: 20 },
  { header: 'Patente', key: 'Patente', width: 11 },
  { header: 'Km del', key: 'Km del', width: 11, num: true, fmt: '#,##0' },
  { header: 'Km al', key: 'Km al', width: 11, num: true, fmt: '#,##0' },
  { header: 'Fecha del', key: 'Fecha del', width: 12, fecha: true },
  { header: 'Fecha al', key: 'Fecha al', width: 12, fecha: true },
  { header: 'Litros', key: 'Litros', width: 10, num: true, fmt: '#,##0.00' },
  { header: 'Valor $', key: 'Valor $', width: 12, num: true, fmt: '#,##0' },
  { header: 'Kms recorridos', key: 'Kms recorridos', width: 12, num: true, fmt: '#,##0' },
  { header: 'Rendimiento Km/Lt', key: 'Rendimiento Km/Lt', width: 13, num: true, fmt: '0.00' },
  { header: 'Combustible', key: 'Combustible', width: 12 },
];
const COLS_TALLER = [
  { header: 'Rol', key: 'Rol', width: 9 }, { header: 'Patente', key: 'Patente', width: 11 },
  { header: 'Fecha ingreso', key: 'Fecha ingreso', width: 12, fecha: true }, { header: 'Fecha egreso', key: 'Fecha egreso', width: 14 },
  { header: 'Reemplazo SI/NO', key: 'Reemplazo SI/NO', width: 12 }, { header: 'Observación', key: 'Observación', width: 50 },
];
const COLS_SIN = [
  { header: 'Rol', key: 'Rol', width: 9 }, { header: 'Patente', key: 'Patente', width: 11 },
  { header: 'Fecha ocurrencia', key: 'Fecha ocurrencia', width: 14, fecha: true }, { header: 'Lugar', key: 'Lugar', width: 30 },
  { header: 'Observación', key: 'Observación', width: 50 }, { header: 'Declaración', key: 'Declaración', width: 14 },
];

function bloque(ws, titulo, cols, rows, desde) {
  ws.getCell(desde, 1).value = titulo; ws.getCell(desde, 1).font = { bold: true, size: 12 };
  const head = ws.getRow(desde + 1);
  cols.forEach((c, i) => {
    const cell = head.getCell(i + 1);
    cell.value = c.header; cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: AZUL } }; cell.border = BORDE;
    cell.alignment = { horizontal: 'center', wrapText: true };
  });
  const fin = filas(ws, cols, rows.length ? rows : [{ Rol: 'Sin registros' }], desde + 2);
  return fin + 1;
}

async function resumenMensualXlsx(anio, mes, rows, { taller = [], siniestros = [] } = {}) {
  const wb = new ExcelJS.Workbook();
  const ws = hoja(wb, 'Resumen');
  ws.mergeCells(1, 1, 1, COLS_RES.length);
  ws.getCell('A1').value = `RESUMEN BITÁCORAS — ${MESES[mes - 1].toUpperCase()} ${anio}`;
  ws.getCell('A1').font = { bold: true, size: 14 };
  encabezado(ws, COLS_RES, 3);
  const fin = filas(ws, COLS_RES, rows, 4);
  const iLit = COLS_RES.findIndex((c) => c.key === 'Litros') + 1;
  const letra = (k) => ws.getColumn(COLS_RES.findIndex((c) => c.key === k) + 1).letter;
  const last = Math.max(fin, 4);
  ws.getCell(fin + 1, 1).value = 'TOTAL'; ws.getCell(fin + 1, 1).font = { bold: true };
  for (const k of ['Litros', 'Valor $', 'Kms recorridos']) {
    const cell = ws.getCell(fin + 1, COLS_RES.findIndex((c) => c.key === k) + 1);
    cell.value = { formula: `SUM(${letra(k)}4:${letra(k)}${last})` };
    cell.numFmt = k === 'Litros' ? '#,##0.00' : '#,##0'; cell.font = { bold: true };
  }
  const rend = ws.getCell(fin + 1, COLS_RES.findIndex((c) => c.key === 'Rendimiento Km/Lt') + 1);
  rend.value = { formula: `IFERROR(${letra('Kms recorridos')}${fin + 1}/${letra('Litros')}${fin + 1},"")` };
  rend.numFmt = '0.00'; rend.font = { bold: true };
  void iLit;
  // Los vehículos sin carga ni km quedan en blanco: se resalta el rendimiento fuera de rango
  const iRend = COLS_RES.findIndex((c) => c.key === 'Rendimiento Km/Lt') + 1;
  rows.forEach((r, i) => {
    if (r['Rendimiento Km/Lt'] !== null && r['Rendimiento Km/Lt'] !== undefined && r['Rendimiento Km/Lt'] !== '' && +r['Rendimiento Km/Lt'] < 5) {
      ws.getCell(4 + i, iRend).fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFC7CE' } };
    }
  });
  let y = fin + 4;
  y = bloque(ws, 'INGRESOS A TALLER', COLS_TALLER, taller, y) + 1;
  bloque(ws, 'SINIESTROS', COLS_SIN, siniestros, y);
  ws.views = [{ state: 'frozen', ySplit: 3 }];
  return aBuffer(wb);
}

module.exports = { controlXlsx, bitacoraOficialXlsx, resumenMensualXlsx, MESES };
