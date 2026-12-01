# Despliegue VPS

## 0. Auto-deploy con GitHub Actions

Cada push a `main` ejecuta `.github/workflows/deploy.yml`: chequea sintaxis y luego entra por SSH al VPS para hacer `git pull`, `pnpm install` y `pm2 restart`.

Para activarlo, en GitHub → Settings del repo:

1. **Secrets and variables → Actions → Secrets**:
   - `VPS_HOST`: IP o dominio del VPS
   - `VPS_USER`: usuario SSH (ej. `deploy`)
   - `VPS_SSH_KEY`: clave privada SSH (contenido completo, generada con `ssh-keygen -t ed25519`; la publica va en `~/.ssh/authorized_keys` del VPS)
   - `VPS_PORT` (opcional): puerto SSH si no es 22
2. **Secrets and variables → Actions → Variables**: crear `DEPLOY_ENABLED` con valor `true`. Mientras no exista, el workflow solo corre el chequeo de sintaxis y se salta el deploy.

El workflow asume que el repo ya esta clonado en `/var/www/consultoria-digital` y que PM2 corre el proceso `consultoria-digital` (pasos 2 y 3 de abajo). Tambien se puede disparar a mano desde la pestana Actions ("Run workflow").

## 1. Preparar la base PostgreSQL

```bash
sudo apt update
sudo apt install -y postgresql postgresql-contrib nodejs npm nginx
sudo -u postgres psql
```

```sql
CREATE DATABASE consultoria_digital;
CREATE USER consultoria_user WITH ENCRYPTED PASSWORD 'CAMBIAR_PASSWORD';
GRANT ALL PRIVILEGES ON DATABASE consultoria_digital TO consultoria_user;
\q
```

## 2. Subir y preparar el repo

```bash
git clone URL_DEL_REPO /var/www/consultoria-digital
cd /var/www/consultoria-digital
cp .env.example .env
nano .env
corepack enable
pnpm install --frozen-lockfile
pnpm run db:schema
pnpm run db:seed
```

Usuarios iniciales:

- `admin` / `Motomipasion1`
- `juan` / `pass123`
- `ana` / `pass123`

Cambia esas contrasenas al entrar.

## 3. Levantar Node con PM2

```bash
pnpm add -g pm2
pm2 start server.js --name consultoria-digital
pm2 save
pm2 startup
```

## 4. Nginx

```nginx
server {
  server_name tu-dominio.com;

  location / {
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
  }
}
```

```bash
sudo nginx -t
sudo systemctl reload nginx
```

## 5. HTTPS

```bash
sudo apt install -y certbot python3-certbot-nginx
sudo certbot --nginx -d tu-dominio.com
```

En produccion usa:

```env
NODE_ENV=production
COOKIE_SECURE=true
SESSION_SECRET=pega_aqui_el_resultado_de_openssl_rand_hex_32
CREDENTIALS_SECRET=otro_secreto_generado_con_openssl_rand_hex_32
GOOGLE_CALENDAR_CTZ=America/Argentina/Buenos_Aires
GOOGLE_CALENDAR_MARKETING_ID=
GOOGLE_CALENDAR_DESARROLLO_ID=
GOOGLE_CALENDAR_ADMIN_ID=
```

Genera el secreto con:

```bash
openssl rand -hex 32
```

`CREDENTIALS_SECRET` cifra las contraseñas de clientes con AES-256-GCM.
Conservá esta clave junto al backup de la base: cambiarla impide recuperar los
accesos existentes. Si se omite, se usa `SESSION_SECRET` (mínimo 24 caracteres).
El servidor crea automáticamente `workspace_entries` al iniciar para guardar
cronogramas, estadísticas y accesos. Las estadísticas se cargan una vez por cliente y mes, con pauta activa Sí/No
y resultados de Instagram, web, mail y WhatsApp. Los canales son opcionales;
las variaciones comparan el mismo canal con el mes anterior. Los reportes
anteriores por canal se conservan. Se exportan con Imprimir / Guardar como PDF.


## Trazabilidad de tarjetas

El inicio del servidor y `pnpm db:schema` instalan `db/card-audit.sql`.
El historial conserva usuario, fecha y cambios anteriores/nuevos, incluso
si se elimina la tarjeta o su usuario. No reconstruye movimientos anteriores
a su activación. Las imágenes y archivos se registran por metadatos y huellas,
sin duplicar su contenido. La API respeta los equipos visibles del usuario.

Validación: `pnpm test:audit`. Para PostgreSQL real: `pnpm test:audit:db`;
crea un esquema aislado dentro de una transacción y termina con ROLLBACK.


En Estadísticas se muestran los clientes de Marketing, con filtro Mis clientes.
Los reportes y sus acciones se abren dentro del pop-up del cliente. Desde/Hasta
filtra los reportes del período y conserva visibles los clientes sin registros.
La trazabilidad de reportes usa el recurso `estadisticas` en `card_audit_log` y
registra creación, edición y eliminación con cambios por campo y usuario.
El servidor instala el trigger `statistics_audit_trigger` al reiniciar;
no se reconstruyen cambios anteriores a su activación.

## Servidor MCP (Claude conectado al sistema)

`mcp.js` publica `https://app.consultoriadigital.io/mcp` para que una persona del equipo
conecte su Claude (claude.ai, app de escritorio o celular) y consulte o modifique el sistema
**con sus propios permisos**. Cada herramienta pasa por la API de la app firmada como esa
persona: mismos equipos visibles, misma trazabilidad y los cambios se ven en vivo.

Conectar: en Claude, Configuración → Conectores → Agregar conector personalizado → la URL de
arriba. Claude abre una página de la app; se entra con el usuario y la contraseña de siempre.

- El login es OAuth propio (registro dinámico, PKCE S256). Solo acepta volver a claude.ai,
  claude.com o localhost. Las llaves se guardan con hash en `mcp_oauth_*` (se crean al
  arrancar); duran 1 hora y se renuevan solas 30 días.
- Desconectar a alguien: `UPDATE mcp_oauth_tokens SET revocado = TRUE WHERE user_id = '...'`.
- Afuera a propósito: facturar en ARCA, avisos de cobranza y WhatsApp a clientes, borrados
  definitivos, usuarios y contraseñas, ver credenciales guardadas, apagar el bot y Google Calendar.
- Validación: con la app en local, `node scripts/mcp.e2e.js http://localhost:3000`.
  En la laptop de Martín algo intercepta los pedidos locales a `/mcp`; fuera de producción el
  mismo servidor se monta también en `/mcp-local`, que es el que usa la prueba.
