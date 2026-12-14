# Recaudo: finanzas para conductores de Uber y Cabify

Son tres piezas:

| Pieza | Dónde está | Quién la usa |
|---|---|---|
| **App del conductor** | `web/` (index.html y demás) | Vos y los conductores, desde el celular |
| **Panel de administración** | `web/admin/` | Solo vos |
| **Base de datos y reglas** | `supabase/schema.sql` | Se instala una vez en Supabase |

Cada conductor tiene su cuenta con email y contraseña, y sus datos quedan en la nube, así que no se pierden si cambia de celular. La app también guarda una copia en el teléfono: abre al instante y deja cargar sin señal, y sube los cambios cuando vuelve la conexión.

---

## Puesta en marcha (una sola vez, ~20 minutos)

### 1. Crear el proyecto en Supabase
1. Entrá a https://supabase.com, creá una cuenta y después **New project**.
2. Nombre: `recaudo`. Región: **South America (São Paulo)**, que es la más cercana a Uruguay. Guardá la contraseña de la base en un lugar seguro.

### 2. Instalar la base
1. En el proyecto, andá a **SQL Editor** y después a **New query**.
2. Pegá **todo** el contenido de `supabase/schema.sql` y tocá **Run**. Tiene que terminar en "Success". Se puede volver a correr sin romper nada.

### 3. Configurar el ingreso por email
En **Authentication → Sign In / Providers → Email**:
- Para que el conductor entre apenas se registra, **desactivá "Confirm email"**. Si lo dejás activo, va a tener que confirmar desde su correo antes de entrar.

En **Authentication → URL Configuration**:
- **Site URL**: poné la dirección donde publiques la app (paso 5). La usa el link de "Olvidé mi contraseña".

### 4. Conectar la app con tu proyecto
En **Project Settings → API** (o el botón **Connect**) copiá:
- **Project URL**
- **anon / publishable key**: es pública y puede ir en la app.

Pegalas en `web/config.js`.
⚠️ **Nunca** uses la `service_role` / `secret` key. Esa da acceso total a la base.

### 5. Publicar (GitHub Pages, gratis)
1. Creá el repo `sebcab-hub/recaudo` y subí **el contenido** de la carpeta `web/`.
2. En el repo, andá a **Settings → Pages → Deploy from a branch → main / root**.
3. Te queda así:
   - App: `https://sebcab-hub.github.io/recaudo/`
   - Panel: `https://sebcab-hub.github.io/recaudo/admin/`

También funciona en cualquier hosting estático (Netlify, Vercel, tu propio dominio). Más adelante podés pasarla a un dominio tipo `recaudo.uy`.

### 6. Hacerte administrador
1. Abrí la app y **registrate** con tu email.
2. En Supabase, en **SQL Editor**, corré esta línea con tu email:
   ```sql
   update public.perfiles set rol = 'admin' where email = 'tu@email.com';
   ```
3. Entrá al panel (`/admin/`) con ese mismo email y contraseña.

### 7. Completar la configuración en el panel
En **Panel → Configuración** cargá el precio mensual, tu WhatsApp (ej: `59899123456`) y las instrucciones de pago (cuenta bancaria, link de Mercado Pago, etc.). Es lo que ve el conductor cuando tiene que pagar.

### 8. Instalarla en el celular
Abrí la app en Chrome y en el menú **⋮** elegí **Agregar a la pantalla principal**. Queda como una app más, con su ícono. Si después querés el APK, se empaqueta igual que Mis Ventas.

---

## Cómo funciona la suscripción

- **Al registrarse**, el conductor tiene **14 días de prueba gratis**. Se cambia en Configuración y vale para los registros nuevos.
- **Cuando paga**, entrás a **Panel → Conductores**, lo buscás y tocás **Registrar pago** (1, 3, 6 o 12 meses). Queda activo al instante.
  - Si todavía le quedaban días de prueba o de pago, los meses se suman **a continuación**, así no pierde días.
  - Si te equivocás, en el historial podés **anular** el pago.
- **Cuando vence**, la app pasa a **solo lectura**: ve todos sus números pero no puede cargar nuevos. Le aparece un botón para pedirte la activación por WhatsApp, con el mensaje ya escrito y su email.
- **Suspender**: lo bloquea aunque tenga días pagos. Sirve para casos de fraude o pagos rechazados.
- **+7 días de prueba**: útil para quien la está probando y todavía no se decide.
- **Privacidad**: vos **no ves los montos** de los conductores, solo cuánto usan la app (días cargados, último uso). Es un buen argumento de venta.

