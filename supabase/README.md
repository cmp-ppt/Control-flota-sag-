# Base de datos en Supabase (fase 2)

Esquema PostgreSQL de Control de Flota SAG, alineado con la Planilla RECOGE (vehículos, combustible, mantenimiento, siniestros, viajes).

| Archivo | Qué hace |
|---|---|
| `migrations/0001_esquema.sql` | Tablas, restricciones, índices y reglas automáticas (odómetro, un solo viaje abierto por vehículo, no reabrir viajes cerrados) |
| `migrations/0002_catalogos.sql` | 17 regiones y 161 oficinas/sectores del manual RECOGE |
| `migrations/0003_seguridad_y_vistas.sql` | Seguridad por rol y área (RLS), vistas (semáforo, alertas, bitácora, hoja Viajes RECOGE, conciliación de tarjeta) y buckets de archivos |
| `migrations/0004_control_mensual_y_calidad.sql` | Salidas para la entrega mensual (hoja de control, bitácora oficial, resumen mensual), siniestros con declaración pendiente, y alertas de calidad de datos (odómetro, rendimiento) |

## Crear la base (≈10 minutos)
1. En supabase.com: **New project** (región `South America (São Paulo)`, la más cercana a Chile). Guarde la contraseña de la base.
2. **SQL Editor → New query**: pegue y ejecute, **en orden**, `0001`, `0002` y `0003`. Cada uno debe terminar con "Success".
3. **Cargar sus datos reales**: genere el SQL en su equipo (los datos reales no van al repositorio) y ejecútelo en el SQL Editor:
   ```bash
   npm install
   node scripts/generar-seed-supabase.js Vehiculos_Conductores.xlsx BORRADOR_RECOGE.xlsx
   # crea datos-reales/seed-real.sql (ignorado por git)
   ```
   El script informa vehículos sin tipo/marca o sin Rol, conductores sin RUT y hojas del historial que no calzan con la flota.
4. **Usuarios de acceso**: en **Authentication → Users** cree un usuario por persona que usará el sistema (correo + contraseña/PIN). Luego enlácelo con su ficha:
   ```sql
   update personas set auth_user_id = '<uuid del usuario>', rol = 'ADMIN', email = 'correo@...' where nombre_completo = '...';
   ```
   Roles: `ADMIN` (todo) · `SUPERVISOR` (sus áreas; use `persona_areas` para más de una) · `CONDUCTOR`.
5. Cargue los teléfonos de supervisores en `contactos_area` y los vencimientos en `documentos_vehiculo`.

## Entrega mensual: del papel a un clic
Hoy hay tres documentos en papel o Excel. Con el registro por QR salen todos de los mismos datos:

| Documento actual | Función SQL | Quién lo llena hoy → ahora |
|---|---|---|
| Hoja de control (fecha, hora salida, responsable, patente, área, ruta, hora llegada, firma) | `control_vehiculos(fecha)` | Se escribe a mano → sale del escaneo QR de salida y llegada |
| Bitácora F-GF-AF-IS-003 por vehículo y mes (día, conductor, unidad, prog-subprod, pasajeros, km, horas, origen, destino, litros, valor, boleta, firma) | `bitacora_oficial(patente, año, mes)` | Cuaderno por vehículo → generada sola, con firma digital |
| Resumen mensual de bitácoras (rol, tipo, marca, patente, km del/al, fechas, litros, valor, km recorridos, rendimiento) + bloque de taller + bloque de siniestros | `resumen_bitacoras(año, mes)`, `resumen_taller(año, mes)`, `resumen_siniestros(año, mes)` | Armado a mano en Excel → consulta directa |

Los códigos de la columna "Unidad" y "Prog-Subprod-Prod. Esp." se guardan por área (`areas.unidad_codigo`, `areas.prog_subprod_esp`).

