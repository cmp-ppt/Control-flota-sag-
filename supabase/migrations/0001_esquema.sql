-- =====================================================================
-- Control de Flota SAG — esquema Supabase (PostgreSQL)
-- Ejecutar en orden: 0001_esquema.sql → 0002_catalogos.sql → 0003_seguridad.sql
-- Modelo alineado con la Planilla RECOGE Nacional (hojas vehiculos, Combustible,
-- Mantenimiento, Siniestros, Viajes) y con la app móvil offline-first.
-- Convención offline: los IDs (uuid) los genera el teléfono; los upserts son idempotentes.
-- =====================================================================

create schema if not exists app;

-- ---------- utilidades ----------
create or replace function app.touch_updated_at() returns trigger language plpgsql as $$
begin new.updated_at = now(); return new; end $$;

-- ---------- catálogos ----------
create table if not exists regiones (
  nombre text primary key,
  orden  int
);

create table if not exists oficinas (
  id     int generated always as identity primary key,
  region text not null references regiones(nombre),
  nombre text not null,
  unique (region, nombre)
);

create table if not exists areas (
  id               uuid primary key default gen_random_uuid(),
  codigo           text not null unique,          -- TRAMPAS, TRATAMIENTO, ...
  nombre           text not null unique,
  horas_max_en_uso numeric not null default 8,    -- umbral de "atrasado"
  activa           boolean not null default true,
  created_at       timestamptz not null default now()
);

-- Jerarquía de la hoja "Cascada" de la planilla (se carga desde el Excel oficial)
create table if not exists productos_estrategicos (
  id                    int generated always as identity primary key,
  numero_pe             text not null,
  nombre_pe             text,
  cod_subproducto       text,
  subproducto           text,
  cod_producto          text,
  producto_especifico   text
);

-- ---------- vehículos ----------
create table if not exists vehiculos (
  id               uuid primary key default gen_random_uuid(),
  patente          text not null unique
                   check (patente ~ '^[A-Z]{4}-[0-9]{2}$' or patente ~ '^[A-Z]{2}-[0-9]{4}$'),
  rol              text unique,                   -- código interno RECOGE, ej. SC01-01
  area_id          uuid not null references areas(id),   -- área titular
  region           text references regiones(nombre),
  oficina_id       int  references oficinas(id),
  propiedad        text check (propiedad in ('Flota Base','Mensual','Diario','Propio','Comodato')),
  proveedor        text,
  valor_arriendo   numeric check (valor_arriendo is null or valor_arriendo >= 0),
  tipo             text check (tipo in ('Sedán','Camioneta','Jeep','Furgón','Utilitario','Minibus','Jeep Hibrido','Camioneta Utilitaria')),
  marca            text,
  modelo           text,
  anio_modelo      int check (anio_modelo is null or anio_modelo between 1990 and 2100),
  traccion         text check (traccion in ('Simple','Doble')),
  tipo_combustible text check (tipo_combustible in ('Diesel','Gas 93','Gas 95','Gas 97','Otro')),
  tipo_cabina      text check (tipo_cabina in ('Simple','Doble')),
  color            text check (color in ('Rojo','Azul','Blanco','Amarillo','Negro','Gris','Café','Plata','Otro')),
  vigencia         text not null default 'Activo' check (vigencia in ('Activo','No Activo')),
  ingreso_at       timestamptz,
  ingreso_odometro int,
  razon_ingreso    text check (razon_ingreso in ('Inicio Contrato','Mantenimiento','Reemplazo','Renovación Flota','Decisión Proveedor','Decisión SAG')),
  egreso_at        timestamptz,
  egreso_odometro  int,
  razon_salida     text check (razon_salida in ('Termino contrato','Termino reemplazo','Mantenimiento','Baja por antigüedad','Baja por kilometraje','Baja por siniestro','Baja por falla reiterada','Baja por falla grave','Cambio sector','Decisión Proveedor','Decisión SAG')),
  patente_asociada text,                          -- vehículo al que reemplaza
  codigo_qr        text generated always as ('VEH-' || patente) stored,
  km_actual        int not null default 0,
  horas_max_en_uso numeric,                       -- si es null usa el del área
  en_mantencion    boolean not null default false,
  nota             text,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);
create unique index if not exists vehiculos_qr_idx on vehiculos(codigo_qr);
create index if not exists vehiculos_area_idx on vehiculos(area_id);
create trigger vehiculos_touch before update on vehiculos for each row execute function app.touch_updated_at();

