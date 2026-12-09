// Arma, desde el archivo de datos del prototipo, las mismas filas que devuelven las funciones SQL de Supabase.
const L = require('./logic');

const mesDe = (db, mes, idArea) => ({
  vehiculos: db.vehiculos.filter((v) => !idArea || v.id_area === idArea),
});

function filasControl(db, fecha, idArea) {
  return db.viajes
    .filter((v) => v.fecha === fecha && v.estado_viaje !== 'ANULADO')
    .map((v) => ({ v, veh: L.byId(db.vehiculos, v.id_vehiculo) || {} }))
    .filter(({ veh }) => !idArea || veh.id_area === idArea)
    .sort((a, b) => (a.v.hora_salida || '').localeCompare(b.v.hora_salida || ''))
    .map(({ v, veh }) => {
      const dest = L.byId(db.destinos || [], v.id_destino);
      return {
        Fecha: v.fecha, 'Hora salida': L.hhmm(v.hora_salida),
        Responsable: (L.byId(db.personas, v.id_conductor) || {}).nombre_completo || '', Patente: veh.patente || '',
        'Área de trabajo': (L.byId(db.areas, veh.id_area) || {}).nombre || '',
        'Ruta/Sector': (dest && dest.nombre) || v.destino_texto_nuevo || '', 'Hora llegada': L.hhmm(v.hora_llegada),
        Firma: v.firma_llegada ? 'Firmado' : '',
      };
    });
}

function filasBitacora(db, vehiculo, mes) {
  const area = L.byId(db.areas, vehiculo.id_area) || {};
  return L.bitacora(db, { mes, id_vehiculo: vehiculo.id }).filter((r) => r.hora_salida || r.litros)
    .map((r) => ({
      Día: +r.fecha.slice(8, 10), 'Nombre conductor': r.conductor, Unidad: '', 'Prog-Subprod-Prod. Esp.': '',
      'N° pasajeros': r.pasajeros ?? '', 'Km salida': r.km_inicial, 'Hora salida': r.hora_salida, 'Km llegada': r.km_final,
      'Hora llegada': r.hora_llegada, Origen: r.origen, Destino: r.destino, 'Litros cargados': r.litros, 'Valor ($)': r.valor,
      'Boleta N°': r.boleta, Firma: r.firma ? 'Firmado' : '',
      Observaciones: [area.nombre, r.observaciones].filter(Boolean).join(' · '),
      _firma: r.firma,
    }));
}

function filasResumen(db, mes, idArea) {
  const out = [];
  for (const veh of db.vehiculos.filter((v) => (!idArea || v.id_area === idArea))) {
    const vs = db.viajes.filter((v) => v.id_vehiculo === veh.id && v.fecha && v.fecha.startsWith(mes) && v.estado_viaje !== 'ANULADO');
    const cs = db.cargas.filter((c) => c.id_vehiculo === veh.id && (c.fecha_hora || '').slice(0, 7) === mes);
    if (!vs.length && !cs.length && veh.activo === false) continue;
    const litros = cs.reduce((s, c) => s + (+c.litros || 0), 0);
    const valor = cs.reduce((s, c) => s + (+c.monto || 0), 0);
    const kmDel = vs.length ? Math.min(...vs.map((v) => v.km_inicial)) : null;
    const kmAl = vs.length ? Math.max(...vs.map((v) => v.km_final ?? v.km_inicial)) : null;
    const fechas = vs.map((v) => v.fecha).sort();
    const recorr = kmDel === null ? null : kmAl - kmDel;
    out.push({
      Rol: veh.rol || '', Tipo: veh.tipo || 'Camioneta', Marca: [veh.marca, veh.modelo].filter(Boolean).join(' '), Patente: veh.patente,
      'Km del': kmDel, 'Km al': kmAl, 'Fecha del': fechas[0] || '', 'Fecha al': fechas[fechas.length - 1] || '',
      Litros: litros || null, 'Valor $': valor || null, 'Kms recorridos': recorr,
      'Rendimiento Km/Lt': litros && recorr ? Math.round((recorr / litros) * 100) / 100 : null,
      Combustible: String(veh.tipo_combustible || 'Diésel').toUpperCase().replace('É', 'E'),
    });
  }
  return out.sort((a, b) => a.Patente.localeCompare(b.Patente));
}

module.exports = { filasControl, filasBitacora, filasResumen, mesDe };
