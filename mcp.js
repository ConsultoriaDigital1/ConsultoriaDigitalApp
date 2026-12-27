'use strict';
// Servidor MCP de la app: deja que el Claude de un usuario (claude.ai, la app de escritorio,
// el celular o Claude Code) consulte y modifique el sistema de gestión.
//
// Dos piezas:
//  1. Un login OAuth propio (lo que pide claude.ai para un conector remoto): Claude abre una
//     página de la app, la persona entra con SU usuario y contraseña, y Claude queda conectado
//     como esa persona. Las llaves se guardan con hash, nunca en claro.
//  2. Las herramientas. Cada una pasa por la API que ya usa la pantalla, firmada como el usuario
//     que se conectó: mismos permisos por equipo, misma auditoría y los cambios aparecen en vivo
//     en la app. No hay un segundo camino a la base que se pueda desalinear.
//
// ⚠ Editar una tarjeta, un cliente o un evento en la API PISA todos los campos: lo que no se
// manda queda vacío. Por eso las herramientas de edición leen primero lo que hay y cambian solo
// lo pedido (unir()).
//
// Afuera a propósito (irreversible o le llega a terceros): emitir facturas en ARCA, avisar
// cobranzas o mandar WhatsApp a clientes, borrar definitivo, usuarios y contraseñas, ver las
// contraseñas guardadas de clientes, apagar el bot de ventas y sincronizar Google Calendar.

const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcrypt');
const { z } = require('zod');
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');

const schema = `
CREATE TABLE IF NOT EXISTS mcp_oauth_clients (
  client_id TEXT PRIMARY KEY,
  nombre TEXT NOT NULL DEFAULT '',
  redirect_uris JSONB NOT NULL,
  creado_en TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS mcp_oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  vence TIMESTAMPTZ NOT NULL,
  usado BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE TABLE IF NOT EXISTS mcp_oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  tipo TEXT NOT NULL,
  client_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  vence TIMESTAMPTZ NOT NULL,
  revocado BOOLEAN NOT NULL DEFAULT FALSE,
  creado_en TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  usado_en TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_mcp_oauth_tokens_user ON mcp_oauth_tokens (user_id);
`;

const ACCESO_SEG = 60 * 60;              // la llave de uso dura 1 hora
const RENOVAR_SEG = 60 * 60 * 24 * 30;   // la de renovar, 30 días (y rota en cada uso)
const CODIGO_SEG = 5 * 60;

// Solo Claude puede recibir el código del login: claude.ai / claude.com, o Claude Code en la
// propia compu de la persona (localhost). Cualquier otra dirección se rechaza al registrarse.
const REDIRECTS_OK = [
  /^https:\/\/(claude\.ai|claude\.com)\/api\/mcp\/auth_callback$/,
  /^http:\/\/(localhost|127\.0\.0\.1)(:\d{1,5})?\/[\w\-./]*$/,
];

const ESTADOS_VENTAS = ['contactado', 'seguimiento', 'presupuestado', 'reunion', 'venta_exitosa', 'papelera'];
const ESTADOS_OTROS = ['iniciada', 'en_proceso', 'finalizado'];
const EQUIPOS = ['marketing', 'desarrollo', 'admin', 'ventas'];
const MEDIOS_PAGO = ['efectivo', 'transferencia', 'cheque', 'echeque', 'tarjeta', 'canje'];

const hash = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const llave = () => crypto.randomBytes(32).toString('base64url');
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const corto = (s, n = 300) => { const t = String(s || ''); return t.length > n ? t.slice(0, n) + '…' : t; };
const fechaIso = (ms) => (Number(ms) ? new Date(Number(ms)).toISOString() : null);