-- Préstamos entre áreas (ej. un vehículo de CIIMS prestado a SPOT: no cuenta en SPOT)
create table if not exists vehiculo_prestamos (
  id          uuid primary key default gen_random_uuid(),
  vehiculo_id uuid not null references vehiculos(id) on delete cascade,
  area_id     uuid not null references areas(id),     -- área que recibe el préstamo
  desde       date not null default current_date,
  hasta       date,
  nota        text,
  check (hasta is null or hasta >= desde)
);
create index if not exists prestamos_vehiculo_idx on vehiculo_prestamos(vehiculo_id);

-- ---------- personas ----------
create table if not exists personas (
  id                   uuid primary key default gen_random_uuid(),
  auth_user_id         uuid unique references auth.users(id) on delete set null,
  rol                  text not null default 'CONDUCTOR' check (rol in ('CONDUCTOR','SUPERVISOR','ADMIN')),
  nombre_completo      text not null,
  rut                  text unique,                       -- puede faltar (se completa después)
  telefono             text,
  email                text,
  area_id              uuid references areas(id),         -- área principal
  licencia_clase       text,
  licencia_vencimiento date,
  activo               boolean not null default true,
  nota                 text,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);
create index if not exists personas_area_idx on personas(area_id);
create trigger personas_touch before update on personas for each row execute function app.touch_updated_at();

create table if not exists persona_areas (       -- áreas adicionales a las que apoya / supervisa
  persona_id uuid not null references personas(id) on delete cascade,
  area_id    uuid not null references areas(id) on delete cascade,
  primary key (persona_id, area_id)
);

create table if not exists contactos_area (      -- a quién llamar según el área
  id         uuid primary key default gen_random_uuid(),
  area_id    uuid not null references areas(id) on delete cascade,
  persona_id uuid references personas(id) on delete set null,
  tipo       text not null default 'SUPERVISOR' check (tipo in ('SUPERVISOR','ENCARGADO_FLOTA','EMERGENCIA','TALLER')),
  telefono   text not null,
  horario    text,
  orden      int not null default 1,
  activo     boolean not null default true
);

-- ---------- destinos ----------
create table if not exists destinos (
  id        uuid primary key default gen_random_uuid(),
  nombre    text not null,
  region    text references regiones(nombre),
  area_id   uuid references areas(id),                    -- null = global
  estado    text not null default 'APROBADO' check (estado in ('APROBADO','POR_REVISAR')),
  activo    boolean not null default true,
  created_at timestamptz not null default now()
);
create unique index if not exists destinos_nombre_idx on destinos (lower(nombre));

-- ---------- viajes (bitácora) ----------
create table if not exists viajes (
  id                uuid primary key default gen_random_uuid(),  -- lo genera el teléfono
  vehiculo_id       uuid not null references vehiculos(id),
  conductor_id      uuid not null references personas(id),
  rol_conductor     text check (rol_conductor in ('Titular','Reemplazo','Apoyo')),
  region            text references regiones(nombre),
  origen_oficina_id int references oficinas(id),
  origen_texto      text,
  destino_id        uuid references destinos(id),
  destino_texto     text,                                       -- si eligió "Otro"
  pasajeros         int not null check (pasajeros >= 0),
  -- clasificación RECOGE (opcionales hasta que se defina su uso en terreno)
  numero_pe         text,
  cod_subproducto   text,
  cod_producto      text,
  subproducto_esp   text,
  programa          text check (programa is null or programa in ('1','2','3','4','5','6','7','8','9','Otro')),
  inicio_at         timestamptz not null,
  inicio_km         int not null check (inicio_km >= 0),
  termino_at        timestamptz,
  termino_km        int,
  firma_salida      text,                                       -- ruta en Storage (bucket firmas)
  firma_llegada     text,
  estado            text not null default 'ABIERTO' check (estado in ('ABIERTO','CERRADO','ANULADO')),
  observaciones     text,
  origen_registro   text not null default 'APP' check (origen_registro in ('APP','PAPEL','IMPORTADO')),
  foto_respaldo     text,
  creado_offline    boolean not null default false,
  sin_qr            boolean not null default false,
  registrado_por    uuid references personas(id),
  cerrado_por       uuid references personas(id),             -- quién registró la llegada (se completa solo)
  alerta_enviada    boolean not null default false,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  check (termino_km is null or termino_km >= inicio_km),
  check (termino_at is null or termino_at >= inicio_at),
  check (estado <> 'CERRADO' or (termino_at is not null and termino_km is not null))
);
-- un vehículo solo puede tener UN viaje abierto
create unique index if not exists viaje_abierto_unico on viajes(vehiculo_id) where estado = 'ABIERTO';
create index if not exists viajes_vehiculo_inicio_idx on viajes(vehiculo_id, inicio_at desc);
create index if not exists viajes_conductor_idx on viajes(conductor_id, inicio_at desc);
create trigger viajes_touch before update on viajes for each row execute function app.touch_updated_at();

