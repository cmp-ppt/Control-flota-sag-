# Base de datos en Supabase (fase 2)

Esquema PostgreSQL de Control de Flota SAG, alineado con la Planilla RECOGE (vehículos, combustible, mantenimiento, siniestros, viajes).

| Archivo | Qué hace |
|---|---|
| `migrations/0001_esquema.sql` | Tablas, restricciones, índices y reglas automáticas (odómetro, un solo viaje abierto por vehículo, no reabrir viajes cerrados) |
| `migrations/0002_catalogos.sql` | 17 regiones y 161 oficinas/sectores del manual RECOGE |
| `migrations/0003_seguridad_y_vistas.sql` | Seguridad por rol y área (RLS), vistas (semáforo, alertas, bitácora, hoja Viajes RECOGE, conciliación de tarjeta) y buckets de archivos |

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

## Pendiente (fase 3)
Conectar la app a Supabase: hoy la app usa su propio servidor (`server/`). El paso siguiente es reemplazar esa capa por `@supabase/supabase-js` (login, sincronización offline con upsert por uuid, subida de fotos y firmas a Storage) y adaptar los formularios a los campos RECOGE (región, oficina de origen, programa).
