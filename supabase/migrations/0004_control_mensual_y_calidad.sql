-- =====================================================================
-- Fase 2b: control de salida, entrega mensual y calidad de los datos
-- (a partir de la hoja de control, la bitácora F-GF-AF-IS-003 y el Resumen mensual reales)
-- =====================================================================

-- Códigos que se imprimen en la bitácora oficial (columnas "Unidad" y "Prog-Subprod-Prod. Esp.")
alter table areas add column if not exists unidad_codigo text;
alter table areas add column if not exists prog_subprod_esp text;

-- Destino obligatorio en todo viaje registrado desde la app (el historial importado puede venir incompleto)
alter table viajes add constraint viajes_destino_obligatorio
  check (origen_registro <> 'APP' or destino_id is not null or nullif(btrim(destino_texto), '') is not null);

-- Siniestros: aviso inmediato desde el teléfono; la declaración se toma después y queda pendiente
alter table siniestros add column if not exists reportado_at timestamptz not null default now();
alter table siniestros add column if not exists reportado_por uuid references personas(id);
alter table siniestros add column if not exists lugar text;
alter table siniestros add column if not exists latitud numeric;
alter table siniestros add column if not exists longitud numeric;
alter table siniestros add column if not exists fotos text[] not null default '{}';
alter table siniestros add column if not exists declaracion_estado text not null default 'PENDIENTE'
  check (declaracion_estado in ('PENDIENTE','TOMADA','NO_APLICA'));
alter table siniestros add column if not exists declaracion_at timestamptz;
alter table siniestros add column if not exists declaracion_por uuid references personas(id);
alter table siniestros add column if not exists declaracion_texto text;
alter table siniestros alter column fecha set default current_date;

create policy siniestros_conductor_avisar on siniestros for insert to authenticated
  with check (conductor_id = app.persona_id() and reportado_por = app.persona_id());
create policy siniestros_conductor_ver on siniestros for select to authenticated
  using (conductor_id = app.persona_id() or reportado_por = app.persona_id());

insert into config (clave, valor) values
  ('siniestro_declaracion_horas',      '24'),    -- plazo para tomar la declaración (CONFIRMAR con el SAG)
  ('rendimiento_ventana_dias',         '30'),
  ('rendimiento_km_minimo',            '300'),   -- km mínimos para juzgar el rendimiento
  ('rendimiento_min_camioneta',        '6'),     -- km/L bajo el cual se alerta
  ('rendimiento_min_sedan',            '8'),
  ('rendimiento_pct_mediana',          '0.7'),   -- o bien menos de 70 % de la mediana de su tipo
  ('salto_odometro_tolerancia_km',     '5')
on conflict do nothing;

-- ---------- calidad de datos ----------
-- Odómetro que no calza con el viaje anterior del mismo vehículo
create or replace view v_anomalias_odometro with (security_invoker = true) as
select * from (
  select t.id as viaje_id, t.vehiculo_id, v.patente, v.area_id, t.inicio_at, t.inicio_km,
         lag(t.termino_km) over w as km_anterior,
         t.inicio_km - lag(t.termino_km) over w as diferencia,
         case when t.inicio_km < lag(t.termino_km) over w then 'KM_RETROCEDE'
              when t.inicio_km - lag(t.termino_km) over w > app.cfg_num('salto_odometro_tolerancia_km') then 'KM_SIN_REGISTRO'
         end as tipo
  from viajes t join vehiculos v on v.id = t.vehiculo_id
  where t.estado <> 'ANULADO'
  window w as (partition by t.vehiculo_id order by t.inicio_at)
) x
where x.tipo is not null and app.es_staff() and app.vehiculo_visible(x.vehiculo_id);

