/*
 * Armazenamento local (IndexedDB) — os dados ficam só neste aparelho.
 *
 * avaliacoes: { id, disciplina, turma, rotulo, notaMaxima, gabarito[10], layout, criadaEm, atualizadaEm }
 * leituras:   { id, avaliacaoId, final, respostas[10], alertas, corrigida, revisada, imagem (Blob), lidaEm }
 */
(function (root) {
  'use strict';

  const NOME = 'leitor-cartoes';
  const VERSAO = 1;
  let conexao = null;

  function abrir() {
    if (conexao) return Promise.resolve(conexao);
    return new Promise((resolve, reject) => {
      const req = indexedDB.open(NOME, VERSAO);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('avaliacoes')) {
          db.createObjectStore('avaliacoes', { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains('leituras')) {
          const s = db.createObjectStore('leituras', { keyPath: 'id' });
          s.createIndex('avaliacaoId', 'avaliacaoId', { unique: false });
        }
      };
      req.onsuccess = () => { conexao = req.result; resolve(conexao); };
      req.onerror = () => reject(req.error);
    });
  }

  function transacao(stores, modo, acao) {
    return abrir().then((db) => new Promise((resolve, reject) => {
      const tx = db.transaction(stores, modo);
      let resultado;
      Promise.resolve(acao(tx)).then((r) => { resultado = r; });
      tx.oncomplete = () => resolve(resultado);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    }));
  }

  function pedido(req) {
    return new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  const DB = {
    listarAvaliacoes() {
      return transacao(['avaliacoes'], 'readonly', (tx) => pedido(tx.objectStore('avaliacoes').getAll()));
    },
    obterAvaliacao(id) {
      return transacao(['avaliacoes'], 'readonly', (tx) => pedido(tx.objectStore('avaliacoes').get(id)));
    },
    salvarAvaliacao(av) {
      av.atualizadaEm = new Date().toISOString();
      return transacao(['avaliacoes'], 'readwrite', (tx) => pedido(tx.objectStore('avaliacoes').put(av))).then(() => av);
    },
    excluirAvaliacao(id) {
      return transacao(['avaliacoes', 'leituras'], 'readwrite', async (tx) => {
        tx.objectStore('avaliacoes').delete(id);
        const idx = tx.objectStore('leituras').index('avaliacaoId');
        const chaves = await pedido(idx.getAllKeys(id));
        chaves.forEach((k) => tx.objectStore('leituras').delete(k));
      });
    },
    listarLeituras(avaliacaoId) {
      return transacao(['leituras'], 'readonly', (tx) =>
        pedido(tx.objectStore('leituras').index('avaliacaoId').getAll(avaliacaoId)));
    },
    contarLeituras(avaliacaoId) {
      return transacao(['leituras'], 'readonly', (tx) =>
        pedido(tx.objectStore('leituras').index('avaliacaoId').count(avaliacaoId)));
    },
    salvarLeitura(l) {
      return transacao(['leituras'], 'readwrite', (tx) => pedido(tx.objectStore('leituras').put(l))).then(() => l);
    },
    excluirLeitura(id) {
      return transacao(['leituras'], 'readwrite', (tx) => pedido(tx.objectStore('leituras').delete(id)));
    },
  };

  root.DB = DB;
})(self);
