// Nota fiscal de serviço (NFS-e) pela Notaas (https://docs.notaas.com.br).
// POST /api/x?a=nf-emitir     { atendimento_id?, nome, doc?, email?, valor, descricao? }
// POST /api/x?a=nf-consultar  { id }
// POST /api/x?a=nf-cancelar   { id, justificativa }
// POST /api/x?a=nf-conectar   { token } ou { remover: true }   (modo "chave do salão")
// POST /api/x?a=nf-ativar     {}                               (modo "conta do Agendio": cria o projeto do salão na Notaas)
// Todas usam o login de quem está no sistema. A chave da Notaas nunca volta para o navegador.
const crypto = require('crypto');
const L = require('./_lib');

const BASE = 'https://platform.notaas.com.br/api/v1';

async function notaas(chave, metodo, caminho, corpo, extra) {
  const h = Object.assign({ 'x-api-key': chave, 'Content-Type': 'application/json' }, extra || {});
  const r = await fetch(BASE + caminho, { method: metodo, headers: h, body: corpo ? JSON.stringify(corpo) : undefined });
  const t = await r.text(); let j = null; try { j = t ? JSON.parse(t) : null; } catch (_) { j = null; }
  return { ok: r.ok, status: r.status, dados: j };
}
function erroN(r) {
  const d = r.dados || {};
  if (Array.isArray(d.errors) && d.errors[0]) return String(d.errors.map(e => e.Descricao || e.message || e.Codigo).filter(Boolean).join('; ')).slice(0, 400);
  if (Array.isArray(d.details) && d.details[0]) return String(d.details.map(e => (e && (e.message || e.msg)) || e).join('; ')).slice(0, 400);
  return String(d.errorMessage || d.message || d.error || d.code || ('Erro ' + r.status)).slice(0, 400);
}
function numeroDe(d) {
  const ch = String(d.chNFSe || '');
  if (ch.length === 50) return ch.substring(23, 36).replace(/^0+/, '') || ch.substring(23, 36);
  return d.numeroNfe ? String(d.numeroNfe).slice(0, 60) : null;
}
function mapa(d) {
  const s = String((d && d.status) || ''), o = { status: 'processando', numero: null, link_pdf: null, link_xml: null, erro: null };
  if (s === 'issued' || s === 'validated') {
    o.status = 'autorizada'; o.numero = numeroDe(d); o.link_pdf = d.pdfUrl || null; o.link_xml = d.xmlUrl || null;
    if (d.cancelOutcome === 'rejected') o.erro = 'O cancelamento foi recusado pela prefeitura.';
    else if (d.cancelOutcome === 'pending_analysis') o.erro = 'Cancelamento em análise pela prefeitura.';
  } else if (s === 'error') { o.status = 'erro'; o.erro = erroN({ dados: d, status: 422 }); }
  else if (s === 'cancelled') { o.status = 'cancelada'; o.numero = numeroDe(d); o.link_xml = d.xmlUrl || null; }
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
  return p;
}
async function comChave(res, tenant) {
  const p = await preparar(res, tenant); if (!p) return null;
  if (!p.token) { L.json(res, 409, { erro: p.config.modo === 'plataforma' ? 'Toque em "Ativar emissão" antes de emitir.' : 'Conecte a chave da Notaas antes de emitir.' }); return null; }
  return p;
}
async function minhaNota(q, id) {
  if (!L.UUID.test(String(id || ''))) return null;
  const r = await fetch(q.base + '/rest/v1/notas_fiscais?select=*&id=eq.' + id, { headers: { apikey: L.env('SUPABASE_ANON_KEY'), Authorization: q.auth } });
  if (!r.ok) return null; const l = await r.json(); return Array.isArray(l) ? l[0] || null : null;
}
const soNum = v => String(v || '').replace(/\D/g, '');
const AMB = c => (c.ambiente === 'producao' ? 'producao' : 'homologacao');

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
    const p = await comChave(res, q.tenant); if (!p) return;
    if (p.config.modo === 'plataforma' && p.bloquear && p.incluidas > 0 && p.uso >= p.incluidas && p.config.ambiente === 'producao') return L.json(res, 409, { erro: 'Você chegou ao limite de ' + p.incluidas + ' notas deste mês no seu plano. Fale com o suporte para ampliar.' });
    const c = p.config, disc = desc || c.discriminacao, amb = AMB(c), idem = 'ag-' + crypto.randomBytes(12).toString('hex');
    const servico = { descricao: disc, localPrestacao: c.codigo_municipio };
    if (/^\d{6}$/.test(c.item_lista_servico || '')) servico.codigo = c.item_lista_servico;
    if (/^\d{3}$/.test(c.codigo_tributario_municipio || '')) servico.codigoTributacaoMunicipal = c.codigo_tributario_municipio;
    const corpo = {
      referencia: idem,
      tomador: doc ? Object.assign({ nome }, doc.length === 14 ? { cnpj: doc } : { cpf: doc }, email ? { email } : {}) : { },
      servico,
      valores: { total: valor, aliquotaIss: Number(c.aliquota) || 0, issRetido: !!c.iss_retido },
      competencia: new Date().toLocaleDateString('en-CA', { timeZone: 'America/Sao_Paulo' }).slice(0, 7)
    };
    if (!doc && (nome || email)) corpo.tomador = {}; // sem documento a Notaas trata como consumidor (a nota não leva o nome)
    const base = { tenant: q.tenant, atendimento_id: atend, ambiente: amb, tomador_nome: nome, tomador_doc: doc, tomador_email: email, descricao: disc, valor };
    const r = await notaas(p.token, 'POST', '/emitir', corpo, { 'Idempotency-Key': idem });
    if (!r.ok || !r.dados || !r.dados.invoiceId) {
      const m = erroN(r);
      await L.rpcServico('nf_servico_gravar', Object.assign({}, base, { ref: idem, status: 'erro', erro: m }));
      if (r.status === 401 || r.status === 403) return L.json(res, 422, { erro: 'A Notaas não aceitou a chave. Conecte a chave de novo.' });
      if (r.status === 402) return L.json(res, 422, { erro: 'O plano da Notaas não permite emitir em produção ou chegou ao limite de notas.' });
      return L.json(res, 422, { erro: 'A Notaas recusou: ' + m });
    }
    await L.rpcServico('nf_servico_gravar', Object.assign({}, base, { ref: String(r.dados.invoiceId), status: 'processando' }));
    return L.json(res, 200, { ok: true });
  } catch (e) { console.error('nf-emitir:', e.message); return L.json(res, 500, { erro: 'Não foi possível emitir agora.' }); }
}
async function consultar(req, res) {
  const q = await quem(req, res); if (!q) return;
  const b = await L.corpo(req), n = await minhaNota(q, b.id);
  if (!n) return L.json(res, 404, { erro: 'Nota não encontrada.' });
  try {
    const p = await comChave(res, q.tenant); if (!p) return;
    const r = await notaas(p.token, 'GET', '/invoices/' + encodeURIComponent(n.ref) + '/status');
    if (!r.ok) return L.json(res, 502, { erro: 'A Notaas não respondeu: ' + erroN(r) });
    const m = mapa(r.dados);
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
    const p = await comChave(res, q.tenant); if (!p) return;
    const r = await notaas(p.token, 'POST', '/cancelar', { invoiceId: n.ref, motivo: just });
    if (!r.ok) return L.json(res, 422, { erro: 'A Notaas recusou: ' + erroN(r) });
    await L.rpcServico('nf_servico_gravar', { tenant: q.tenant, ref: n.ref, ambiente: n.ambiente, tomador_nome: n.tomador_nome, descricao: n.descricao, valor: n.valor, status: 'processando', erro: 'Cancelamento enviado. Toque em Atualizar em instantes.' });
    return L.json(res, 200, { ok: true });
  } catch (e) { console.error('nf-cancelar:', e.message); return L.json(res, 500, { erro: 'Não foi possível cancelar agora.' }); }
}
async function conectar(req, res) {
  const q = await quem(req, res); if (!q) return;
  const b = await L.corpo(req);
  try {
    if (b.remover === true) { await L.rpcServico('nf_servico_token', { p_tenant: q.tenant, p_token: '' }); return L.json(res, 200, { ok: true, conectado: false }); }
    const token = String(b.token || '').trim();
    if (!/^ntaas_[A-Za-z0-9_-]{10,200}$/.test(token) || /^ntaas_org_/.test(token)) return L.json(res, 400, { erro: 'Esse não parece a chave de um projeto da Notaas. Ela começa com ntaas_. Copie de novo, sem espaços.' });
    // dryRun valida a chave sem emitir nota nem gastar cota
    const v = await notaas(token, 'POST', '/emitir?dryRun=true', { servico: { descricao: 'Teste de conexão' }, valores: { total: 1, aliquotaIss: 2 } });
    if (v.status === 401 || v.status === 403) return L.json(res, 400, { erro: 'A Notaas não aceitou essa chave. Confira se copiou a chave do projeto certo.' });
    if (v.status >= 500 || v.status === 0) return L.json(res, 502, { erro: 'A Notaas não respondeu. Tente de novo.' });
    await L.rpcServico('nf_servico_token', { p_tenant: q.tenant, p_token: token });
    return L.json(res, 200, { ok: true, conectado: true });
  } catch (e) { console.error('nf-conectar:', e.message); return L.json(res, 500, { erro: 'Não foi possível salvar.' }); }
}
// Modo "conta do Agendio": cria (ou atualiza) o projeto do salão na Notaas e guarda a chave dele.
async function ativar(req, res) {
  const q = await quem(req, res); if (!q) return;
  const org = L.env('NOTAAS_ORG_TOKEN');
  if (!org) return L.json(res, 503, { erro: 'A conta do Agendio na Notaas ainda não foi configurada (falta NOTAAS_ORG_TOKEN na Vercel).' });
  try {
    const p = await preparar(res, q.tenant); if (!p) return;
    const c = p.config, s = p.salao || {};
    if (c.modo !== 'plataforma') return L.json(res, 409, { erro: 'Escolha "Pela conta do Agendio" em Dados fiscais.' });
    const reg = { mei: '2', simples: '3', presumido: '1', real: '1' }[c.regime] || '3';
    const amb = c.ambiente === 'producao' ? 1 : 2;
    let id = p.projeto_id || '', chave = p.token || '';
    if (!id) {
      const cr = await notaas(org, 'POST', '/org/projects', {
        name: String(s.nome || 'Salão').slice(0, 80), cnpj: c.cnpj, razaoSocial: String(s.razao_social || s.nome || 'Salão').slice(0, 120),
        inscricaoMunicipal: c.inscricao_municipal || undefined, regimeTributario: reg, codigoMunicipio: c.codigo_municipio, ambiente: amb,
        email: s.email || undefined,
        endereco: s.logradouro && s.cep ? { logradouro: s.logradouro, numero: s.numero || 'S/N', complemento: s.complemento || undefined, bairro: s.bairro || undefined, cidade: s.cidade || undefined, uf: s.uf || undefined, cep: soNum(s.cep) } : undefined
      });
      if (cr.status === 409) return L.json(res, 409, { erro: 'Esse CNPJ já está cadastrado na conta do Agendio na Notaas. Fale com o suporte.' });
      if (cr.status === 402 || cr.status === 403) return L.json(res, 409, { erro: 'O plano do Agendio na Notaas chegou ao limite de CNPJs. Fale com o suporte.' });
      if (!cr.ok || !cr.dados || !cr.dados.id) return L.json(res, 422, { erro: 'A Notaas recusou o cadastro: ' + erroN(cr) });
      id = String(cr.dados.id);
      await L.rpcServico('nf_servico_projeto', { p_tenant: q.tenant, p_projeto: id }).catch(() => {});
    } else {
      const up = await notaas(org, 'PATCH', '/org/projects/' + encodeURIComponent(id), { ambiente: amb, regimeTributario: reg, codigoMunicipio: c.codigo_municipio, inscricaoMunicipal: c.inscricao_municipal || null });
      if (!up.ok) return L.json(res, 422, { erro: 'A Notaas recusou a atualização: ' + erroN(up) });
    }
    if (!chave) {
      const k = await notaas(org, 'POST', '/org/projects/' + encodeURIComponent(id) + '/api-keys', { name: 'Agendio' });
      if (!k.ok || !k.dados || !k.dados.key) return L.json(res, 422, { erro: 'Não foi possível gerar a chave do salão: ' + erroN(k) });
      chave = String(k.dados.key);
      await L.rpcServico('nf_servico_token', { p_tenant: q.tenant, p_token: chave, p_projeto: id });
    }
    let certificado = false, url = '';
    const ce = await notaas(org, 'GET', '/org/projects/' + encodeURIComponent(id) + '/certificate');
    certificado = !!(ce.ok && ce.dados && ce.dados.hasActiveCertificate);
    if (!certificado) {
      const us = await notaas(org, 'POST', '/org/projects/' + encodeURIComponent(id) + '/certificate/upload-session', {});
      const u = us.ok && us.dados && (us.dados.uploadSessionUrl || '');
      if (/^https:\/\//.test(u || '')) url = u;
    }
    return L.json(res, 200, { ok: true, certificado, url });
  } catch (e) { console.error('nf-ativar:', e.message); return L.json(res, 500, { erro: 'Não foi possível ativar agora.' }); }
}
module.exports = { emitir, consultar, cancelar, conectar, ativar };
