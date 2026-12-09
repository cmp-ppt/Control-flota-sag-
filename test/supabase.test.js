// Prueba del esquema Supabase en un PostgreSQL local (PGlite): migraciones, restricciones, RLS por rol y vistas.
const fs = require('fs'), path = require('path'), assert = require('assert');
const MIG = path.join(__dirname, '..', 'supabase', 'migrations');

(async () => {
  const { PGlite } = await import('@electric-sql/pglite');
  const db = new PGlite();
  // Emulación mínima de lo que Supabase ya trae: auth.users, auth.uid() y los roles
  await db.exec(`
    create schema auth; create table auth.users (id uuid primary key);
    create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
    create role authenticated nologin; create role anon nologin;
    grant usage on schema public, auth to authenticated, anon;
    alter default privileges in schema public grant all on tables to authenticated;
  `);
  for (const f of fs.readdirSync(MIG).sort()) await db.exec(fs.readFileSync(path.join(MIG, f), 'utf8'));
  await db.exec(`grant usage on schema app to authenticated, anon; grant execute on all functions in schema app to authenticated, anon;
                 grant all on all tables in schema public to authenticated;`);
  console.log('✔ migraciones 0001–0003 aplican sin errores');

  const U = { admin: '00000000-0000-0000-0000-00000000000a', sup1: '00000000-0000-0000-0000-0000000000a1', c1: '00000000-0000-0000-0000-0000000000c1', c2: '00000000-0000-0000-0000-0000000000c2' };
  for (const u of Object.values(U)) await db.query('insert into auth.users values ($1)', [u]);
  await db.exec(`
    insert into areas (id, codigo, nombre, horas_max_en_uso) values
      ('a0000000-0000-0000-0000-000000000001','AREA1','Area Uno',8), ('a0000000-0000-0000-0000-000000000002','AREA2','Area Dos',8);
    insert into vehiculos (id, patente, rol, area_id, tipo, marca, modelo) values
      ('b0000000-0000-0000-0000-000000000001','ABCD-12','XX01-01','a0000000-0000-0000-0000-000000000001','Camioneta','Toyota','Hilux'),
      ('b0000000-0000-0000-0000-000000000002','EFGH-34','XX01-02','a0000000-0000-0000-0000-000000000002','Sedán','Hyundai','Accent');
    insert into personas (id, auth_user_id, rol, nombre_completo, area_id) values
      ('c0000000-0000-0000-0000-00000000000a','${U.admin}','ADMIN','Admin','a0000000-0000-0000-0000-000000000001'),
      ('c0000000-0000-0000-0000-0000000000a1','${U.sup1}','SUPERVISOR','Sup 1','a0000000-0000-0000-0000-000000000001'),
      ('c0000000-0000-0000-0000-0000000000c1','${U.c1}','CONDUCTOR','Cond 1','a0000000-0000-0000-0000-000000000001'),
      ('c0000000-0000-0000-0000-0000000000c2','${U.c2}','CONDUCTOR','Cond 2','a0000000-0000-0000-0000-000000000002');
    insert into documentos_vehiculo (vehiculo_id, tipo, fecha_vencimiento) values
      ('b0000000-0000-0000-0000-000000000001','REVISION_TECNICA', current_date - 5);
  `);
  const V1 = 'b0000000-0000-0000-0000-000000000001', V2 = 'b0000000-0000-0000-0000-000000000002';
  const C1 = 'c0000000-0000-0000-0000-0000000000c1', C2 = 'c0000000-0000-0000-0000-0000000000c2';

  // Ejecuta como un usuario de la app (aplica RLS). Siempre vuelve al rol original.
  const as = async (uid, sql, params) => {
    await db.exec(`set role ${uid ? 'authenticated' : 'anon'}; select set_config('request.jwt.claim.sub', '${uid || ''}', false);`);
    try { return await db.query(sql, params); } finally { await db.exec("reset role; select set_config('request.jwt.claim.sub', '', false)"); }
  };
  const falla = async (p, msg) => { let e = null; try { await p; } catch (x) { e = x; } assert.ok(e, 'debía fallar: ' + msg); console.log('✔', msg); };
  const ok = (c, m) => { assert.ok(c, m); console.log('✔', m); };

  // --- restricciones de datos
  await falla(db.exec(`insert into vehiculos (patente, area_id) values ('XX99','a0000000-0000-0000-0000-000000000001')`), 'rechaza patente con formato inválido');

  // --- viajes y offline
  const viaje = (id, veh, cond, extra = '') => `insert into viajes (id, vehiculo_id, conductor_id, pasajeros, destino_texto, inicio_at, inicio_km, origen_registro ${extra ? ',' + extra.split('|')[0] : ''}) values ('${id}','${veh}','${cond}',2, 'Oficina', now() - interval '1 hour', 1000, 'APP' ${extra ? ',' + extra.split('|')[1] : ''})`;
  const T1 = 'd0000000-0000-0000-0000-000000000001';
  await as(U.c1, viaje(T1, V1, C1));
  ok(true, 'conductor registra su salida con un UUID creado en el teléfono');
  await as(U.c1, viaje(T1, V1, C1) + ' on conflict (id) do nothing');
  ok((await db.query('select count(*)::int n from viajes')).rows[0].n === 1, 'reenviar el mismo registro (sincronización repetida) no duplica');
  await falla(as(U.c2, viaje('d0000000-0000-0000-0000-000000000002', V1, C2)), 'un vehículo no puede tener dos viajes abiertos');
  await falla(as(U.c2, viaje('d0000000-0000-0000-0000-000000000003', V2, C1)), 'un conductor no puede registrar viajes a nombre de otro');
  ok((await as(U.c2, `select count(*)::int n from viajes where estado = 'ABIERTO'`)).rows[0].n === 1, 'otro conductor ve que el vehículo tiene un viaje abierto');
  await falla(as(U.c2, `update viajes set conductor_id='${C2}' where id='${T1}'`), 'no se puede cambiar el conductor de un viaje ajeno');
  await as(U.c2, `update viajes set estado='CERRADO', termino_at=now(), termino_km=1100 where id='${T1}'`);
  ok((await db.query(`select estado from viajes where id='${T1}'`)).rows[0].estado === 'CERRADO', 'otro conductor puede cerrar un viaje abierto (caso "cerrar viaje anterior")');
  await as(U.c1, `update viajes set estado='ABIERTO', termino_at=null, termino_km=null where id='${T1}'`);
  ok((await db.query(`select estado from viajes where id='${T1}'`)).rows[0].estado === 'CERRADO', 'un registro viejo que llega tarde no reabre un viaje cerrado');
  ok((await db.query(`select km_actual from vehiculos where id='${V1}'`)).rows[0].km_actual === 1100, 'el odómetro del vehículo se actualiza solo');
  await falla(db.exec(`update viajes set termino_km = 10 where id='${T1}'`), 'KM final menor al inicial es rechazado');

  // --- privacidad
  ok((await as(U.c1, 'select count(*)::int n from personas')).rows[0].n === 1, 'conductor solo ve su propia ficha (RUT/teléfono protegidos)');
  ok((await as(U.c1, 'select count(*)::int n from v_conductores')).rows[0].n === 2, 'pero ve la lista de conductores (solo nombre y área)');
  ok((await as(null, 'select count(*)::int n from vehiculos').catch(() => ({ rows: [{ n: 0 }] }))).rows[0].n === 0, 'sin sesión no se ve nada');

  // --- combustible
  const carga = (id, cond, foto, extra = '') => `insert into cargas_combustible (id, vehiculo_id, conductor_id, litros, monto, numero_boleta, foto_boleta, nivel_estanque ${extra ? ',' + extra.split('|')[0] : ''}) values ('${id}','${V1}','${cond}',40,52000,'9876',${foto ? "'boletas/x.jpg'" : 'null'},'1/2' ${extra ? ',' + extra.split('|')[1] : ''})`;
  await falla(as(U.c1, carga('e0000000-0000-0000-0000-000000000001', C1, false)), 'la foto de la boleta es obligatoria');
  await as(U.c1, carga('e0000000-0000-0000-0000-000000000001', C1, true, `viaje_id|'${T1}'`));
  await as(U.c1, `update cargas_combustible set estado_revision='VALIDADA', boleta_fisica_recibida=true where id='e0000000-0000-0000-0000-000000000001'`);
  ok((await db.query(`select estado_revision from cargas_combustible`)).rows[0].estado_revision === 'PENDIENTE', 'el conductor no puede validar su propia boleta');
  await as(U.sup1, `update cargas_combustible set estado_revision='VALIDADA', boleta_fisica_recibida=true where id='e0000000-0000-0000-0000-000000000001'`);
  ok((await db.query(`select estado_revision from cargas_combustible`)).rows[0].estado_revision === 'VALIDADA', 'el supervisor valida la boleta (check de validación cruzada)');
  ok((await as(U.c2, 'select count(*)::int n from cargas_combustible')).rows[0].n === 0, 'un conductor no ve las cargas de otros');

  // --- semáforo, alertas, áreas y préstamos
  await db.exec(`insert into viajes (id, vehiculo_id, conductor_id, pasajeros, destino_texto, inicio_at, inicio_km) values ('d0000000-0000-0000-0000-000000000008','${V1}','${C1}',2, 'Oficina', now() - interval '10 hours', 1100)`);
  const est = (await as(U.admin, `select patente, estado from v_estado_vehiculos order by patente`)).rows;
  ok(est.find((r) => r.patente === 'ABCD-12').estado === 'ATRASADO' && est.find((r) => r.patente === 'EFGH-34').estado === 'DISPONIBLE', 'semáforo: 10 h en uso con límite 8 h = ATRASADO; el otro DISPONIBLE');
  const al = (await as(U.admin, `select tipo from v_alertas`)).rows.map((r) => r.tipo);
  ok(al.includes('VEHICULO_ATRASADO') && al.includes('DOCUMENTO') && al.includes('ESTANQUE_BAJO'), 'alertas: atraso, documento vencido y estanque bajo');
  ok((await as(U.sup1, `select count(*)::int n from v_estado_vehiculos`)).rows[0].n === 1, 'supervisor solo ve vehículos de su área');
  await db.exec(`insert into vehiculo_prestamos (vehiculo_id, area_id) values ('${V2}','a0000000-0000-0000-0000-000000000001')`);
  ok((await as(U.sup1, `select count(*)::int n from v_estado_vehiculos`)).rows[0].n === 2, 'un vehículo prestado a su área aparece en su semáforo');
  ok((await as(U.sup1, `select area_prestamo from v_estado_vehiculos where patente='EFGH-34'`)).rows[0].area_prestamo === 'Area Uno', 'y queda marcado como préstamo (no cuenta como del área)');

  // --- RECOGE
  await db.exec(`insert into viajes (id, vehiculo_id, conductor_id, pasajeros, inicio_at, inicio_km, termino_at, termino_km, estado, origen_texto, destino_texto, region)
                 values ('d0000000-0000-0000-0000-000000000009','${V2}','${C2}',3,'2026-11-03 09:15-03',54000,'2026-11-03 16:00-03',54300,'CERRADO','Mosca','San Fernando','Tarapacá')`);
  const rv = (await as(U.admin, `select * from v_recoge_viajes where "Rol Veh." = 'XX01-02'`)).rows[0];
  ok(rv['Inicio: Mes'] === 'Noviembre' && rv['Km viaje'] === 300 && rv['Duración (hrs.)'] == 6.75 && rv['Inicio: Hora'] === '09:15', 'vista RECOGE: día/mes en palabra, km y duración calculados');
  ok(rv['Cumple Llenado Combustible'] === 'No cumple', 'RECOGE: más de 188 km en sedán sin cargar combustible = infractor');

  // =================== Fase 2b: entrega mensual y calidad de datos ===================
  await falla(db.exec(`insert into viajes (vehiculo_id, conductor_id, pasajeros, inicio_at, inicio_km, estado, termino_at, termino_km, origen_registro)
                       values ('${V2}','${C2}',1,'2026-10-01 10:00-03',1,'CERRADO','2026-10-01 11:00-03',2,'APP')`), 'destino obligatorio: un viaje de la app sin destino es rechazado');

  // Viajes de noviembre del vehículo 2 con los errores típicos: continuidad, salto y retroceso del odómetro
  const nov = (d, h1, h2, k1, k2) => db.exec(`insert into viajes (vehiculo_id, conductor_id, pasajeros, destino_texto, origen_texto, inicio_at, inicio_km, termino_at, termino_km, estado)
      values ('${V2}','${C2}',3,'Los Carrera','Of Central','2026-11-${d} ${h1}-03',${k1},'2026-11-${d} ${h2}-03',${k2},'CERRADO')`);
  await nov('04', '09:00', '17:30', 54300, 54350);   // continúa del viaje anterior (54300): correcto
  await nov('05', '09:00', '17:30', 54400, 54460);   // salta 50 km sin viaje registrado
  await nov('06', '09:00', '17:30', 54440, 54500);   // retrocede 20 km
  const an = (await as(U.admin, `select tipo, diferencia from v_anomalias_odometro where patente='EFGH-34' order by inicio_at`)).rows;
  ok(an.length === 2 && an[0].tipo === 'KM_SIN_REGISTRO' && an[0].diferencia === 50 && an[1].tipo === 'KM_RETROCEDE' && an[1].diferencia === -20,
     'detecta km sin registrar entre viajes y odómetro que retrocede');
  await db.exec('delete from vehiculo_prestamos');   // termina el préstamo del vehículo 2 a la otra área
  ok((await as(U.sup1, `select count(*)::int n from v_anomalias_odometro`)).rows[0].n === 0, 'un supervisor no ve anomalías de otras áreas');

  await db.exec(`update areas set unidad_codigo='3001', prog_subprod_esp='264947' where id='a0000000-0000-0000-0000-000000000002';
                 insert into cargas_combustible (vehiculo_id, conductor_id, fecha_hora, litros, monto, numero_boleta, foto_boleta, nivel_estanque)
                   values ('${V2}','${C2}','2026-11-10 12:00-03', 40, 50000, '7001', 'boletas/n.jpg', 'Lleno');
                 insert into mantenciones (vehiculo_id, ingreso_fecha, egreso_fecha, patente_reemplazo, motivo) values
                   ('${V1}','2026-10-19','2026-11-02','ZZZZ-11','Avería en el sistema de carga'),
                   ('${V1}','2026-10-23',null,null,'Fuga de aceite');
                 insert into siniestros (vehiculo_id, fecha, lugar, descripcion, conductor_id) values ('${V1}','2026-11-10','Ruta C-35','Choque leve', '${C1}');`);

  const rm = (await as(U.admin, `select * from resumen_bitacoras(2026, 11) where "Patente" = 'EFGH-34'`)).rows[0];
  ok(rm['Km del'] === 54000 && rm['Km al'] === 54500 && rm['Kms recorridos'] === 500 && Number(rm['Litros']) === 40 && Number(rm['Rendimiento Km/Lt']) === 12.5 && rm['Combustible'] === 'GASOLINA',
     'resumen mensual: km del/al, litros, valor y rendimiento por vehículo (formato del archivo que se envía)');
  const sinMov = (await as(U.admin, `select count(*)::int n from resumen_bitacoras(2026, 11)`)).rows[0].n;
  ok(sinMov === 2, 'el resumen lista también los vehículos activos sin movimiento');
  const tl = (await as(U.admin, `select * from resumen_taller(2026, 11) order by "Fecha ingreso"`)).rows;
  ok(tl.length === 2 && tl[0]['Reemplazo SI/NO'] === 'SÍ' && tl[0]['Observación'].includes('Reemplazo ZZZZ-11') && tl[1]['Fecha egreso'] === 'Aún en taller.', 'bloque de taller: ingreso, egreso o "Aún en taller", reemplazo');
  const sn = (await as(U.admin, `select * from resumen_siniestros(2026, 11)`)).rows;
  ok(sn.length === 1 && sn[0]['Lugar'] === 'Ruta C-35' && sn[0]['Declaración'] === 'PENDIENTE', 'bloque de siniestros con estado de la declaración');
  const ctl = (await as(U.admin, `select * from control_vehiculos('2026-11-03')`)).rows;
  ok(ctl.length === 1 && ctl[0]['Hora salida'] === '09:15' && ctl[0]['Responsable'] === 'Cond 2' && ctl[0]['Área de trabajo'] === 'Area Dos', 'hoja de control diaria: responsable, patente, área, ruta, horas');
  const bo = (await as(U.admin, `select * from bitacora_oficial('efgh-34', 2026, 11) order by "Día"`)).rows;
  ok(bo.length === 4 && bo[0]['Unidad'] === '3001' && bo[0]['Prog-Subprod-Prod. Esp.'] === '264947' && bo[0]['Km salida'] === 54000 && bo[0]['Hora llegada'] === '16:00',
     'bitácora oficial F-GF-AF-IS-003: unidad, programa, km y horas por día');
  ok((await as(U.c1, `select count(*)::int n from resumen_bitacoras(2026, 11)`)).rows[0].n === 0, 'los conductores no acceden a los resúmenes del personal');

  // Siniestros: el conductor avisa desde el teléfono; la declaración queda pendiente y vence
  await as(U.c1, `insert into siniestros (vehiculo_id, conductor_id, reportado_por, descripcion) values ('${V1}','${C1}','${C1}','Golpe al estacionar')`);
  ok(true, 'conductor avisa un siniestro desde el teléfono (declaración PENDIENTE)');
  await falla(as(U.c1, `insert into siniestros (vehiculo_id, conductor_id, reportado_por) values ('${V1}','${C2}','${C2}')`), 'un conductor no puede avisar un siniestro a nombre de otro');
  await db.exec(`update siniestros set reportado_at = now() - interval '30 hours' where descripcion = 'Golpe al estacionar'`);
  ok((await as(U.admin, `select tipo from v_alertas`)).rows.some((r) => r.tipo === 'SINIESTRO_DECLARACION'), 'alerta: siniestro con la declaración pendiente sobre el plazo');

  // Rendimiento: se detecta a mitad de mes, no al cierre
  await db.exec(`insert into vehiculos (id, patente, area_id, tipo) values
      ('b0000000-0000-0000-0000-000000000003','AAAA-11','a0000000-0000-0000-0000-000000000001','Camioneta'),
      ('b0000000-0000-0000-0000-000000000004','BBBB-22','a0000000-0000-0000-0000-000000000001','Camioneta');
    insert into viajes (vehiculo_id, conductor_id, pasajeros, destino_texto, inicio_at, inicio_km, termino_at, termino_km, estado) values
      ('b0000000-0000-0000-0000-000000000003','${C1}',1,'X', now() - interval '10 days', 5000, now() - interval '10 days' + interval '5 hours', 5400, 'CERRADO'),
      ('b0000000-0000-0000-0000-000000000004','${C1}',1,'X', now() - interval '10 days', 8000, now() - interval '10 days' + interval '5 hours', 8400, 'CERRADO');
    insert into cargas_combustible (vehiculo_id, conductor_id, fecha_hora, litros, monto, numero_boleta, foto_boleta, nivel_estanque) values
      ('b0000000-0000-0000-0000-000000000003','${C1}', now() - interval '9 days', 100, 120000, 'r1', 'x', '3/4'),
      ('b0000000-0000-0000-0000-000000000004','${C1}', now() - interval '9 days', 40, 48000, 'r2', 'x', '3/4');`);
  const rd = (await as(U.admin, `select patente, rendimiento, bajo from v_rendimiento where patente in ('AAAA-11','BBBB-22') order by patente`)).rows;
  ok(rd.length === 2 && Number(rd[0].rendimiento) === 4 && rd[0].bajo === true && Number(rd[1].rendimiento) === 10 && rd[1].bajo === false, 'rendimiento: 4 km/L (bajo) vs 10 km/L (normal) en ventana de 30 días');
  const ra = (await as(U.admin, `select mensaje from v_alertas where tipo = 'RENDIMIENTO_BAJO'`)).rows;
  ok(ra.length === 1 && ra[0].mensaje.startsWith('AAAA-11'), 'alerta de rendimiento bajo solo para el vehículo que corresponde');

  // Los generadores de Excel consumen exactamente las columnas de las funciones SQL
  {
    const ExcelJS = require('exceljs');
    const INF = require('../server/informes');
    const hoy = new Date(Date.now() - 10 * 86400000);
    const anio = hoy.getFullYear(), mes = hoy.getMonth() + 1;
    const res = (await as(U.admin, `select * from resumen_bitacoras(${anio}, ${mes})`)).rows;
    const tal = (await as(U.admin, `select * from resumen_taller(${anio}, ${mes})`)).rows;
    const sin = (await as(U.admin, `select * from resumen_siniestros(${anio}, ${mes})`)).rows;
    const bit = (await as(U.admin, `select * from bitacora_oficial('AAAA-11', ${anio}, ${mes})`)).rows;
    const con = (await as(U.admin, `select * from control_vehiculos('${hoy.toISOString().slice(0, 10)}')`)).rows;
    const leer = async (b) => { const w = new ExcelJS.Workbook(); await w.xlsx.load(b); return w.worksheets[0]; };
    const wr = await leer(await INF.resumenMensualXlsx(anio, mes, res, { taller: tal, siniestros: sin }));
    const txt = JSON.stringify(wr.getSheetValues());
    ok(txt.includes('AAAA-11') && txt.includes('BBBB-22'), 'Excel resumen mensual con filas de resumen_bitacoras()');
    ok(txt.includes('INGRESOS A TALLER') && txt.includes('SINIESTROS'), 'Excel resumen incluye bloques de taller y siniestros');
    const wb = await leer(await INF.bitacoraOficialXlsx({ patente: 'AAAA-11', rol: 'AT01' }, anio, mes, bit));
    ok(wb.getCell('H2').value === 'AAAA-11' && wb.getRow(5).getCell(6).value === 5000, 'Excel bitácora oficial con km salida de bitacora_oficial()');
    await leer(await INF.controlXlsx(con, hoy.toISOString().slice(0, 10)));
    ok(true, 'Excel hoja de control se genera con control_vehiculos()');
  }

  console.log('\n✅ Esquema Supabase OK');
  process.exit(0);
})().catch((e) => { console.error('❌', e.message); process.exit(1); });