function register(app, pool, { signSession, cookieName, port }) {
  const urlBase = (req) => (process.env.MCP_PUBLIC_URL || `${req.protocol}://${req.get('host')}`).replace(/\/$/, '');
  const form = express.urlencoded({ extended: false, limit: '20kb' });

  // ── Descubrimiento (lo primero que mira claude.ai) ──
  const recurso = (req, res) => {
    const base = urlBase(req);
    res.json({ resource: `${base}/mcp`, authorization_servers: [base], bearer_methods_supported: ['header'], resource_name: 'Consultoría Digital' });
  };
  app.get('/.well-known/oauth-protected-resource', recurso);
  app.get('/.well-known/oauth-protected-resource/mcp', recurso);
  const servidorAuth = (req, res) => {
    const base = urlBase(req);
    res.json({
      issuer: base,
      authorization_endpoint: `${base}/mcp/oauth/authorize`,
      token_endpoint: `${base}/mcp/oauth/token`,
      registration_endpoint: `${base}/mcp/oauth/register`,
      revocation_endpoint: `${base}/mcp/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['app'],
    });
  };
  app.get('/.well-known/oauth-authorization-server', servidorAuth);
  app.get('/.well-known/oauth-authorization-server/mcp', servidorAuth);
  app.get('/.well-known/openid-configuration', servidorAuth);

  // ── Registro del cliente (claude.ai se registra solo la primera vez) ──
  app.post('/mcp/oauth/register', async (req, res, next) => {
    try {
      const b = req.body || {};
      const uris = Array.isArray(b.redirect_uris) ? b.redirect_uris.map(String) : [];
      if (!uris.length || uris.length > 5 || !uris.every((u) => REDIRECTS_OK.some((re) => re.test(u)))) {
        return res.status(400).json({ error: 'invalid_redirect_uri', error_description: 'Solo se aceptan las direcciones de regreso de Claude.' });
      }
      const clientId = 'cd-' + llave().slice(0, 24);
      const nombre = String(b.client_name || 'Claude').slice(0, 100);
      await pool.query('INSERT INTO mcp_oauth_clients (client_id, nombre, redirect_uris) VALUES ($1, $2, $3)', [clientId, nombre, JSON.stringify(uris)]);
      res.status(201).json({
        client_id: clientId,
        client_id_issued_at: Math.floor(Date.now() / 1000),
        client_name: nombre,
        redirect_uris: uris,
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      });
    } catch (err) { next(err); }
  });

  async function clienteOAuth(clientId) {
    const { rows } = await pool.query('SELECT * FROM mcp_oauth_clients WHERE client_id = $1', [String(clientId || '')]);
    return rows[0] || null;
  }

  // ── La página de login que ve la persona ──
  function paginaLogin(res, p, error = '') {
    const ocultos = ['client_id', 'redirect_uri', 'state', 'code_challenge', 'code_challenge_method', 'scope', 'resource']
      .map((k) => `<input type="hidden" name="${k}" value="${esc(p[k])}">`).join('');
    res.set('Cache-Control', 'no-store');
    res.type('html').send(`<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Conectar Claude · Consultoría Digital</title>
<style>body{font-family:system-ui,sans-serif;background:#f4f5f7;margin:0;display:grid;place-items:center;min-height:100vh}
main{background:#fff;padding:2rem;border-radius:14px;box-shadow:0 4px 24px #0001;width:min(360px,90vw)}
h1{font-size:1.2rem;margin:0 0 .4rem}p{color:#555;font-size:.92rem;line-height:1.4}label{display:block;font-size:.85rem;margin:.8rem 0 .3rem}
input[type=text],input[type=password]{width:100%;box-sizing:border-box;padding:.6rem;border:1px solid #ccc;border-radius:8px;font-size:1rem}
button{margin-top:1.2rem;width:100%;padding:.7rem;border:0;border-radius:8px;background:#1f3a8a;color:#fff;font-size:1rem;cursor:pointer}
.error{background:#fde8e8;color:#9b1c1c;padding:.6rem;border-radius:8px;font-size:.9rem}</style></head>
<body><main><img src="/logo.webp" alt="" style="height:38px"><h1>Conectar Claude</h1>
<p>Claude va a poder consultar y modificar el sistema <b>con tus permisos</b>, como si fueras vos. Entrá con tu usuario de la app.</p>
${error ? `<p class="error">${esc(error)}</p>` : ''}
<form method="post" action="/mcp/oauth/authorize">${ocultos}
<label for="u">Usuario</label><input id="u" type="text" name="username" autocomplete="username" required autofocus>
<label for="p">Contraseña</label><input id="p" type="password" name="password" autocomplete="current-password" required>
<button type="submit">Conectar</button></form></main></body></html>`);
  }

  async function validarPedido(p) {
    if (p.response_type && p.response_type !== 'code') return 'Tipo de respuesta no soportado.';
    const cli = await clienteOAuth(p.client_id);
    if (!cli) return 'Esta conexión no está registrada. Volvé a agregar el conector en Claude.';
    if (!cli.redirect_uris.includes(String(p.redirect_uri || ''))) return 'La dirección de regreso no coincide con la registrada.';
    if (!p.code_challenge || p.code_challenge_method !== 'S256') return 'Falta la verificación PKCE (S256).';
    return '';
  }

  app.get('/mcp/oauth/authorize', async (req, res, next) => {
    try {
      const p = req.query;
      const error = await validarPedido(p);
      if (error) return res.status(400).type('text').send(error);
      paginaLogin(res, p);
    } catch (err) { next(err); }
  });

  const intentos = new Map();
  app.post('/mcp/oauth/authorize', form, async (req, res, next) => {
    try {
      const p = req.body || {};
      const error = await validarPedido(p);
      if (error) return res.status(400).type('text').send(error);
      const ip = req.ip || 'x';
      const ahora = Date.now();
      const reg = intentos.get(ip);
      if (reg && ahora - reg.desde < 15 * 60 * 1000 && reg.n >= 8) return paginaLogin(res.status(429), p, 'Demasiados intentos. Probá de nuevo en unos minutos.');
      const username = String(p.username || '').trim().toLowerCase();
      const { rows } = await pool.query('SELECT * FROM users WHERE username = $1', [username]);
      const user = rows[0];
      const ok = user && user.password_hash !== 'NO_LOGIN' && await bcrypt.compare(String(p.password || ''), user.password_hash);
      if (!ok) {
        const r = reg && ahora - reg.desde < 15 * 60 * 1000 ? reg : { desde: ahora, n: 0 };
        r.n += 1; intentos.set(ip, r);
        return paginaLogin(res.status(401), p, 'Usuario o contraseña incorrectos.');
      }
      intentos.delete(ip);
      const code = llave();
      await pool.query(
        `INSERT INTO mcp_oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, vence)
         VALUES ($1, $2, $3, $4, $5, NOW() + make_interval(secs => $6))`,
        [hash(code), p.client_id, user.id, p.redirect_uri, p.code_challenge, CODIGO_SEG]
      );
      const destino = new URL(p.redirect_uri);
      destino.searchParams.set('code', code);
      if (p.state) destino.searchParams.set('state', p.state);
      res.redirect(302, destino.toString());
    } catch (err) { next(err); }
  });

  async function emitirLlaves(clientId, userId) {
    const acceso = llave();
    const renovar = llave();
    await pool.query(
      `INSERT INTO mcp_oauth_tokens (token_hash, tipo, client_id, user_id, vence) VALUES
       ($1, 'acceso', $3, $4, NOW() + make_interval(secs => $5)),
       ($2, 'renovar', $3, $4, NOW() + make_interval(secs => $6))`,
      [hash(acceso), hash(renovar), clientId, userId, ACCESO_SEG, RENOVAR_SEG]
    );
    return { access_token: acceso, token_type: 'Bearer', expires_in: ACCESO_SEG, refresh_token: renovar, scope: 'app' };
  }

  app.post('/mcp/oauth/token', form, async (req, res, next) => {
    try {
      res.set('Cache-Control', 'no-store');
      const b = req.body || {};
      const mal = (error, desc) => res.status(400).json({ error, error_description: desc });
      if (b.grant_type === 'authorization_code') {
        const { rows } = await pool.query(
          `UPDATE mcp_oauth_codes SET usado = TRUE WHERE code_hash = $1 AND usado = FALSE AND vence > NOW() RETURNING *`,
          [hash(b.code || '')]
        );
        const c = rows[0];
        if (!c) return mal('invalid_grant', 'El código no vale o ya se usó.');
        if (b.client_id && b.client_id !== c.client_id) return mal('invalid_grant', 'El código es de otra conexión.');
        if (b.redirect_uri && b.redirect_uri !== c.redirect_uri) return mal('invalid_grant', 'La dirección de regreso no coincide.');
        const reto = crypto.createHash('sha256').update(String(b.code_verifier || '')).digest('base64url');
        if (!b.code_verifier || reto !== c.code_challenge) return mal('invalid_grant', 'La verificación PKCE no coincide.');
        return res.json(await emitirLlaves(c.client_id, c.user_id));
      }
      if (b.grant_type === 'refresh_token') {
        const { rows } = await pool.query(
          `UPDATE mcp_oauth_tokens SET revocado = TRUE, usado_en = NOW()
           WHERE token_hash = $1 AND tipo = 'renovar' AND revocado = FALSE AND vence > NOW() RETURNING *`,
          [hash(b.refresh_token || '')]
        );
        const t = rows[0];
        if (!t) return mal('invalid_grant', 'La conexión venció. Volvé a conectar el conector.');
        if (b.client_id && b.client_id !== t.client_id) return mal('invalid_grant', 'La llave es de otra conexión.');
        return res.json(await emitirLlaves(t.client_id, t.user_id));
      }
      return mal('unsupported_grant_type', 'Tipo de pedido no soportado.');
    } catch (err) { next(err); }
  });

  app.post('/mcp/oauth/revoke', form, async (req, res, next) => {
    try {
      await pool.query('UPDATE mcp_oauth_tokens SET revocado = TRUE WHERE token_hash = $1', [hash((req.body || {}).token || '')]);
      res.json({});
    } catch (err) { next(err); }
  });

  // ── La puerta del MCP ──
  async function conLlave(req, res, next) {
    try {
      const m = /^Bearer\s+(\S+)$/i.exec(req.get('authorization') || '');
      let user = null;
      if (m) {
        const { rows } = await pool.query(
          `UPDATE mcp_oauth_tokens SET usado_en = NOW()
           WHERE token_hash = $1 AND tipo = 'acceso' AND revocado = FALSE AND vence > NOW() RETURNING user_id`,
          [hash(m[1])]
        );
        if (rows[0]) {
          const u = await pool.query('SELECT * FROM users WHERE id = $1', [rows[0].user_id]);
          user = u.rows[0] && u.rows[0].password_hash !== 'NO_LOGIN' ? u.rows[0] : null;
        }
      }
      if (!user) {
        res.set('WWW-Authenticate', `Bearer resource_metadata="${urlBase(req)}/.well-known/oauth-protected-resource"`);
        return res.status(401).json({ error: 'invalid_token', error_description: 'Conectá el conector con tu usuario de la app.' });
      }
      req.mcpUser = user;
      next();
    } catch (err) { next(err); }
  }

  // ⚠ En la laptop de Martín algo intercepta los pedidos locales a una dirección /mcp y rompe la
  // respuesta: fuera de producción se monta además /mcp-local para poder probar (scripts/mcp.e2e.js).
  const rutas = process.env.NODE_ENV === 'production' ? ['/mcp'] : ['/mcp', '/mcp-local'];
  app.post(rutas, conLlave, async (req, res, next) => {
    try {
      const server = crearServidor(req.mcpUser);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on('close', () => { transport.close(); server.close(); });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) { next(err); }
  });
  const sinSesion = (_req, res) => res.status(405).set('Allow', 'POST').json({ error: 'Este servidor MCP no usa sesiones: solo POST.' });
  app.get(rutas, conLlave, sinSesion);
  app.delete(rutas, conLlave, sinSesion);

  // ── Hablar con la API de la app como el usuario conectado ──
  async function api(user, method, path, body) {
    const r = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: {
        cookie: `${cookieName}=${encodeURIComponent(signSession(user.id))}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(60000),
    });
    const txt = await r.text();
    let data;
    try { data = txt ? JSON.parse(txt) : {}; } catch (_) { data = { texto: txt.slice(0, 300) }; }
    if (!r.ok) throw new Error(data.error || `La app respondió ${r.status}.`);
    return data;
  }

  function crearServidor(user) {
    const esAdmin = user.equipo === 'admin';
    const server = new McpServer(
      { name: 'consultoria-digital', version: '1.0.0' },
      {
        instructions:
          `Sistema de gestión de Consultoría Digital. Estás conectado como ${user.nombre || user.username} (equipo ${user.equipo}). ` +
          'Hay cuatro equipos: ventas (leads, con estados contactado → seguimiento → presupuestado → reunion → venta_exitosa), ' +
          'desarrollo y marketing (proyectos de clientes: iniciada → en_proceso → finalizado) y admin. ' +
          'Las tarjetas son los leads y proyectos; los "clientes" de administración son las cuentas que se facturan, con su cuenta corriente. ' +
          'Análisis tiene los números de cada proyecto por mes. Antes de editar, buscá la tarjeta o el cliente para tener su id. ' +
          'Todo lo que cambies queda registrado a nombre de esta persona y se ve en vivo en la app.',
      }
    );
    const call = (method, path, body) => api(user, method, path, body);
    const lectura = { readOnlyHint: true, openWorldHint: false };
    const escritura = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };
    const herramienta = (nombre, def, fn) => server.registerTool(nombre, def, async (args) => {
      try {
        const out = await fn(args || {});
        return { content: [{ type: 'text', text: typeof out === 'string' ? out : JSON.stringify(out, null, 1) }] };
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: 'No se pudo: ' + (err.message || String(err)) }] };
      }
    });

    let cache = null;
    const bootstrap = async (fresco = false) => {
      if (!cache || fresco) cache = await call('GET', '/api/bootstrap');
      return cache;
    };
    const nombreUsuario = (users, id) => {
      const u = users.find((x) => x.id === id);
      return u ? `${u.nombre || ''} ${u.apellido || ''}`.trim() || u.username : id;
    };
    const tarjetaCorta = (c, users) => ({
      id: c.id,
      nombre: c.nf,
      razonSocial: c.rs || undefined,
      equipo: c.equipo,
      estado: c.estado,
      asignados: (c.usuarios || []).map((id) => nombreUsuario(users, id)),
      vence: c.vence ? `${c.vence}${c.venceHora ? ' ' + c.venceHora : ''}` : undefined,
      debe: c.debe === 'si' ? (c.montoDeuda || 'sí') : undefined,
      telefono: c.ntel || undefined,
      checklist: c.checklist && c.checklist.length ? `${c.checklist.filter((i) => i.done).length}/${c.checklist.length} hechas` : undefined,
      ultimoMensajeWhatsapp: fechaIso(c.ultimoMensajeEn) || undefined,
      descripcion: corto(c.c, 160) || undefined,
    });
    const tarjetaCompleta = (c, users) => ({
      id: c.id,
      nombre: c.nf,
      razonSocial: c.rs,
      cuit: c.cuit,
      rubro: c.ca,
      tipoActividad: c.ta,
      telefono: c.ntel,
      telefonoAlternativo: c.t,
      equipo: c.equipo,
      estado: c.estado,
      color: c.color,
      asignados: (c.usuarios || []).map((id) => ({ id, nombre: nombreUsuario(users, id) })),
      creadoPor: nombreUsuario(users, c.creadoPor),
      creadoEn: fechaIso(c.creadoEn),
      vence: c.vence, venceHora: c.venceHora,
      debe: c.debe, montoDeuda: c.montoDeuda,
      pautaUrl: c.pautaUrl || undefined,
      descripcion: c.c,
      checklist: (c.checklist || []).map((i) => ({ id: i.id, texto: i.text, hecho: i.done, enProgreso: i.progress, responsable: i.usuario ? nombreUsuario(users, i.usuario) : undefined })),
      adjuntos: (c.attachments || []).map((a) => a.name || a.nombre).filter(Boolean),
      ultimoMensajeWhatsapp: fechaIso(c.ultimoMensajeEn),
      actividad: (c.descriptionHistory || []).slice(0, 15).map((h) => ({ cuando: fechaIso(h.creadoEn), quien: nombreUsuario(users, h.userId), tipo: h.kind, texto: corto(h.description, 400) })),
    });
    const buscarTarjeta = async (id) => {
      const b = await bootstrap(true);
      const c = b.cards.find((x) => x.id === id) || b.cardsTrash.find((x) => x.id === id);
      if (!c) throw new Error('No encuentro esa tarjeta (o no es de tu equipo).');
      return { c, b };
    };

    // ════════ Lectura ════════
    herramienta('quien_soy', {
      title: 'Quién está conectado',
      description: 'Dice con qué usuario está conectado Claude, su equipo y a qué equipos tiene acceso.',
      annotations: lectura,
    }, async () => {
      const b = await bootstrap();
      return { usuario: b.user, equiposVisibles: b.teams };
    });

    herramienta('panorama', {
      title: 'Panorama general',
      description: 'Foto del momento: cuántas tarjetas hay por equipo y estado, cuántas vencen o están vencidas, y los próximos eventos de la agenda. Buen punto de partida para cualquier pregunta general.',
      annotations: lectura,
    }, async () => {
      const b = await bootstrap(true);
      const hoy = new Date().toISOString().slice(0, 10);
      const porEquipo = {};
      for (const c of b.cards) {
        const e = (porEquipo[c.equipo] ||= { total: 0, porEstado: {}, vencidas: 0, conDeuda: 0 });
        e.total++;
        e.porEstado[c.estado] = (e.porEstado[c.estado] || 0) + 1;
        if (c.vence && c.vence < hoy && !['finalizado', 'venta_exitosa', 'papelera'].includes(c.estado)) e.vencidas++;
        if (c.debe === 'si') e.conDeuda++;
      }
      const proximos = b.events.filter((ev) => ev.fecha >= hoy).sort((x, y) => (x.fecha + x.horaInicio).localeCompare(y.fecha + y.horaInicio)).slice(0, 10)
        .map((ev) => ({ id: ev.id, fecha: ev.fecha, hora: ev.horaInicio, titulo: ev.titulo, equipo: ev.equipo }));
      return { hoy, tarjetasPorEquipo: porEquipo, enPapelera: b.cardsTrash.length, proximosEventos: proximos, clientesAdministracion: esAdmin ? b.clients.length : undefined };
    });

    herramienta('buscar_tarjetas', {
      title: 'Buscar tarjetas',
      description: 'Busca leads y proyectos del tablero. Filtra por texto (nombre, razón social, CUIT, teléfono, descripción), equipo, estado, persona asignada, vencidas o con deuda. Devuelve una lista corta con el id de cada una.',
      inputSchema: {
        texto: z.string().optional().describe('Texto a buscar, sin distinguir mayúsculas.'),
        equipo: z.enum(EQUIPOS).optional(),
        estado: z.enum([...ESTADOS_VENTAS, ...ESTADOS_OTROS]).optional(),
        asignadoA: z.string().optional().describe('Nombre o usuario de la persona asignada.'),
        soloVencidas: z.boolean().optional(),
        soloConDeuda: z.boolean().optional(),
        incluirPapelera: z.boolean().optional(),
        limite: z.number().int().min(1).max(200).optional().describe('Por defecto 50.'),
      },
      annotations: lectura,
    }, async (a) => {
      const b = await bootstrap(true);
      const hoy = new Date().toISOString().slice(0, 10);
      let lista = a.incluirPapelera ? [...b.cards, ...b.cardsTrash] : b.cards;
      const t = (a.texto || '').toLowerCase().trim();
      if (t) lista = lista.filter((c) => [c.nf, c.rs, c.cuit, c.ntel, c.t, c.ca, c.ta, c.c].some((v) => String(v || '').toLowerCase().includes(t)));
      if (a.equipo) lista = lista.filter((c) => c.equipo === a.equipo);
      if (a.estado) lista = lista.filter((c) => c.estado === a.estado);
      if (a.asignadoA) {
        const q = a.asignadoA.toLowerCase();
        const ids = b.users.filter((u) => `${u.nombre} ${u.apellido} ${u.username}`.toLowerCase().includes(q)).map((u) => u.id);
        lista = lista.filter((c) => (c.usuarios || []).some((id) => ids.includes(id)));
      }
      if (a.soloVencidas) lista = lista.filter((c) => c.vence && c.vence < hoy && !['finalizado', 'venta_exitosa', 'papelera'].includes(c.estado));
      if (a.soloConDeuda) lista = lista.filter((c) => c.debe === 'si');
      const total = lista.length;
      return { total, mostradas: Math.min(total, a.limite || 50), tarjetas: lista.slice(0, a.limite || 50).map((c) => tarjetaCorta(c, b.users)) };
    });

    herramienta('ver_tarjeta', {
      title: 'Ver una tarjeta',
      description: 'Todo lo de una tarjeta: datos, descripción, checklist, adjuntos y la actividad reciente (cambios de descripción y de vencimiento).',
      inputSchema: { id: z.string() },
      annotations: lectura,
    }, async ({ id }) => {
      const { c, b } = await buscarTarjeta(id);
      return tarjetaCompleta(c, b.users);
    });

    herramienta('historial_de_cambios', {
      title: 'Historial de cambios',
      description: 'Quién cambió qué y cuándo en las tarjetas (o en los reportes de estadísticas). Se puede filtrar por tarjeta, equipo, acción o texto (nombre de tarjeta o de persona). Trae de a 50; para seguir, pasá el "siguiente" que devuelve.',
      inputSchema: {
        tarjetaId: z.string().optional(),
        equipo: z.enum(EQUIPOS).optional(),
        texto: z.string().optional(),
        accion: z.string().optional().describe('Por ejemplo create, update, delete, restore.'),
        recurso: z.enum(['card', 'estadisticas']).optional(),
        siguiente: z.string().optional(),
      },
      annotations: lectura,
    }, async (a) => {
      const q = new URLSearchParams();
      if (a.tarjetaId) q.set('cardId', a.tarjetaId);
      if (a.equipo) q.set('team', a.equipo);
      if (a.texto) q.set('q', a.texto);
      if (a.accion) q.set('action', a.accion);
      if (a.recurso) q.set('resource', a.recurso);
      if (a.siguiente) q.set('cursor', a.siguiente);
      const r = await call('GET', '/api/card-audit?' + q);
      return { cambios: r.entries.map((e) => ({ cuando: e.occurredAt, quien: e.actor && (e.actor.name || e.actor.username || e.actor.kind), accion: e.action, tarjeta: e.cardName, tarjetaId: e.cardId, cambios: e.changes })), siguiente: r.nextCursor };
    });

    herramienta('agenda', {
      title: 'Agenda',
      description: 'Eventos del cronograma/calendario entre dos fechas (por defecto, de hoy a 14 días). Se puede filtrar por equipo.',
      inputSchema: {
        desde: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        hasta: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
        equipo: z.enum(EQUIPOS).optional(),
      },
      annotations: lectura,
    }, async (a) => {
      const b = await bootstrap(true);
      const desde = a.desde || new Date().toISOString().slice(0, 10);
      const hasta = a.hasta || new Date(Date.now() + 14 * 864e5).toISOString().slice(0, 10);
      const clientes = new Map((b.cards || []).map((c) => [c.id, c.nf]));
      return {
        desde, hasta,
        eventos: b.events.filter((ev) => ev.fecha >= desde && ev.fecha <= hasta && (!a.equipo || ev.equipo === a.equipo))
          .sort((x, y) => (x.fecha + x.horaInicio).localeCompare(y.fecha + y.horaInicio))
          .map((ev) => ({ id: ev.id, fecha: ev.fecha, horaInicio: ev.horaInicio, horaFin: ev.horaFin, titulo: ev.titulo, descripcion: ev.descripcion || undefined, equipo: ev.equipo, cliente: ev.clienteId ? (clientes.get(ev.clienteId) || ev.clienteId) : undefined, creadoPor: nombreUsuario(b.users, ev.creadoPor) })),
      };
    });

    herramienta('equipo_de_trabajo', {
      title: 'Personas del equipo',
      description: 'Las personas de la app que podés ver, con su equipo y su id (sirve para asignar tarjetas).',
      annotations: lectura,
    }, async () => {
      const b = await bootstrap();
      return b.users.map((u) => ({ id: u.id, nombre: `${u.nombre || ''} ${u.apellido || ''}`.trim(), usuario: u.username, equipo: u.equipo }));
    });

    herramienta('ver_notas', {
      title: 'Notas',
      description: 'Las notas de la app: la personal, las de cada equipo y (si sos admin) la de administración.',
      annotations: lectura,
    }, async () => call('GET', '/api/notes'));

    herramienta('ver_registros', {
      title: 'Cronogramas, estadísticas y accesos',
      description: 'Registros por cliente de la sección de trabajo: "cronograma" (publicaciones de marketing), "estadisticas" (reportes mensuales de redes) o "credenciales" (accesos guardados; las contraseñas NUNCA se muestran).',
      inputSchema: { tipo: z.enum(['cronograma', 'estadisticas', 'credenciales']), tarjetaId: z.string().optional() },
      annotations: lectura,
    }, async ({ tipo, tarjetaId }) => {
      const r = await call('GET', '/api/workspace/' + tipo);
      return r.entries.filter((e) => !tarjetaId || e.cardId === tarjetaId);
    });

    herramienta('ver_conversacion_whatsapp', {
      title: 'Conversación de WhatsApp',
      description: 'Los últimos mensajes de WhatsApp con un número (los del lead que figura en la tarjeta). Solo lectura: no manda nada.',
      inputSchema: { telefono: z.string().describe('El número, como figura en la tarjeta.') },
      annotations: lectura,
    }, async ({ telefono }) => {
      const r = await call('GET', '/api/whatsapp/chats/' + encodeURIComponent(telefono.replace(/[^\d@.a-z]/gi, '')) + '/messages');
      const msgs = r.messages || [];
      const ms = (t) => { const n = Number(t) || 0; return n && n < 1e12 ? n * 1000 : n; };
      return { total: msgs.length, ultimos: msgs.slice(-60).map((m) => ({ cuando: fechaIso(ms(m.timestamp)), deNosotros: !!m.fromMe, adjunto: m.media ? (m.media.filename || m.media.type) : undefined, texto: corto(m.body || '', 600) })) };
    });

    if (esAdmin) {
      herramienta('clientes_administracion', {
        title: 'Clientes de administración',
        description: 'Las cuentas que se facturan, con su saldo, estado, mensualidad y día de vencimiento. Se puede buscar por texto.',
        inputSchema: { texto: z.string().optional(), incluirInactivos: z.boolean().optional(), incluirPapelera: z.boolean().optional() },
        annotations: lectura,
      }, async (a) => {
        let lista = (await call('GET', '/api/admin/clients')).clients || [];
        if (a.incluirPapelera) lista = lista.concat(((await call('GET', '/api/admin/clients/trash')).clients || []).map((c) => ({ ...c, enPapelera: true })));
        if (!a.incluirInactivos) lista = lista.filter((c) => c.estadoCliente !== 'inactivo' || c.enPapelera);
        const t = (a.texto || '').toLowerCase().trim();
        if (t) lista = lista.filter((c) => [c.nombreFantasia, c.razonSocial, c.cuit, c.descripcion].some((v) => String(v || '').toLowerCase().includes(t)));
        return { total: lista.length, clientes: lista.map((c) => ({ id: c.id, nombre: c.nombreFantasia, razonSocial: c.razonSocial, cuit: c.cuit, estado: c.estadoCliente, mensualidad: c.mensualidad, diaVencimiento: c.diaVencimiento, pais: c.pais, saldo: c.saldo, enPapelera: c.enPapelera || undefined })) };
      });

      herramienta('ver_cliente', {
        title: 'Ver un cliente y su cuenta corriente',
        description: 'Ficha completa de un cliente de administración y sus movimientos (facturas, pagos y saldos) con el saldo acumulado.',
        inputSchema: { id: z.string() },
        annotations: lectura,
      }, async ({ id }) => {
        const lista = (await call('GET', '/api/admin/clients')).clients || [];
        const cliente = lista.find((c) => c.id === id);
        const movs = await call('GET', `/api/admin/clients/${encodeURIComponent(id)}/movements`);
        return { cliente: cliente || '(no está entre los activos)', ...movs, movements: (movs.movements || []).map((m) => ({ ...m, archivos: (m.archivos || []).map((f) => f.name) })) };
      });

      herramienta('tablero_administracion', {
        title: 'Tablero de administración',
        description: 'Los números de administración: facturado, cobrado, saldos y resumen de cobranzas del período.',
        annotations: lectura,
      }, async () => ({ tablero: await call('GET', '/api/admin/dashboard'), cobranzas: await call('GET', '/api/admin/collections-summary') }));

      herramienta('cobranzas', {
        title: 'Cobranzas',
        description: 'El estado de cobranza de cada cliente: qué se le facturó, qué debe, facturas emitidas y avisos enviados.',
        annotations: lectura,
      }, async () => call('GET', '/api/admin/cobranzas'));

      herramienta('analisis', {
        title: 'Análisis de proyectos',
        description: 'Los números por mes de cada proyecto (mensajes de los bots, turnos, ventas, etc.), por cliente y por categoría (turnería, bots de ventas y atención, cobranzas, sistemas y webs). Filtrá por cliente o categoría para que la respuesta sea más corta.',
        inputSchema: { cliente: z.string().optional().describe('Parte del nombre del cliente.'), categoria: z.string().optional() },
        annotations: lectura,
      }, async (a) => {
        const r = await call('GET', '/api/analisis');
        let clientes = r.clientes || [];
        if (a.cliente) clientes = clientes.filter((c) => String(c.nombre || '').toLowerCase().includes(a.cliente.toLowerCase()));
        if (a.categoria) clientes = clientes.filter((c) => String(c.categoria || '').toLowerCase().includes(a.categoria.toLowerCase()));
        return { actualizadoEn: fechaIso(r.actualizadoEn) || r.actualizadoEn, categorias: r.categorias, metricas: r.metricas, clientes, sinConfigurar: a.cliente || a.categoria ? undefined : r.otras };
      });
    }

    // ════════ Escritura ════════
    const camposTarjeta = {
      nombre: z.string().optional().describe('Nombre (nombre fiscal o del lead).'),
      razonSocial: z.string().optional(),
      cuit: z.string().optional(),
      rubro: z.string().optional().describe('Actividad / rubro.'),
      tipoActividad: z.string().optional().describe('Tipo de actividad (en ventas, el interés del lead).'),
      telefono: z.string().optional(),
      telefonoAlternativo: z.string().optional(),
      descripcion: z.string().optional(),
      estado: z.enum([...ESTADOS_VENTAS, ...ESTADOS_OTROS]).optional().describe('ventas: contactado, seguimiento, presupuestado, reunion, venta_exitosa, papelera. Otros equipos: iniciada, en_proceso, finalizado.'),
      asignados: z.array(z.string()).optional().describe('Ids de las personas asignadas (ver equipo_de_trabajo). Reemplaza la lista.'),
      vence: z.string().optional().describe('AAAA-MM-DD, o vacío para sacarlo.'),
      venceHora: z.string().optional().describe('HH:MM'),
      debe: z.boolean().optional(),
      montoDeuda: z.string().optional(),
      color: z.string().optional(),
      pautaUrl: z.string().optional(),
    };
    const aCuerpo = (a) => {
      const m = { nombre: 'nf', razonSocial: 'rs', cuit: 'cuit', rubro: 'ca', tipoActividad: 'ta', telefono: 'ntel', telefonoAlternativo: 't', descripcion: 'c', estado: 'estado', asignados: 'usuarios', vence: 'vence', venceHora: 'venceHora', montoDeuda: 'montoDeuda', color: 'color', pautaUrl: 'pautaUrl' };
      const out = {};
      for (const [k, v] of Object.entries(m)) if (a[k] !== undefined) out[v] = a[k];
      if (a.debe !== undefined) out.debe = a.debe ? 'si' : 'no';
      return out;
    };
    // Lo que la API espera de una tarjeta existente para no pisar nada.
    const cuerpoActual = (c) => ({
      nf: c.nf, rs: c.rs, cuit: c.cuit, ca: c.ca, ntel: c.ntel, t: c.t, ta: c.ta, c: c.c, color: c.color,
      estado: c.estado, equipo: c.equipo, usuarios: c.usuarios || [], debe: c.debe, montoDeuda: c.montoDeuda,
      vence: c.vence, venceHora: c.venceHora, coverImage: c.coverImage || '', bannerImage: c.bannerImage || '',
      pautaUrl: c.pautaUrl || '', checklist: c.checklist || [], attachments: c.attachments || [],
    });

    herramienta('crear_tarjeta', {
      title: 'Crear tarjeta',
      description: 'Crea un lead (equipo ventas) o un proyecto (desarrollo, marketing, admin) en el tablero.',
      inputSchema: { equipo: z.enum(EQUIPOS), ...camposTarjeta, nombre: z.string().min(1) },
      annotations: escritura,
    }, async (a) => {
      const b = await bootstrap();
      const r = await call('POST', '/api/cards', { ...aCuerpo(a), equipo: a.equipo });
      return { creada: tarjetaCorta(r.card, b.users) };
    });

    herramienta('editar_tarjeta', {
      title: 'Editar tarjeta',
      description: 'Cambia solo los campos que pases de una tarjeta (lo demás queda igual). Sirve también para moverla de estado, reasignarla o cambiarle el vencimiento. Para el checklist usá editar_checklist.',
      inputSchema: { id: z.string(), equipo: z.enum(EQUIPOS).optional().describe('Pasarla a otro equipo.'), ...camposTarjeta },
      annotations: escritura,
    }, async (a) => {
      const { c, b } = await buscarTarjeta(a.id);
      if (c.deletedAt) throw new Error('La tarjeta está en la papelera: restaurala primero.');
      const cuerpo = { ...cuerpoActual(c), ...aCuerpo(a), ...(a.equipo ? { equipo: a.equipo } : {}) };
      const r = await call('PUT', '/api/cards/' + encodeURIComponent(a.id), cuerpo);
      return { actualizada: tarjetaCorta(r.card, b.users) };
    });

    herramienta('editar_checklist', {
      title: 'Editar checklist de una tarjeta',
      description: 'Agrega tareas al checklist de una tarjeta, las marca como hechas / en progreso / pendientes, o las quita. Las tareas se identifican por id o por su texto.',
      inputSchema: {
        id: z.string().describe('Id de la tarjeta.'),
        agregar: z.array(z.object({ texto: z.string().min(1), responsable: z.string().optional().describe('Id de la persona. Si no se pasa, queda el responsable del cliente.') })).optional(),
        marcar: z.array(z.object({ tarea: z.string().describe('Id o texto de la tarea.'), estado: z.enum(['hecha', 'en_progreso', 'pendiente']) })).optional(),
        quitar: z.array(z.string()).optional().describe('Ids o textos de tareas a quitar.'),
      },
      annotations: escritura,
    }, async (a) => {
      const { c, b } = await buscarTarjeta(a.id);
      let lista = (c.checklist || []).map((i) => ({ ...i }));
      const encontrar = (q) => {
        const t = String(q).toLowerCase().trim();
        const i = lista.find((x) => x.id === q) || lista.find((x) => x.text.toLowerCase() === t) || lista.find((x) => x.text.toLowerCase().includes(t));
        if (!i) throw new Error(`No encuentro la tarea "${q}" en el checklist.`);
        return i;
      };
      for (const m of a.marcar || []) { const i = encontrar(m.tarea); i.done = m.estado === 'hecha'; i.progress = m.estado === 'en_progreso'; }
      for (const q of a.quitar || []) { const i = encontrar(q); lista = lista.filter((x) => x !== i); }
      for (const n of a.agregar || []) lista.push({ text: n.texto, done: false, progress: false, usuario: n.responsable || (c.usuarios || [])[0] || c.usuario || null });
      const r = await call('PUT', '/api/cards/' + encodeURIComponent(a.id), { ...cuerpoActual(c), checklist: lista });
      return { checklist: tarjetaCompleta(r.card, b.users).checklist };
    });

    herramienta('mandar_a_papelera', {
      title: 'Mandar tarjeta a la papelera',
      description: 'Manda una tarjeta a la papelera de la app. Se puede recuperar con restaurar_tarjeta (no es un borrado definitivo).',
      inputSchema: { id: z.string() },
      annotations: { ...escritura, destructiveHint: true },
    }, async ({ id }) => { await call('DELETE', '/api/cards/' + encodeURIComponent(id)); return 'Tarjeta en la papelera. Se puede restaurar.'; });

    herramienta('restaurar_tarjeta', {
      title: 'Restaurar tarjeta',
      description: 'Saca una tarjeta de la papelera.',
      inputSchema: { id: z.string() },
      annotations: escritura,
    }, async ({ id }) => { await call('POST', `/api/cards/${encodeURIComponent(id)}/restore`); return 'Tarjeta restaurada.'; });

    const camposEvento = {
      titulo: z.string().optional(),
      descripcion: z.string().optional(),
      fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      horaInicio: z.string().optional().describe('HH:MM'),
      horaFin: z.string().optional().describe('HH:MM'),
      equipo: z.enum(EQUIPOS).optional(),
      tarjetaClienteId: z.string().optional().describe('Id de la tarjeta del cliente relacionado.'),
      color: z.string().optional(),
    };
    const eventoCuerpo = (a, base = {}) => ({
      titulo: a.titulo ?? base.titulo, descripcion: a.descripcion ?? base.descripcion ?? '', fecha: a.fecha ?? base.fecha,
      horaInicio: a.horaInicio ?? base.horaInicio ?? '', horaFin: a.horaFin ?? base.horaFin ?? '', equipo: a.equipo ?? base.equipo,
      clienteId: a.tarjetaClienteId ?? base.clienteId ?? '', color: a.color ?? base.color,
    });

    herramienta('crear_evento', {
      title: 'Crear evento en la agenda',
      description: 'Agrega un evento a la agenda de un equipo (si el equipo tiene Google Calendar conectado, se sincroniza como cualquier evento de la app).',
      inputSchema: { ...camposEvento, titulo: z.string().min(1), fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) },
      annotations: escritura,
    }, async (a) => (await call('POST', '/api/events', eventoCuerpo(a))).event);

    herramienta('editar_evento', {
      title: 'Editar evento',
      description: 'Cambia solo los campos que pases de un evento de la agenda.',
      inputSchema: { id: z.string(), ...camposEvento },
      annotations: escritura,
    }, async (a) => {
      const b = await bootstrap(true);
      const ev = b.events.find((x) => x.id === a.id);
      if (!ev) throw new Error('No encuentro ese evento.');
      return (await call('PATCH', '/api/events/' + encodeURIComponent(a.id), eventoCuerpo(a, ev))).event;
    });

    herramienta('borrar_evento', {
      title: 'Borrar evento',
      description: 'Borra un evento de la agenda.',
      inputSchema: { id: z.string() },
      annotations: { ...escritura, destructiveHint: true },
    }, async ({ id }) => { await call('DELETE', '/api/events/' + encodeURIComponent(id)); return 'Evento borrado.'; });

    herramienta('escribir_nota', {
      title: 'Escribir en una nota',
      description: 'Escribe en una nota de la app. Por defecto AGREGA el texto al final; con reemplazar=true pisa la nota entera.',
      inputSchema: {
        nota: z.enum(['personal', 'team', 'admin']).describe('personal, team (la del equipo) o admin.'),
        equipo: z.enum(EQUIPOS).optional().describe('Solo para nota=team.'),
        texto: z.string().min(1),
        reemplazar: z.boolean().optional(),
      },
      annotations: escritura,
    }, async (a) => {
      let actual = '';
      if (!a.reemplazar) {
        const { notes } = await call('GET', '/api/notes');
        const nota = a.nota === 'team' ? (notes.teams || {})[a.equipo || user.equipo] : notes[a.nota];
        actual = (nota && nota.content) || '';
      }
      const content = a.reemplazar || !actual ? a.texto : `${actual.replace(/\s+$/, '')}\n\n${a.texto}`;
      await call('PUT', '/api/notes/' + a.nota, { content, equipo: a.equipo });
      return a.reemplazar ? 'Nota reemplazada.' : 'Texto agregado a la nota.';
    });

    if (esAdmin) {
      const camposCliente = {
        nombreFantasia: z.string().optional(),
        razonSocial: z.string().optional(),
        cuit: z.string().optional(),
        direccion: z.string().optional(),
        telAdmin: z.string().optional(),
        telDueno: z.string().optional(),
        mail1: z.string().optional(),
        mail2: z.string().optional(),
        vence: z.string().optional().describe('AAAA-MM-DD'),
        estadoCliente: z.enum(['activo', 'inactivo']).optional(),
        mensualidad: z.enum(['activo', 'pasivo']).optional(),
        diaVencimiento: z.number().int().min(0).max(31).optional(),
        metodoEnvio: z.enum(['whatsapp', 'mail', '']).optional(),
        destinatario: z.string().optional(),
        descripcionComprobante: z.string().optional(),
        arcaEmisor: z.enum(['default', 'comydes']).optional(),
        descripcion: z.string().optional(),
        pais: z.enum(['AR', 'PY']).optional(),
      };
      const quitarVacios = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

      herramienta('crear_cliente', {
        title: 'Crear cliente de administración',
        description: 'Da de alta una cuenta para facturar y cobrar.',
        inputSchema: { ...camposCliente, nombreFantasia: z.string().min(1) },
        annotations: escritura,
      }, async (a) => (await call('POST', '/api/admin/clients', quitarVacios(a))).client);

      herramienta('editar_cliente', {
        title: 'Editar cliente de administración',
        description: 'Cambia solo los datos que pases de un cliente (lo demás queda igual).',
        inputSchema: { id: z.string(), ...camposCliente },
        annotations: escritura,
      }, async (a) => {
        const lista = (await call('GET', '/api/admin/clients')).clients || [];
        const actual = lista.find((c) => c.id === a.id);
        if (!actual) throw new Error('No encuentro ese cliente.');
        const { id, ...cambios } = a;
        return (await call('PATCH', '/api/admin/clients/' + encodeURIComponent(id), { ...actual, ...quitarVacios(cambios) })).client;
      });

      herramienta('cargar_movimiento', {
        title: 'Cargar movimiento en la cuenta corriente',
        description: 'Registra en la cuenta corriente de un cliente un cargo (debe: lo que se le factura) o un pago recibido (haber). Solo anota: NO emite factura en ARCA ni le avisa al cliente.',
        inputSchema: {
          clienteId: z.string(),
          fecha: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
          debe: z.number().min(0).optional().describe('Importe a cobrar.'),
          haber: z.number().min(0).optional().describe('Importe cobrado.'),
          medioPago: z.enum(MEDIOS_PAGO).optional(),
          banco: z.string().optional(),
          detalle: z.string().optional(),
          esSaldoInicial: z.boolean().optional(),
          items: z.array(z.object({ detalle: z.string(), importe: z.number().positive() })).optional(),
        },
        annotations: escritura,
      }, async (a) => {
        if (!a.debe && !a.haber) throw new Error('Pasá un importe en debe o en haber.');
        const r = await call('POST', `/api/admin/clients/${encodeURIComponent(a.clienteId)}/movements`, {
          fecha: a.fecha, debe: a.debe || 0, haber: a.haber || 0, medioPago: a.medioPago || '', banco: a.banco || '',
          detalle: a.detalle || '', tipo: a.esSaldoInicial ? 'saldo' : undefined, items: a.items || [], montoFactura: a.debe || 0,
        });
        return { cargado: true, id: r.id };
      });

      herramienta('analisis_cargar_numeros', {
        title: 'Cargar números a mano en Análisis',
        description: 'Carga o corrige los números de un mes de un proyecto en Análisis (para lo que no se cuenta solo). Un valor vacío borra lo cargado a mano. Usá la herramienta analisis para ver los ids de las métricas.',
        inputSchema: {
          tarjetaId: z.string().describe('Id de la tarjeta del proyecto (cardId en analisis).'),
          mes: z.string().regex(/^\d{4}-\d{2}$/).describe('AAAA-MM'),
          valores: z.record(z.string(), z.union([z.number().min(0), z.literal(''), z.null()])).describe('{ idMetrica: número }'),
        },
        annotations: escritura,
      }, async (a) => { await call('PUT', `/api/analisis/${encodeURIComponent(a.tarjetaId)}/manual`, { mes: a.mes, valores: a.valores }); return 'Números guardados.'; });

      herramienta('analisis_textos_resumen', {
        title: 'Textos del resumen ejecutivo',
        description: 'Guarda los textos del resumen ejecutivo en PDF de un cliente. Secciones: portada {titulo, subtitulo}, mirada {titulo, bajada} y listas de {titulo, texto} en partida, entregado, funciona, cronologia (con fecha), mejoras y proximos. Solo cambia las secciones que pases.',
        inputSchema: { tarjetaId: z.string(), contenido: z.record(z.string(), z.any()) },
        annotations: escritura,
      }, async (a) => {
        const r = await call('GET', '/api/analisis');
        const actual = ((r.clientes || []).find((c) => c.cardId === a.tarjetaId) || {}).resumen || {};
        return (await call('PUT', `/api/analisis/${encodeURIComponent(a.tarjetaId)}/resumen`, { ...actual, ...a.contenido })).contenido;
      });

      herramienta('analisis_actualizar', {
        title: 'Actualizar números de Análisis',
        description: 'Vuelve a contar ahora los números de Análisis (de todos o de un proyecto), en vez de esperar el refresco automático.',
        inputSchema: { tarjetaId: z.string().optional() },
        annotations: { ...escritura, idempotentHint: true },
      }, async (a) => call('POST', '/api/analisis/refrescar', a.tarjetaId ? { cardId: a.tarjetaId } : {}));
    }

    return server;
  }
}

module.exports = { schema, register, REDIRECTS_OK };
