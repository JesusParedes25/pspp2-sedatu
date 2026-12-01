# PSPP v2.0 — Despliegue nativo (sin Docker), Rocky Linux 9

Guía paso a paso para instalar PSPP v2.0 directamente sobre el sistema
operativo, sin contenedores. Este es el camino que usa infraestructura
que no opera Docker (ver la sección correspondiente en el `README.md`
de la raíz). El código, la configuración y el comportamiento de la
aplicación son exactamente los mismos que en el despliegue con Docker;
lo único que cambia es cómo se instalan y conectan las piezas.

Este ejercicio se hizo y se probó de punta a punta en Rocky Linux 9.
Los comandos específicos de paquetes asumen esa distribución (dnf);
los pasos en sí aplican igual a cualquier RHEL 9 compatible.

> **Infraestructura de SEDATU (DGTIC):** el modelo que definió la DGTIC
> (backend en contenedor con un solo puerto, frontend nativo, base de
> datos y almacén provistos) está en la sección
> [11. Modelo SEDATU](#11-modelo-sedatu-dgtic), y los valores mínimos que
> debe tener cualquier servidor intermedio (nginx institucional, F5) en
> [12. Requisitos del servidor web intermedio](#12-requisitos-del-servidor-web-intermedio).

## 1. Requisitos

- **PostgreSQL 15** con **PostGIS 3.3** (o compatible).
- **Node.js 22** (LTS vigente al momento de este despliegue).
- **nginx**.
- Un almacenamiento de archivos **compatible con S3** (MinIO nativo, o
  cualquier otro). El backend habla el protocolo S3 estándar, no nada
  específico de MinIO (ver `backend/src/utils/minio.js`): cualquier
  endpoint S3-compatible funciona sin tocar código, solo variables de
  entorno.

**Nota de arquitectura — almacén de objetos.** La plataforma consume un
almacén compatible con el protocolo S3; no depende de un producto
concreto. La implementación de referencia usada en los despliegues con
Docker de este repositorio (`docker-compose.yml`, `docker-compose.prod.yml`)
es MinIO, fijada a una versión específica en vez de a la etiqueta
`latest`, de modo que una actualización de la imagen no ocurra sin que
alguien la decida. El estado del proyecto que publica esa implementación
está documentado en su propio repositorio de origen; quien administre
este despliegue puede consultarlo ahí antes de decidir hacia qué
actualizar en el futuro.

## 2. PostGIS es obligatorio

La base de datos necesita la extensión PostGIS habilitada; un
PostgreSQL genérico no la trae. Esto no es opcional: las consultas de
Territorio (`backend/src/db/queries/geografia.queries.js`) usan
funciones de PostGIS (`ST_AsGeoJSON`, `ST_SimplifyPreserveTopology`,
etc.) directamente en SQL. Se habilita **por base de datos**, una vez:

```sql
\c pspp_db
CREATE EXTENSION IF NOT EXISTS postgis;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
```

(`pg_trgm` la usa `scripts/cargar-geo.sh` y queda bien tenerla desde
este paso; ver el punto 10 más abajo sobre cuándo se necesita.)

## 3. Usuario de servicio y ubicación del código

Un usuario de sistema sin shell de login, dueño de `/opt/pspp`:

```bash
useradd --system --shell /usr/sbin/nologin --home-dir /opt/pspp --create-home pspp

mkdir -p /opt/pspp /etc/pspp /var/lib/pspp
chown pspp:pspp /opt/pspp /var/lib/pspp
chmod 750 /etc/pspp

# Colocar el código (clonar o copiar el repositorio) en /opt/pspp
git clone <url-del-repositorio> /opt/pspp
chown -R pspp:pspp /opt/pspp
```

## 4. Backend: instalar dependencias

```bash
cd /opt/pspp/backend
sudo -u pspp npm install --omit=dev
```

`--omit=dev` basta para el backend: `nodemon` (la única devDependency,
usada solo para `npm run dev` en desarrollo) nunca se usa en
producción, que arranca con `node src/server.js` directo (ver
`pspp-backend.service`).

## 5. Frontend: compilar y servir solo el resultado

El frontend sí necesita **todas** las dependencias para compilar, dev
incluidas:

```bash
cd /opt/pspp/frontend
sudo -u pspp npm install
```

`vite` (el bundler) es una devDependency: sin ella, `npm run build` no
existe y no hay manera de compilar. No se puede usar `--omit=dev` aquí
como se hizo con el backend.

```bash
sudo -u pspp npm run build
```

Esto genera `frontend/dist/`: los archivos estáticos que nginx va a
servir. Una vez que el build terminó, **las dependencias de desarrollo
ya no hacen falta**: nginx solo lee `dist/`, nunca vuelve a tocar
`node_modules` ni a correr Vite. Si se quiere liberar espacio:

```bash
cd /opt/pspp/frontend
sudo -u pspp rm -rf node_modules
```

### Variables de compilación del frontend (no de ejecución)

Dos variables se leen **solo durante `npm run build`**, nunca después
de que `dist/` ya existe:

- **`VITE_API_URL`**: a dónde apunta el frontend compilado para llamar
  a la API. Por omisión, en el código, es la ruta relativa `/api/v1`
  (`frontend/src/api/client.js` y otros). Con ese valor por omisión, el
  mismo `dist/` compilado funciona en **cualquier dominio** sin
  recompilar: como la ruta es relativa, el navegador la resuelve contra
  el dominio desde el que se sirvió la página, y quien decide a dónde
  va realmente `/api/v1` es nginx (`location /api/` en
  `deploy/nginx/pspp.conf`), no el frontend. No hay que definir esta
  variable a propósito, salvo que el backend viva en un dominio
  distinto al del frontend.
- **`VITE_CARTO_API_KEY`**: la llave del proveedor de mapas base
  (CARTO). Si esta llave cambia, **hay que recompilar** (`npm run
  build` de nuevo) para que el nuevo valor quede incluido en `dist/`;
  cambiarla en el entorno después de compilar no tiene ningún efecto,
  porque ya no hay ningún proceso Node corriendo que lea variables de
  entorno en el frontend, el build es estático.

Para fijar estas variables al compilar: `VITE_API_URL=... VITE_CARTO_API_KEY=... npm run build`
(o exportarlas antes).

## 6. Variables de entorno del backend

Copiar la plantilla y llenarla:

```bash
cp /opt/pspp/deploy/pspp.env.example /etc/pspp/pspp.env
chown root:pspp /etc/pspp/pspp.env
chmod 640 /etc/pspp/pspp.env
# Editar /etc/pspp/pspp.env con los valores reales
```

Ver `deploy/pspp.env.example` para el detalle de cada una de las 32
variables que el backend lee, cuáles son obligatorias, y las
advertencias importantes (`FRONTEND_URL` controla CORS;
`UPLOAD_MAX_SIZE_MB` tiene que coincidir con `client_max_body_size` de
nginx; el host SMTP, igual que el resto de `SMTP_*`, es configuración
de este ambiente — conviene comprobar que se puede abrir conexión al
puerto configurado antes de dar por bueno un despliegue nuevo).

Crear el directorio de subidas temporales que `UPLOAD_TMP_DIR` declara
en la plantilla:

```bash
mkdir -p /var/lib/pspp/uploads-tmp
chown pspp:pspp /var/lib/pspp/uploads-tmp
```

### Probar el envío de correo sin credenciales institucionales

Para probar que un correo de verdad sale (invitación, recuperación de
contraseña, asignación a un proyecto...) sin esperar a que la DGTIC dé
el relevo institucional, basta un colector SMTP local — recibe
cualquier correo y lo muestra en una bandeja web, sin reenviarlo a
ningún lado. [Mailpit](https://github.com/axllent/mailpit) es el más
simple de levantar (un binario o imagen, sin configurar nada):

```bash
docker run -d --name mailpit -p 1025:1025 -p 8025:8025 axllent/mailpit
```

Y en `/etc/pspp/pspp.env` (o el `.env`/`pspp-sedatu.env` que
corresponda):

```bash
SMTP_HOST=localhost   # o la IP del contenedor/host donde corra Mailpit
SMTP_PUERTO=1025
SMTP_SEGURO=false
# SMTP_USUARIO y SMTP_CONTRASENA vacías: Mailpit no pide autenticación
```

Reiniciar el backend y disparar cualquier operación que mande correo
(crear un usuario, pedir recuperación de contraseña); el mensaje
aparece en `http://localhost:8025`, con asunto y cuerpo exactamente
como los redacta `backend/src/utils/correoTextos.js` — nunca llega a
ningún buzón real, así que no hay riesgo de mandarle algo a una cuenta
de verdad mientras se prueba.

## 7. Servicio systemd del backend

```bash
cp /opt/pspp/deploy/pspp-backend.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable pspp-backend
```

No arrancarlo todavía: faltan los datos (punto 10) y nginx (punto 8).

## 8. nginx

Antes de copiar la configuración, **revisar si ya hay algo escuchando
el puerto que se va a usar** (8090 en `deploy/nginx/pspp.conf`) o
compitiendo por el `server_name`:

```bash
ls /etc/nginx/conf.d/
grep -rl "listen" /etc/nginx/conf.d/
```

Si no hay conflicto:

```bash
cp /opt/pspp/deploy/nginx/pspp.conf /etc/nginx/conf.d/pspp.conf
nginx -t
systemctl reload nginx
```

`nginx -t` valida la sintaxis antes de aplicar nada; si marca error,
nginx sigue corriendo con la configuración anterior, no se cae.

### Content-Security-Policy (CSP, paso 9 DGTIC — NOF-2)

Va en `deploy/nginx/pspp.conf` (nativo) y `nginx/default.conf` (Docker,
`pspp.geobint.com`), a nivel `server`, no en el backend: quien sirve el
documento HTML es nginx — el backend solo contesta JSON bajo `/api/`.
Con EmailJS fuera (paso 8), el único bloqueador real que quedaba era el
mapa, así que la política es:

```
default-src 'self';
script-src 'self';
style-src 'self' 'unsafe-inline' https://fonts.googleapis.com;
font-src 'self' https://fonts.gstatic.com;
img-src 'self' data: blob: https://*.basemaps.cartocdn.com https://*.tile.openstreetmap.org;
media-src 'self' blob:;
connect-src 'self';
frame-src 'self' blob: https:;
object-src 'none';
base-uri 'self';
form-action 'self';
frame-ancestors 'self';
```

**Por qué cada directiva que no es simplemente `'self'`:**

- **`style-src 'unsafe-inline'`** — probado con el navegador real contra
  esta misma política, no asumido: `/login` (toda su UI usa
  `style={{...}}` de React — fondos, colores de marca) pasa con **cero**
  violaciones de `style-src` aunque se quite `unsafe-inline`. La razón
  es que React fija cada propiedad CSS por separado sobre el objeto
  `style` del DOM (la API CSSOM), que CSP no vigila — solo vigila
  escribir el atributo `style=""` completo como texto (`setAttribute`,
  `cssText`, o HTML con `dangerouslySetInnerHTML`, que este código no
  usa en ningún lado). **Leaflet sí lo necesita**: con la misma prueba
  pero cargando el mapa, el navegador reporta exactamente una violación
  ("Applying inline style violates... style-src") al posicionar sus
  teselas internamente, y sin `unsafe-inline` el mapa no se puede
  mostrar. Es la única directiva que de verdad lo requiere, y es por
  una librería externa, no por el código propio.
- **`img-src`** — permite los dos proveedores de teselas reales del
  código: `basemaps.cartocdn.com` (mapa base de Leaflet,
  `frontend/src/utils/cartoBasemap.js`, Territorio y Mapa de
  Seguimiento) y `tile.openstreetmap.org` (vista previa de capas
  geográficas KML/shapefile, `FilePreviewModal.jsx`) — revisados en el
  código, no adivinados. `blob:` es necesario para la vista previa de
  imágenes y PDF (`URL.createObjectURL`, ver `api/archivos.js`);
  `data:` para el ícono inline de `index.html`.
- **`font-src`/`style-src` con `fonts.googleapis.com`/`fonts.gstatic.com`**
  — la tipografía Noto Sans se carga de Google Fonts (`index.html`): la
  hoja de estilo viene de `fonts.googleapis.com` y el archivo de fuente
  en sí de `fonts.gstatic.com`, dos hosts distintos.
- **`media-src 'self' blob:'`** — vista previa de audio
  (`<audio src={blob:...}>`, mismo mecanismo de blob local que PDF/imagen).
- **`frame-src 'self' blob: https:`** — `blob:` para la vista previa de
  PDF (`<iframe src={blob:...}>`); `https:` porque una evidencia de tipo
  "enlace" se incrusta en un `<iframe>` apuntando a un sitio externo que
  el usuario capturó (`FilePreviewModal.jsx`) — una URL arbitraria que
  no se puede listar por dominio de antemano. Es, a propósito, la
  directiva más permisiva de la política: el costo de mantener esa
  función de incrustar enlaces externos.
- **`connect-src 'self'`** — todas las llamadas de `axios` van a la
  propia API (`/api/v1/...`, mismo origen vía nginx) y las notificaciones
  en tiempo real (SSE) también; ninguna petición `fetch`/`XHR` sale a
  otro origen.
- **`object-src 'none'`**, **`base-uri 'self'`**, **`form-action 'self'`**,
  **`frame-ancestors 'self'`** — endurecimiento estándar sin costo: el
  código no usa `<object>`/`<embed>`, no hay `<base>`, los formularios se
  envían por JS (nunca a otro origen), y no hay motivo para que otro
  sitio incruste esta plataforma en un `<iframe>` (protección adicional
  de *clickjacking*, redundante con `X-Frame-Options` pero cubriendo
  navegadores que solo miran CSP).

**Cómo se probó** (no solo "debería funcionar"): un build real de
`frontend/dist` servido por nginx con esta cabecera exacta, abierto con
Chromium vía Playwright, viendo la consola del navegador. `/login` sin
ninguna violación de CSP (fuentes, estilos inline de React, scripts).
Un arnés aparte que carga Leaflet real con las dos URLs de teselas
reales del código (apuntadas a un servidor HTTPS local de prueba, mismos
nombres de host, para no depender de salida a internet) confirmó 24/24
peticiones de tesela en 200, Leaflet marcando cada una como cargada
(`tileload`), y cero violaciones de CSP en consola.

**Si se cambia algo del mapa o de las vistas previas**, repetir esta
prueba antes de dar por buena la política: abrir la consola del
navegador (F12 → Console) en una sesión real contra el nginx con la
cabecera aplicada, navegar el mapa y abrir una vista previa de cada
tipo (PDF, imagen, audio, capa geográfica, enlace externo), y confirmar
que no aparece ningún "Refused to..." ni "violates the following
Content Security Policy directive...".

### SELinux

Si el servidor tiene SELinux en modo `Enforcing` (verificar con
`getenforce`), nginx no puede servir `frontend/dist` ni hablar con el
backend por el socket de red hasta que se le dé permiso explícito. El
síntoma, si se omite este paso, es **403 o 502 sin ninguna causa
aparente en los logs** — el archivo existe, los permisos de Unix están
bien, y aun así nginx no puede leerlo ni conectarse, porque SELinux lo
bloquea en una capa que no aparece en `ls -l` ni en `docker logs`
(aquí no aplica, pero es la misma idea: una capa de permisos adicional
e invisible a simple vista).

```bash
getenforce
# Si dice "Enforcing":
semanage fcontext -a -t httpd_sys_content_t "/opt/pspp/frontend/dist(/.*)?"
restorecon -Rv /opt/pspp/frontend/dist
setsebool -P httpd_can_network_connect 1
```

El primer comando etiqueta el contexto SELinux correcto para que nginx
pueda leer esos archivos; el segundo lo aplica a lo que ya existe en
disco; el tercero permite que nginx (el dominio `httpd_t`) inicie
conexiones de red salientes, que es lo que necesita para hacer
`proxy_pass` hacia el backend en `127.0.0.1:3100`.

## 9. Migración de datos

### 9.1 Base de datos

Restaurar el respaldo de PostgreSQL (ver `scripts/backup.sh` en la
raíz del repositorio para cómo se generó, si se está migrando desde la
instalación en Docker):

```bash
pg_restore -h localhost -U pspp_user -d pspp_db -Fc /ruta/al/respaldo.dump
```

**Importante**: los polígonos de estados, municipios y zonas
metropolitanas (tablas `geo_estados`, `geo_municipios`, `geo_zm`) viven
**en la base de datos**, no en archivos de este repositorio. Una
instalación nueva que solo corre las migraciones (que crean las tablas
vacías) pero nunca restaura ni carga estos datos geográficos **tiene el
mapa de Territorio vacío**, sin que nada marque un error: las consultas
funcionan, simplemente no hay geometría que devolver. Si no se está
restaurando un respaldo con estos datos ya cargados, hay que correr
`scripts/cargar-geo.sh` (requiere `ogr2ogr`/GDAL o `shp2pgsql`,
paquete `postgis` en Rocky Linux, y los shapefiles en
`catalogos/geograficos/`).

### 9.2 Archivos del bucket

Migrar los objetos del almacenamiento anterior al nuevo con `mc`
(cliente de MinIO, compatible con cualquier endpoint S3):

```bash
mc alias set origen https://endpoint-anterior ACCESS_KEY SECRET_KEY
mc alias set destino https://endpoint-nuevo ACCESS_KEY SECRET_KEY
mc mirror origen/pspp-evidencias destino/pspp-evidencias
```

## 10. Arranque y verificación

Orden: base de datos y almacenamiento ya deben estar arriba y con los
datos migrados (punto 9) antes de arrancar el backend.

```bash
systemctl start pspp-backend
systemctl status pspp-backend
journalctl -u pspp-backend -f
```

El backend corre sus migraciones de esquema solas al arrancar (seguro
de repetir, ver `backend/src/db/migrate.js`); el log debe terminar en
`PSPP Backend corriendo en puerto 3100`.

Verificación con `curl`, de adentro hacia afuera:

```bash
# 1. El backend responde directo (sin pasar por nginx)
curl -s http://127.0.0.1:3100/health

# 2. nginx sirve el frontend
curl -s -o /dev/null -w "%{http_code}\n" http://localhost:8090/

# 3. nginx hace el proxy correctamente al backend
curl -s http://localhost:8090/api/v1/auth/login -X POST \
  -H "Content-Type: application/json" \
  -d '{"correo":"no-existe@ejemplo.org","password":"x"}'
# Se espera un 401 con un JSON de error (credenciales inválidas), no un
# 502 (502 significa que nginx no pudo hablar con el backend) ni un 404
# (significa que la ruta /api/ no está llegando al backend).
```

Si el paso 3 da 502: revisar que `PORT` en `/etc/pspp/pspp.env` sea
`3100` (tiene que coincidir con `proxy_pass` de `pspp.conf`) y que
`pspp-backend` esté activo. Si da 403 en el paso 2: revisar SELinux
(punto 8).

## 11. Modelo SEDATU (DGTIC)

Modelo de despliegue acordado con la DGTIC en la reunión de
transferencia. Comparte código con los otros dos caminos (Docker en el
VPS con `docker-compose.prod.yml`, y nativo con systemd, secciones 1 a
10); lo que cambia es qué pieza corre dónde:

```
                navegador
                    │  HTTPS
                    ▼
   ┌──────────────────────────────────────┐
   │ nginx institucional (DGTIC)          │
   │  /pspp/       → frontend/dist (disco)│
   │  /pspp/api/   → 127.0.0.1:PSPP_PUERTO│
   └───────────────┬──────────────────────┘
                   │ HTTP, solo local
                   ▼
   ┌──────────────────────────────────────┐
   │ contenedor "backend"                 │
   │  (deploy/docker-compose.sedatu.yml)  │
   │  usuario sin privilegios, puerto 3000│
   └──────┬────────────────────┬──────────┘
          │                    │
          ▼                    ▼
   PostgreSQL + PostGIS   almacén S3 (interno,
   (DGTIC)                no publicado; DGTIC)
```

| Pieza | Quién la provee | Cómo |
|---|---|---|
| Backend | PSPP | Imagen de `backend/Dockerfile.sedatu`, un solo servicio en `deploy/docker-compose.sedatu.yml` |
| Frontend | PSPP (código) / DGTIC (servidor) | `npm run build` en el servidor; nginx sirve `frontend/dist` de forma nativa. No va en ningún contenedor |
| Base de datos | DGTIC | PostgreSQL 15 + PostGIS 3.3 (ver sección 2). No se declara en el compose |
| Almacén de objetos | DGTIC | Un bucket S3-compatible por proyecto; QA y producción separados con `MINIO_PREFIX`. No se declara en el compose ni se publica |
| nginx / TLS | DGTIC | Ver 11.5 |

### 11.1 Archivos del modelo

- `deploy/docker-compose.sedatu.yml`: el compose. Un servicio
  (`backend`), un puerto publicado (`PSPP_PUERTO`, por omisión solo en
  `127.0.0.1`), healthcheck, `init`, sin capacidades de Linux,
  `no-new-privileges`, logs rotados (máximo 30 MB). Ninguna credencial:
  todo sale del entorno, y si falta una variable obligatoria compose se
  niega a arrancar diciendo cuál.
- `backend/Dockerfile.sedatu`: imagen de producción. Node 22, solo
  dependencias de producción, el proceso corre como el usuario `node`
  (uid 1000) y el código es de solo lectura para él, `HEALTHCHECK`
  contra `/health`. No reemplaza a `backend/Dockerfile`, que sigue
  siendo el de desarrollo y el del VPS actual.
- `deploy/pspp-sedatu.env.example`: plantilla de variables.

### 11.2 Variables

```bash
install -d -m 750 /etc/pspp
cp deploy/pspp-sedatu.env.example /etc/pspp/pspp-sedatu.env
chmod 600 /etc/pspp/pspp-sedatu.env
# llenar /etc/pspp/pspp-sedatu.env
```

El archivo vive fuera del repositorio. Si el pipeline de la DGTIC
inyecta las variables desde su bóveda de secretos, el archivo no hace
falta: compose toma las variables del entorno del proceso. Puntos que
cambian respecto a los otros despliegues:

- `PSPP_PUERTO`: el puerto que asigne la DGTIC. El backend escucha en
  el 3000 *dentro* del contenedor; no hay que tocar `PORT`.
- `DB_HOST` / `MINIO_ENDPOINT`: si el servicio escucha en el mismo
  servidor, usar `host.docker.internal` (ya está mapeado en el compose).
  `127.0.0.1` dentro del contenedor es el contenedor.
- `MINIO_BUCKET`: el bucket asignado. `MINIO_PREFIX`: `qa` en QA,
  `prod` en producción (ver 11.6).
- `FRONTEND_URL`: la URL pública completa, con su ruta si la tiene
  (`https://sistemas.sedatu.gob.mx/pspp`). CORS se compara contra su
  origen; las ligas de activación de cuenta usan la URL completa.
- `SMTP_HOST` y el resto de `SMTP_*`/`CORREO_REMITENTE*`: el relevo
  institucional de la DGTIC entra aquí. Si se deja `SMTP_HOST` vacía,
  el backend arranca igual con el envío de correo deshabilitado (se
  avisa en el log); conviene comprobar que se puede abrir conexión al
  puerto configurado antes de dar por bueno un despliegue nuevo, ya que
  el host es configuración de este ambiente, no algo que el repositorio
  pueda validar por su cuenta.

### 11.3 Backend

```bash
cd /ruta/del/repositorio
docker compose -f deploy/docker-compose.sedatu.yml --env-file /etc/pspp/pspp-sedatu.env build
docker compose -f deploy/docker-compose.sedatu.yml --env-file /etc/pspp/pspp-sedatu.env up -d
docker compose -f deploy/docker-compose.sedatu.yml --env-file /etc/pspp/pspp-sedatu.env ps
```

Al arrancar, el backend aplica sus migraciones (idempotentes, ver
`backend/src/db/migrate.js`) y después empieza a escuchar; por eso el
healthcheck tiene 90 s de gracia. `ps` debe mostrar `healthy`. El
pipeline puede construir la imagen sin compose:

```bash
docker build -f backend/Dockerfile.sedatu -t pspp-backend:sedatu backend
```

y publicarla en su registro; en ese caso, `PSPP_IMAGEN` con la
referencia completa y `up -d` sin `build`.

QA y producción en el mismo servidor: dos archivos de variables (puerto
y `MINIO_PREFIX` distintos) y dos nombres de proyecto:

```bash
docker compose -p pspp-qa   -f deploy/docker-compose.sedatu.yml --env-file /etc/pspp/pspp-qa.env   up -d
docker compose -p pspp-prod -f deploy/docker-compose.sedatu.yml --env-file /etc/pspp/pspp-prod.env up -d
```

### 11.4 Frontend (nativo, compilado)

Requiere Node.js 22 en el servidor (o en el equipo del pipeline que
genera `dist/`). Las variables `VITE_*` se leen **solo al compilar**
(sección 5): cambiarlas exige recompilar.

```bash
cd /ruta/del/repositorio/frontend
npm ci
VITE_BASE_PATH=/pspp/ VITE_API_URL=/pspp/api/v1 VITE_CARTO_API_KEY=... npm run build
# el resultado es frontend/dist/; copiarlo a la raíz que sirve nginx
```

- `VITE_BASE_PATH`: ruta bajo la que nginx publica el frontend
  (`/pspp/`, con ambas diagonales). Si la DGTIC asigna un dominio o
  subdominio propio, `/`.
- `VITE_API_URL`: ruta pública de la API, la que nginx manda al
  backend (`/pspp/api/v1`). Si el frontend va en la raíz, se omite
  (`/api/v1` por omisión).
- Terminado el build, `node_modules` ya no hace falta.

**Pendiente conocido para servir bajo `/pspp/`:** algunas imágenes y
redirecciones del frontend usan rutas absolutas a la raíz
(`/sedatu-logo.png`, `/logo_pspp2.png`, la redirección a `/login` al
vencer la sesión, `/proyectos/nuevo`, `/docs/api-indicadores.md`) y no
respetan `VITE_BASE_PATH`. Bajo un subdirectorio esos logos no cargan y
esas redirecciones salen del subdirectorio. Con el frontend en la raíz
de un (sub)dominio no ocurre. Se atiende aparte de este cambio.

### 11.5 Qué espera encontrar el nginx institucional

El backend no sirve archivos estáticos ni termina TLS; todo eso es del
nginx de la institución. Lo que necesita:

1. **Frontend**: servir `frontend/dist` bajo la ruta base, con
   *fallback* a `index.html` (la aplicación usa rutas del lado del
   navegador; sin el fallback, recargar cualquier pantalla da 404).
2. **API**: `/pspp/api/` → `http://127.0.0.1:PSPP_PUERTO/api/`. La
   diagonal final de `proxy_pass` quita el prefijo `/pspp`: el backend
   solo conoce `/api/v1/...`.
3. **Notificaciones en tiempo real** (`/pspp/api/v1/notificaciones/stream`,
   Server-Sent Events): `proxy_buffering off` y `proxy_read_timeout`
   largo. Sin esto la campana de notificaciones deja de actualizarse
   sola, sin ningún error visible (sección 8).
4. **Subidas**: `client_max_body_size` un poco mayor que
   `UPLOAD_MAX_SIZE_MB` (210M para 200 MB: nginx mide el cuerpo completo,
   el backend solo el archivo) y `proxy_request_buffering off`, para que
   nginx no escriba primero su propia copia del archivo en disco. Valores
   mínimos y qué falla sin ellos: sección 12.
5. **Descargas y vistas previas**: `proxy_max_temp_file_size 0`, para
   que nginx no guarde en disco una copia de los archivos grandes que
   transmite el backend. nginx deja pasar `Range` sin configurar nada:
   el visor de PDF del navegador lo necesita y el backend responde 206.
6. **Cabeceras**: `X-Forwarded-For` / `X-Forwarded-Proto` / `Host`, como
   en cualquier proxy.
7. **Nada del almacén**: ninguna `location` apunta al almacén de
   objetos. El navegador nunca habla con él (11.6).
8. `/health` no necesita publicarse: lo usa el healthcheck del
   contenedor, desde dentro.
9. **`X-Forwarded-For` agregando, nunca reemplazando** (paso 9 DGTIC):
   en la infraestructura de la DGTIC la cadena es F5 → nginx
   institucional → backend, **dos saltos**. El backend necesita saber
   cuántos para identificar correctamente a cada persona en el límite
   de peticiones (`PROXY_SALTOS_CONFIABLES=2` en el entorno del
   backend, sección 13) — si el F5 o el nginx institucional
   **reemplazan** la cabecera en vez de agregarle su propio salto, o si
   el valor configurado no coincide con los saltos reales, el backend
   identifica mal a cada persona: en el peor caso, todo el tráfico cae
   en una sola IP y la primera ráfaga agota la cuota para todo el
   mundo. Detalle completo en la sección 13 y en el comentario de
   `backend/src/server.js`.
10. **`Content-Security-Policy` sin modificar**: el backend no la pone
    (la pone nginx, sección 8), pero si el F5 o un WAF institucional
    reescribe o elimina cabeceras de respuesta por política propia, la
    política deja de llegar al navegador — sin aviso ni error, el mapa
    y las vistas previas simplemente dejan de estar protegidas por CSP
    (aunque sigan funcionando igual, porque CSP es una capa de defensa
    adicional, no la única). Confirmar con las herramientas de
    desarrollador del navegador (pestaña Network → respuesta de
    `/pspp/` → cabecera `Content-Security-Policy`) después de cualquier
    cambio en el F5 o el WAF.

Configuración de referencia (validar con `nginx -t`; ajustar
`PSPP_PUERTO` y la ruta de `dist`):

```nginx
# dentro del server {} institucional (TLS ya configurado ahí)

location = /pspp { return 301 /pspp/; }

location /pspp/ {
    alias /opt/pspp/frontend/dist/;
    try_files $uri $uri/ /pspp/index.html;
}

location /pspp/api/v1/notificaciones/stream {
    proxy_pass http://127.0.0.1:PSPP_PUERTO/api/v1/notificaciones/stream;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_buffering off;
    proxy_cache off;
    proxy_read_timeout 24h;
}

location /pspp/api/ {
    proxy_pass http://127.0.0.1:PSPP_PUERTO/api/;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    client_max_body_size 210M;      # > UPLOAD_MAX_SIZE_MB (cuerpo completo, no solo el archivo)
    client_body_timeout 60s;        # >= 60 s sin recibir nada antes de cortar
    proxy_request_buffering off;    # subidas: sin copia en disco de nginx
    proxy_max_temp_file_size 0;     # descargas: sin copia en disco de nginx
    proxy_read_timeout 300s;
    proxy_send_timeout 300s;
}
```

Con SELinux en `Enforcing`, aplican los mismos ajustes de la sección 8
(`httpd_sys_content_t` sobre `dist`, `httpd_can_network_connect`).

### 11.6 Almacén de objetos

**Nunca se publica.** La plataforma no genera URLs firmadas ni
temporales, y el frontend nunca arma una URL hacia el almacén. Todo
archivo pasa por el backend:

| Endpoint | Uso | `Content-Disposition` |
|---|---|---|
| `GET /api/v1/evidencias/:id/ver` | Vista previa (PDF, imagen, audio, texto, capas geográficas) | `inline` |
| `GET /api/v1/evidencias/:id/descargar` | Botón "Descargar" | `attachment` |
| `GET /api/v1/actividad/:id/ver` | Vista previa de adjuntos de tareas | `inline` |
| `GET /api/v1/actividad/:id/descargar` | Descarga de adjuntos de tareas | `attachment` |
| `GET /api/v1/proyectos/:id/imagen` | Portada del proyecto | `inline` |

**Ninguna URL lleva el token de sesión.** En SEDATU la petición cruza el
F5, el nginx institucional y el contenedor, tres capas que registran
URLs; un token de sesión de 48 h en la query habría quedado en las tres
bitácoras. Los cuatro endpoints de archivo aceptan exactamente dos vías:

1. La cabecera `Authorization: Bearer <sesión>`. La usa la vista previa:
   el frontend pide el archivo con axios y entrega al visor una URL
   `blob:` local, que no viaja por la red ni caduca mientras el visor de
   PDF termina de cargar.
2. `?boleto=<boleto>`, para lo que el navegador abre por su cuenta (la
   descarga). El boleto se pide justo antes con
   `POST /api/v1/evidencias/:id/boleto` o `POST /api/v1/actividad/:id/boleto`
   y `{"accion": "ver" | "descargar"}`, **con la cabecera**, nunca por
   URL. Va firmado (sin tabla), ligado a la persona, al objeto y a la
   acción, y dura `BOLETO_ARCHIVO_TTL_SEGUNDOS` (60 s por omisión). Se
   firma con una clave distinta de la de sesión y lleva un propósito
   propio: un boleto no sirve como sesión en ningún otro endpoint, y una
   sesión puesta en la URL (`?token=` o `?boleto=`) se rechaza. Vencido,
   de otro objeto o de otra acción, responde 401. Se valida al empezar
   la petición: una descarga larga termina aunque caduque a la mitad.

Lo que sí puede aparecer en las bitácoras es un boleto: sirve para un
solo archivo, una sola acción y una sola persona, y caduca al minuto.

El backend valida el permiso del usuario sobre la evidencia **antes**
de abrir el flujo hacia el almacén; la clave del objeto sale de la base
de datos, nunca de la petición, así que conocer el identificador de un
objeto no basta para descargarlo. Transmite por flujo, sin cargar el
archivo en memoria (las capas geográficas pesan cientos de MB), soporta
`Range` (206/416), responde 404 si el objeto ya no está en el almacén y
corta la lectura del almacén en cuanto el navegador cierra la
conexión. Implementación: `backend/src/utils/transmitirObjeto.js`.

**Prefijo por ambiente.** `MINIO_PREFIX` se antepone a toda clave al
escribir, leer, copiar y borrar (`backend/src/utils/minio.js`); la base
de datos guarda la clave sin prefijo. Con `MINIO_PREFIX=qa`, una
evidencia queda en `<bucket>/qa/evidencias/...`.

**Credencial del almacén.** Basta con permisos sobre los objetos del
prefijo del ambiente (`GetObject`, `PutObject`, `DeleteObject`) más
`ListBucket`/`HeadBucket` sobre el bucket (al arrancar se comprueba que
existe). El bucket lo crea la DGTIC: si ya existe, el backend no
intenta crearlo, y si no puede comprobarlo solo deja un aviso en el log.

**Migrar archivos** desde la instalación anterior (que no usa prefijo)
al bucket de la DGTIC, bajo el prefijo del ambiente:

```bash
mc alias set origen  https://endpoint-anterior ACCESS_KEY SECRET_KEY
mc alias set destino https://endpoint-dgtic    ACCESS_KEY SECRET_KEY
mc mirror origen/pspp-evidencias destino/<bucket-asignado>/prod
```

Las filas de la base no se tocan: guardan la clave sin prefijo.

### 11.7 Disco

El servidor tiene poco espacio; nada de la plataforma se acumula:

- **Temporales de subida**: el backend escribe cada archivo a un
  temporal mientras lo manda al almacén y lo borra siempre: al
  terminar bien, si el almacén falla, si se rechaza la petición por
  permisos y si el navegador corta la subida a la mitad. Al arrancar y
  cada hora barre los que hubiera dejado un proceso muerto a la fuerza.
  Viven dentro del contenedor (`/tmp/pspp-uploads`).
- **Logs del contenedor**: rotan, 3 × 10 MB como máximo.
- **nginx**: `proxy_request_buffering off` y `proxy_max_temp_file_size 0`
  (11.5) evitan sus copias en disco.
- **Imagen**: después de actualizar, `docker image prune -f` borra las
  versiones anteriores sin uso.

### 11.8 Verificación

```bash
# 1. Contenedor sano
docker compose -f deploy/docker-compose.sedatu.yml --env-file /etc/pspp/pspp-sedatu.env ps
curl -s http://127.0.0.1:PSPP_PUERTO/health

# 2. Solo un puerto publicado, y solo en la interfaz esperada
docker compose -f deploy/docker-compose.sedatu.yml --env-file /etc/pspp/pspp-sedatu.env port backend 3000

# 3. El proceso no corre como root (debe decir "node")
docker compose -f deploy/docker-compose.sedatu.yml --env-file /etc/pspp/pspp-sedatu.env exec backend whoami

# 4. nginx → frontend y nginx → API
curl -s -o /dev/null -w "%{http_code}\n" https://sistemas.sedatu.gob.mx/pspp/
curl -s https://sistemas.sedatu.gob.mx/pspp/api/v1/auth/login -X POST \
  -H "Content-Type: application/json" \
  -d '{"correo":"no-existe@ejemplo.org","password":"x"}'
# Se espera 401 con JSON de error (no 502 ni 404; ver sección 10).
```

### 11.9 Actualizar

```bash
cd /ruta/del/repositorio
git pull
docker compose -f deploy/docker-compose.sedatu.yml --env-file /etc/pspp/pspp-sedatu.env build
docker compose -f deploy/docker-compose.sedatu.yml --env-file /etc/pspp/pspp-sedatu.env up -d
docker image prune -f
# si cambió el frontend:
cd frontend && npm ci && VITE_BASE_PATH=/pspp/ VITE_API_URL=/pspp/api/v1 VITE_CARTO_API_KEY=... npm run build
```

Igual que en el VPS: si el cambio toca frontend y backend, actualizar
los dos. A diferencia del VPS, aquí nginx habla con el backend por
`127.0.0.1:PSPP_PUERTO` (un puerto fijo, no la IP interna de un
contenedor), así que recrear el contenedor **no** exige reiniciar nginx.

## 12. Requisitos del servidor web intermedio

Una subida pasa por todas las capas que hay entre el navegador y el
backend: en SEDATU, el F5, el nginx institucional y el contenedor. **La
más restrictiva decide.** Si una capa intermedia tiene un límite menor que
los de la plataforma, la subida falla en esa capa, aunque todo lo demás
esté bien, y casi siempre con un error que no dice cuál capa fue.

Esta sección es el contrato con quien opere esas capas. La plataforma no
las controla.

### 12.1 Los límites de la cadena

| Capa | Límite | Valor | Dónde se configura |
|---|---|---|---|
| Navegador | Petición normal | 30 s | `VITE_TIEMPO_ESPERA_MS` (`frontend/src/api/limites.js`) |
| Navegador | Operación de proceso (exportar, duplicar, importar) | 5 min | `VITE_TIEMPO_ESPERA_PROCESO_MS` |
| Navegador | Subida o descarga grande: se cancela si **deja de avanzar** | 60 s sin avance | `VITE_TRANSFERENCIA_SIN_AVANCE_MS` |
| Navegador | Subida o descarga grande: tope total | 60 min | `VITE_TIEMPO_MAXIMO_TRANSFERENCIA_MS` |
| Navegador | Tamaño de archivo (rechazo antes de subir) | 200 MB | `VITE_UPLOAD_MAX_SIZE_MB` |
| nginx | Tamaño del cuerpo completo | 210M | `client_max_body_size` |
| nginx | Espera entre dos lecturas del cuerpo | 60 s | `client_body_timeout` |
| nginx | Espera de respuesta del backend | 300 s | `proxy_read_timeout` |
| nginx | Espera entre dos envíos al backend | 300 s | `proxy_send_timeout` |
| nginx | Copia del cuerpo en disco | desactivada | `proxy_request_buffering off` |
| nginx | Copia de la respuesta en disco | desactivada | `proxy_max_temp_file_size 0` |
| Backend | Tamaño de archivo (evidencias, adjuntos, portada) | 200 MB | `UPLOAD_MAX_SIZE_MB` (multer, solo el archivo) |
| Backend | Archivo del importador de Excel/CSV | 10 MB | fijo en `backend/src/routes/importar.routes.js` |
| Backend | Cuerpo JSON | 10 MB | fijo en `backend/src/server.js` (`express.json`) |
| Backend | Cuerpo de formulario urlencoded | 100 KB | valor por omisión de Express; la plataforma no lo usa para archivos |
| Backend | Recepción completa de una petición | 60 min | `TIEMPO_MAXIMO_PETICION_SEGUNDOS` (Node trae 300 s) |
| Backend | Recepción de cabeceras | 60 s | valor por omisión de Node (`headersTimeout`) |

Por qué la cadena es coherente:

- **Tamaño**: el navegador rechaza más de 200 MB antes de subir nada. El
  backend acepta hasta 200 MB de archivo. nginx deja pasar 210M de cuerpo,
  que es el archivo más el sobre multipart.
- **Tiempo de una subida**: no hay un límite total corto en ninguna capa.
  Lo que corta es la falta de avance: 60 s en el navegador y 60 s en
  `client_body_timeout`. Un archivo grande en un enlace lento termina
  mientras siga avanzando, hasta el tope de 60 min, que es igual en el
  navegador y en el backend.
- **Después de subir**: el backend guarda el archivo en el almacén y
  contesta. nginx espera hasta 300 s (`proxy_read_timeout`).
- **Proceso largo**: el navegador espera 5 min, lo mismo que
  `proxy_read_timeout`. Esperar más en el navegador no sirve, porque nginx
  ya habría contestado 504.

> El nginx del VPS actual (`nginx/default.conf`, el de
> `docker-compose.prod.yml`) usa 200M y deja la copia en disco activada
> (el comportamiento por omisión). Funciona, porque nginx junta el
> archivo completo antes de pasarlo al backend. Lo único que no cabe es
> un archivo de entre ~199.9 y 200 MB.

> **Incidente real (paso 8, al desplegar) — por qué reiniciar nginx tras
> recrear el backend no es opcional.** `nginx/default.conf` usa
> `proxy_pass http://backend:3000;` con el nombre del servicio Docker
> directo, sin variable ni `resolver`. nginx resuelve ese nombre a una
> IP **una sola vez, al arrancar**, y la cachea para toda la vida del
> proceso. Al recrear el contenedor `backend` (nueva imagen, o solo
> reiniciarlo) Docker le asigna una IP interna nueva en su red — pero
> nginx sigue intentando hablar con la IP vieja, así que **toda la API
> responde 502** aunque el backend esté perfectamente sano. Pasó de
> verdad: al reconstruir el backend una segunda vez sin reiniciar nginx
> después, la plataforma quedó devolviendo 502 en todas las rutas
> durante varios minutos. No hay ningún error en `docker logs
> pspp-backend` (la petición nunca llega ahí) ni nada visible a simple
> vista: el frontend es estático, así que la pantalla de login sigue
> cargando con normalidad — la plataforma "parece arriba" aunque nada de
> la API funcione. Por eso el checklist de despliegue con Docker
> (`README.md`, "Despliegue en producción") trae `restart nginx` como
> paso **obligatorio** después de recrear `backend` o `frontend`, nunca
> opcional ni "solo si algo se ve raro". Esto es específico de
> `docker-compose.prod.yml`: ni el despliegue nativo (nginx habla con
> `127.0.0.1:PSPP_PUERTO`, un puerto fijo, no una IP de contenedor — ver
> sección 11.9) ni el modelo SEDATU (el nginx institucional tampoco
> resuelve un nombre de servicio Docker) tienen este riesgo. El
> principio general, para cualquier capa intermedia que sí lo tenga,
> está generalizado como requisito 13 en la sección 12.2.

### 12.2 Requisitos mínimos para cualquier servidor intermedio

Aplican a cada capa entre el navegador y el backend: nginx institucional,
F5, WAF, balanceador. Son mínimos: un valor mayor está bien.

| # | Requisito | Valor mínimo | Qué falla si no se cumple |
|---|---|---|---|
| 1 | Tamaño máximo del cuerpo de la petición en `/api/` (`client_max_body_size` en nginx; límite de petición o de carga en el F5 o WAF) | **210 MB** | Las subidas grandes se rechazan con **413** antes de llegar al backend. El usuario ve "El archivo excede el tamaño máximo que acepta el servidor" aunque el archivo esté por debajo de 200 MB. |
| 2 | Espera sin recibir datos del cliente (`client_body_timeout`; *idle timeout* del perfil TCP/HTTP en el F5) | **60 s** | Con enlaces lentos o con pausas de red, la subida se corta a media transferencia (408 o conexión reiniciada). |
| 3 | Espera de la respuesta del backend (`proxy_read_timeout`; *idle timeout* del lado servidor en el F5) | **300 s** | Exportar a Excel, duplicar un proyecto con archivos o confirmar una importación grande responden **504**. Las descargas grandes se cortan si el navegador del usuario lee despacio. |
| 4 | Espera al enviar datos al backend (`proxy_send_timeout`) | **300 s** | Las subidas largas se cortan cuando el backend tarda en aceptar datos. |
| 5 | **Duración total** de una petición, si la capa impone una | **60 min** | Cualquier subida que dure más que ese límite falla, por mucho que avance. Mejor no imponer duración total en `/api/`. |
| 6 | No guardar en disco una copia del cuerpo de la petición (`proxy_request_buffering off`) | desactivado | Con poco disco, nginx llena `client_body_temp` con cada subida (hasta 200 MB por subida simultánea) y empieza a responder 500 a todo. Además, la subida se mide dos veces: primero del usuario a nginx y luego de nginx al backend. |
| 7 | No guardar en disco una copia de la respuesta (`proxy_max_temp_file_size 0`) | desactivado | Mismo problema con las descargas y vistas previas de archivos grandes, en `proxy_temp`. |
| 8 | Ruta de notificaciones `/api/v1/notificaciones/stream` sin buffer de respuesta (`proxy_buffering off`) y con espera larga (`proxy_read_timeout 24h`) | buffer desactivado, 24 h | La campana de notificaciones deja de actualizarse sola. No hay error visible (sección 8). |
| 9 | Dejar pasar sin modificar la cabecera `Authorization`, la cabecera `Range`, la *query string* (`?boleto=`) y las respuestas `206` | sin cambios | Sin `Authorization`, toda la API responde 401. Sin `?boleto=`, las descargas dan 401. Sin `Range` o sin 206, la vista previa de archivos de texto (que pide solo los primeros 2 MB) baja el archivo completo o falla. |
| 10 | No almacenar en caché respuestas de `/api/` | sin caché | Un usuario podría recibir datos o archivos de otro. Las respuestas de boleto ya llevan `Cache-Control: no-store`. |
| 11 | No inspeccionar ni bloquear por contenido los `multipart/form-data` de `/api/` (reglas de WAF sobre cargas de archivos) | sin bloqueo | El WAF rechaza evidencias legítimas (audio, ZIP de capas geográficas, PDF) con un error genérico de la institución, no de la plataforma. Si es obligatorio inspeccionarlos, el límite de tamaño de esa inspección también debe ser ≥ 210 MB. |
| 12 | Dejar pasar sin modificar (ni recortar, ni reemplazar) la cabecera `X-Forwarded-For`, agregando la IP real de quien se conecta en vez de sustituirla — cada capa que la toque debe **agregar**, nunca reescribir el valor completo | sin modificar, solo agregar | El backend usa esta cabecera para identificar a cada persona en el límite de peticiones (sección 13). Si una capa la reescribe en vez de agregarle su propia IP, dos personas distintas pueden terminar compartiendo la misma IP "vista" por el backend — o, peor, la IP de la propia capa intermedia — y una ráfaga de una persona bloquearía a las demás. |
| 13 | Si esta capa resuelve la dirección del backend por nombre (DNS interno, descubrimiento de servicio) en vez de una IP o puerto fijo, debe volver a resolverla cuando el backend se recree, o reiniciarse junto con él | re-resolver o reiniciarse tras cada recreación del backend | Toda la API responde **502** aunque el backend esté sano y atendiendo — la capa intermedia se quedó con la dirección vieja. No hay ningún error en los logs del backend porque la petición nunca llega a él, y el frontend (estático, servido aparte) sigue respondiendo, así que la plataforma "parece arriba". Ver la nota de la sección 12.1 sobre `nginx/default.conf` para un caso real de esto. |

Si se cambia `UPLOAD_MAX_SIZE_MB`, mover junto con él
`VITE_UPLOAD_MAX_SIZE_MB` (recompilando el frontend) y el requisito 1
(`UPLOAD_MAX_SIZE_MB` + 10 MB). Si se cambia
`TIEMPO_MAXIMO_PETICION_SEGUNDOS`, mover junto con él
`VITE_TIEMPO_MAXIMO_TRANSFERENCIA_MS` y el requisito 5.

### 12.3 Cómo se ve cada falla desde la plataforma

El navegador traduce cada falla a un mensaje
(`frontend/src/api/transferencias.js`), que se muestra en el propio
formulario o en un aviso:

| Mensaje que ve el usuario | Causa probable |
|---|---|
| "El archivo pesa más de 200 MB, el máximo permitido." | El archivo de verdad excede el límite. No se subió nada. |
| "El archivo excede el tamaño máximo que acepta el servidor (200 MB)." | 413: alguna capa tiene menos que el requisito 1, o el archivo excede el límite del backend. |
| "La transferencia dejó de avanzar durante más de 60 segundos…" | Red del usuario caída o muy degradada, o una capa intermedia retiene la petición sin pasarla. |
| "El servidor cortó la petición porque tardó demasiado en llegar." | 408: requisitos 2 o 5, o `TIEMPO_MAXIMO_PETICION_SEGUNDOS`. |
| "El servidor tardó demasiado en responder…" | 504: requisito 3. |
| "Se perdió la conexión con el servidor…" | Conexión reiniciada a media petición: requisitos 2, 4 o 5 en un F5 o WAF que corta sin responder. |

Para probar la cadena completa, sube desde el navegador una evidencia de
unos 190 MB con la red limitada a ~2 Mbps (herramientas de desarrollo →
Red → limitación personalizada). Tarda unos 13 minutos y debe terminar
con la barra al 100 % y "Documento guardado".

## 13. Límite de peticiones (paso 9 DGTIC — NOF-7)

`backend/src/middleware/rateLimit.middleware.js`. Tres perfiles
independientes en vez de un límite global — uno solo obliga a elegir
entre dejar fuera a alguien trabajando normal (si es estricto) o no
proteger nada de verdad (si es holgado):

| Perfil | Dónde aplica | Clave | Por omisión | Variables |
|---|---|---|---|---|
| Inicio de sesión | `POST /auth/login` | IP **y** correo (los dos, en paralelo — cualquiera de los dos que se agote bloquea) | 10 intentos / 15 min | `LIMITE_PETICIONES_LOGIN_VENTANA_MIN`, `LIMITE_PETICIONES_LOGIN_MAX` |
| Recuperación de contraseña | `POST /auth/solicitar-recuperacion` | IP y correo, igual que login | 5 intentos / 60 min | `LIMITE_PETICIONES_RECUPERACION_VENTANA_MIN`, `LIMITE_PETICIONES_RECUPERACION_MAX` |
| Resto de la API autenticada | Todo lo que pasa por `verificarToken`, excepto la ruta de notificaciones en tiempo real | usuario (su id; IP de respaldo si aún no hay sesión) | 600 peticiones / 15 min | `LIMITE_PETICIONES_API_VENTANA_MIN`, `LIMITE_PETICIONES_API_MAX` |

Por qué login y recuperación llevan el candado doble (IP y correo, no
uno solo): alguien que prueba muchas cuentas distintas desde una sola
IP lo frena el límite por IP; alguien que rota de IP para seguir
probando una sola cuenta lo frena el límite por correo. Recuperación de
contraseña es, además, el endpoint que el paso 8 corrigió por una
vulnerabilidad real (devolvía el enlace de restablecimiento sin
autenticación) y el que más conviene proteger ahora que cada solicitud
dispara un envío real por SMTP (`backend/src/utils/correo.js`) — un
límite estricto ahí también evita agotar la cuota o la reputación del
relevo SMTP con una ráfaga.

**La ruta de notificaciones en tiempo real
(`/api/v1/notificaciones/stream`, Server-Sent Events) queda fuera del
límite general a propósito**: es una sola conexión `GET` que se queda
abierta horas (`backend/src/utils/sse.js`), no "una petición más" —
contarla agotaría la cuota con cualquier persona que simplemente tenga
el buzón de notificaciones abierto, y cada reconexión tras un corte de
red (el navegador reintenta solo) consumiría cuota de nuevo.

**`trust proxy` — de dónde sale `req.ip`, y por qué importa tanto como
los límites mismos.** Sin esto configurado correctamente, Express ve
como "cliente" al proxy más cercano — el mismo para todo el mundo — y
la primera ráfaga agota la cuota para todas las personas detrás de él,
bloqueando el acceso a todos. `PROXY_SALTOS_CONFIABLES` (entero, por
omisión **1**) le dice a Express cuántos proxies de confianza hay entre
el navegador y el backend:

| Despliegue | Cadena real | `PROXY_SALTOS_CONFIABLES` |
|---|---|---|
| Nativo (`deploy/nginx/pspp.conf`, sección 8), un solo nginx delante | navegador → nginx → backend | **1** (el valor por omisión — es el caso base, un solo salto) |
| Docker, `pspp.geobint.com` | navegador → Nginx Proxy Manager → nginx propio (`nginx/default.conf`) → backend | **2** |
| Modelo SEDATU (DGTIC) | navegador → F5 → nginx institucional → backend | **2** |

El valor por omisión (1) es el caso de un solo salto, el más simple y
el más seguro para empezar — un valor **insuficiente** (como dejar 1 en
una cadena real de 2 saltos) hace que Express tome la IP de un proxy
intermedio como si fuera la de cada persona, exactamente el escenario
descrito arriba. Ambos despliegues de dos saltos fijan
`PROXY_SALTOS_CONFIABLES=2` en su propio archivo de variables — ver
`.env.example` y `deploy/pspp-sedatu.env.example`. Verificado con
pruebas automatizadas contra cadenas de `X-Forwarded-For` reales
(`backend/src/__tests__/rateLimit.middleware.test.js`), incluyendo el
caso de un valor insuficiente para confirmar que el síntoma es el
descrito y no otra cosa.

**Respuesta al agotar el límite**: `429`, con un mensaje claro y
`reintentar_en_segundos` (cuánto falta para la siguiente ventana):

```json
{
  "error": true,
  "codigo": "DEMASIADAS_PETICIONES",
  "mensaje": "Demasiados intentos de inicio de sesión.",
  "reintentar_en_segundos": 420
}
```

El frontend nunca lo muestra como un error genérico:
`mensajeDeError()` (`frontend/src/api/transferencias.js`) arma la frase
completa con el número real ("Espera 7 minutos e inténtalo de nuevo."),
y tanto Login como Solicitar recuperación la usan en vez de leer el
mensaje del servidor a secas.

**Alcance de esta ronda**: las rutas que ya están montadas antes de
`verificarToken` por diseño propio (transmisión de archivos,
`routes/archivos.routes.js`; la imagen pública de portada de un
proyecto; el endpoint de indicadores para el tablero externo, que ya
exige su propio token de servicio) no llevan el límite general — no
son "el resto de la API autenticada" en el sentido de esta sección, y
cada una tiene su propio mecanismo de acceso. Si conviene limitarlas
también, es una ronda aparte.
