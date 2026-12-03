// Nota fiscal de serviço (NFS-e) pelo Focus NFe.
// POST /api/x?a=nf-emitir     { atendimento_id?, nome, doc?, email?, valor, descricao? }
// POST /api/x?a=nf-consultar  { id }
// POST /api/x?a=nf-cancelar   { id, justificativa }
// POST /api/x?a=nf-conectar   { token } ou { remover: true }   (só no modo "conta do salão")
// Todas usam o login de quem está no sistema. O token do Focus NFe nunca volta para o navegador.
const crypto = require('crypto');
const L = require('./_lib');

const HOST = { homologacao: 'https://homologacao.focusnfe.com.br', producao: 'https://api.focusnfe.com.br' };

function tokenPlataforma(amb) {
  return L.env(amb === 'producao' ? 'FOCUS_NFE_TOKEN_PRODUCAO' : 'FOCUS_NFE_TOKEN_HOMOLOGACAO');
}
async function focus(token, amb, metodo, caminho, corpo) {
  const r = await fetch(HOST[amb] + caminho, {
    method: metodo,
    headers: { Authorization: 'Basic ' + Buffer.from(token + ':').toString('base64'), 'Content-Type': 'application/json' },
    body: corpo ? JSON.stringify(corpo) : undefined
  });
  const t = await r.text(); let j = null; try { j = t ? JSON.parse(t) : null; } catch (_) { j = null; }
  return { ok: r.ok, status: r.status, dados: j };
}
function abs(amb, u) { if (!u) return null; u = String(u); return /^https?:\/\//i.test(u) ? u : HOST[amb] + (u[0] === '/' ? '' : '/') + u; }
function erroFocus(r) {
  const d = r.dados || {};
  if (Array.isArray(d.erros) && d.erros[0]) return String(d.erros.map(e => e.mensagem || e.codigo).filter(Boolean).join('; ')).slice(0, 400);
  return String(d.mensagem || d.codigo || ('Erro ' + r.status)).slice(0, 400);
}
function mapa(amb, d) {
  const s = String((d && d.status) || '');
  const o = { status: 'processando', numero: null, link_pdf: null, link_xml: null, erro: null };
  if (s === 'autorizado') { o.status = 'autorizada'; o.numero = d.numero ? String(d.numero) : null; o.link_pdf = abs(amb, d.url_danfse || d.url); o.link_xml = abs(amb, d.caminho_xml_nota_fiscal); }
  else if (s === 'erro_autorizacao') { o.status = 'erro'; o.erro = erroFocus({ dados: d, status: 422 }); }
  else if (s === 'cancelado') { o.status = 'cancelada'; o.numero = d.numero ? String(d.numero) : null; o.link_xml = abs(amb, d.caminho_xml_cancelamento); }
  return o;
}
async function quem(req, res) {
  if (req.method !== 'POST') { res.setHeader('Allow', 'POST'); L.json(res, 405, { erro: 'Método não permitido.' }); return null; }
  if (L.faltandoBase().length) { L.json(res, 503, { erro: 'Servidor ainda não configurado.' }); return null; }
  const auth = String(req.headers.authorization || '');
  if (!/^Bearer\s+\S+/.test(auth)) { L.json(res, 401, { erro: 'Entre no sistema.' }); return null; }
  const base = L.env('SUPABASE_URL').replace(/\/+$/, '');
  try {
    const r = await fetch(base + '/rest/v1/rpc/nf_meu_salao', { method: 'POST', headers: { apikey: L.env('SUPABASE_ANON_KEY'), Authorization: auth, 'Content-Type': 'application/json' }, body: '{}' });
    if (r.status === 401 || r.status === 403) { L.json(res, 401, { erro: 'Sessão expirada. Entre de novo.' }); return null; }
    if (!r.ok) { L.json(res, 502, { erro: 'Não foi possível confirmar quem você é.' }); return null; }
    const t = await r.json();
    if (!L.UUID.test(String(t || ''))) { L.json(res, 403, { erro: 'Você não tem acesso à nota fiscal. Fale com quem administra o salão.' }); return null; }
    return { tenant: t, auth, base };
  } catch (_) { L.json(res, 502, { erro: 'Não foi possível confirmar quem você é.' }); return null; }
}
async function preparar(res, tenant) {
  const p = await L.rpcServico('nf_servico_preparar', { p_tenant: tenant });
  if (p && p.erro) { L.json(res, 409, { erro: p.erro }); return null; }
  const c = p.config, amb = c.ambiente === 'producao' ? 'producao' : 'homologacao';
  const token = c.modo === 'plataforma' ? tokenPlataforma(amb) : String(p.token || '');
  if (!token) { L.json(res, 409, { erro: c.modo === 'plataforma' ? 'A conta do Agendio ainda não está configurada para emitir.' : 'Conecte a chave do Focus NFe antes de emitir.' }); return null; }
  return { c, amb, token };
}
async function minhaNota(q, id) {
  if (!L.UUID.test(String(id || ''))) return null;
  const r = await fetch(q.base + '/rest/v1/notas_fiscais?select=*&id=eq.' + id, { headers: { apikey: L.env('SUPABASE_ANON_KEY'), Authorization: q.auth } });
  if (!r.ok) return null; const l = await r.json(); return Array.isArray(l) ? l[0] || null : null;
}
const soNum = v => String(v || '').replace(/\D/g, '');

async function emitir(req, res) {
  const q = await quem(req, res); if (!q) return;
  const b = await L.corpo(req);
  const nome = String(b.nome || '').trim().slice(0, 120), email = String(b.email || '').trim().slice(0, 120), doc = soNum(b.doc);
  const valor = Math.round(Number(b.valor) * 100) / 100, desc = String(b.descricao || '').trim().slice(0, 500);
  if (nome.length < 2) return L.json(res, 400, { erro: 'Informe o nome de quem recebe a nota.' });
  if (!(valor > 0) || valor > 1000000) return L.json(res, 400, { erro: 'Informe um valor maior que zero.' });
  if (doc && doc.length !== 11 && doc.length !== 14) return L.json(res, 400, { erro: 'CPF tem 11 números e CNPJ tem 14.' });
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return L.json(res, 400, { erro: 'E-mail inválido.' });
  const atend = String(b.atendimento_id || '').slice(0, 64);
  try {
    const p = await preparar(res, q.tenant); if (!p) return;
    const c = p.c, ref = 'ag' + q.tenant.replace(/-/g, '').slice(0, 12) + crypto.randomBytes(8).toString('hex');
    const disc = desc || c.discriminacao;
    const hoje = new Date().toISOString();
    const corpo = {
      data_emissao: hoje,
      prestador: { cnpj: c.cnpj, inscricao_municipal: c.inscricao_municipal || undefined, codigo_municipio: c.codigo_municipio },
      tomador: Object.assign({ razao_social: nome }, doc.length === 14 ? { cnpj: doc } : doc.length === 11 ? { cpf: doc } : {}, email ? { email } : {}),
      servico: {
        aliquota: Number(c.aliquota) || 0, discriminacao: disc, iss_retido: !!c.iss_retido,
        item_lista_servico: c.item_lista_servico || undefined, codigo_tributario_municipio: c.codigo_tributario_municipio || undefined,
        valor_servicos: valor
      }
    };
    if (c.regime === 'mei' || c.regime === 'simples') corpo.optante_simples_nacional = true;
    const base = { tenant: q.tenant, atendimento_id: atend, ref, ambiente: p.amb, tomador_nome: nome, tomador_doc: doc, tomador_email: email, descricao: disc, valor };
    const r = await focus(p.token, p.amb, 'POST', '/v2/nfse?ref=' + ref, corpo);
    if (!r.ok) {
      await L.rpcServico('nf_servico_gravar', Object.assign({}, base, { status: 'erro', erro: erroFocus(r) }));
      return L.json(res, 422, { erro: 'O emissor recusou: ' + erroFocus(r) });
    }
    await L.rpcServico('nf_servico_gravar', Object.assign({}, base, { status: 'processando' }));
    return L.json(res, 200, { ok: true, ref });
  } catch (e) { console.error('nf-emitir:', e.message); return L.json(res, 500, { erro: 'Não foi possível emitir agora.' }); }
}
async function consultar(req, res) {
  const q = await quem(req, res); if (!q) return;
  const b = await L.corpo(req), n = await minhaNota(q, b.id);
  if (!n) return L.json(res, 404, { erro: 'Nota não encontrada.' });
  try {
    const p = await preparar(res, q.tenant); if (!p) return;
    const r = await focus(p.token, n.ambiente === 'producao' ? 'producao' : 'homologacao', 'GET', '/v2/nfse/' + encodeURIComponent(n.ref));
    if (!r.ok) return L.json(res, 502, { erro: 'O emissor não respondeu: ' + erroFocus(r) });
    const m = mapa(n.ambiente, r.dados);
    await L.rpcServico('nf_servico_gravar', { tenant: q.tenant, ref: n.ref, ambiente: n.ambiente, tomador_nome: n.tomador_nome, descricao: n.descricao, valor: n.valor, status: m.status, numero: m.numero, link_pdf: m.link_pdf, link_xml: m.link_xml, erro: m.erro });
    return L.json(res, 200, { ok: true, status: m.status });
  } catch (e) { console.error('nf-consultar:', e.message); return L.json(res, 500, { erro: 'Não foi possível consultar agora.' }); }
}
async function cancelar(req, res) {
  const q = await quem(req, res); if (!q) return;
  const b = await L.corpo(req), n = await minhaNota(q, b.id), just = String(b.justificativa || '').trim();
  if (!n) return L.json(res, 404, { erro: 'Nota não encontrada.' });
  if (n.status !== 'autorizada') return L.json(res, 409, { erro: 'Só dá para cancelar nota autorizada.' });
  if (just.length < 15 || just.length > 255) return L.json(res, 400, { erro: 'Explique o motivo com 15 a 255 letras.' });
  try {
    const p = await preparar(res, q.tenant); if (!p) return;
    const amb = n.ambiente === 'producao' ? 'producao' : 'homologacao';
    const r = await focus(p.token, amb, 'DELETE', '/v2/nfse/' + encodeURIComponent(n.ref), { justificativa: just });
    if (!r.ok) return L.json(res, 422, { erro: 'O emissor recusou: ' + erroFocus(r) });
    const m = mapa(amb, r.dados && r.dados.status ? r.dados : { status: 'cancelado' });
    await L.rpcServico('nf_servico_gravar', { tenant: q.tenant, ref: n.ref, ambiente: n.ambiente, tomador_nome: n.tomador_nome, descricao: n.descricao, valor: n.valor, status: m.status === 'processando' ? 'cancelada' : m.status, erro: null });
    return L.json(res, 200, { ok: true });
  } catch (e) { console.error('nf-cancelar:', e.message); return L.json(res, 500, { erro: 'Não foi possível cancelar agora.' }); }
}
async function conectar(req, res) {
  const q = await quem(req, res); if (!q) return;
  const b = await L.corpo(req);
  try {
    if (b.remover === true) { await L.rpcServico('nf_servico_token', { p_tenant: q.tenant, p_token: '' }); return L.json(res, 200, { ok: true, conectado: false }); }
    const token = String(b.token || '').trim();
    if (!/^[A-Za-z0-9]{16,64}$/.test(token)) return L.json(res, 400, { erro: 'Esse não parece um token do Focus NFe. Copie de novo, sem espaços.' });
    const p = await L.rpcServico('nf_servico_preparar', { p_tenant: q.tenant });
    const amb = p && p.config && p.config.ambiente === 'producao' ? 'producao' : 'homologacao';
    const v = await focus(token, amb, 'GET', '/v2/nfse/ag-teste-conexao');
    if (v.status === 401 || v.status === 403) return L.json(res, 400, { erro: 'O Focus NFe não aceitou esse token para o ambiente de ' + (amb === 'producao' ? 'produção' : 'testes') + '. Confira se copiou o token certo.' });
    if (v.status >= 500 || v.status === 0) return L.json(res, 502, { erro: 'O Focus NFe não respondeu. Tente de novo.' });
    await L.rpcServico('nf_servico_token', { p_tenant: q.tenant, p_token: token });
    return L.json(res, 200, { ok: true, conectado: true });
  } catch (e) { console.error('nf-conectar:', e.message); return L.json(res, 500, { erro: 'Não foi possível salvar.' }); }
}
module.exports = { emitir, consultar, cancelar, conectar };