-- ---------- combustible ----------
create table if not exists tarjetas_combustible (
  id            uuid primary key default gen_random_uuid(),
  numero        text not null unique,
  vehiculo_id   uuid references vehiculos(id),
  area_id       uuid references areas(id),
  estado        text not null default 'ACTIVA' check (estado in ('ACTIVA','BLOQUEADA')),
  cupo_mensual  numeric
);

create table if not exists tarjeta_entregas (
  id               uuid primary key default gen_random_uuid(),
  tarjeta_id       uuid not null references tarjetas_combustible(id),
  conductor_id     uuid not null references personas(id),
  fecha_entrega    date not null default current_date,
  fecha_devolucion date,
  entregado_por    uuid references personas(id),
  firma            text,
  observaciones    text
);

create table if not exists cargas_combustible (
  id                   uuid primary key default gen_random_uuid(),
  vehiculo_id          uuid not null references vehiculos(id),
  conductor_id         uuid not null references personas(id),
  viaje_id             uuid references viajes(id),
  fecha_hora           timestamptz not null default now(),
  litros               numeric not null check (litros > 0 and litros < 400),
  monto                numeric not null check (monto > 0),
  numero_boleta        text not null,
  foto_boleta          text not null,                           -- ruta en Storage (obligatoria)
  nivel_estanque       text not null check (nivel_estanque in ('1/4','1/2','3/4','Lleno')),
  tarjeta_id           uuid references tarjetas_combustible(id),
  km_al_cargar         int,
  creado_offline       boolean not null default false,
  -- revisión administrativa (solo staff)
  estado_revision      text not null default 'PENDIENTE' check (estado_revision in ('PENDIENTE','VALIDADA','OBSERVADA')),
  boleta_fisica_recibida boolean not null default false,
  fecha_recepcion_fisica date,
  validada_por         uuid references personas(id),
  fecha_validacion     date,
  observacion_revision text,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);
create index if not exists cargas_vehiculo_idx on cargas_combustible(vehiculo_id, fecha_hora desc);
create trigger cargas_touch before update on cargas_combustible for each row execute function app.touch_updated_at();

-- Reporte mensual de la tarjeta (hoja "Combustible" de RECOGE) para conciliar con las cargas de la app
create table if not exists transacciones_tarjeta (
  id            uuid primary key default gen_random_uuid(),
  rut_cliente   text, razon_social text, departamento text,
  patente       text not null,
  tarjeta       text, producto text,
  fecha         date not null, hora time,
  comuna_es     text, direccion text,
  comprobante   text, tipo_transaccion text,
  precio_unitario numeric, litros numeric not null, monto numeric not null,
  odometro      int, rut_conductor text,
  cargado_en    timestamptz not null default now(),
  unique (patente, fecha, hora, comprobante)
);

-- ---------- documentos y vencimientos ----------
create table if not exists documentos_vehiculo (
  id                uuid primary key default gen_random_uuid(),
  vehiculo_id       uuid not null references vehiculos(id) on delete cascade,
  tipo              text not null check (tipo in ('REVISION_TECNICA','PERMISO_CIRCULACION','SEGURO_SOAP','CERT_EMISIONES','OTRO')),
  fecha_emision     date,
  fecha_vencimiento date not null,
  archivo           text,
  reemplazado_por   uuid references documentos_vehiculo(id),
  costo             numeric,
  created_at        timestamptz not null default now()
);
create index if not exists documentos_vehiculo_idx on documentos_vehiculo(vehiculo_id, tipo, fecha_vencimiento desc);

-- ---------- mantenimiento y siniestros (hojas de RECOGE) ----------
create table if not exists mantenciones (
  id                uuid primary key default gen_random_uuid(),
  vehiculo_id       uuid not null references vehiculos(id),
  ingreso_fecha     date not null,
  ingreso_conductor text,
  ingreso_odometro  int,
  egreso_fecha      date,
  egreso_conductor  text,
  egreso_odometro   int,
  patente_reemplazo text,
  tipo_servicio     text check (tipo_servicio in ('Mantenimiento','Chequeo','Reparación Menor','Reparación Mayor','Reparación carrocería','Otro')),
  codigo_proveedor  text check (codigo_proveedor in ('R.T','P.U','O.R','M.A','TATERSSALL','V.T')),
  numero_ficha      text,
  valor_con_iva     numeric,
  motivo            text,
  created_at        timestamptz not null default now(),
  check (egreso_fecha is null or egreso_fecha >= ingreso_fecha)
);