-- Rendimiento (km/L) en una ventana móvil: detecta fallas mecánicas, mal uso o errores a mitad de mes, no al cierre
create or replace view v_rendimiento with (security_invoker = true) as
with km as (
  select t.vehiculo_id, max(coalesce(t.termino_km, t.inicio_km)) - min(t.inicio_km) as km
  from viajes t
  where t.estado <> 'ANULADO' and t.inicio_at >= now() - make_interval(days => app.cfg_num('rendimiento_ventana_dias')::int)
  group by t.vehiculo_id
), lt as (
  select c.vehiculo_id, sum(c.litros) as litros, sum(c.monto) as monto
  from cargas_combustible c
  where c.fecha_hora >= now() - make_interval(days => app.cfg_num('rendimiento_ventana_dias')::int)
  group by c.vehiculo_id
), r as (
  select v.id as vehiculo_id, v.patente, v.rol, v.tipo, v.marca, v.modelo, v.area_id,
         km.km, lt.litros, lt.monto, round(km.km / nullif(lt.litros, 0), 2) as rendimiento
  from vehiculos v join km on km.vehiculo_id = v.id join lt on lt.vehiculo_id = v.id
  where v.vigencia = 'Activo'
), m as (
  select tipo, percentile_cont(0.5) within group (order by rendimiento) as mediana
  from r where rendimiento is not null and km >= app.cfg_num('rendimiento_km_minimo') group by tipo
)
select r.*, app.cfg_num('rendimiento_ventana_dias')::int as ventana_dias, round(m.mediana::numeric, 2) as mediana_tipo,
       round(greatest(case when r.tipo = 'Sedán' then app.cfg_num('rendimiento_min_sedan') else app.cfg_num('rendimiento_min_camioneta') end,
                      coalesce(m.mediana, 0) * app.cfg_num('rendimiento_pct_mediana'))::numeric, 2) as referencia,
       (r.km >= app.cfg_num('rendimiento_km_minimo') and r.rendimiento is not null and
        r.rendimiento < greatest(case when r.tipo = 'Sedán' then app.cfg_num('rendimiento_min_sedan') else app.cfg_num('rendimiento_min_camioneta') end,
                                 coalesce(m.mediana, 0) * app.cfg_num('rendimiento_pct_mediana'))) as bajo
from r left join m on m.tipo is not distinct from r.tipo
where app.es_staff() and app.vehiculo_visible(r.vehiculo_id);

-- ---------- alertas (se amplía la vista con siniestros, rendimiento y odómetro) ----------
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

  union all
  select 'SINIESTRO:' || s.id, 'SINIESTRO_DECLARACION',
         case when s.reportado_at < now() - make_interval(hours => (2 * app.cfg_num('siniestro_declaracion_horas'))::int) then 'CRITICA' else 'AVISO' end,
         v.id, v.area_id,
         v.patente || ': siniestro del ' || s.fecha || ' sin declaración tomada hace ' ||
           floor(extract(epoch from now() - s.reportado_at) / 3600) || ' h',
         s.reportado_at
  from siniestros s join vehiculos v on v.id = s.vehiculo_id
  where s.declaracion_estado = 'PENDIENTE'
    and s.reportado_at < now() - make_interval(hours => app.cfg_num('siniestro_declaracion_horas')::int)
  union all
  select 'RENDIMIENTO:' || r.vehiculo_id || ':' || to_char(now(), 'IYYY-IW'), 'RENDIMIENTO_BAJO', 'AVISO', r.vehiculo_id, r.area_id,
         r.patente || ': rendimiento ' || r.rendimiento || ' km/L en ' || r.ventana_dias || ' días (' || r.km || ' km, ' || r.litros ||
           ' L); referencia ' || r.referencia || ' km/L. Revisar falla mecánica, mal uso o error de registro',
         now()
  from v_rendimiento r where r.bajo
  union all
  select 'ODOMETRO:' || o.viaje_id, 'ODOMETRO', 'AVISO', o.vehiculo_id, o.area_id,
         o.patente || ': ' || case o.tipo when 'KM_RETROCEDE' then 'el odómetro retrocede ' || (-o.diferencia) || ' km respecto del viaje anterior'
                                          else o.diferencia || ' km recorridos sin viaje registrado' end,
         o.inicio_at
  from v_anomalias_odometro o where o.inicio_at > now() - interval '14 days'
)
select b.*, coalesce(s.estado, 'ABIERTA') as estado, s.comentario
from base b left join alertas_estado s on s.clave = b.clave
where app.es_staff()
  and ((b.vehiculo_id is not null and app.vehiculo_visible(b.vehiculo_id))
       or (b.vehiculo_id is null and (app.es_admin() or b.area_id in (select app.areas_visibles()))));

