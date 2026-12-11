/*
 * Conexão com o Q-Acadêmico, por meio do servidor intermediário (Cloudflare Worker).
 *
 * - Usuário e senha ficam só neste aparelho. A senha é guardada cifrada (AES-GCM) com uma
 *   chave que o navegador gera e não deixa exportar.
 * - A sessão do Q-Acadêmico (cookie) fica só na memória; quando expira, o módulo entra de
 *   novo sozinho e repete o pedido uma vez.
 */
(function (root) {
  'use strict';

  const SERVIDOR_PADRAO = 'https://leitor-cartoes-servidor.paulo-santiago.workers.dev';
  const BD = 'leitor-cartoes-config';
  let conexao = null;
  let sessao = null;

  // ---------------------------------------------------------------------------
  // Armazenamento da configuração (IndexedDB próprio, separado das avaliações)
  // ---------------------------------------------------------------------------
  function abrir() {
    if (conexao) return Promise.resolve(conexao);
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(BD, 1);
      req.onupgradeneeded = () => req.result.createObjectStore('kv');
      req.onsuccess = () => { conexao = req.result; resolve(conexao); };
      req.onerror = () => reject(req.error);
    });
  }

  async function ler(chave) {
    const db = await abrir();
    return new Promise((resolve, reject) => {
      const r = db.transaction('kv', 'readonly').objectStore('kv').get(chave);
      r.onsuccess = () => resolve(r.result);
      r.onerror = () => reject(r.error);
    });
  }

  async function gravar(chave, valor) {
    const db = await abrir();
    return new Promise((resolve, reject) => {
      const tx = db.transaction('kv', 'readwrite');
      if (valor === undefined) tx.objectStore('kv').delete(chave);
      else tx.objectStore('kv').put(valor, chave);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  async function chaveCifra() {
    let k = await ler('chave');
    if (!k) {
      k = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      await gravar('chave', k);
    }
    return k;
  }

  async function cifrar(texto) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const dados = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await chaveCifra(), new TextEncoder().encode(texto));
    return { iv, dados: new Uint8Array(dados) };
  }

  async function decifrar(obj) {
    const dados = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: obj.iv }, await chaveCifra(), obj.dados);
    return new TextDecoder().decode(dados);
  }

  async function obterConfig() {
    const c = (await ler('config')) || {};
    return {
      usuario: c.usuario || '',
      temSenha: !!c.senha,
      servidor: c.servidor || SERVIDOR_PADRAO,
    };
  }

  async function salvarConfig({ usuario, senha, servidor }) {
    const atual = (await ler('config')) || {};
    const nova = Object.assign({}, atual);
    if (usuario !== undefined) nova.usuario = String(usuario).trim();
    if (servidor !== undefined) nova.servidor = String(servidor).trim().replace(/\/+$/, '');
    if (senha) nova.senha = await cifrar(senha);
    await gravar('config', nova);
    sessao = null;
  }

  async function apagarCredenciais() {
    const atual = (await ler('config')) || {};
    delete atual.usuario;
    delete atual.senha;
    await gravar('config', atual);
    sessao = null;
  }

  async function configurado() {
    const c = await obterConfig();
    return !!(c.usuario && c.temSenha && c.servidor);
  }

  // ---------------------------------------------------------------------------
  // Chamadas ao servidor
  // ---------------------------------------------------------------------------
  class ErroQA extends Error {
    constructor(msg, extra) { super(msg); Object.assign(this, extra || {}); }
  }

  async function post(servidor, rota, dados) {
    let resp;
    try {
      resp = await fetch(servidor + rota, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(dados),
      });
    } catch (e) {
      throw new ErroQA('Sem conexão com o servidor intermediário. Verifique a internet.', { rede: true });
    }
    let corpo = null;
    try { corpo = await resp.json(); } catch (e) { corpo = null; }
    if (!corpo) throw new ErroQA(`Resposta inválida do servidor (código ${resp.status}).`);
    if (!resp.ok || corpo.ok === false) {
      if (rota === '/lancar' && corpo.conferencia) return corpo;   // gravou, mas a conferência achou diferenças
      throw new ErroQA(corpo.erro || `Erro ${resp.status}`, { sessaoExpirada: !!corpo.sessaoExpirada, status: resp.status });
    }
    return corpo;
  }

  async function entrar() {
    const c = (await ler('config')) || {};
    if (!c.usuario || !c.senha) throw new ErroQA('Informe usuário e senha do Q-Acadêmico em Configurações.', { semConfig: true });
    if (!c.servidor) throw new ErroQA('Informe o endereço do servidor intermediário em Configurações.', { semConfig: true });
    const senha = await decifrar(c.senha);
    const r = await post(c.servidor, '/login', { usuario: c.usuario, senha });
    sessao = r.sessao;
    return c.servidor;
  }

  // Chama uma rota com a sessão atual; se a sessão expirou, entra de novo e repete uma vez.
  async function chamar(rota, dados) {
    const c = await obterConfig();
    if (!c.servidor) throw new ErroQA('Informe o endereço do servidor intermediário em Configurações.', { semConfig: true });
    if (!sessao) await entrar();
    try {
      const r = await post(c.servidor, rota, Object.assign({ sessao }, dados));
      if (r.sessao) sessao = r.sessao;
      return r;
    } catch (e) {
      if (!e.sessaoExpirada) throw e;
      await entrar();
      const r = await post(c.servidor, rota, Object.assign({ sessao }, dados));
      if (r.sessao) sessao = r.sessao;
      return r;
    }
  }

  // Acorda o servidor (útil quando ele está "dormindo") sem esperar a resposta.
  async function acordar() {
    try {
      const c = await obterConfig();
      if (c.servidor) fetch(c.servidor + '/', { method: 'GET' }).catch(() => {});
    } catch (e) { /* nada */ }
  }

  async function testar() {
    sessao = null;
    await entrar();
    return chamar('/diarios', {});
  }

  root.QA = {
    obterConfig,
    salvarConfig,
    apagarCredenciais,
    configurado,
    testar,
    acordar,
    diarios: (ano, periodo) => chamar('/diarios', { ano, periodo }),
    avaliacoes: (pauta, etapa, nEtapa) => chamar('/avaliacoes', { pauta, etapa, nEtapa }),
    criarAvaliacao: (pauta, etapa, nEtapa, dados) => chamar('/criarAvaliacao', Object.assign({ pauta, etapa, nEtapa }, dados)),
    alunos: (pauta, nEtapa, avaliacao) => chamar('/alunos', { pauta, nEtapa, avaliacao }),
    lancar: (pauta, nEtapa, avaliacao, notas) => chamar('/lancar', { pauta, nEtapa, avaliacao, notas }),
  };
})(typeof window !== 'undefined' ? window : globalThis);