### Rutina sugerida
- El **Resumen** del panel avisa cuántas suscripciones vencen en 7 días y cuántas pruebas terminan en 3. Tocá el aviso para ver la lista.
- Desde la ficha de cada conductor tenés un botón de **WhatsApp** con el mensaje ya armado según su situación (fin de prueba, vencido, renovación).

---

## Costos de Supabase
- **Plan gratis**: 50.000 usuarios activos por mes y 500 MB de base, de sobra para miles de conductores. Ojo: **se pausa si pasa una semana sin uso** y **no tiene copias de seguridad automáticas**.
- **Plan Pro (US$ 25 por mes)**: nunca se pausa y tiene copias de seguridad diarias. Pasate apenas tengas los primeros conductores pagos; con pocos clientes ya lo cubrís.

## Para publicar cambios
Si se modifica la app, en `web/sw.js` subí el número de `CACHE` (por ejemplo `recaudo-v2`) para que los celulares descarguen la versión nueva.

## Próximos pasos posibles
- Cobro automático con suscripción de Mercado Pago: el pago activa la cuenta sin que intervengas.
- APK con Capacitor (como Mis Ventas) para publicarla en Google Play.
- Comparación de la semana actual con la anterior y avisos diarios ("hoy te faltan $X").

---

## Novedades (diciembre 2026)

- **Sincronización liviana:** la app descarga solo lo que cambió desde la última vez (`migracion-002-sync.sql`).
- **Kilómetros:** carga opcional de km por día; la app calcula el ingreso por km y el gasto de energía o combustible por km.
- **Resumen mensual en PDF:** en Resumen → Mes → "Resumen del mes en PDF". Se comparte por WhatsApp o se descarga.
- **Recordatorio diario:** en Ajustes cada conductor elige la hora. Si a esa hora no cargó el día (en sus días de trabajo), le llega una notificación. Lo maneja la función `recordatorios` y el reloj de `migracion-004-reloj.sql`.
- **Cobro automático con Mercado Pago:** función `mercadopago` (`migracion-003-mejoras.sql`). Para activarlo seguí los pasos de **Panel → Configuración → Cómo habilitarlo**.

Las funciones del servidor están en `supabase/functions/`. Si las cambiás, se vuelven a publicar desde Supabase → Edge Functions, con "Verify JWT" desactivado en las dos.

## Regalos, descuentos e instalación (diciembre 2026)
- **Regalar meses**: en el panel, abrí un conductor → "Regalar meses" (1, 2, 3 o 6). Se suma al vencimiento y queda registrado como pago de $0 con método "Regalo".
- **Descuento especial**: en el mismo panel → "Descuento especial". Puede ser un % o un precio fijo, por 1/3/6 meses, hasta una fecha o para siempre. El conductor lo ve en su cuenta con el precio tachado. Si paga con débito automático de Mercado Pago, el monto se ajusta solo (y vuelve al precio normal cuando vence el descuento).
- El "Ingreso mensual recurrente" del panel ya descuenta los precios especiales.
- **Botón Instalar**: arriba en la app (y en la pantalla de ingreso). En Android/PC Chrome o Edge instala directo; en iPhone, Samsung, Firefox o si el link se abrió dentro de WhatsApp/Instagram muestra los pasos exactos (con botón "Abrir en Chrome"). Desaparece cuando la app ya está instalada.
- Migración aplicada: `migracion-005-descuentos.sql`.

## Gráficas, depreciación y landing (diciembre 2026)
- **Resumen**: al tocar una barra (o pasar el cursor en la PC) aparece el monto de ese día o mes, con Uber y Cabify por separado. Queda fijo hasta que tocás otra.
- **Depreciación del vehículo** (5ª pestaña): al cerrar cada mes la app muestra lo que ingresó el conductor (sin descontar gastos) y le sugiere apartar el 10% (puede elegir 5, 10, 15 o 20% y cambiar el % sugerido). Acepta o rechaza; la app arma la caja de ahorro: total, meses en que aportó y en que no, gráfica mes a mes y proyección a 1, 3 y 4 años.
  - El aviso aparece el último día del mes apenas carga ese día, o al abrir la app si quedó algún mes sin decidir (una vez por día). La pestaña muestra un punto rojo mientras haya meses pendientes.
  - Tocando un mes de la lista se puede cambiar la decisión.
  - Leyenda: la app no guarda ni mueve dinero; separar y ahorrar es responsabilidad del conductor.
  - Migración: `migracion-006-depreciacion.sql` (tabla `depreciacion` + `ajustes.dep_porcentaje`).
- **Landing para promocionar**: https://sebcab-hub.github.io/recaudo/conoce/ — con capturas reales. El precio, los días de prueba y el botón de WhatsApp se toman solos de la configuración del panel.
