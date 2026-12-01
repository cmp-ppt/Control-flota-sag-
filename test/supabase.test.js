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
  const viaje = (id, veh, cond, extra = '') => `insert into viajes (id, vehiculo_id, conductor_id, pasajeros, inicio_at, inicio_km, origen_registro ${extra ? ',' + extra.split('|')[0] : ''}) values ('${id}','${veh}','${cond}',2, now() - interval '1 hour', 1000, 'APP' ${extra ? ',' + extra.split('|')[1] : ''})`;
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
  await db.exec(`insert into viajes (id, vehiculo_id, conductor_id, pasajeros, inicio_at, inicio_km) values ('d0000000-0000-0000-0000-000000000008','${V1}','${C1}',2, now() - interval '10 hours', 1100)`);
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
  console.log('\n✅ Esquema Supabase OK');
  process.exit(0);
})().catch((e) => { console.error('❌', e.message); process.exit(1); });
