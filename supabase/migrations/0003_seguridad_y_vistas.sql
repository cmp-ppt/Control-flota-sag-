-- =====================================================================
-- Seguridad (RLS por rol y área), vistas de negocio y almacenamiento de archivos.
-- Roles: ADMIN (todo) · SUPERVISOR (sus áreas) · CONDUCTOR (sus propios registros).
-- =====================================================================

-- ---------- funciones auxiliares (security definer: leen personas sin pasar por RLS) ----------
create or replace function app.persona_id() returns uuid language sql stable security definer set search_path = public as $$
  select id from personas where auth_user_id = auth.uid() and activo limit 1 $$;

create or replace function app.rol() returns text language sql stable security definer set search_path = public as $$
  select rol from personas where auth_user_id = auth.uid() and activo limit 1 $$;

create or replace function app.es_admin() returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(app.rol() = 'ADMIN', false) $$;

create or replace function app.es_staff() returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(app.rol() in ('ADMIN','SUPERVISOR'), false) $$;

create or replace function app.areas_visibles() returns setof uuid language sql stable security definer set search_path = public as $$
  select a.id from areas a where app.es_admin()
  union select area_id from personas where id = app.persona_id() and area_id is not null
  union select area_id from persona_areas where persona_id = app.persona_id() $$;

-- ¿El vehículo pertenece (como titular o por préstamo vigente) a un área que veo?
create or replace function app.vehiculo_visible(vid uuid) returns boolean language sql stable security definer set search_path = public as $$
  select app.es_admin() or exists (
    select 1 from vehiculos v where v.id = vid and v.area_id in (select app.areas_visibles())
  ) or exists (
    select 1 from vehiculo_prestamos p
    where p.vehiculo_id = vid and p.desde <= current_date and (p.hasta is null or p.hasta >= current_date)
      and p.area_id in (select app.areas_visibles())
  ) $$;