create table if not exists siniestros (
  id               uuid primary key default gen_random_uuid(),
  vehiculo_id      uuid not null references vehiculos(id),
  fecha            date not null,
  tipo             text check (tipo in ('Colisión','Choque','Atropello','Despiste','Volcamiento','Caída','Otro')),
  ruta_calles      text, km_ruta text, comuna text, region text references regiones(nombre),
  n_vehiculos      int,
  momento_dia      text check (momento_dia in ('Amanecer','Mañana','Mediodía','Tarde','Atardecer','Noche','Madrugada')),
  clima            text check (clima in ('Despejado','Nubosidad Parcial','Nubosidad','Lluvia suave','Lluvia intensa','Lluvia y granizo','Niebla','Nieve','Otro')),
  trafico          text check (trafico in ('Escaso','Leve','Medio','Alto','Intenso')),
  visibilidad      text check (visibilidad in ('Nula','Baja','Media','Alta','perfectas condiciones')),
  camino           text,
  ilesos int default 0, leves int default 0, graves int default 0, fallecidos int default 0,
  dano_carga       text check (dano_carga in ('Sin daños','Menor','Medio','Alto','Pérdida')),
  dano_carroceria  text check (dano_carroceria in ('Sin daños','Menor','Medio','Alto','Pérdida')),
  dano_parabrisas  text check (dano_parabrisas in ('Sin daños','Menor','Medio','Alto','Pérdida')),
  dano_neumaticos  text check (dano_neumaticos in ('Sin daños','Menor','Medio','Alto','Pérdida')),
  estado_operacional text check (estado_operacional in ('Operativo','Reparación menor','Reparación Mayor','Pérdida total')),
  seguro_cobertura text check (seguro_cobertura in ('Propios','Terceros','Proveedor','Ninguno')),
  conductor_id     uuid references personas(id),
  descripcion      text,
  created_at       timestamptz not null default now()
);

-- ---------- alertas, llamadas, configuración ----------
create table if not exists config (
  clave text primary key,
  valor jsonb not null
);
insert into config (clave, valor) values
  ('horas_en_uso',             '8'),
  ('horas_en_uso_critica',     '12'),
  ('doc_dias_antes',           '[60,30,15,7,0]'),
  ('licencia_dias_antes',      '30'),
  ('boleta_pendiente_dias',    '5'),
  ('km_max_viaje',             '500'),
  ('km_exige_carga_sedan',     '188'),         -- RECOGE: más de 188 km en sedán exige cargar combustible
  ('km_exige_carga_camioneta', '228'),
  ('bloquear_salida_doc_vencido', 'false')
on conflict do nothing;

create table if not exists alertas_estado (       -- atender/cerrar alertas calculadas
  clave       text primary key,                   -- ej. ATRASO:<viaje>, DOC:<documento>
  estado      text not null check (estado in ('ABIERTA','ATENDIDA','CERRADA')),
  comentario  text,
  por         uuid references personas(id),
  en          timestamptz not null default now()
);

create table if not exists llamadas_registro (
  id           uuid primary key default gen_random_uuid(),
  fecha_hora   timestamptz not null default now(),
  vehiculo_id  uuid references vehiculos(id),
  contacto_id  uuid references contactos_area(id),
  motivo       text not null default 'CONSULTA' check (motivo in ('VEHICULO_NO_REGRESA','CONSULTA','EMERGENCIA')),
  registrado_por uuid references personas(id),
  nota         text
);

-- ---------- reglas automáticas ----------
-- Mantiene el odómetro del vehículo al registrar/cerrar viajes
create or replace function app.actualizar_km_vehiculo() returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.estado <> 'ANULADO' then
    update vehiculos set km_actual = greatest(km_actual, coalesce(new.termino_km, new.inicio_km))
    where id = new.vehiculo_id;
  end if;
  return new;
end $$;
create trigger viajes_km after insert or update on viajes for each row execute function app.actualizar_km_vehiculo();

-- Un registro viejo que llega tarde por sincronización no reabre un viaje ya cerrado
create or replace function app.no_reabrir_viaje() returns trigger language plpgsql as $$
begin
  if old.estado in ('CERRADO','ANULADO') and new.estado = 'ABIERTO' then
    new.estado := old.estado; new.termino_at := old.termino_at; new.termino_km := old.termino_km;
    new.firma_llegada := old.firma_llegada;
  end if;
  return new;
end $$;
create trigger viajes_no_reabrir before update on viajes for each row execute function app.no_reabrir_viaje();
