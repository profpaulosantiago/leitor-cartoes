// Servidor intermediário entre o app "Leitor de Cartões-Resposta" e o Q-Acadêmico do IFCE.
//
// O navegador do celular não pode falar direto com o Q-Acadêmico (o site não autoriza
// outras origens). Este Worker repassa os pedidos do app e devolve só o necessário.
//
// Princípios:
//  - Não grava nada: nem senha, nem cookies, nem dados de estudantes. Não há registros
//    (logs) do conteúdo das requisições.
//  - Só fala com o Q-Acadêmico do IFCE (endereço fixo abaixo).
//  - Só aceita chamadas vindas das origens listadas em ORIGENS_PERMITIDAS.
//  - Nunca grava notas sem o pedido explícito "/lancar" do app, que só o envia depois da
//    confirmação do professor; depois de gravar, relê a página e confere nota por nota.
//  - Só cria avaliação com o pedido explícito "/criarAvaliacao", também confirmado pelo professor;
//    se já houver uma com a mesma descrição na etapa, usa a existente.

const BASE = 'https://antigo.qacademico.ifce.edu.br';
const RAIZ = BASE + '/qacademico';
const ORIGENS_PERMITIDAS = [
  'https://profpaulosantiago.github.io',
];
const VERSAO = '1.1.0';

// ===========================================================================
// Utilidades de HTML (o Q-Acadêmico é ASP clássico; leitura por padrões simples)
// ===========================================================================
const ENTIDADES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  aacute: 'á', eacute: 'é', iacute: 'í', oacute: 'ó', uacute: 'ú',
  Aacute: 'Á', Eacute: 'É', Iacute: 'Í', Oacute: 'Ó', Uacute: 'Ú',
  agrave: 'à', Agrave: 'À', acirc: 'â', ecirc: 'ê', ocirc: 'ô',
  Acirc: 'Â', Ecirc: 'Ê', Ocirc: 'Ô', atilde: 'ã', otilde: 'õ',
  Atilde: 'Ã', Otilde: 'Õ', ccedil: 'ç', Ccedil: 'Ç', uuml: 'ü', Uuml: 'Ü',
  ordf: 'ª', ordm: 'º', deg: '°',
};

function decodificarEntidades(s) {
  return String(s || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    }
    return Object.prototype.hasOwnProperty.call(ENTIDADES, e) ? ENTIDADES[e] : m;
  });
}