create or replace function app.cfg_num(k text) returns numeric language sql stable as $$
  select (valor #>> '{}')::numeric from config where clave = k $$;

-- ---------- protección de campos (los conductores no tocan datos administrativos) ----------
create or replace function app.proteger_viaje() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.estado = 'CERRADO' and old.estado = 'ABIERTO' and new.cerrado_por is null then
    new.cerrado_por := app.persona_id();
  end if;
  if auth.uid() is null or app.es_staff() then return new; end if;   -- servicio / staff
  if new.vehiculo_id <> old.vehiculo_id or new.conductor_id <> old.conductor_id
     or new.inicio_at <> old.inicio_at or new.inicio_km <> old.inicio_km
     or new.origen_registro <> old.origen_registro or new.estado = 'ANULADO' then
    raise exception 'Un conductor no puede modificar esos datos del viaje';
  end if;
  return new;
end $$;
create trigger viajes_proteger before update on viajes for each row execute function app.proteger_viaje();

create or replace function app.proteger_carga() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null or app.es_staff() then return new; end if;
  new.estado_revision := old.estado_revision;
  new.boleta_fisica_recibida := old.boleta_fisica_recibida;
  new.fecha_recepcion_fisica := old.fecha_recepcion_fisica;
  new.validada_por := old.validada_por;
  new.fecha_validacion := old.fecha_validacion;
  new.observacion_revision := old.observacion_revision;
  return new;
end $$;
create trigger cargas_proteger before update on cargas_combustible for each row execute function app.proteger_carga();

-- ---------- vistas ----------
-- Semáforo: 🟢 DISPONIBLE · 🔴 EN_USO · 🟡 ATRASADO · ⚪ MANTENCION
create or replace view v_estado_vehiculos with (security_invoker = true) as
select v.id as vehiculo_id, v.patente, v.rol, v.marca, v.modelo, v.tipo, v.km_actual,
       v.area_id, a.nombre as area,
       pr.area_id as area_prestamo_id, ap.nombre as area_prestamo,
       t.id as viaje_id, t.conductor_id, pe.nombre_completo as conductor, pe.telefono as conductor_telefono,
       t.inicio_at, coalesce(d.nombre, t.destino_texto) as destino, t.pasajeros,
       round((extract(epoch from (now() - t.inicio_at)) / 3600)::numeric, 1) as horas_en_uso,
       coalesce(v.horas_max_en_uso, a.horas_max_en_uso, app.cfg_num('horas_en_uso')) as horas_limite,
       case when v.en_mantencion then 'MANTENCION'
            when t.id is null then 'DISPONIBLE'
            when extract(epoch from (now() - t.inicio_at)) / 3600
                 > coalesce(v.horas_max_en_uso, a.horas_max_en_uso, app.cfg_num('horas_en_uso')) then 'ATRASADO'
            else 'EN_USO' end as estado
from vehiculos v
join areas a on a.id = v.area_id
left join lateral (
  select * from vehiculo_prestamos p
  where p.vehiculo_id = v.id and p.desde <= current_date and (p.hasta is null or p.hasta >= current_date)
  order by p.desde desc limit 1) pr on true
left join areas ap on ap.id = pr.area_id
left join viajes t on t.vehiculo_id = v.id and t.estado = 'ABIERTO'
left join personas pe on pe.id = t.conductor_id
left join destinos d on d.id = t.destino_id
where v.vigencia = 'Activo' and app.es_staff() and app.vehiculo_visible(v.id);

-- Lista de conductores visible para todos los usuarios (solo nombre y área, sin RUT ni teléfono)
create or replace view v_conductores as
select id, nombre_completo, area_id from personas where rol = 'CONDUCTOR' and activo;

-- Bitácora mensual (columnas de la bitácora actual)
create or replace view v_bitacora with (security_invoker = true) as
select (t.inicio_at at time zone 'America/Santiago')::date as "Fecha",
       v.patente as "Patente",
       p.nombre_completo as "Conductor",
       a.nombre as "Programa",
       t.rol_conductor as "Rol",
       coalesce(o.nombre, t.origen_texto) as "Origen",
       coalesce(d.nombre, t.destino_texto) as "Destino",
       t.inicio_km as "KM Inicial", t.termino_km as "KM Final",
       to_char(t.inicio_at at time zone 'America/Santiago', 'HH24:MI') as "Hora Salida",
       to_char(t.termino_at at time zone 'America/Santiago', 'HH24:MI') as "Hora Llegada",
       t.pasajeros as "Pasajeros",
       (select sum(c.litros) from cargas_combustible c where c.viaje_id = t.id) as "Litros",
       (select sum(c.monto) from cargas_combustible c where c.viaje_id = t.id) as "Valor",
       (select string_agg(c.numero_boleta, ' / ') from cargas_combustible c where c.viaje_id = t.id) as "N° Boleta",
       t.firma_llegada as "Firma",
       concat_ws(' ', t.observaciones,
                 case when t.origen_registro = 'PAPEL' then '[Transcrito de papel]' end,
                 case when t.estado = 'ABIERTO' then '[Sin llegada registrada]' end) as "Observaciones",
       t.id as viaje_id, v.id as vehiculo_id, t.inicio_at
from viajes t
join vehiculos v on v.id = t.vehiculo_id
join areas a on a.id = v.area_id
join personas p on p.id = t.conductor_id
left join oficinas o on o.id = t.origen_oficina_id
left join destinos d on d.id = t.destino_id
where t.estado <> 'ANULADO' and app.es_staff() and app.vehiculo_visible(t.vehiculo_id);

-- Hoja "Viajes" de la Planilla RECOGE (mismas columnas y orden; fechas en día / mes en palabra / año)
create or replace view v_recoge_viajes with (security_invoker = true) as
with base as (
  select t.*, v.rol as rol_veh, v.tipo as tipo_veh, v.traccion,
         p.nombre_completo as nombre_conductor,
         (t.inicio_at at time zone 'America/Santiago') as ini,
         (t.termino_at at time zone 'America/Santiago') as fin,
         (select sum(c.litros) from cargas_combustible c where c.viaje_id = t.id) as litros
  from viajes t join vehiculos v on v.id = t.vehiculo_id join personas p on p.id = t.conductor_id
  where t.estado = 'CERRADO'
), m(n, nombre) as (
  values (1,'Enero'),(2,'Febrero'),(3,'Marzo'),(4,'Abril'),(5,'Mayo'),(6,'Junio'),(7,'Julio'),
         (8,'Agosto'),(9,'Septiembre'),(10,'Octubre'),(11,'Noviembre'),(12,'Diciembre')
)
select 1 as "Serial", b.rol_veh as "Rol Veh.", b.nombre_conductor as "Nombre Conductor", b.pasajeros as "Total pasajeros",
       b.region as "Región", coalesce(o.nombre, b.origen_texto) as "Origen", coalesce(d.nombre, b.destino_texto) as "Destino",
       b.numero_pe as "Número Producto Estratégico", b.cod_subproducto as "Código Subprod.", b.cod_producto as "Código Producto",
       b.subproducto_esp as "Subproducto específico", b.programa as "Programa",
       extract(day from b.ini)::int as "Inicio: Día", mi.nombre as "Inicio: Mes", extract(year from b.ini)::int as "Inicio: Año",
       to_char(b.ini, 'HH24:MI') as "Inicio: Hora", b.inicio_km as "Inicio: km odómetro",
       extract(day from b.fin)::int as "Término: Día", mf.nombre as "Término: Mes", extract(year from b.fin)::int as "Término: Año",
       to_char(b.fin, 'HH24:MI') as "Término: Hora", b.termino_km as "Término: km odómetro",
       b.termino_km - b.inicio_km as "Km viaje",
       round((extract(epoch from (b.termino_at - b.inicio_at)) / 3600)::numeric, 2) as "Duración (hrs.)",
       b.litros as "Combustible (Litros)", b.tipo_veh as "Tipo Vehículo", b.traccion as "Tracción",
       case when (b.termino_km - b.inicio_km) >
                 case when b.tipo_veh = 'Sedán' then app.cfg_num('km_exige_carga_sedan') else app.cfg_num('km_exige_carga_camioneta') end
                 and coalesce(b.litros, 0) = 0
            then 'No cumple' else 'Cumple' end as "Cumple Llenado Combustible",
       b.id as viaje_id
from base b
join m mi on mi.n = extract(month from b.ini)
join m mf on mf.n = extract(month from b.fin)
left join oficinas o on o.id = b.origen_oficina_id
left join destinos d on d.id = b.destino_id
where app.es_staff() and app.vehiculo_visible(b.vehiculo_id);

-- Alertas calculadas (atraso, documentos, licencias, estanque, boletas)
create or replace view v_alertas with (security_invoker = true) as
with base as (
  select 'ATRASO:' || e.viaje_id as clave, 'VEHICULO_ATRASADO' as tipo,
         case when e.horas_en_uso > app.cfg_num('horas_en_uso_critica') then 'CRITICA' else 'AVISO' end as severidad,
         e.vehiculo_id, e.area_id,
         e.patente || ' lleva ' || e.horas_en_uso || ' h en uso sin registrar llegada (conductor: ' || coalesce(e.conductor, '?') || ')' as mensaje,
         e.inicio_at as creada_en
  from v_estado_vehiculos e where e.estado = 'ATRASADO'
  union all
  select 'DOC:' || d.id, 'DOCUMENTO',
         case when d.fecha_vencimiento - current_date <= 7 then 'CRITICA'
              when d.fecha_vencimiento - current_date <= 15 then 'AVISO' else 'INFO' end,
         v.id, v.area_id,
         v.patente || ': ' || replace(d.tipo, '_', ' ') ||
           case when d.fecha_vencimiento < current_date then ' VENCIDO hace ' || (current_date - d.fecha_vencimiento) || ' día(s)'
                else ' vence en ' || (d.fecha_vencimiento - current_date) || ' día(s) (' || d.fecha_vencimiento || ')' end,
         now()
  from documentos_vehiculo d join vehiculos v on v.id = d.vehiculo_id
  where d.reemplazado_por is null and v.vigencia = 'Activo'
    and d.fecha_vencimiento - current_date <= (select max(x::int) from config, jsonb_array_elements_text(valor) x where clave = 'doc_dias_antes')
  union all
  select 'LIC:' || p.id || ':' || p.licencia_vencimiento, 'LICENCIA',
         case when p.licencia_vencimiento - current_date <= 7 then 'CRITICA' else 'AVISO' end,
         null::uuid, p.area_id,
         p.nombre_completo || ': licencia ' ||
           case when p.licencia_vencimiento < current_date then 'VENCIDA' else 'vence en ' || (p.licencia_vencimiento - current_date) || ' día(s)' end,
         now()
  from personas p
  where p.rol = 'CONDUCTOR' and p.activo and p.licencia_vencimiento is not null
    and p.licencia_vencimiento - current_date <= app.cfg_num('licencia_dias_antes')
  union all
  select 'ESTANQUE:' || c.id, 'ESTANQUE_BAJO', 'AVISO', v.id, v.area_id,
         v.patente || ': estanque en ' || c.nivel_estanque || ' (mínimo 3/4)', c.fecha_hora
  from cargas_combustible c join vehiculos v on v.id = c.vehiculo_id
  where c.nivel_estanque not in ('3/4','Lleno') and c.fecha_hora > now() - interval '3 days'
  union all
  select 'BOLETA:' || c.id, 'BOLETA_PENDIENTE', 'AVISO', v.id, v.area_id,
         v.patente || ': boleta N° ' || c.numero_boleta || ' sin entregar hace ' || floor(extract(epoch from now() - c.fecha_hora) / 86400) || ' días',
         c.fecha_hora
  from cargas_combustible c join vehiculos v on v.id = c.vehiculo_id
  where not c.boleta_fisica_recibida
    and c.fecha_hora < now() - make_interval(days => app.cfg_num('boleta_pendiente_dias')::int)
)
select b.*, coalesce(s.estado, 'ABIERTA') as estado, s.comentario
from base b left join alertas_estado s on s.clave = b.clave
where app.es_staff()
  and ((b.vehiculo_id is not null and app.vehiculo_visible(b.vehiculo_id))
       or (b.vehiculo_id is null and (app.es_admin() or b.area_id in (select app.areas_visibles()))));

-- Conciliación: reporte de la tarjeta vs. cargas registradas en la app (boleta = comprobante)
create or replace view v_conciliacion with (security_invoker = true) as
select tt.fecha, tt.patente, tt.comprobante, tt.litros as litros_tarjeta, tt.monto as monto_tarjeta,
       c.id as carga_id, c.litros as litros_app, c.monto as monto_app,
       case when c.id is null then 'SIN REGISTRO EN APP'
            when abs(c.litros - tt.litros) > 0.5 or abs(c.monto - tt.monto) > 1 then 'DIFERENCIA'
            else 'OK' end as resultado
from transacciones_tarjeta tt
left join vehiculos v on v.patente = tt.patente
left join cargas_combustible c on c.vehiculo_id = v.id and c.numero_boleta = tt.comprobante;

-- ---------- RLS ----------
do $$
declare t text;
begin
  for t in select unnest(array[
    'regiones','oficinas','areas','productos_estrategicos','vehiculos','vehiculo_prestamos','personas','persona_areas',
    'contactos_area','destinos','viajes','tarjetas_combustible','tarjeta_entregas','cargas_combustible',
    'transacciones_tarjeta','documentos_vehiculo','mantenciones','siniestros','config','alertas_estado','llamadas_registro'])
  loop
    execute format('alter table %I enable row level security', t);
  end loop;
end $$;

-- catálogos y datos de consulta: lectura para cualquier usuario autenticado; escritura solo ADMIN
do $$
declare t text;
begin
  for t in select unnest(array['regiones','oficinas','areas','productos_estrategicos','vehiculos','vehiculo_prestamos',
                               'contactos_area','documentos_vehiculo','config'])
  loop
    execute format('create policy %I on %I for select to authenticated using (true)', t || '_lectura', t);
    execute format('create policy %I on %I for all to authenticated using (app.es_admin()) with check (app.es_admin())', t || '_admin', t);
  end loop;
end $$;

-- destinos: todos leen; cualquier usuario puede proponer uno nuevo (queda POR_REVISAR); ADMIN gestiona
create policy destinos_lectura on destinos for select to authenticated using (true);
create policy destinos_proponer on destinos for insert to authenticated
  with check (estado = 'POR_REVISAR' or app.es_admin());
create policy destinos_admin on destinos for all to authenticated using (app.es_admin()) with check (app.es_admin());

-- personas
create policy personas_lectura on personas for select to authenticated
  using (app.es_admin() or id = app.persona_id() or (app.es_staff() and area_id in (select app.areas_visibles())));
create policy personas_admin on personas for all to authenticated using (app.es_admin()) with check (app.es_admin());
create policy persona_areas_lectura on persona_areas for select to authenticated using (app.es_admin() or persona_id = app.persona_id());
create policy persona_areas_admin on persona_areas for all to authenticated using (app.es_admin()) with check (app.es_admin());

-- viajes
create policy viajes_lectura on viajes for select to authenticated
  using (app.es_admin() or conductor_id = app.persona_id() or cerrado_por = app.persona_id() or estado = 'ABIERTO'
         or (app.es_staff() and app.vehiculo_visible(vehiculo_id)));
create policy viajes_insertar on viajes for insert to authenticated
  with check (app.es_admin()
              or (app.es_staff() and app.vehiculo_visible(vehiculo_id))
              or (conductor_id = app.persona_id() and origen_registro = 'APP'));
create policy viajes_actualizar on viajes for update to authenticated
  using (app.es_admin() or conductor_id = app.persona_id() or estado = 'ABIERTO'
         or (app.es_staff() and app.vehiculo_visible(vehiculo_id)))
  with check (true);                      -- los campos sensibles los protege el trigger viajes_proteger
create policy viajes_borrar on viajes for delete to authenticated using (app.es_admin());

-- combustible
create policy cargas_lectura on cargas_combustible for select to authenticated
  using (app.es_admin() or conductor_id = app.persona_id() or (app.es_staff() and app.vehiculo_visible(vehiculo_id)));
create policy cargas_insertar on cargas_combustible for insert to authenticated
  with check (app.es_admin() or conductor_id = app.persona_id() or (app.es_staff() and app.vehiculo_visible(vehiculo_id)));
create policy cargas_actualizar on cargas_combustible for update to authenticated
  using (app.es_admin() or conductor_id = app.persona_id() or (app.es_staff() and app.vehiculo_visible(vehiculo_id)))
  with check (true);                      -- trigger cargas_proteger
create policy cargas_borrar on cargas_combustible for delete to authenticated using (app.es_admin());

-- tarjetas, mantenciones, siniestros, llamadas, alertas: solo personal (SUPERVISOR en sus áreas)
create policy tarjetas_staff on tarjetas_combustible for all to authenticated
  using (app.es_staff()) with check (app.es_admin());
create policy tarjeta_entregas_staff on tarjeta_entregas for all to authenticated
  using (app.es_staff()) with check (app.es_staff());
create policy mantenciones_staff on mantenciones for all to authenticated
  using (app.es_staff() and app.vehiculo_visible(vehiculo_id)) with check (app.es_staff() and app.vehiculo_visible(vehiculo_id));
create policy siniestros_staff on siniestros for all to authenticated
  using (app.es_staff() and app.vehiculo_visible(vehiculo_id)) with check (app.es_staff() and app.vehiculo_visible(vehiculo_id));
create policy llamadas_staff on llamadas_registro for all to authenticated
  using (app.es_staff()) with check (app.es_staff());
create policy alertas_estado_staff on alertas_estado for all to authenticated
  using (app.es_staff()) with check (app.es_staff());
create policy transacciones_admin on transacciones_tarjeta for all to authenticated
  using (app.es_admin()) with check (app.es_admin());

-- Las vistas se consultan con los permisos de quien las usa
revoke all on v_conductores from anon;
grant select on v_estado_vehiculos, v_bitacora, v_recoge_viajes, v_alertas, v_conciliacion, v_conductores to authenticated;

-- ---------- almacenamiento de firmas, boletas y documentos (solo en Supabase) ----------
do $$
begin
  if exists (select 1 from information_schema.schemata where schema_name = 'storage') then
    insert into storage.buckets (id, name, public) values
      ('firmas','firmas',false), ('boletas','boletas',false), ('documentos','documentos',false), ('papel','papel',false)
    on conflict (id) do nothing;

    execute $p$create policy flota_archivos_subir on storage.objects for insert to authenticated
      with check (bucket_id in ('firmas','boletas','documentos','papel'))$p$;
    execute $p$create policy flota_archivos_leer on storage.objects for select to authenticated
      using (bucket_id in ('firmas','boletas','documentos','papel') and (owner = auth.uid() or app.es_staff()))$p$;
  end if;
end $$;