-- ---------- salidas para la entrega mensual ----------
-- 1) "Hoja de control" diaria: fecha, hora salida, responsable, patente, área de trabajo, ruta/sector, hora llegada, firma
create or replace function control_vehiculos(p_fecha date)
returns table ("Fecha" date, "Hora salida" text, "Responsable" text, "Patente" text, "Área de trabajo" text,
               "Ruta/Sector" text, "Hora llegada" text, "Firma" text)
language sql stable as $$
  select (t.inicio_at at time zone 'America/Santiago')::date,
         to_char(t.inicio_at at time zone 'America/Santiago', 'HH24:MI'),
         p.nombre_completo, v.patente,
         a.nombre || case when pr.area_id is not null then ' (préstamo de ' || at.nombre || ')' else '' end,
         coalesce(d.nombre, t.destino_texto),
         to_char(t.termino_at at time zone 'America/Santiago', 'HH24:MI'),
         t.firma_llegada
  from viajes t
  join vehiculos v on v.id = t.vehiculo_id
  join areas at on at.id = v.area_id
  join personas p on p.id = t.conductor_id
  left join lateral (select pp.area_id from vehiculo_prestamos pp
                     where pp.vehiculo_id = v.id and pp.desde <= p_fecha and (pp.hasta is null or pp.hasta >= p_fecha)
                     order by pp.desde desc limit 1) pr on true
  join areas a on a.id = coalesce(pr.area_id, v.area_id)
  left join destinos d on d.id = t.destino_id
  where t.estado <> 'ANULADO' and (t.inicio_at at time zone 'America/Santiago')::date = p_fecha
    and app.es_staff() and app.vehiculo_visible(v.id)
  order by t.inicio_at $$;

-- 2) Bitácora oficial F-GF-AF-IS-003 de un vehículo en un mes (la cabecera Mes/Año/Patente/Rol la arma la app)
create or replace function bitacora_oficial(p_patente text, p_anio int, p_mes int)
returns table ("Día" int, "Nombre conductor" text, "Unidad" text, "Prog-Subprod-Prod. Esp." text, "N° pasajeros" int,
               "Km salida" int, "Hora salida" text, "Km llegada" int, "Hora llegada" text, "Origen" text, "Destino" text,
               "Litros cargados" numeric, "Valor ($)" numeric, "Boleta N°" text, "Firma" text, "Observaciones" text)
language sql stable as $$
  with t as (
    select t.*, v.area_id as area_titular, (t.inicio_at at time zone 'America/Santiago') as ini
    from viajes t join vehiculos v on v.id = t.vehiculo_id
    where v.patente = upper(p_patente) and t.estado <> 'ANULADO'
      and extract(year from t.inicio_at at time zone 'America/Santiago') = p_anio
      and extract(month from t.inicio_at at time zone 'America/Santiago') = p_mes
      and app.es_staff() and app.vehiculo_visible(v.id)
  )
  select extract(day from t.ini)::int, p.nombre_completo, a.unidad_codigo, a.prog_subprod_esp, t.pasajeros,
         t.inicio_km, to_char(t.ini, 'HH24:MI'), t.termino_km, to_char(t.termino_at at time zone 'America/Santiago', 'HH24:MI'),
         coalesce(o.nombre, t.origen_texto), coalesce(d.nombre, t.destino_texto),
         (select sum(c.litros) from cargas_combustible c where c.viaje_id = t.id),
         (select sum(c.monto) from cargas_combustible c where c.viaje_id = t.id),
         (select string_agg(c.numero_boleta, ' / ') from cargas_combustible c where c.viaje_id = t.id),
         t.firma_llegada,
         concat_ws(' · ', a.nombre, t.observaciones, case when t.origen_registro = 'PAPEL' then 'Transcrito de papel' end)
  from t
  join personas p on p.id = t.conductor_id
  left join lateral (select pp.area_id from vehiculo_prestamos pp
                     where pp.vehiculo_id = t.vehiculo_id and pp.desde <= t.ini::date and (pp.hasta is null or pp.hasta >= t.ini::date)
                     order by pp.desde desc limit 1) pr on true
  join areas a on a.id = coalesce(pr.area_id, t.area_titular)
  left join oficinas o on o.id = t.origen_oficina_id
  left join destinos d on d.id = t.destino_id
  order by t.inicio_at $$;