function textoDe(html) {
  return decodificarEntidades(String(html || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

// Atributos de uma tag: <input name="X" value='Y' checked> → { name: 'X', value: 'Y', checked: '' }
function atributos(tag) {
  const out = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g;
  const corpo = tag.replace(/^<\s*[a-zA-Z0-9]+/, '').replace(/\/?>$/, '');
  let m;
  while ((m = re.exec(corpo))) {
    const nome = m[1].toLowerCase();
    const valor = m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4] !== undefined ? m[4] : '';
    out[nome] = decodificarEntidades(valor);
  }
  return out;
}

// Divide o HTML em linhas de tabela: cada pedaço vai de um <tr ...> até o próximo <tr.
function pedacosTr(html) {
  return String(html).split(/<tr\b/i).slice(1).map((p) => '<tr' + p);
}

// Células de uma linha (do <td ...> até o próximo <td ou fim da linha).
function celulas(trHtml) {
  const fimLinha = trHtml.search(/<\/tr>/i);
  const linha = fimLinha >= 0 ? trHtml.slice(0, fimLinha) : trHtml;
  return linha.split(/<t[dh]\b/i).slice(1).map((c) => '<td' + c);
}

function classificarPagina(html) {
  if (!html) return 'login';
  if (/name\s*=\s*["']?(LOGIN|SENHA)["'\s>]/i.test(html) || /id\s*=\s*["']?txtLogin/i.test(html)) return 'login';
  const texto = textoDe(html);
  if (/Acesso\s+Negado/i.test(texto) && /efetue\s+seu\s+login/i.test(texto)) return 'acesso_negado';
  if (/P[áa]gina\s+Inexistente\s+ou\s+acesso\s+negado/i.test(texto)) return 'inexistente';
  return 'conteudo';
}

// ===========================================================================
// Leitores de páginas
// ===========================================================================

// Opções de um <select name="...">.
function opcoesSelect(html, nome) {
  const re = new RegExp('<select[^>]*name\\s*=\\s*["\']?' + nome + '["\'\\s>][\\s\\S]*?</select>', 'i');
  const m = String(html).match(re);
  if (!m) return { opcoes: [], selecionada: null };
  const opcoes = [];
  let selecionada = null;
  const reOp = /<option\b([^>]*)>([\s\S]*?)(?=<option\b|<\/select>)/gi;
  let o;
  while ((o = reOp.exec(m[0]))) {
    const at = atributos('<option ' + o[1] + '>');
    const valor = at.value !== undefined ? at.value : textoDe(o[2]);
    if (!valor) continue;
    opcoes.push({ valor, rotulo: textoDe(o[2]) || valor });
    if (Object.prototype.hasOwnProperty.call(at, 'selected')) selecionada = valor;
  }
  if (!selecionada && opcoes.length) selecionada = opcoes[opcoes.length - 1].valor;
  return { opcoes, selecionada };
}

// Página "Meus Diários" (t=3061).
function lerDiarios(html) {
  const anos = opcoesSelect(html, 'CMBANO');
  const periodos = opcoesSelect(html, 'CMBPERIODO');
  const diarios = [];
  // Cada diário começa numa linha <tr class="conteudoTexto"> e vai até a próxima.
  const blocos = String(html).split(/<tr[^>]*class\s*=\s*["']?conteudoTexto["'\s>]/i).slice(1);
  blocos.forEach((bloco) => {
    // 1ª célula: código do diário (pode vir dentro de <strong>, <a>, <font>…).
    const fimCelula = bloco.search(/<\/td>/i);
    if (fimCelula < 0) return;
    const codigo = textoDe(bloco.slice(0, fimCelula)).replace(/\D/g, '');
    if (!/^\d{4,}$/.test(codigo)) return;
    if (diarios.some((d) => d.codigo === codigo)) return;
    // Disciplina: o primeiro <strong> depois da 1ª célula que não seja só número.
    let disciplina = '';
    const reStrong = /<strong[^>]*>([\s\S]*?)<\/strong>/gi;
    reStrong.lastIndex = fimCelula;
    let st;
    while ((st = reStrong.exec(bloco))) {
      const t = textoDe(st[1]);
      if (t && !/^\d+$/.test(t)) { disciplina = t; break; }
    }
    disciplina = disciplina.replace(/\s*\(\d+H\/\d+HA?\)\s*$/i, '');
    const sep = disciplina.indexOf(' - ');          // "15.100.18 - Física I" → "Física I"
    if (sep > 0) disciplina = disciplina.slice(sep + 3).trim();
    const campo = (rotulo) => {
      const r = new RegExp(rotulo + '\\s*:?\\s*</th>\\s*<td[^>]*>([\\s\\S]*?)</td>', 'i');
      const mm = bloco.match(r);
      return mm ? textoDe(mm[1]) : '';
    };
    const etapas = [];
    const reEt = /t=3068&(?:amp;)?COD_PAUTA=(\d+)&(?:amp;)?ETAPA=(\d+)&(?:amp;)?N_ETAPA=([A-Z0-9]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
    let e;
    while ((e = reEt.exec(bloco))) {
      if (e[1] !== codigo) continue;
      if (etapas.some((x) => x.nEtapa === e[3])) continue;
      etapas.push({ rotulo: textoDe(e[4]) || e[3], etapa: e[2], nEtapa: e[3] });
    }
    diarios.push({
      codigo,
      disciplina,
      curso: campo('Curso'),
      turma: campo('Turma'),
      turno: campo('Turno'),
      etapas,
    });
  });
  return {
    anos: anos.opcoes.map((o) => o.valor),
    periodos: periodos.opcoes.map((o) => o.valor),
    ano: anos.selecionada,
    periodo: periodos.selecionada,
    diarios,
  };
}

// Página de avaliações de uma etapa (t=3068 sem ACAO).
function lerAvaliacoes(html) {
  const avaliacoes = [];
  pedacosTr(html).forEach((tr) => {
    const m = tr.match(/ACAO=LANCAR&(?:amp;)?COD_PAUTA=(\d+)&(?:amp;)?COD_AVALIACAO=(\d+)/i);
    if (!m) return;
    const cods = tr.match(/COD_AVALIACAO=(\d+)/gi) || [];
    if (new Set(cods).size !== 1) return; // pedaço com mais de uma avaliação: não é uma linha simples
    const tds = celulas(tr).map(textoDe);
    if (avaliacoes.some((a) => a.codigo === m[2])) return;
    avaliacoes.push({
      codigo: m[2],
      descricao: tds[0] || '',
      peso: tds[1] || '',
      notaMaxima: tds[2] || '',
      data: tds[3] || '',
    });
  });
  return avaliacoes;
}

// Formulário frmSalvar da página "Lançar Notas" (t=3068&ACAO=LANCAR).
function lerFormularioNotas(html) {
  const mForm = String(html).match(/<form\b[^>]*name\s*=\s*["']?frmSalvar["'\s>][\s\S]*?<\/form>/i);
  if (!mForm) return null;
  const formHtml = mForm[0];
  const formTag = formHtml.match(/<form\b[^>]*>/i)[0];
  const action = atributos(formTag).action || '';
  const campos = [];
  const reInp = /<input\b[^>]*>/gi;
  let i;
  while ((i = reInp.exec(formHtml))) {
    const at = atributos(i[0]);
    const tipo = (at.type || 'text').toLowerCase();
    if (!at.name) continue;
    if (tipo === 'submit' || tipo === 'button' || tipo === 'image' || tipo === 'reset') continue;
    if ((tipo === 'checkbox' || tipo === 'radio') && !Object.prototype.hasOwnProperty.call(at, 'checked')) continue;
    campos.push([at.name, at.value || '']);
  }
  const reTa = /<textarea\b([^>]*)>([\s\S]*?)<\/textarea>/gi;
  let t;
  while ((t = reTa.exec(formHtml))) {
    const at = atributos('<textarea ' + t[1] + '>');
    if (at.name) campos.push([at.name, decodificarEntidades(t[2])]);
  }
  const mMax = formHtml.match(/ValidaMaximoNota\(\s*this\s*,\s*([\d.,]+)\s*\)/i);
  const notaMaxima = mMax ? parseFloat(mMax[1].replace(',', '.')) : null;

  const alunos = [];
  pedacosTr(formHtml).forEach((tr) => {
    const mNota = tr.match(/<input\b[^>]*name\s*=\s*["']?NOTA(\d+)["'\s>][^>]*>/i);
    if (!mNota) return;
    const cod = mNota[1];
    if (alunos.some((a) => a.codMatricula === cod)) return;
    const tds = celulas(tr);
    const textos = tds.map(textoDe);
    const notaAtual = atributos(mNota[0]).value || '';
    const mObs = tr.match(/<input\b[^>]*name\s*=\s*["']?OBS(\d+)["'\s>][^>]*>/i);
    alunos.push({
      codMatricula: cod,
      matricula: (textos[1] || '').replace(/\D/g, ''),
      nome: textos[2] || '',
      situacaoPeriodo: textos[3] || '',
      situacaoDiario: textos[4] || '',
      nota: notaAtual,
      obs: mObs ? atributos(mObs[0]).value || '' : '',
    });
  });
  return { action, campos, notaMaxima, alunos };
}

// Chave RSA da página gerador_chaves_rsa.asp: new RSAKeyPair("e", "d", "n")
function lerChaveRsa(html) {
  const m = String(html).match(/RSAKeyPair\(\s*"([0-9a-fA-F]+)"\s*,\s*"[0-9a-fA-F]*"\s*,\s*"([0-9a-fA-F]+)"\s*\)/);
  return m ? { e: m[1], n: m[2] } : null;
}

// ===========================================================================
// Cifragem do login (reproduz RSA.js de Dave Shapiro, usado pelo Q-Acadêmico)
// ===========================================================================
function potenciaModular(base, exp, mod) {
  let r = 1n;
  let b = base % mod;
  let x = exp;
  while (x > 0n) {
    if (x & 1n) r = (r * b) % mod;
    b = (b * b) % mod;
    x >>= 1n;
  }
  return r;
}

function cifrarRsa(eHex, nHex, s) {
  const e = BigInt('0x' + eHex);
  const n = BigInt('0x' + nHex);
  const digitos = Math.ceil(nHex.replace(/^0+/, '').length / 4); // dígitos de 16 bits do módulo
  const bloco = 2 * (digitos - 1);                               // bytes por bloco
  const a = [];
  for (let i = 0; i < s.length; i++) a.push(s.charCodeAt(i));
  while (a.length % bloco !== 0) a.push(0);
  const partes = [];
  for (let i = 0; i < a.length; i += bloco) {
    let v = 0n;
    for (let j = 0; j < bloco / 2; j++) {
      const d = BigInt(a[i + 2 * j] + (a[i + 2 * j + 1] << 8));
      v += d << BigInt(16 * j);
    }
    let h = potenciaModular(v, e, n).toString(16);
    h = h.padStart(Math.ceil(h.length / 4) * 4, '0');
    partes.push(h);
  }
  return partes.join(' ');
}

// ===========================================================================
// Conversa com o Q-Acadêmico (cookies guardados só durante a requisição)
// ===========================================================================
function lerCookies(str) {
  const jar = {};
  String(str || '').split(/;\s*/).forEach((par) => {
    const i = par.indexOf('=');
    if (i > 0) jar[par.slice(0, i).trim()] = par.slice(i + 1).trim();
  });
  return jar;
}

function cookiesTexto(jar) {
  return Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
}

function guardarSetCookie(jar, resp) {
  let lista = [];
  if (typeof resp.headers.getSetCookie === 'function') lista = resp.headers.getSetCookie();
  else if (typeof resp.headers.getAll === 'function') lista = resp.headers.getAll('Set-Cookie');
  else if (resp.headers.get('set-cookie')) lista = [resp.headers.get('set-cookie')];
  lista.forEach((c) => {
    const par = c.split(';')[0];
    const i = par.indexOf('=');
    if (i > 0) jar[par.slice(0, i).trim()] = par.slice(i + 1).trim();
  });
}

// Faz uma requisição ao Q-Acadêmico seguindo redirecionamentos e acumulando cookies.
async function qa(jar, caminho, opcoes = {}) {
  let url = caminho.startsWith('http') ? caminho : BASE + caminho;
  let metodo = opcoes.metodo || 'GET';
  let corpo = opcoes.corpo || null;
  for (let salto = 0; salto < 6; salto++) {
    if (!url.startsWith(BASE + '/')) throw new Error('Endereço fora do Q-Acadêmico: ' + url);
    const cab = {
      'User-Agent': 'Mozilla/5.0 (Linux; Android 14) LeitorCartoes/' + VERSAO,
      'Accept': 'text/html,application/xhtml+xml',
      'Accept-Language': 'pt-BR,pt;q=0.9',
    };
    const ck = cookiesTexto(jar);
    if (ck) cab['Cookie'] = ck;
    if (corpo) cab['Content-Type'] = 'application/x-www-form-urlencoded';
    if (opcoes.referer) cab['Referer'] = opcoes.referer;
    const resp = await fetch(url, { method: metodo, headers: cab, body: corpo, redirect: 'manual' });
    guardarSetCookie(jar, resp);
    if (resp.status >= 300 && resp.status < 400 && resp.headers.get('location')) {
      url = new URL(resp.headers.get('location'), url).toString();
      metodo = 'GET';
      corpo = null;
      continue;
    }
    const html = await resp.text();
    return { url, status: resp.status, html };
  }
  throw new Error('Redirecionamentos demais no Q-Acadêmico.');
}

class ErroSessao extends Error {}

async function paginaComSessao(jar, caminho, opcoes) {
  const r = await qa(jar, caminho, opcoes);
  const tipo = classificarPagina(r.html);
  // Com a sessão expirada, o Q-Acadêmico responde "Página inexistente" (e não a tela de login).
  // O app entra de novo e repete o pedido uma vez; se persistir, mostra o erro.
  if (tipo === 'login' || tipo === 'acesso_negado' || tipo === 'inexistente') {
    throw new ErroSessao('Sessão do Q-Acadêmico expirada ou acesso negado.');
  }
  return r;
}

async function entrar(usuario, senha) {
  const jar = {};
  await qa(jar, '/qacademico/index.asp?t=1000');
  const ger = await qa(jar, '/qacademico/lib/rsa/gerador_chaves_rsa.asp?form=frmLogin&action=%2Fqacademico%2Flib%2Fvalidalogin%2Easp');
  const chave = lerChaveRsa(ger.html);
  if (!chave) throw new Error('Não encontrei a chave de cifragem do login do Q-Acadêmico.');
  const c = (v) => cifrarRsa(chave.e, chave.n, v);
  const corpo = new URLSearchParams();
  corpo.append('LOGIN', c(usuario));
  corpo.append('SENHA', c(senha));
  corpo.append('Submit', c('OK'));
  corpo.append('TIPO_USU', c('2'));
  await qa(jar, '/qacademico/lib/validalogin.asp', {
    metodo: 'POST',
    corpo: corpo.toString(),
    referer: RAIZ + '/index.asp?t=1000',
  });
  const teste = await qa(jar, '/qacademico/index.asp?t=3061');
  const tipo = classificarPagina(teste.html);
  if (tipo !== 'conteudo') return { ok: false };
  return { ok: true, jar, html: teste.html };
}

// ===========================================================================
// Rotas
// ===========================================================================
function cabecalhosCors(origem) {
  const ok = ORIGENS_PERMITIDAS.includes(origem);
  return {
    'Access-Control-Allow-Origin': ok ? origem : ORIGENS_PERMITIDAS[0],
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

function resposta(obj, status, origem) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, cabecalhosCors(origem)),
  });
}

function exigir(dados, nomes) {
  for (const n of nomes) {
    if (dados[n] === undefined || dados[n] === null || dados[n] === '') throw new Error(`Campo obrigatório ausente: ${n}`);
  }
}

const numero = (v) => /^\d+$/.test(String(v));
const etapaValida = (v) => /^[A-Z0-9]{1,4}$/i.test(String(v));

async function rotaLogin(d) {
  exigir(d, ['usuario', 'senha']);
  const r = await entrar(String(d.usuario), String(d.senha));
  if (!r.ok) return { status: 401, corpo: { ok: false, erro: 'Usuário ou senha recusados pelo Q-Acadêmico.' } };
  return { status: 200, corpo: { ok: true, sessao: cookiesTexto(r.jar) } };
}

async function rotaDiarios(d) {
  exigir(d, ['sessao']);
  const jar = lerCookies(d.sessao);
  let r = await paginaComSessao(jar, '/qacademico/index.asp?t=3061');
  let info = lerDiarios(r.html);
  if (d.ano && d.periodo && (String(d.ano) !== String(info.ano) || String(d.periodo) !== String(info.periodo))) {
    if (!numero(d.ano) || !numero(d.periodo)) throw new Error('Ano ou período inválido.');
    const corpo = new URLSearchParams({ CMBANO: String(d.ano), CMBPERIODO: String(d.periodo), Atu_AnoPeriodo: 'Muda Ano/Período' });
    r = await paginaComSessao(jar, '/qacademico/index.asp?MUDAR=ANO_PERIODO&t=3061', { metodo: 'POST', corpo: corpo.toString() });
    info = lerDiarios(r.html);
  }
  return { status: 200, corpo: Object.assign({ ok: true, sessao: cookiesTexto(jar) }, info) };
}

async function rotaAvaliacoes(d) {
  exigir(d, ['sessao', 'pauta', 'etapa', 'nEtapa']);
  if (!numero(d.pauta) || !numero(d.etapa) || !etapaValida(d.nEtapa)) throw new Error('Diário ou etapa inválidos.');
  const jar = lerCookies(d.sessao);
  const r = await paginaComSessao(jar, `/qacademico/index.asp?t=3068&COD_PAUTA=${d.pauta}&ETAPA=${d.etapa}&N_ETAPA=${d.nEtapa}`);
  return { status: 200, corpo: { ok: true, sessao: cookiesTexto(jar), avaliacoes: lerAvaliacoes(r.html) } };
}

// Cria uma avaliação na etapa (formulário "Inserir" do Q-Acadêmico) e devolve o código dela.
// Se já houver uma avaliação com a mesma descrição na etapa, não cria outra: devolve a existente.
async function rotaCriarAvaliacao(d) {
  exigir(d, ['sessao', 'pauta', 'etapa', 'nEtapa', 'descricao', 'notaMaxima', 'data']);
  if (!numero(d.pauta) || !numero(d.etapa) || !etapaValida(d.nEtapa)) throw new Error('Diário ou etapa inválidos.');
  const descricao = String(d.descricao).replace(/\s+/g, ' ').trim().slice(0, 150);
  if (!descricao) throw new Error('Descrição da avaliação vazia.');
  const peso = String(d.peso == null || d.peso === '' ? '1' : d.peso).replace('.', ',');
  const notaMax = String(d.notaMaxima).replace('.', ',');
  if (!/^\d{1,3}(,\d{1,2})?$/.test(peso)) throw new Error('Peso inválido: ' + d.peso);
  if (!/^\d{1,3}(,\d{1,2})?$/.test(notaMax)) throw new Error('Nota máxima inválida: ' + d.notaMaxima);
  if (!/^\d{2}\/\d{2}\/\d{4}$/.test(String(d.data))) throw new Error('Data inválida (use dd/mm/aaaa): ' + d.data);

  const jar = lerCookies(d.sessao);
  const caminhoEtapa = `/qacademico/index.asp?t=3068&COD_PAUTA=${d.pauta}&ETAPA=${d.etapa}&N_ETAPA=${d.nEtapa}`;
  const antes = lerAvaliacoes((await paginaComSessao(jar, caminhoEtapa)).html);
  const igual = antes.find((a) => a.descricao.trim().toLowerCase() === descricao.toLowerCase());
  if (igual) return { status: 200, corpo: { ok: true, sessao: cookiesTexto(jar), jaExistia: true, avaliacao: igual } };

  const corpo = new URLSearchParams();
  corpo.append('DESC_AVALIACAO', descricao);
  corpo.append('PESO', peso);
  corpo.append('NOTA_MAX', notaMax);
  corpo.append('DT_AVALIACAO', String(d.data));
  corpo.append('COD_PAUTA', String(d.pauta));
  corpo.append('N_ETAPA', String(d.nEtapa));
  corpo.append('ACAO', 'INSERIR2');
  await paginaComSessao(jar, '/qacademico/index.asp?t=3068', { metodo: 'POST', corpo: corpo.toString(), referer: BASE + caminhoEtapa });

  const depois = lerAvaliacoes((await paginaComSessao(jar, caminhoEtapa)).html);
  const codigosAntes = new Set(antes.map((a) => a.codigo));
  const nova = depois.find((a) => !codigosAntes.has(a.codigo) && a.descricao.trim().toLowerCase() === descricao.toLowerCase())
    || depois.find((a) => !codigosAntes.has(a.codigo));
  if (!nova) throw new Error('O Q-Acadêmico não mostrou a avaliação criada. Confira a etapa no Q-Acadêmico antes de tentar de novo.');
  return { status: 200, corpo: { ok: true, sessao: cookiesTexto(jar), jaExistia: false, avaliacao: nova } };
}

function caminhoLancar(d) {
  return `/qacademico/index.asp?t=3068&ACAO=LANCAR&COD_PAUTA=${d.pauta}&COD_AVALIACAO=${d.avaliacao}&N_ETAPA=${d.nEtapa}`;
}

async function rotaAlunos(d) {
  exigir(d, ['sessao', 'pauta', 'nEtapa', 'avaliacao']);
  if (!numero(d.pauta) || !numero(d.avaliacao) || !etapaValida(d.nEtapa)) throw new Error('Diário, etapa ou avaliação inválidos.');
  const jar = lerCookies(d.sessao);
  const r = await paginaComSessao(jar, caminhoLancar(d));
  const f = lerFormularioNotas(r.html);
  if (!f) throw new Error('Não encontrei o formulário de notas desta avaliação.');
  return { status: 200, corpo: { ok: true, sessao: cookiesTexto(jar), notaMaxima: f.notaMaxima, alunos: f.alunos } };
}

// notas: { codMatricula: "7,5", ... }  — só estes campos são alterados; o resto do
// formulário é reenviado exatamente como o Q-Acadêmico o entregou.
async function rotaLancar(d) {
  exigir(d, ['sessao', 'pauta', 'nEtapa', 'avaliacao', 'notas']);
  if (!numero(d.pauta) || !numero(d.avaliacao) || !etapaValida(d.nEtapa)) throw new Error('Diário, etapa ou avaliação inválidos.');
  const notas = d.notas || {};
  const jar = lerCookies(d.sessao);
  const antes = await paginaComSessao(jar, caminhoLancar(d));
  const f = lerFormularioNotas(antes.html);
  if (!f) throw new Error('Não encontrei o formulário de notas desta avaliação.');

  const codigos = new Set(f.alunos.map((a) => a.codMatricula));
  for (const [cod, valor] of Object.entries(notas)) {
    if (!codigos.has(cod)) throw new Error(`Estudante ${cod} não pertence a esta avaliação.`);
    if (!/^\d{1,3}(,\d{1,2})?$/.test(String(valor))) throw new Error(`Nota em formato inválido: ${valor}`);
    const v = parseFloat(String(valor).replace(',', '.'));
    if (f.notaMaxima != null && v > f.notaMaxima) throw new Error(`Nota ${valor} acima da máxima (${f.notaMaxima}).`);
  }

  const corpo = new URLSearchParams();
  f.campos.forEach(([nome, valor]) => {
    const m = nome.match(/^NOTA(\d+)$/);
    if (m && Object.prototype.hasOwnProperty.call(notas, m[1])) corpo.append(nome, String(notas[m[1]]));
    else corpo.append(nome, valor);
  });
  const destino = new URL(f.action || caminhoLancar(d), BASE + caminhoLancar(d)).toString();
  await paginaComSessao(jar, destino, { metodo: 'POST', corpo: corpo.toString(), referer: BASE + caminhoLancar(d) });

  // Releitura: confere nota por nota.
  const depois = await paginaComSessao(jar, caminhoLancar(d));
  const f2 = lerFormularioNotas(depois.html);
  const porCod = {};
  (f2 ? f2.alunos : []).forEach((a) => { porCod[a.codMatricula] = a.nota; });
  const norm = (v) => {
    const n = parseFloat(String(v || '').replace(',', '.'));
    return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
  };
  const conferencia = Object.entries(notas).map(([cod, valor]) => ({
    codMatricula: cod,
    enviada: String(valor),
    gravada: porCod[cod] === undefined ? null : porCod[cod],
    ok: norm(porCod[cod]) !== null && norm(porCod[cod]) === norm(valor),
  }));
  return {
    status: 200,
    corpo: {
      ok: conferencia.every((c) => c.ok),
      sessao: cookiesTexto(jar),
      gravadas: conferencia.filter((c) => c.ok).length,
      conferencia,
    },
  };
}

const ROTAS = {
  '/login': rotaLogin,
  '/diarios': rotaDiarios,
  '/avaliacoes': rotaAvaliacoes,
  '/criarAvaliacao': rotaCriarAvaliacao,
  '/alunos': rotaAlunos,
  '/lancar': rotaLancar,
};

export default {
  async fetch(request) {
    const origem = request.headers.get('Origin') || '';
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cabecalhosCors(origem) });
    if (request.method === 'GET' && url.pathname === '/') {
      return resposta({ ok: true, servico: 'leitor-cartoes-servidor', versao: VERSAO }, 200, origem);
    }
    if (!ORIGENS_PERMITIDAS.includes(origem)) return resposta({ ok: false, erro: 'Origem não autorizada.' }, 403, origem);
    const rota = ROTAS[url.pathname];
    if (!rota || request.method !== 'POST') return resposta({ ok: false, erro: 'Rota inexistente.' }, 404, origem);
    let dados;
    try {
      dados = await request.json();
    } catch (e) {
      return resposta({ ok: false, erro: 'Corpo da requisição inválido.' }, 400, origem);
    }
    try {
      const r = await rota(dados);
      return resposta(r.corpo, r.status, origem);
    } catch (e) {
      if (e instanceof ErroSessao) return resposta({ ok: false, erro: e.message, sessaoExpirada: true }, 401, origem);
      return resposta({ ok: false, erro: e.message || 'Erro no servidor intermediário.' }, 502, origem);
    }
  },
};