## Calidad de los datos (problemas detectados en terreno)
| Problema | Cómo se evita o detecta |
|---|---|
| Se llevan la hoja de control / no se registra | El registro es digital y no se puede "llevar"; `v_anomalias_odometro` detecta km recorridos sin viaje registrado (`KM_SIN_REGISTRO`) |
| Km inicial menor al final / mal escrito | Validación en la base (`termino_km >= inicio_km`) y alerta `KM_RETROCEDE` si el odómetro retrocede respecto del viaje anterior |
| No se registran destinos ni horarios | Destino obligatorio en la app (restricción en la base); la hora se toma del teléfono |
| Siniestros: la declaración no se alcanza a tomar el mismo día | El conductor avisa al instante (fotos, ubicación, descripción); la declaración queda `PENDIENTE` y genera alerta pasado el plazo (`config.siniestro_declaracion_horas`, 24 h por defecto) |
| Rendimiento muy bajo detectado recién a fin de mes | `v_rendimiento` calcula km/L en una ventana móvil de 30 días y alerta a mitad de mes (falla mecánica, mal uso o error de registro). Umbrales editables en `config` |

## Reglas importantes del modelo
- **IDs creados en el teléfono** (uuid): reenviar un registro no lo duplica. Si dos personas abren viaje con el mismo vehículo sin señal, la segunda sincronización es rechazada por la restricción `viaje_abierto_unico` y la app debe pedir cerrar el anterior.
- **Préstamos entre áreas** (`vehiculo_prestamos`): el vehículo prestado aparece en el semáforo del área que lo recibe, marcado como préstamo, y no cuenta como suyo (p. ej. un vehículo de un área prestado a otra).
- **Privacidad**: el conductor solo ve su ficha; la lista de conductores (`v_conductores`) expone nombre y área, sin RUT ni teléfono. Las vistas del panel están acotadas al área del supervisor.
- **RECOGE**: `v_recoge_viajes` entrega la hoja Viajes con sus columnas (mes en palabra, km y duración calculados, "Cumple Llenado Combustible" según 188 km sedán / 228 km camioneta, editable en `config`).
- `productos_estrategicos` queda vacía: se carga desde la hoja oculta "Cascada" de la planilla oficial.

## Probar el esquema sin Supabase
```bash
npm run test:supabase   # PostgreSQL local (PGlite): migraciones, restricciones, RLS por rol y vistas
```

## Entrega mensual en Excel (fase 3a, lista)
Los tres documentos se generan con `server/informes.js`, que recibe las filas de las funciones SQL (la prueba `test:supabase` verifica que las columnas calzan):

| Documento | Función SQL | Panel del prototipo |
|---|---|---|
| Hoja de control diaria | `control_vehiculos(fecha)` | Bitácora → Hoja de control |
| Bitácora oficial F-GF-AF-IS-003 (1 por vehículo/mes) | `bitacora_oficial(patente, año, mes)` | Bitácora → Bitácora oficial |
| Resumen mensual (+ bloques taller y siniestros) | `resumen_bitacoras`, `resumen_taller`, `resumen_siniestros` | Bitácora → Resumen |

Con Supabase real, sin instalar nada más:
```bash
SUPABASE_URL=https://xxxx.supabase.co SUPABASE_ANON_KEY=<anon key> \
FLOTA_EMAIL=... FLOTA_PASSWORD=... npm run entrega:supabase -- 2026-11 --salida entrega --bitacoras
```
Entra con la cuenta de la persona (RLS: un supervisor solo obtiene su área). Nunca use la `service_role key`.
La bitácora oficial y el resumen llevan totales con fórmulas, de modo que se pueden corregir a mano antes de enviar.

## Pendiente (fase 3b)
Conectar la app a Supabase: hoy la app usa su propio servidor (`server/`). El paso siguiente es reemplazar esa capa por `@supabase/supabase-js` (login, sincronización offline con upsert por uuid, subida de fotos y firmas a Storage) y adaptar los formularios a los campos RECOGE (región, oficina de origen, programa). Requiere el proyecto Supabase creado para poder probar contra el servicio real.