-- 3) Resumen mensual de bitácoras (el archivo que se envía cada mes): una fila por vehículo
create or replace function resumen_bitacoras(p_anio int, p_mes int)
returns table ("Rol" text, "Tipo" text, "Marca" text, "Patente" text, "Km del" int, "Km al" int, "Fecha del" date, "Fecha al" date,
               "Litros" numeric, "Valor $" numeric, "Kms recorridos" int, "Rendimiento Km/Lt" numeric, "Combustible" text)
language sql stable as $$
  with t as (
    select t.vehiculo_id, t.inicio_km, t.termino_km, (t.inicio_at at time zone 'America/Santiago')::date as f, t.inicio_at
    from viajes t
    where t.estado <> 'ANULADO'
      and extract(year from t.inicio_at at time zone 'America/Santiago') = p_anio
      and extract(month from t.inicio_at at time zone 'America/Santiago') = p_mes
  ), p as (
    select vehiculo_id, min(inicio_km) as km_del, max(coalesce(termino_km, inicio_km)) as km_al, min(f) as f_del, max(f) as f_al from t group by 1
  ), c as (
    select vehiculo_id, sum(litros) as litros, sum(monto) as valor from cargas_combustible
    where extract(year from fecha_hora at time zone 'America/Santiago') = p_anio
      and extract(month from fecha_hora at time zone 'America/Santiago') = p_mes group by 1
  )
  select v.rol, v.tipo, nullif(btrim(concat_ws(' ', v.marca, v.modelo)), ''), v.patente, p.km_del, p.km_al, p.f_del, p.f_al,
         c.litros, c.valor, p.km_al - p.km_del, round((p.km_al - p.km_del) / nullif(c.litros, 0), 2),
         case when v.tipo_combustible is not null then upper(v.tipo_combustible) when v.tipo = 'Sedán' then 'GASOLINA' else 'DIESEL' end
  from vehiculos v left join p on p.vehiculo_id = v.id left join c on c.vehiculo_id = v.id
  where app.es_staff() and app.vehiculo_visible(v.id) and (v.vigencia = 'Activo' or p.vehiculo_id is not null or c.vehiculo_id is not null)
  order by v.rol nulls last, v.patente $$;

-- 3b) Bloque "ingresos a taller" del resumen mensual
create or replace function resumen_taller(p_anio int, p_mes int)
returns table ("Rol" text, "Patente" text, "Fecha ingreso" date, "Fecha egreso" text, "Reemplazo SI/NO" text, "Observación" text)
language sql stable as $$
  select v.rol, v.patente, m.ingreso_fecha, coalesce(m.egreso_fecha::text, 'Aún en taller.'),
         case when m.patente_reemplazo is not null then 'SÍ' else 'NO' end,
         concat_ws('. ', m.motivo, case when m.patente_reemplazo is not null then 'Reemplazo ' || m.patente_reemplazo end)
  from mantenciones m join vehiculos v on v.id = m.vehiculo_id
  where m.ingreso_fecha <= (make_date(p_anio, p_mes, 1) + interval '1 month - 1 day')::date
    and (m.egreso_fecha is null or m.egreso_fecha >= make_date(p_anio, p_mes, 1))
    and app.es_staff() and app.vehiculo_visible(v.id)
  order by m.ingreso_fecha $$;

-- 3c) Bloque "siniestros" del resumen mensual
create or replace function resumen_siniestros(p_anio int, p_mes int)
returns table ("Rol" text, "Patente" text, "Fecha ocurrencia" date, "Lugar" text, "Observación" text, "Declaración" text)
language sql stable as $$
  select v.rol, v.patente, s.fecha, coalesce(s.lugar, nullif(btrim(concat_ws(' ', s.ruta_calles, s.comuna)), '')), s.descripcion, s.declaracion_estado
  from siniestros s join vehiculos v on v.id = s.vehiculo_id
  where extract(year from s.fecha) = p_anio and extract(month from s.fecha) = p_mes
    and app.es_staff() and app.vehiculo_visible(v.id)
  order by s.fecha $$;

grant select on v_anomalias_odometro, v_rendimiento to authenticated;
grant execute on function control_vehiculos(date), bitacora_oficial(text, int, int), resumen_bitacoras(int, int),
                        resumen_taller(int, int), resumen_siniestros(int, int) to authenticated;
