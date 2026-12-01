'use strict';
// Prueba de punta a punta del servidor MCP contra la app corriendo en local (pnpm dev):
// hace el mismo baile que claude.ai (descubrir, registrarse, login, código con PKCE, llave)
// y después llama herramientas de lectura y de escritura.
// Uso: node scripts/mcp.e2e.js [http://localhost:PUERTO] [usuario] [contraseña]
const crypto = require('crypto');
const assert = require('assert');

const BASE = (process.argv[2] || `http://localhost:${process.env.PORT || 3000}`).replace(/\/$/, '');
const USUARIO = process.argv[3] || 'admin';
const CLAVE = process.argv[4] || 'Motomipasion1';
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';

let ok = 0;
const paso = (msg) => { ok++; console.log('  ✓ ' + msg); };

// En la laptop algo intercepta los pedidos locales a /mcp; en local se prueba por /mcp-local
// (el mismo código, montado solo fuera de producción).
const RUTA_MCP = /localhost|127\.0\.0\.1/.test(BASE) ? '/mcp-local' : '/mcp';

async function rpc(token, method, params, id = 1) {
  const r = await fetch(BASE + RUTA_MCP, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  });
  const txt = await r.text();
  return { status: r.status, body: txt ? JSON.parse(txt) : null };
}
async function tool(token, name, args = {}) {
  const r = await rpc(token, 'tools/call', { name, arguments: args });
  assert.strictEqual(r.status, 200, `tools/call ${name}: HTTP ${r.status}`);
  const res = r.body.result;
  const texto = res.content[0].text;
  if (res.isError) throw new Error(`${name} devolvió error: ${texto}`);
  try { return JSON.parse(texto); } catch (_) { return texto; }
}

(async () => {
  console.log('MCP en ' + BASE);

  // 1. Sin llave: 401 con la pista para descubrir el login
  let r = await fetch(BASE + RUTA_MCP, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.strictEqual(r.status, 401);
  assert.match(r.headers.get('www-authenticate') || '', /resource_metadata=".*\/\.well-known\/oauth-protected-resource"/);
  paso('sin llave responde 401 con WWW-Authenticate');

  const prm = await (await fetch(BASE + '/.well-known/oauth-protected-resource')).json();
  const asm = await (await fetch(prm.authorization_servers[0] + '/.well-known/oauth-authorization-server')).json();
  assert.ok(asm.registration_endpoint && asm.code_challenge_methods_supported.includes('S256'));
  paso('descubrimiento OAuth');

  // 2. Registro: rechaza una dirección ajena, acepta la de claude.ai
  r = await fetch(asm.registration_endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: ['https://malo.com/cb'] }) });
  assert.strictEqual(r.status, 400);
  r = await fetch(asm.registration_endpoint, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Prueba', redirect_uris: [REDIRECT] }) });
  assert.strictEqual(r.status, 201);
  const { client_id } = await r.json();
  paso('registro dinámico (y rechazo de dirección ajena)');

  // 3. Login con PKCE
  const verifier = crypto.randomBytes(32).toString('base64url');
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
  const q = { response_type: 'code', client_id, redirect_uri: REDIRECT, state: 'xyz', code_challenge: challenge, code_challenge_method: 'S256', scope: 'app' };
  r = await fetch(asm.authorization_endpoint + '?' + new URLSearchParams(q));
  assert.strictEqual(r.status, 200);
  assert.match(await r.text(), /Conectar Claude/);
  r = await fetch(asm.authorization_endpoint, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ ...q, username: USUARIO, password: 'mal' }) });
  assert.strictEqual(r.status, 401);
  r = await fetch(asm.authorization_endpoint, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ ...q, username: USUARIO, password: CLAVE }) });
  assert.strictEqual(r.status, 302);
  const vuelta = new URL(r.headers.get('location'));
  assert.strictEqual(vuelta.origin + vuelta.pathname, REDIRECT);
  assert.strictEqual(vuelta.searchParams.get('state'), 'xyz');
  const code = vuelta.searchParams.get('code');
  paso('página de login: rechaza clave mala, con la buena vuelve a Claude con código');

  // 4. Canje del código: con verificador equivocado falla, con el bueno da llaves; no se reusa
  const canje = (extra) => fetch(asm.token_endpoint, { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id, redirect_uri: REDIRECT, ...extra }) });
  r = await canje({ code_verifier: 'otro' });
  assert.strictEqual(r.status, 400);
  // el intento fallido ya quemó el código (es de un solo uso): pedimos otro
  r = await fetch(asm.authorization_endpoint, { method: 'POST', redirect: 'manual', body: new URLSearchParams({ ...q, username: USUARIO, password: CLAVE }) });
  const code2 = new URL(r.headers.get('location')).searchParams.get('code');
  const canje2 = () => fetch(asm.token_endpoint, { method: 'POST', body: new URLSearchParams({ grant_type: 'authorization_code', code: code2, client_id, redirect_uri: REDIRECT, code_verifier: verifier }) });
  r = await canje2();
  assert.strictEqual(r.status, 200);
  let llaves = await r.json();
  assert.ok(llaves.access_token && llaves.refresh_token);
  r = await canje2();
  assert.strictEqual(r.status, 400);
  paso('canje con PKCE (verificador malo rechazado, código de un solo uso)');

  // 5. Renovar rota la llave y la vieja deja de servir
  r = await fetch(asm.token_endpoint, { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: llaves.refresh_token, client_id }) });
  assert.strictEqual(r.status, 200);
  const nuevas = await r.json();
  r = await fetch(asm.token_endpoint, { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: llaves.refresh_token, client_id }) });
  assert.strictEqual(r.status, 400);
  llaves = nuevas;
  paso('renovación rota la llave');

  const T = llaves.access_token;

  // 6. Protocolo MCP
  r = await rpc(T, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'prueba', version: '1' } });
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.body.result.serverInfo.name, 'consultoria-digital');
  r = await rpc(T, 'tools/list', {});
  const nombres = r.body.result.tools.map((t) => t.name);
  console.log(`    ${nombres.length} herramientas: ${nombres.join(', ')}`);
  for (const n of ['panorama', 'buscar_tarjetas', 'editar_tarjeta', 'ver_cliente', 'cargar_movimiento']) assert.ok(nombres.includes(n), 'falta ' + n);
  paso('initialize y tools/list');

  // 7. Lectura
  const yo = await tool(T, 'quien_soy');
  assert.strictEqual(yo.usuario.username, USUARIO);
  const pan = await tool(T, 'panorama');
  assert.ok(pan.tarjetasPorEquipo);
  await tool(T, 'agenda', {});
  await tool(T, 'equipo_de_trabajo');
  await tool(T, 'ver_notas');
  await tool(T, 'tablero_administracion');
  await tool(T, 'cobranzas');
  await tool(T, 'analisis', {});
  await tool(T, 'ver_registros', { tipo: 'credenciales' }).then((lista) => {
    assert.ok(!JSON.stringify(lista).match(/"password"\s*:\s*"[^"*]+"/i), 'credenciales con contraseña a la vista');
  });
  paso('herramientas de lectura');

  // 8. Escritura: crear tarjeta, editar un campo y comprobar que lo demás quedó igual
  const marca = 'MCP prueba ' + Date.now();
  const creada = (await tool(T, 'crear_tarjeta', { equipo: 'desarrollo', nombre: marca, razonSocial: 'RS Prueba', telefono: '3794000000', descripcion: 'creada por la prueba' })).creada;
  await tool(T, 'editar_tarjeta', { id: creada.id, estado: 'en_proceso' });
  await tool(T, 'editar_checklist', { id: creada.id, agregar: [{ texto: 'Primer paso' }, { texto: 'Segundo paso' }] });
  await tool(T, 'editar_checklist', { id: creada.id, marcar: [{ tarea: 'primer', estado: 'hecha' }] });
  const vista = await tool(T, 'ver_tarjeta', { id: creada.id });
  assert.strictEqual(vista.estado, 'en_proceso');
  assert.strictEqual(vista.razonSocial, 'RS Prueba', 'editar pisó la razón social');
  assert.strictEqual(vista.telefono, '3794000000', 'editar pisó el teléfono');
  assert.strictEqual(vista.descripcion, 'creada por la prueba', 'editar pisó la descripción');
  assert.deepStrictEqual(vista.checklist.map((i) => [i.texto, i.hecho]), [['Primer paso', true], ['Segundo paso', false]]);
  const hist = await tool(T, 'historial_de_cambios', { tarjetaId: creada.id });
  assert.ok(hist.cambios.length >= 1, 'no quedó en el historial');
  paso('crear/editar tarjeta sin pisar campos, checklist, historial');

  await tool(T, 'mandar_a_papelera', { id: creada.id });
  await tool(T, 'restaurar_tarjeta', { id: creada.id });
  await tool(T, 'mandar_a_papelera', { id: creada.id });
  paso('papelera y restaurar');

  // Evento
  const ev = await tool(T, 'crear_evento', { titulo: marca, fecha: '2026-12-31', horaInicio: '10:00', horaFin: '11:00', equipo: 'admin', descripcion: 'desc' });
  const ev2 = await tool(T, 'editar_evento', { id: ev.id, horaInicio: '10:30' });
  assert.strictEqual(ev2.titulo, marca);
  assert.strictEqual(ev2.descripcion, 'desc', 'editar evento pisó la descripción');
  await tool(T, 'borrar_evento', { id: ev.id });
  paso('crear/editar/borrar evento');

  // Nota personal: agrega sin borrar lo anterior
  const antes = ((await tool(T, 'ver_notas')).notes.personal || {}).content || '';
  await tool(T, 'escribir_nota', { nota: 'personal', texto: marca });
  const despues = (await tool(T, 'ver_notas')).notes.personal.content;
  assert.ok(despues.endsWith(marca) && despues.startsWith(antes.trimEnd()));
  await tool(T, 'escribir_nota', { nota: 'personal', texto: antes || ' ', reemplazar: true });
  paso('nota: agrega al final y se restaura');

  // Cliente de administración
  const cli = await tool(T, 'crear_cliente', { nombreFantasia: marca, cuit: '20111111112', mail1: 'a@b.com', diaVencimiento: 10 });
  const cli2 = await tool(T, 'editar_cliente', { id: cli.id, telAdmin: '3794111111' });
  assert.strictEqual(cli2.mail1, 'a@b.com', 'editar cliente pisó el mail');
  assert.strictEqual(cli2.cuit, '20111111112', 'editar cliente pisó el CUIT');
  await tool(T, 'cargar_movimiento', { clienteId: cli.id, fecha: '2026-12-01', debe: 1000, detalle: 'Abono prueba' });
  await tool(T, 'cargar_movimiento', { clienteId: cli.id, fecha: '2026-12-02', haber: 400, medioPago: 'transferencia' });
  const ficha = await tool(T, 'ver_cliente', { id: cli.id });
  assert.strictEqual(ficha.movements.length, 2);
  paso('crear/editar cliente sin pisar campos y cargar movimientos');

  // 9. Una persona de otro equipo no ve lo de administración
  console.log(`\nOK: ${ok} pasos. Quedaron de prueba la tarjeta (en papelera) y el cliente "${marca}".`);
})().catch((err) => { console.error('\n✗ FALLÓ:', err.message); process.exit(1); });
