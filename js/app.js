/*
 * Leitor de Cartões-Resposta — interface.
 *
 * Telas: início (lista de avaliações) → avaliação (tabela) → leitor (câmera) → revisão de um cartão.
 * Tudo fica guardado no aparelho (IndexedDB). Exporta CSV e JSON.
 */
(function () {
  'use strict';

  const VERSAO_APP = '0.8.1';
  const LAYOUT = LAYOUTS[LAYOUTS.padrao];
  const PX_POR_MM_IMAGEM = 6;           // resolução da imagem retificada guardada de cada cartão
  const INTERVALO_DETECCAO_MS = 60;      // pausa entre análises da câmera ao vivo
  const TAMANHO_ANALISE = 520;           // maior lado da região em volta do cartão analisada ao vivo (px)
  const TAMANHO_ANALISE_TELA = 720;      // maior lado da tela inteira analisada enquanto procura o cartão (px)
  const FRACAO_LARGURA_GUIA = 0.86;      // largura da moldura-sugestão em relação à largura visível
  const MIN_QUADRADOS_CAPTURA = 11;      // quadrados pretos encontrados (de 12) para disparar a leitura
  const ERRO_MAX_GRADE_MM = 1.5;         // erro máximo entre quadrado encontrado e posição prevista (mm)
  const MIN_PX_POR_MM = 3.5;             // resolução mínima do cartão no vídeo (abaixo: "aproxime")
  const MAX_INCLINACAO = 1.35;           // razão máxima entre lados opostos (abaixo: perspectiva aceitável)
  const MAX_MOVIMENTO = 0.02;            // deslocamento máximo entre quadros (fração da diagonal)
  const QUADROS_ESTAVEIS = 2;            // quadros seguidos prontos e parados para disparar
  const PAUSA_APOS_REFAZER_MS = 800;    // depois de "Refazer", espera antes de ler de novo

  const $ = (sel) => document.querySelector(sel);
  const conteudo = $('#conteudo');

  const estado = {
    tela: 'inicio',
    avaliacao: null,
    leituras: [],
    leitor: {
      ativo: false,
      stream: null,
      track: null,
      timer: null,
      estaveis: 0,
      aguardandoTroca: false,
      quadrosSemCartao: 0,
      ocupado: false,
      filaGaleria: [],
      lanterna: false,
    },
  };

  // ===========================================================================
  // Utilidades
  // ===========================================================================
  function esc(v) {
    if (v == null) return '';
    return String(v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }

  function novoId() {
    if (self.crypto && crypto.randomUUID) return crypto.randomUUID();
    return 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
  }

  function fmtNum(n, casas) {
    if (n == null || Number.isNaN(n)) return '—';
    return n.toLocaleString('pt-BR', { minimumFractionDigits: casas, maximumFractionDigits: casas });
  }

  function fmtDataHora(iso) {
    const d = new Date(iso);
    return d.toLocaleDateString('pt-BR') + ' ' + d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
  }

  function slug(txt) {
    return String(txt || '')
      .normalize('NFD').replace(/[̀-ͯ]/g, '')
      .replace(/[^a-zA-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'avaliacao';
  }

  function nomeAvaliacao(av) {
    return [av.disciplina, av.turma, av.rotulo].filter(Boolean).join(' · ') || 'Avaliação sem nome';
  }

  function vibrar(ms) {
    if (navigator.vibrate) navigator.vibrate(ms);
  }

  // Diálogo simples que devolve a opção escolhida.
  function perguntar(texto, opcoes) {
    return new Promise((resolve) => {
      $('#dialogo-texto').textContent = texto;
      const area = $('#dialogo-botoes');
      area.innerHTML = '';
      opcoes.forEach((op) => {
        const b = document.createElement('button');
        b.textContent = op.rotulo;
        b.className = 'btn ' + (op.classe || '');
        b.addEventListener('click', () => {
          $('#dialogo').classList.add('oculto');
          resolve(op.valor);
        });
        area.appendChild(b);
      });
      $('#dialogo').classList.remove('oculto');
    });
  }

  function avisar(texto) {
    return perguntar(texto, [{ rotulo: 'OK', valor: true, classe: 'btn-primario' }]);
  }

  // ===========================================================================
  // Notas
  // ===========================================================================
  function gabaritoCompleto(av) {
    return av.gabarito.every((g) => g);
  }

  function calcularNota(av, respostas) {
    let acertos = 0;
    respostas.forEach((r, i) => {
      const g = av.gabarito[i];
      if (g === 'X') acertos++;               // questão anulada: ponto para todos
      else if (g && r === g) acertos++;
    });
    if (!gabaritoCompleto(av)) return { acertos, nota: null };
    const valor = av.notaMaxima / av.gabarito.length;
    return { acertos, nota: Math.round(acertos * valor * 100) / 100 };
  }

  function respostasTexto(respostas) {
    return respostas.map((r) => r || '-').join('');
  }

  // Alertas atuais de uma leitura (a partir dos valores, já com correções).
  function alertasDe(leitura, repetidos) {
    const lista = [];
    if (leitura.final.includes('?')) lista.push({ tipo: 'erro', texto: 'Matrícula incompleta' });
    if (repetidos && repetidos.has(leitura.final)) lista.push({ tipo: 'erro', texto: 'Matrícula repetida' });
    const brancos = [], duplas = [];
    leitura.respostas.forEach((r, i) => {
      if (!r) brancos.push(i + 1);
      if (r === '*') duplas.push(i + 1);
    });
    if (duplas.length) lista.push({ tipo: 'aviso', texto: 'Marcação dupla: ' + duplas.join(', ') });
    if (brancos.length) lista.push({ tipo: 'info', texto: 'Em branco: ' + brancos.join(', ') });
    if (!leitura.revisada && leitura.alertas && leitura.alertas.duvidosa && leitura.alertas.duvidosa.length) {
      lista.push({ tipo: 'aviso', texto: 'Leitura duvidosa: ' + leitura.alertas.duvidosa.join(', ') });
    }
    if (!leitura.revisada && leitura.alertas && leitura.alertas.matricula === 'duvidosa') {
      lista.push({ tipo: 'aviso', texto: 'Matrícula com leitura duvidosa' });
    }
    if (leitura.corrigida) lista.push({ tipo: 'info', texto: 'Corrigida manualmente' });
    return lista;
  }

  function finaisRepetidos(leituras) {
    const cont = {};
    leituras.forEach((l) => { cont[l.final] = (cont[l.final] || 0) + 1; });
    return new Set(Object.keys(cont).filter((k) => cont[k] > 1 && !k.includes('?')));
  }

  // ===========================================================================
  // Q-Acadêmico: correspondência entre o final do cartão e o estudante
  // ===========================================================================
  // Devolve null (avaliação sem vínculo ou final incompleto), { aluno }, { ambiguo: [...] } ou { nenhum: true }.
  function alunoDoFinal(av, final) {
    if (!av || !av.qacad || !Array.isArray(av.qacad.alunos) || !final || final.includes('?')) return null;
    const lista = av.qacad.alunos.filter((a) => String(a.matricula).endsWith(final));
    if (lista.length === 1) return { aluno: lista[0] };
    if (lista.length > 1) return { ambiguo: lista };
    return { nenhum: true };
  }

  function turmaDoVinculo(q) {
    return q.turma || q.curso || '';
  }

  // Com vínculo, a identificação da prova é sempre a do Q-Acadêmico.
  function sincronizarComQA(av) {
    const q = av.qacad;
    if (!q) return false;
    const antes = JSON.stringify([av.disciplina, av.turma, av.rotulo, av.notaMaxima]);
    av.disciplina = q.disciplina || '';
    av.turma = turmaDoVinculo(q);
    av.rotulo = q.avaliacaoRotulo || '';
    if (q.notaMaxima != null && q.notaMaxima > 0) av.notaMaxima = q.notaMaxima;
    return antes !== JSON.stringify([av.disciplina, av.turma, av.rotulo, av.notaMaxima]);
  }

  function descricaoVinculo(q) {
    return `Diário ${q.pauta}${q.disciplina ? ' · ' + q.disciplina : ''}${q.turma ? ' · ' + q.turma : ''} · ${q.etapaRotulo} · ${q.avaliacaoRotulo} (${q.ano}/${q.periodo})`;
  }

  // Nota no formato do Q-Acadêmico: vírgula decimal, até 2 casas, sem zeros sobrando.
  function notaQA(v) {
    const r = Math.round(v * 100) / 100;
    return String(r).replace('.', ',');
  }

  function numeroQA(txt) {
    const n = parseFloat(String(txt || '').replace(',', '.'));
    return Number.isFinite(n) ? Math.round(n * 100) / 100 : null;
  }

  function finaisRepetidosNaTurma(alunos) {
    const cont = {};
    alunos.forEach((a) => { const f = String(a.matricula).slice(-3); cont[f] = (cont[f] || 0) + 1; });
    return Object.keys(cont).filter((k) => cont[k] > 1);
  }

  // Mostra um erro do Q-Acadêmico com as saídas possíveis.
  function erroQA(e, tentarDeNovo) {
    const semConfig = e && e.semConfig;
    conteudo.innerHTML = `
      <div class="vazio">
        <p><b>Não foi possível falar com o Q-Acadêmico.</b></p>
        <p>${esc(e && e.message ? e.message : String(e))}</p>
        ${e && e.rede ? '<p class="discreto">Se o servidor estava parado, ele pode levar alguns segundos para acordar. Tente de novo.</p>' : ''}
      </div>
      ${tentarDeNovo ? '<button id="qa-tentar" class="btn btn-primario btn-largo">Tentar de novo</button>' : ''}
      ${semConfig ? '<button id="qa-config" class="btn btn-largo">Abrir configurações</button>' : ''}`;
    if (tentarDeNovo) $('#qa-tentar').addEventListener('click', tentarDeNovo);
    if (semConfig) $('#qa-config').addEventListener('click', telaConfig);
  }

  // ===========================================================================
  // Navegação
  // ===========================================================================
  function definirTopo(titulo, voltar) {
    $('#titulo').textContent = titulo;
    const b = $('#btn-voltar');
    b.classList.toggle('oculto', !voltar);
    b.onclick = voltar || null;
  }

  // ===========================================================================
  // Tela: início
  // ===========================================================================
  async function telaInicio() {
    estado.tela = 'inicio';
    estado.avaliacao = null;
    definirTopo('Cartões-Resposta', null);
    const avs = (await DB.listarAvaliacoes()).sort((a, b) => (b.atualizadaEm || '').localeCompare(a.atualizadaEm || ''));
    const contagens = await Promise.all(avs.map((a) => DB.contarLeituras(a.id)));

    conteudo.innerHTML = `
      <button id="btn-nova" class="btn btn-primario btn-largo">+ Nova avaliação</button>
      <button id="btn-config" class="btn btn-largo">⚙ Configurações (Q-Acadêmico)</button>
      ${avs.length ? '' : `
        <div class="vazio">
          <p>Nenhuma avaliação ainda.</p>
          <p class="discreto">Crie uma avaliação, informe o gabarito (pode ser depois) e leia os cartões com a câmera.</p>
        </div>`}
      <ul class="lista">
        ${avs.map((a, i) => `
          <li><button class="item" data-id="${esc(a.id)}">
            <span class="item-titulo">${esc(nomeAvaliacao(a))}</span>
            <span class="item-sub">${contagens[i]} cartão(ões) · ${gabaritoCompleto(a) ? 'gabarito informado' : '<b class="txt-aviso">gabarito pendente</b>'}</span>
          </button></li>`).join('')}
      </ul>
      <p class="rodape-info">Os dados ficam guardados só neste aparelho. Versão ${VERSAO_APP}.</p>`;

    $('#btn-nova').addEventListener('click', () => telaFormAvaliacao(null));
    $('#btn-config').addEventListener('click', telaConfig);
    conteudo.querySelectorAll('.item').forEach((b) => b.addEventListener('click', async () => {
      const av = await DB.obterAvaliacao(b.dataset.id);
      if (av) telaAvaliacao(av);
    }));
  }

  // ===========================================================================
  // Tela: configurações (Q-Acadêmico)
  // ===========================================================================
  async function telaConfig() {
    estado.tela = 'config';
    definirTopo('Configurações', telaInicio);
    const c = await QA.obterConfig();
    conteudo.innerHTML = `
      <form id="form-config" class="form" autocomplete="off">
        <h2 class="secao">Q-Acadêmico</h2>
        <label>Usuário<input name="usuario" value="${esc(c.usuario)}" autocomplete="username" autocapitalize="none" spellcheck="false"></label>
        <label>Senha<input name="senha" type="password" autocomplete="current-password"
          placeholder="${c.temSenha ? 'guardada — deixe em branco para manter' : ''}"></label>
        <label>Servidor intermediário<input name="servidor" value="${esc(c.servidor)}" inputmode="url"
          autocapitalize="none" spellcheck="false" placeholder="https://….workers.dev"></label>
        <p class="discreto">Usuário e senha ficam só neste aparelho; a senha é guardada cifrada.
          Ela vai ao servidor intermediário apenas para entrar no Q-Acadêmico e não é guardada lá.</p>
        <button type="submit" class="btn btn-primario btn-largo">Salvar e testar conexão</button>
        <p id="config-status" class="discreto"></p>
        <button type="button" id="btn-apagar-cred" class="btn btn-perigo">Apagar usuário e senha deste aparelho</button>
      </form>`;

    const status = $('#config-status');
    $('#form-config').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const fd = new FormData(ev.target);
      const usuario = String(fd.get('usuario') || '').trim();
      const senha = String(fd.get('senha') || '');
      const servidor = String(fd.get('servidor') || '').trim();
      if (!usuario || (!senha && !c.temSenha) || !servidor) {
        status.innerHTML = '<b class="txt-aviso">Preencha usuário, senha e servidor.</b>';
        return;
      }
      await QA.salvarConfig({ usuario, senha: senha || undefined, servidor });
      ev.target.querySelector('[name=senha]').value = '';
      ev.target.querySelector('[name=senha]').placeholder = 'guardada — deixe em branco para manter';
      c.temSenha = true;
      status.textContent = 'Testando a conexão com o Q-Acadêmico… (a primeira vez pode demorar)';
      try {
        const r = await QA.testar();
        status.innerHTML = `<b>✓ Conectado.</b> ${r.diarios.length} diário(s) em ${esc(r.ano)}/${esc(r.periodo)}.`;
      } catch (e) {
        status.innerHTML = `<b class="txt-aviso">Não conectou:</b> ${esc(e.message)}`;
      }
    });
    $('#btn-apagar-cred').addEventListener('click', async () => {
      const ok = await perguntar('Apagar usuário e senha do Q-Acadêmico deste aparelho?',
        [{ rotulo: 'Cancelar', valor: false }, { rotulo: 'Apagar', valor: true, classe: 'btn-perigo' }]);
      if (!ok) return;
      await QA.apagarCredenciais();
      telaConfig();
    });
  }

  // ===========================================================================
  // Tela: criar / editar avaliação
  // ===========================================================================
  function telaFormAvaliacao(avExistente) {
    estado.tela = 'form';
    const av = avExistente
      ? JSON.parse(JSON.stringify(avExistente))
      : {
        id: novoId(), disciplina: '', turma: '', rotulo: '', notaMaxima: 10,
        gabarito: new Array(LAYOUT.questoes.quantidade).fill(''),
        layout: LAYOUT.id, criadaEm: new Date().toISOString(),
      };
    definirTopo(avExistente ? 'Editar avaliação' : 'Nova avaliação',
      () => (avExistente ? telaAvaliacao(avExistente) : telaInicio()));

    const alternativas = LAYOUT.questoes.alternativas;
    conteudo.innerHTML = `
      <form id="form-av" class="form" autocomplete="off">
        <fieldset>
          <legend>Q-Acadêmico</legend>
          <div id="qa-vinculo"></div>
        </fieldset>

        <div id="campos-ident"></div>

        <fieldset>
          <legend>Gabarito</legend>
          <p class="discreto">Toque na alternativa correta. "Anular" dá o ponto a todos. O gabarito pode ficar para depois — as notas são recalculadas quando ele for informado.</p>
          <div id="gabarito-grade" class="gabarito-grade">
            ${av.gabarito.map((g, i) => `
              <div class="gab-linha" data-q="${i}">
                <span class="gab-num">${i + 1}</span>
                ${alternativas.map((a) => `<button type="button" class="chip ${g === a ? 'chip-sel' : ''}" data-v="${a}">${a}</button>`).join('')}
                <button type="button" class="chip chip-anular ${g === 'X' ? 'chip-sel' : ''}" data-v="X">Anular</button>
              </div>`).join('')}
          </div>
          <div class="gab-importar">
            <input id="gab-texto" placeholder="Ou digite/cole: ABCDEABCDE" maxlength="40" autocapitalize="characters">
            <button type="button" id="gab-aplicar" class="btn">Aplicar</button>
            <label class="btn">Arquivo…<input id="gab-arquivo" type="file" accept=".txt,.csv,text/plain,text/csv" hidden></label>
          </div>
        </fieldset>

        <button type="submit" class="btn btn-primario btn-largo">Salvar avaliação</button>
      </form>`;

    const grade = $('#gabarito-grade');
    function pintarGabarito() {
      grade.querySelectorAll('.gab-linha').forEach((linha) => {
        const i = +linha.dataset.q;
        linha.querySelectorAll('.chip').forEach((c) => c.classList.toggle('chip-sel', c.dataset.v === av.gabarito[i]));
      });
    }
    grade.addEventListener('click', (ev) => {
      const chip = ev.target.closest('.chip');
      if (!chip) return;
      const i = +chip.closest('.gab-linha').dataset.q;
      av.gabarito[i] = av.gabarito[i] === chip.dataset.v ? '' : chip.dataset.v;
      pintarGabarito();
    });

    function aplicarTextoGabarito(texto) {
      const g = interpretarGabarito(texto, av.gabarito.length);
      if (!g) {
        avisar(`Não consegui entender o gabarito. Use ${av.gabarito.length} letras de A a E (X para anular), por exemplo: ABCDEABCDE.`);
        return;
      }
      av.gabarito = g;
      pintarGabarito();
    }
    $('#gab-aplicar').addEventListener('click', () => aplicarTextoGabarito($('#gab-texto').value));
    $('#gab-arquivo').addEventListener('change', async (ev) => {
      const f = ev.target.files[0];
      if (f) aplicarTextoGabarito(await f.text());
      ev.target.value = '';
    });

    // ---- Vínculo com o Q-Acadêmico (período, diário, etapa, avaliação e turma) ----
    const caixaQA = $('#qa-vinculo');
    const form = $('#form-av');
    const caixaIdent = $('#campos-ident');

    // Situação da conexão com o Q-Acadêmico neste formulário:
    // 'verificando' | 'ok' (conectado) | 'sem-config' (não configurado) | 'falhou' (não conectou).
    // Os campos de digitação só aparecem quando não há conexão ('sem-config' ou 'falhou');
    // com vínculo, tudo vem do Q-Acadêmico.
    let conexao = 'verificando';
    let motivoFalha = '';

    function desenharIdentificacao() {
      if (av.qacad) sincronizarComQA(av);
      if (av.qacad || conexao === 'verificando' || conexao === 'ok') {
        caixaIdent.innerHTML = '';
        return;
      }
      const aviso = conexao === 'sem-config'
        ? 'O Q-Acadêmico não está configurado neste aparelho (⚙ na tela inicial). Preencha os dados da avaliação abaixo.'
        : `Não foi possível conectar ao Q-Acadêmico${motivoFalha ? ` (${motivoFalha})` : ''}. Preencha os dados abaixo para continuar;
           quando vincular, eles serão substituídos pelos do Q-Acadêmico.`;
      caixaIdent.innerHTML = `
        <p class="aviso-caixa">${esc(aviso)}</p>
        <label>Disciplina<input name="disciplina" value="${esc(av.disciplina)}" placeholder="Ex.: Física I"></label>
        <label>Turma<input name="turma" value="${esc(av.turma)}" placeholder="Ex.: 2026.2 – Eletrotécnica – T1"></label>
        <label>Avaliação<input name="rotulo" value="${esc(av.rotulo)}" placeholder="Ex.: Prova 1"></label>
        <label>Nota máxima<input name="notaMaxima" type="number" min="0.5" step="0.5" value="${esc(av.notaMaxima)}" inputmode="decimal"></label>`;
      caixaIdent.querySelectorAll('input').forEach((campo) => campo.addEventListener('input', lerCamposManuais));
    }
    function lerCamposManuais() {
      const campo = (n) => form.querySelector(`[name=${n}]`);
      if (!campo('disciplina')) return;
      av.disciplina = campo('disciplina').value.trim();
      av.turma = campo('turma').value.trim();
      av.rotulo = campo('rotulo').value.trim();
      const nm = parseFloat(String(campo('notaMaxima').value).replace(',', '.'));
      av.notaMaxima = Number.isFinite(nm) && nm > 0 ? nm : 10;
    }

    function desenharVinculo() {
      if (av.qacad) {
        const q = av.qacad;
        const rep = finaisRepetidosNaTurma(q.alunos || []);
        caixaQA.innerHTML = `
          <dl class="qa-dados">
            <dt>Período</dt><dd>${esc(q.ano)}/${esc(q.periodo)}</dd>
            <dt>Diário</dt><dd>${esc(q.pauta)}</dd>
            <dt>Disciplina</dt><dd>${esc(q.disciplina || '—')}</dd>
            <dt>Turma</dt><dd>${esc(turmaDoVinculo(q) || '—')}</dd>
            <dt>Etapa</dt><dd>${esc(q.etapaRotulo)}</dd>
            <dt>Avaliação</dt><dd>${esc(q.avaliacaoRotulo)}</dd>
            <dt>Nota máxima</dt><dd>${esc(q.notaMaxima != null ? fmtNum(q.notaMaxima, 2) : '—')}</dd>
            ${q.data ? `<dt>Data</dt><dd>${esc(q.data)}</dd>` : ''}
          </dl>
          <p class="discreto">${(q.alunos || []).length} estudantes
            ${rep.length ? `<br><b class="txt-aviso">Atenção: ${rep.length} final(is) de 3 dígitos se repetem nesta turma (${esc(rep.join(', '))}).</b>` : '<br>Os finais de 3 dígitos não se repetem nesta turma.'}</p>
          <div class="acoes">
            <button type="button" id="qa-trocar" class="btn">Trocar</button>
            <button type="button" id="qa-desvincular" class="btn btn-perigo">Desvincular</button>
          </div>`;
        $('#qa-trocar').addEventListener('click', escolherNoQA);
        $('#qa-desvincular').addEventListener('click', () => { delete av.qacad; desenharVinculo(); });
        desenharIdentificacao();
      } else {
        caixaQA.innerHTML = `
          <p class="discreto">Escolha o diário, a etapa e a avaliação do Q-Acadêmico para lançar as notas direto pelo app.</p>
          <button type="button" id="qa-escolher" class="btn">Escolher no Q-Acadêmico</button>`;
        $('#qa-escolher').addEventListener('click', escolherNoQA);
        desenharIdentificacao();
      }
    }

    async function escolherNoQA() {
      if (!(await QA.configurado())) {
        conexao = 'sem-config'; desenharIdentificacao();
        const ir = await perguntar('Antes, informe usuário, senha e servidor do Q-Acadêmico em Configurações.',
          [{ rotulo: 'Agora não', valor: false }, { rotulo: 'Abrir configurações', valor: true, classe: 'btn-primario' }]);
        if (ir) telaConfig();
        return;
      }
      lerCamposManuais();
      const sel = { info: null, diario: null, etapa: null, avaliacoes: [], avaliacao: null };
      caixaQA.innerHTML = '<p class="discreto">Consultando o Q-Acadêmico… (a primeira vez pode demorar)</p>';

      async function carregarDiarios(ano, periodo) {
        caixaQA.querySelectorAll('select, button').forEach((x) => { x.disabled = true; });
        try {
          sel.info = await QA.diarios(ano, periodo);
          sel.diario = null; sel.etapa = null; sel.avaliacoes = []; sel.avaliacao = null;
          desenharEscolha();
          if (conexao !== 'ok') { conexao = 'ok'; desenharIdentificacao(); }
        } catch (e) {
          caixaQA.innerHTML = `<p><b class="txt-aviso">Erro:</b> ${esc(e.message)}</p>
            <button type="button" id="qa-de-novo" class="btn">Tentar de novo</button>`;
          $('#qa-de-novo').addEventListener('click', () => carregarDiarios(ano, periodo));
          if (!sel.info) { conexao = 'falhou'; motivoFalha = e.message; desenharIdentificacao(); }
        }
      }

      async function carregarAvaliacoes() {
        sel.avaliacoes = []; sel.avaliacao = null;
        desenharEscolha('Consultando avaliações…');
        try {
          const r = await QA.avaliacoes(sel.diario.codigo, sel.etapa.etapa, sel.etapa.nEtapa);
          sel.avaliacoes = r.avaliacoes;
          desenharEscolha();
        } catch (e) {
          desenharEscolha('Erro: ' + e.message);
        }
      }

      function desenharEscolha(mensagem) {
        const info = sel.info;
        const combos = [];
        info.anos.forEach((a) => info.periodos.forEach((p) => combos.push(`${a}/${p}`)));
        const atual = `${info.ano}/${info.periodo}`;
        if (!combos.includes(atual)) combos.push(atual);
        const diarios = info.diarios.filter((d) => d.etapas.length);
        caixaQA.innerHTML = `
          <label>Período letivo
            <select id="qa-periodo">${combos.slice().reverse().map((c) => `<option ${c === atual ? 'selected' : ''}>${esc(c)}</option>`).join('')}</select></label>
          <label>Diário
            <select id="qa-diario"><option value="">— escolha —</option>
              ${diarios.map((d) => `<option value="${esc(d.codigo)}" ${sel.diario && sel.diario.codigo === d.codigo ? 'selected' : ''}>${esc(d.codigo)} · ${esc(d.disciplina)}${d.turma ? ' · ' + esc(d.turma) : ''}</option>`).join('')}
            </select></label>
          ${diarios.length ? '' : '<p class="discreto">Nenhum diário com etapas neste período.</p>'}
          ${sel.diario ? `
          <label>Etapa
            <select id="qa-etapa"><option value="">— escolha —</option>
              ${sel.diario.etapas.map((e) => `<option value="${esc(e.nEtapa)}" ${sel.etapa && sel.etapa.nEtapa === e.nEtapa ? 'selected' : ''}>${esc(e.rotulo)}</option>`).join('')}
            </select></label>` : ''}
          ${sel.etapa && !mensagem ? `
          <label>Avaliação no Q-Acadêmico
            <select id="qa-avaliacao"><option value="">— escolha —</option>
              <option value="__nova" ${sel.criando ? 'selected' : ''}>+ Criar nova avaliação no Q-Acadêmico</option>
              ${sel.avaliacoes.map((a) => `<option value="${esc(a.codigo)}" ${sel.avaliacao && sel.avaliacao.codigo === a.codigo ? 'selected' : ''}>${esc(a.descricao)} · máx. ${esc(a.notaMaxima)} · ${esc(a.data)}</option>`).join('')}
            </select></label>
          ${sel.criando ? `
          <div class="qa-nova">
            <p class="discreto">A avaliação será criada na etapa ${esc(sel.etapa.rotulo)} do diário ${esc(sel.diario.codigo)}, com os dados abaixo (confira: é assim que ela vai aparecer no Q-Acadêmico e no app).</p>
            <label>Descrição<input id="qa-nova-desc" maxlength="150" value="${esc(sel.nova.descricao)}"></label>
            <div class="qa-nova-linha">
              <label>Peso<input id="qa-nova-peso" inputmode="decimal" value="${esc(sel.nova.peso)}"></label>
              <label>Nota máxima<input id="qa-nova-max" inputmode="decimal" value="${esc(sel.nova.notaMaxima)}"></label>
            </div>
            <label>Data<input id="qa-nova-data" type="date" value="${esc(sel.nova.data)}"></label>
          </div>` : ''}
          <button type="button" id="qa-recarregar" class="btn btn-mini">Recarregar avaliações</button>` : ''}
          ${mensagem ? `<p class="discreto">${esc(mensagem)}</p>` : ''}
          <div class="acoes">
            <button type="button" id="qa-cancelar" class="btn">Cancelar</button>
            <button type="button" id="qa-usar" class="btn btn-primario" ${sel.avaliacao || sel.criando ? '' : 'disabled'}>${sel.criando ? 'Criar e usar' : 'Usar esta avaliação'}</button>
          </div>`;

        $('#qa-periodo').addEventListener('change', (ev) => {
          const [a, p] = ev.target.value.split('/');
          caixaQA.insertAdjacentHTML('beforeend', '<p class="discreto">Consultando…</p>');
          carregarDiarios(a, p);
        });
        $('#qa-diario').addEventListener('change', (ev) => {
          sel.diario = info.diarios.find((d) => d.codigo === ev.target.value) || null;
          sel.etapa = null; sel.avaliacoes = []; sel.avaliacao = null;
          desenharEscolha();
        });
        if ($('#qa-etapa')) $('#qa-etapa').addEventListener('change', (ev) => {
          sel.etapa = sel.diario.etapas.find((e) => e.nEtapa === ev.target.value) || null;
          if (sel.etapa) carregarAvaliacoes(); else desenharEscolha();
        });
        if ($('#qa-avaliacao')) $('#qa-avaliacao').addEventListener('change', (ev) => {
          sel.criando = ev.target.value === '__nova';
          sel.avaliacao = sel.criando ? null : (sel.avaliacoes.find((a) => a.codigo === ev.target.value) || null);
          if (sel.criando && !sel.nova) {
            const hoje = new Date();
            const iso = `${hoje.getFullYear()}-${String(hoje.getMonth() + 1).padStart(2, '0')}-${String(hoje.getDate()).padStart(2, '0')}`;
            const nm = av.notaMaxima;
            sel.nova = {
              descricao: av.rotulo || 'Prova',
              peso: '1',
              notaMaxima: Number.isFinite(nm) && nm > 0 ? String(nm).replace('.', ',') : '10',
              data: iso,
            };
          }
          desenharEscolha();
        });
        ['desc', 'peso', 'max', 'data'].forEach((k) => {
          const campo = $('#qa-nova-' + k);
          if (campo) campo.addEventListener('input', () => {
            sel.nova[{ desc: 'descricao', peso: 'peso', max: 'notaMaxima', data: 'data' }[k]] = campo.value;
          });
        });
        if ($('#qa-recarregar')) $('#qa-recarregar').addEventListener('click', carregarAvaliacoes);
        $('#qa-cancelar').addEventListener('click', desenharVinculo);
        $('#qa-usar').addEventListener('click', usar);
      }

      async function criarNova() {
        const n = sel.nova;
        const descricao = String(n.descricao || '').trim();
        const nm = parseFloat(String(n.notaMaxima).replace(',', '.'));
        const peso = parseFloat(String(n.peso).replace(',', '.'));
        const m = String(n.data || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
        if (!descricao || !Number.isFinite(nm) || nm <= 0 || !Number.isFinite(peso) || peso <= 0 || !m) {
          await avisar('Preencha descrição, peso, nota máxima e data da nova avaliação.');
          return null;
        }
        const data = `${m[3]}/${m[2]}/${m[1]}`;
        const ok = await perguntar(
          `Criar no Q-Acadêmico a avaliação "${descricao}" (peso ${String(peso).replace('.', ',')}, nota máxima ${String(nm).replace('.', ',')}, ${data}) na etapa ${sel.etapa.rotulo} do diário ${sel.diario.codigo}?`,
          [{ rotulo: 'Cancelar', valor: false }, { rotulo: 'Criar', valor: true, classe: 'btn-primario' }]);
        if (!ok) return null;
        desenharEscolha('Criando a avaliação no Q-Acadêmico…');
        const r = await QA.criarAvaliacao(sel.diario.codigo, sel.etapa.etapa, sel.etapa.nEtapa,
          { descricao, peso: String(peso), notaMaxima: String(nm), data });
        if (r.jaExistia) await avisar(`Já existia uma avaliação "${r.avaliacao.descricao}" nesta etapa. O app vai usar essa, sem criar outra.`);
        sel.avaliacoes.push(r.avaliacao);
        sel.criando = false;
        sel.avaliacao = r.avaliacao;
        return r.avaliacao;
      }

      async function usar() {
        if (sel.criando) {
          try {
            if (!(await criarNova())) { desenharEscolha(); return; }
          } catch (err) {
            desenharEscolha('Erro ao criar: ' + err.message);
            return;
          }
        }
        const d = sel.diario, e = sel.etapa, a = sel.avaliacao;
        desenharEscolha('Carregando a lista da turma…');
        try {
          const r = await QA.alunos(d.codigo, e.nEtapa, a.codigo);
          const notaMax = r.notaMaxima != null ? r.notaMaxima : parseFloat(String(a.notaMaxima).replace(',', '.'));
          av.qacad = {
            ano: sel.info.ano, periodo: sel.info.periodo,
            pauta: d.codigo, disciplina: d.disciplina, turma: d.turma, curso: d.curso, turno: d.turno,
            etapa: e.etapa, nEtapa: e.nEtapa, etapaRotulo: e.rotulo,
            avaliacao: a.codigo, avaliacaoRotulo: a.descricao, data: a.data,
            notaMaxima: Number.isFinite(notaMax) ? notaMax : null,
            alunos: r.alunos.map((x) => ({ codMatricula: x.codMatricula, matricula: x.matricula, nome: x.nome, situacao: x.situacaoDiario })),
            vinculadaEm: new Date().toISOString(),
          };
          desenharVinculo();
        } catch (err) {
          desenharEscolha('Erro: ' + err.message);
        }
      }

      QA.acordar();
      await carregarDiarios();
    }
    desenharVinculo();
    // Ao abrir: com o Q-Acadêmico configurado e a prova sem vínculo, já começa a escolha lá.
    QA.configurado().then((ok) => {
      if (!ok) { conexao = 'sem-config'; desenharIdentificacao(); return; }
      if (av.qacad) { conexao = 'ok'; return; }
      escolherNoQA();
    });

    $('#form-av').addEventListener('submit', async (ev) => {
      ev.preventDefault();
      if (av.qacad) sincronizarComQA(av); else lerCamposManuais();
      if (!av.disciplina && !av.turma && !av.rotulo) {
        avisar(conexao === 'sem-config' || conexao === 'falhou'
          ? 'Informe ao menos a disciplina, a turma ou o nome da avaliação.'
          : 'Escolha a avaliação no Q-Acadêmico: diário, etapa e avaliação.');
        return;
      }
      await DB.salvarAvaliacao(av);
      telaAvaliacao(av);
    });
  }

  // Aceita "ABCDE...", "1-A 2-B ...", uma letra por linha, CSV "1;A" etc.
  function interpretarGabarito(texto, n) {
    const t = String(texto || '').toUpperCase();
    let letras = t.match(/\b[A-EX]\b/g);
    if (!letras || letras.length !== n) {
      const corrido = t.replace(/[^A-Z]/g, '');
      letras = /^[A-EX]+$/.test(corrido) ? corrido.split('') : null;
    }
    if (!letras || letras.length !== n) return null;
    return letras;
  }

  // ===========================================================================
  // Tela: avaliação (tabela de leituras)
  // ===========================================================================
  async function telaAvaliacao(av) {
    estado.tela = 'avaliacao';
    estado.avaliacao = av;
    estado.leituras = (await DB.listarLeituras(av.id)).sort((a, b) => a.final.localeCompare(b.final));
    definirTopo(nomeAvaliacao(av), telaInicio);

    const rep = finaisRepetidos(estado.leituras);
    const notas = estado.leituras.map((l) => calcularNota(av, l.respostas));
    const validas = notas.filter((n) => n.nota != null).map((n) => n.nota);
    const media = validas.length ? validas.reduce((a, b) => a + b, 0) / validas.length : null;
    const comAlerta = estado.leituras.filter((l) => alertasDe(l, rep).some((a) => a.tipo !== 'info')).length;

    conteudo.innerHTML = `
      <div class="resumo">
        <div><span class="resumo-num">${estado.leituras.length}</span><span>cartões</span></div>
        <div><span class="resumo-num">${media == null ? '—' : fmtNum(media, 1)}</span><span>média</span></div>
        <div><span class="resumo-num ${comAlerta ? 'txt-aviso' : ''}">${comAlerta}</span><span>com alerta</span></div>
      </div>
      <p class="gab-resumo">Gabarito: <code>${esc(av.gabarito.map((g) => g || '?').join(''))}</code>
        · nota máxima ${fmtNum(av.notaMaxima, 1)}
        ${gabaritoCompleto(av) ? '' : '<br><b class="txt-aviso">Gabarito incompleto — as notas aparecem quando ele for informado.</b>'}</p>

      <button id="btn-ler" class="btn btn-primario btn-largo">📷 Ler cartões</button>

      ${av.qacad ? `
      <div class="qa-caixa">
        <p class="qa-resumo">${esc(descricaoVinculo(av.qacad))}</p>
        ${av.qacad.ultimoLancamento ? `<p class="discreto">Último lançamento: ${esc(fmtDataHora(av.qacad.ultimoLancamento.em))} · ${av.qacad.ultimoLancamento.gravadas} nota(s) gravada(s) e conferida(s).</p>` : ''}
        <button id="btn-lancar" class="btn btn-primario btn-largo">⬆ Lançar notas no Q-Acadêmico</button>
      </div>` : ''}

      <div class="acoes">
        <button id="btn-csv" class="btn">Exportar CSV</button>
        <button id="btn-json" class="btn">Exportar JSON</button>
        <button id="btn-editar" class="btn">Editar</button>
        <button id="btn-excluir" class="btn btn-perigo">Excluir</button>
      </div>

      ${estado.leituras.length ? `
      <table class="tabela">
        <thead><tr><th>Final</th><th>Respostas</th><th>Acertos</th><th>Nota</th><th></th></tr></thead>
        <tbody>
          ${estado.leituras.map((l, i) => {
            const al = alertasDe(l, rep);
            const grave = al.some((a) => a.tipo === 'erro') ? 'erro' : al.some((a) => a.tipo === 'aviso') ? 'aviso' : '';
            return `<tr data-id="${esc(l.id)}" class="${grave ? 'linha-' + grave : ''}">
              <td class="mono">${esc(l.final)}${(() => {
                const m = alunoDoFinal(av, l.final);
                if (!m) return '';
                if (m.aluno) return `<span class="nome-aluno">${esc(m.aluno.nome)}</span>`;
                return `<span class="nome-aluno txt-aviso">${m.ambiguo ? 'final ambíguo' : 'fora da turma'}</span>`;
              })()}</td>
              <td class="mono pequeno">${esc(respostasTexto(l.respostas))}</td>
              <td>${notas[i].acertos}</td>
              <td>${notas[i].nota == null ? '—' : fmtNum(notas[i].nota, 2)}</td>
              <td>${grave === 'erro' ? '⛔' : grave === 'aviso' ? '⚠️' : ''}</td>
            </tr>`;
          }).join('')}
        </tbody>
      </table>
      <p class="discreto">Toque numa linha para ver o cartão e corrigir.</p>` : `
      <div class="vazio"><p>Nenhum cartão lido ainda.</p></div>`}`;

    $('#btn-ler').addEventListener('click', abrirLeitor);
    if ($('#btn-lancar')) $('#btn-lancar').addEventListener('click', () => telaLancar(av));
    $('#btn-csv').addEventListener('click', () => exportar('csv'));
    $('#btn-json').addEventListener('click', () => exportar('json'));
    $('#btn-editar').addEventListener('click', () => telaFormAvaliacao(av));
    $('#btn-excluir').addEventListener('click', async () => {
      const ok = await perguntar(`Excluir "${nomeAvaliacao(av)}" e as ${estado.leituras.length} leitura(s)? Esta ação não pode ser desfeita.`,
        [{ rotulo: 'Cancelar', valor: false }, { rotulo: 'Excluir', valor: true, classe: 'btn-perigo' }]);
      if (!ok) return;
      await DB.excluirAvaliacao(av.id);
      telaInicio();
    });
    conteudo.querySelectorAll('tbody tr').forEach((tr) => tr.addEventListener('click', () => {
      const l = estado.leituras.find((x) => x.id === tr.dataset.id);
      if (l) telaRevisao(l, { origem: 'tabela' });
    }));
  }

  // ===========================================================================
  // Tela: lançar notas no Q-Acadêmico
  // ===========================================================================
  async function telaLancar(av) {
    estado.tela = 'lancar';
    definirTopo('Lançar notas', () => telaAvaliacao(av));
    const q = av.qacad;
    if (!q) return telaAvaliacao(av);
    if (!gabaritoCompleto(av)) {
      await avisar('Informe o gabarito completo antes de lançar as notas.');
      return telaAvaliacao(av);
    }
    const leituras = (await DB.listarLeituras(av.id)).sort((a, b) => a.final.localeCompare(b.final));
    if (!leituras.length) {
      await avisar('Ainda não há cartões lidos nesta avaliação.');
      return telaAvaliacao(av);
    }
    conteudo.innerHTML = '<p class="discreto">Consultando a avaliação no Q-Acadêmico… (a primeira vez pode demorar)</p>';
    QA.acordar();
    let dados;
    try {
      dados = await QA.alunos(q.pauta, q.nEtapa, q.avaliacao);
    } catch (e) {
      erroQA(e, () => telaLancar(av));
      return;
    }
    if (estado.tela !== 'lancar') return;

    // Atualiza a turma guardada (alguém pode ter entrado ou saído do diário).
    q.alunos = dados.alunos.map((x) => ({ codMatricula: x.codMatricula, matricula: x.matricula, nome: x.nome, situacao: x.situacaoDiario }));
    if (dados.notaMaxima != null) q.notaMaxima = dados.notaMaxima;
    const maxAntes = av.notaMaxima;
    sincronizarComQA(av);
    const maxMudou = av.notaMaxima !== maxAntes;
    await DB.salvarAvaliacao(av);
    const atual = {};
    dados.alunos.forEach((x) => { atual[x.codMatricula] = x; });

    // Conversão para a nota máxima da avaliação no Q-Acadêmico.
    const maxQA = q.notaMaxima != null ? q.notaMaxima : av.notaMaxima;
    const fator = av.notaMaxima ? maxQA / av.notaMaxima : 1;

    // Plano: o que vai, o que já está igual, o que tem nota diferente, o que não casa.
    const porAluno = {};
    const semAluno = [];
    leituras.forEach((l) => {
      const n = calcularNota(av, l.respostas);
      const m = alunoDoFinal(av, l.final);
      if (!m) { semAluno.push({ l, motivo: 'matrícula incompleta' }); return; }
      if (m.ambiguo) { semAluno.push({ l, motivo: `${m.ambiguo.length} estudantes terminam em ${l.final}` }); return; }
      if (m.nenhum) { semAluno.push({ l, motivo: 'não está na turma deste diário' }); return; }
      const cod = m.aluno.codMatricula;
      (porAluno[cod] = porAluno[cod] || []).push({ l, nota: n.nota });
    });
    const itens = [];
    Object.entries(porAluno).forEach(([cod, lista]) => {
      const aluno = atual[cod] || q.alunos.find((x) => x.codMatricula === cod);
      if (lista.length > 1) {
        lista.forEach((x) => semAluno.push({ l: x.l, motivo: `mais de um cartão para ${aluno.nome}` }));
        return;
      }
      const valor = Math.round(lista[0].nota * fator * 100) / 100;
      const texto = notaQA(valor);
      const existente = numeroQA(aluno.nota);
      let tipo = 'novo';
      if (existente != null && existente === valor) tipo = 'igual';
      else if (existente != null) tipo = 'diferente';
      itens.push({ cod, aluno, final: lista[0].l.final, valor, texto, existente: aluno.nota, tipo, substituir: false });
    });
    itens.sort((a, b) => a.aluno.nome.localeCompare(b.aluno.nome, 'pt-BR'));
    const comCartao = new Set(itens.map((i) => i.cod));
    const semCartao = dados.alunos.filter((x) => !comCartao.has(x.codMatricula));

    const novos = itens.filter((i) => i.tipo === 'novo');
    const iguais = itens.filter((i) => i.tipo === 'igual');
    const diferentes = itens.filter((i) => i.tipo === 'diferente');
    const situacao = (a) => (a.situacaoDiario && !/cursando/i.test(a.situacaoDiario) ? ` <span class="txt-aviso">(${esc(a.situacaoDiario)})</span>` : '');
    const linha = (i, extra) => `<tr><td class="esq">${esc(i.aluno.nome)}${situacao(i.aluno)}</td><td class="mono">${esc(i.final)}</td>${extra}</tr>`;

    conteudo.innerHTML = `
      <p class="qa-resumo">${esc(descricaoVinculo(q))}</p>
      ${Math.abs(fator - 1) > 1e-9 ? `<p class="aviso-caixa">A nota máxima desta avaliação no Q-Acadêmico é ${esc(fmtNum(maxQA, 1))};
        a prova vale ${esc(fmtNum(av.notaMaxima, 1))}. As notas foram convertidas proporcionalmente.</p>` : ''}
      ${maxMudou ? `<p class="aviso-caixa">A nota máxima no Q-Acadêmico é ${esc(fmtNum(av.notaMaxima, 2))}
        (no app estava ${esc(fmtNum(maxAntes, 2))}). O app passou a usar a do Q-Acadêmico e recalculou as notas.</p>` : ''}

      <h2 class="secao">Serão lançadas (${novos.length})</h2>
      ${novos.length ? `<table class="tabela tabela-fixa"><thead><tr><th class="esq">Estudante</th><th>Final</th><th>Nota</th></tr></thead>
        <tbody>${novos.map((i) => linha(i, `<td><b>${esc(i.texto)}</b></td>`)).join('')}</tbody></table>` : '<p class="discreto">Nenhuma.</p>'}

      ${diferentes.length ? `
      <h2 class="secao">Já têm outra nota no Q-Acadêmico (${diferentes.length})</h2>
      <p class="discreto">Por segurança, estas não são alteradas. Marque as que devem ser substituídas.</p>
      <table class="tabela tabela-fixa"><thead><tr><th class="esq">Estudante</th><th>Final</th><th>Atual → nova</th><th>Substituir</th></tr></thead>
        <tbody>${diferentes.map((i) => linha(i, `<td>${esc(i.existente)} → <b>${esc(i.texto)}</b></td>
          <td><input type="checkbox" class="chk-subst" data-cod="${esc(i.cod)}" aria-label="Substituir a nota de ${esc(i.aluno.nome)}"></td>`)).join('')}</tbody></table>` : ''}

      ${iguais.length ? `<h2 class="secao">Já estão com a mesma nota (${iguais.length})</h2>
        <p class="discreto">${iguais.map((i) => esc(i.aluno.nome)).join(', ')}</p>` : ''}

      ${semAluno.length ? `
      <h2 class="secao">Cartões que não serão lançados (${semAluno.length})</h2>
      <table class="tabela tabela-fixa"><thead><tr><th>Final</th><th class="esq">Motivo</th></tr></thead>
        <tbody>${semAluno.map((x) => `<tr data-id="${esc(x.l.id)}" class="linha-erro"><td class="mono">${esc(x.l.final)}</td><td class="esq">${esc(x.motivo)}</td></tr>`).join('')}</tbody></table>
      <p class="discreto">Toque num cartão para corrigir a matrícula; depois volte a esta tela.</p>` : ''}

      ${semCartao.length ? `<h2 class="secao">Estudantes sem cartão (${semCartao.length})</h2>
        <p class="discreto">Não serão alterados: ${semCartao.map((x) => esc(x.nome)).join(', ')}.</p>` : ''}

      <button id="btn-gravar" class="btn btn-primario btn-largo"></button>
      <p class="discreto">Nada é gravado antes da sua confirmação. Depois de gravar, o app relê a página do Q-Acadêmico e confere nota por nota.</p>`;

    const botao = $('#btn-gravar');
    function selecionados() {
      return itens.filter((i) => i.tipo === 'novo' || (i.tipo === 'diferente' && i.substituir));
    }
    function atualizarBotao() {
      const n = selecionados().length;
      botao.textContent = n ? `Lançar ${n} nota(s)` : 'Nada a lançar';
      botao.disabled = !n;
    }
    conteudo.querySelectorAll('.chk-subst').forEach((c) => c.addEventListener('change', () => {
      const i = itens.find((x) => x.cod === c.dataset.cod);
      if (i) i.substituir = c.checked;
      atualizarBotao();
    }));
    conteudo.querySelectorAll('tr[data-id]').forEach((tr) => tr.addEventListener('click', () => {
      const l = leituras.find((x) => x.id === tr.dataset.id);
      if (l) { estado.leituras = leituras; telaRevisao(l, { origem: 'tabela' }); }
    }));
    atualizarBotao();

    botao.addEventListener('click', async () => {
      const lista = selecionados();
      if (!lista.length) return;
      const subst = lista.filter((i) => i.tipo === 'diferente').length;
      const ok = await perguntar(
        `Gravar ${lista.length} nota(s) no Q-Acadêmico em "${q.avaliacaoRotulo}" (${q.etapaRotulo}, diário ${q.pauta})?` +
        (subst ? ` ${subst} delas substituem notas que já estavam lá.` : ''),
        [{ rotulo: 'Cancelar', valor: false }, { rotulo: 'Gravar', valor: true, classe: 'btn-primario' }]);
      if (!ok) return;
      botao.disabled = true;
      botao.textContent = 'Gravando no Q-Acadêmico…';
      const notas = {};
      lista.forEach((i) => { notas[i.cod] = i.texto; });
      let r;
      try {
        r = await QA.lancar(q.pauta, q.nEtapa, q.avaliacao, notas);
      } catch (e) {
        await avisar('O lançamento não foi concluído: ' + e.message + ' Confira a avaliação no Q-Acadêmico antes de tentar de novo.');
        telaLancar(av);
        return;
      }
      const falhas = (r.conferencia || []).filter((c) => !c.ok);
      q.ultimoLancamento = { em: new Date().toISOString(), gravadas: r.gravadas || 0, falhas: falhas.length };
      await DB.salvarAvaliacao(av);
      const nomePorCod = {};
      itens.forEach((i) => { nomePorCod[i.cod] = i.aluno.nome; });
      conteudo.innerHTML = `
        <div class="vazio">
          <p class="resultado-ok">${falhas.length ? '⚠' : '✓'} ${r.gravadas || 0} nota(s) gravada(s) e conferida(s) no Q-Acadêmico.</p>
          ${falhas.length ? `<p><b class="txt-aviso">${falhas.length} nota(s) não conferem depois da gravação:</b></p>
            <table class="tabela"><thead><tr><th class="esq">Estudante</th><th>Enviada</th><th>No Q-Acadêmico</th></tr></thead>
            <tbody>${falhas.map((f) => `<tr class="linha-erro"><td class="esq">${esc(nomePorCod[f.codMatricula] || f.codMatricula)}</td><td>${esc(f.enviada)}</td><td>${esc(f.gravada == null ? '—' : f.gravada || 'vazia')}</td></tr>`).join('')}</tbody></table>
            <p class="discreto">Confira essas notas diretamente no Q-Acadêmico.</p>` : ''}
        </div>
        <button id="btn-voltar-av" class="btn btn-primario btn-largo">Voltar à avaliação</button>`;
      vibrar(falhas.length ? [180] : [50, 40, 50]);
      $('#btn-voltar-av').addEventListener('click', () => telaAvaliacao(av));
    });
  }

  // ===========================================================================
  // Exportação
  // ===========================================================================
  function linhasExportacao(av, leituras) {
    const rep = finaisRepetidos(leituras);
    return leituras.slice().sort((a, b) => a.final.localeCompare(b.final)).map((l) => {
      const n = calcularNota(av, l.respostas);
      return {
        final: l.final,
        respostas: respostasTexto(l.respostas),
        acertos: n.acertos,
        nota: n.nota,
        alertas: alertasDe(l, rep).map((a) => a.texto),
        corrigida: !!l.corrigida,
        lidaEm: l.lidaEm,
      };
    });
  }

  function gerarCSV(av, linhas) {
    const q = av.gabarito.length;
    const cab = ['final_matricula'];
    for (let i = 1; i <= q; i++) cab.push('q' + i);
    cab.push('acertos', 'nota', 'alertas', 'corrigida_manualmente', 'lida_em');
    const campo = (v) => {
      const s = v == null ? '' : String(v);
      return /[;"\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
    };
    const linhas2 = linhas.map((l) => {
      const cols = ['="' + l.final + '"'];   // preserva zeros à esquerda no Excel
      for (let i = 0; i < q; i++) cols.push(l.respostas[i] === '-' ? '' : l.respostas[i]);
      cols.push(l.acertos, l.nota == null ? '' : fmtNum(l.nota, 2), l.alertas.join(' | '),
        l.corrigida ? 'sim' : 'não', fmtDataHora(l.lidaEm));
      return cols.map(campo).join(';');
    });
    return '﻿' + [cab.join(';')].concat(linhas2).join('\r\n') + '\r\n';
  }

  function gerarJSON(av, linhas) {
    return JSON.stringify({
      formato: 'leitura-cartoes-resposta',
      versaoFormato: 1,
      app: VERSAO_APP,
      exportadoEm: new Date().toISOString(),
      avaliacao: {
        id: av.id,
        disciplina: av.disciplina,
        turma: av.turma,
        rotulo: av.rotulo,
        notaMaxima: av.notaMaxima,
        layout: av.layout,
        numQuestoes: av.gabarito.length,
        gabarito: av.gabarito.map((g) => g || '?').join(''),
        gabaritoCompleto: gabaritoCompleto(av),
      },
      legendaRespostas: { '-': 'em branco', '*': 'marcação dupla', X: 'questão anulada (no gabarito)' },
      leituras: linhas,
    }, null, 2);
  }

  async function exportar(tipo) {
    const av = estado.avaliacao;
    if (!estado.leituras.length) { avisar('Ainda não há cartões lidos nesta avaliação.'); return; }
    const linhas = linhasExportacao(av, estado.leituras);
    const pendencias = linhas.filter((l) => l.final.includes('?')).length;
    if (pendencias || !gabaritoCompleto(av)) {
      const msg = [
        pendencias ? `${pendencias} cartão(ões) com matrícula incompleta.` : '',
        !gabaritoCompleto(av) ? 'O gabarito está incompleto: a coluna de nota sairá vazia.' : '',
        'Exportar mesmo assim?',
      ].filter(Boolean).join(' ');
      const ok = await perguntar(msg, [{ rotulo: 'Cancelar', valor: false }, { rotulo: 'Exportar', valor: true, classe: 'btn-primario' }]);
      if (!ok) return;
    }
    const data = new Date().toISOString().slice(0, 10);
    const base = `${slug(nomeAvaliacao(av))}-${data}`;
    const arquivo = tipo === 'csv'
      ? new File([gerarCSV(av, linhas)], base + '.csv', { type: 'text/csv' })
      : new File([gerarJSON(av, linhas)], base + '.json', { type: 'application/json' });

    if (navigator.canShare && navigator.canShare({ files: [arquivo] })) {
      try {
        await navigator.share({ files: [arquivo], title: arquivo.name });
        return;
      } catch (e) {
        if (e.name === 'AbortError') return;
      }
    }
    const url = URL.createObjectURL(arquivo);
    const a = document.createElement('a');
    a.href = url;
    a.download = arquivo.name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }

  // ===========================================================================
  // Processamento de uma imagem (câmera ou galeria)
  // ===========================================================================
  // Recebe um canvas com a imagem em resolução cheia. Devolve a leitura ou um motivo de falha.
  async function processarCanvas(canvas) {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
    const gray = OMR.rgbaParaCinza(img.data, img.width, img.height);
    const det = OMR.detectarCartao(gray, img.width, img.height, LAYOUT);
    if (!det.ok) return { ok: false, motivo: det.motivo };
    const r = OMR.lerCartao(gray, img.width, img.height, LAYOUT, det);
    const ret = OMR.retificarRGBA(img.data, img.width, img.height, det.H,
      -0.5, -0.5, LAYOUT.largura + 0.5, LAYOUT.altura + 0.5, PX_POR_MM_IMAGEM);
    const cv = document.createElement('canvas');
    cv.width = ret.width; cv.height = ret.height;
    cv.getContext('2d').putImageData(new ImageData(ret.data, ret.width, ret.height), 0, 0);
    const imagem = await new Promise((res) => cv.toBlob(res, 'image/jpeg', 0.8));

    const leitura = {
      id: novoId(),
      avaliacaoId: estado.avaliacao.id,
      final: r.final,
      respostas: r.questoes.map((q) => (q.status === 'marcada' ? q.valor : q.status === 'dupla' ? '*' : '')),
      leituraOriginal: {
        final: r.final,
        respostas: r.questoes.map((q) => (q.status === 'marcada' ? q.valor : q.status === 'dupla' ? '*' : '')),
        preenchimentoQuestoes: r.questoes.map((q) => q.fills.map((f) => Math.round(f * 100) / 100)),
        preenchimentoMatricula: r.digitos.map((d) => d.fills.map((f) => Math.round(f * 100) / 100)),
      },
      alertas: r.alertas,
      corrigida: false,
      revisada: false,
      imagem,
      lidaEm: new Date().toISOString(),
    };
    // Recorte dos dígitos escritos à mão (só para mostrar na tela congelada; não é guardado à parte).
    const ce = LAYOUT.matricula.caixasEscritas;
    const escrita = document.createElement('canvas');
    const ew = (ce.x1 - ce.x0) * PX_POR_MM_IMAGEM, eh = (ce.y1 - ce.y0) * PX_POR_MM_IMAGEM;
    escrita.width = Math.round(ew * 2); escrita.height = Math.round(eh * 2);
    const ec = escrita.getContext('2d');
    ec.imageSmoothingQuality = 'high';
    ec.drawImage(cv, (ce.x0 + 0.5) * PX_POR_MM_IMAGEM, (ce.y0 + 0.5) * PX_POR_MM_IMAGEM, ew, eh, 0, 0, escrita.width, escrita.height);
    return { ok: true, leitura, H: det.H, escrita };
  }

  const MOTIVOS = {
    poucos_quadrados: 'Não encontrei os quadrados pretos do cartão.',
    grade_nao_encontrada: 'Não reconheci a posição do cartão. Enquadre o cartão inteiro.',
    imagem_sem_nitidez: 'A imagem está sem nitidez. Segure firme e aproxime um pouco.',
  };

  // Motivo para chamar atenção na leitura (ou null se está tudo claro).
  function motivoAtencao(l) {
    const a = l.alertas;
    if (l.final.includes('?')) return 'Matrícula incompleta';
    if (a.matricula === 'dupla') return 'Matrícula com marcação dupla';
    if (estado.leituras.some((x) => x.final === l.final)) return `Matrícula ${l.final} já foi lida`;
    if (a.matricula === 'duvidosa') return 'Matrícula com leitura duvidosa';
    if (a.dupla.length) return 'Marcação dupla: ' + a.dupla.join(', ');
    if (a.duvidosa.length) return 'Leitura duvidosa: ' + a.duvidosa.join(', ');
    return null;
  }

  function lerPreferencia(nome, padrao) {
    try {
      const v = localStorage.getItem('pref-' + nome);
      return v == null ? padrao : JSON.parse(v);
    } catch (e) { return padrao; }
  }
  function gravarPreferencia(nome, valor) {
    try { localStorage.setItem('pref-' + nome, JSON.stringify(valor)); } catch (e) { /* sem armazenamento */ }
  }

  // ===========================================================================
  // Leitor (câmera)
  // ===========================================================================
  const video = $('#leitor-video');
  const sobreposicao = $('#leitor-sobreposicao');
  const canvasDeteccao = document.createElement('canvas');

  function statusLeitor(texto) { $('#leitor-status').textContent = texto; }

  function atualizarContador() {
    const n = estado.leituras.length;
    $('#leitor-contador').textContent = `${n} ${n === 1 ? 'cartão' : 'cartões'}`;
  }

  let toastTimer = null;
  function toast(html, ms) {
    const t = $('#leitor-toast');
    t.innerHTML = html;
    t.classList.remove('oculto');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add('oculto'), ms || 2500);
  }

  async function abrirLeitor() {
    prepararSom();
    const L = estado.leitor;
    $('#leitor').classList.remove('oculto');
    document.body.classList.add('sem-rolagem');
    atualizarContador();
    L.roi = null;
    L.cantosAnteriores = null;
    L.aguardandoTroca = false;
    L.estaveis = 0;
    if (!L.stream) {
      try {
        L.stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
        });
      } catch (e) {
        statusLeitor('Câmera indisponível. Use o botão 🖼 para escolher fotos.');
        return;
      }
      video.srcObject = L.stream;
      L.track = L.stream.getVideoTracks()[0];
      const cap = L.track.getCapabilities ? L.track.getCapabilities() : {};
      $('#leitor-lanterna').classList.toggle('oculto', !cap.torch);
    }
    await video.play().catch(() => {});
    L.ativo = true;
    statusLeitor('Enquadre o cartão');
    agendarDeteccao();
  }

  function pausarLeitor() {
    const L = estado.leitor;
    L.ativo = false;
    clearTimeout(L.timer);
  }

  function pararCamera() {
    const L = estado.leitor;
    pausarLeitor();
    if (L.stream) {
      L.stream.getTracks().forEach((t) => t.stop());
      L.stream = null;
      L.track = null;
      L.lanterna = false;
    }
    video.srcObject = null;
    limparSobreposicao();
  }

  function fecharLeitor() {
    pararCamera();
    estado.leitor.filaGaleria = [];
    $('#leitor').classList.add('oculto');
    document.body.classList.remove('sem-rolagem');
    telaAvaliacao(estado.avaliacao);
  }

  async function voltarAoLeitor() {
    const L = estado.leitor;
    if (!L.stream) {
      const aguardando = L.aguardandoTroca;
      await abrirLeitor();
      L.aguardandoTroca = aguardando;
    } else {
      $('#leitor').classList.remove('oculto');
      document.body.classList.add('sem-rolagem');
      atualizarContador();
      L.ativo = true;
      L.estaveis = 0;
    }
    if (L.filaGaleria.length) { processarFilaGaleria(); return; }
    agendarDeteccao();
  }

  function agendarDeteccao() {
    const L = estado.leitor;
    clearTimeout(L.timer);
    if (!L.ativo) return;
    L.timer = setTimeout(detectarQuadro, INTERVALO_DETECCAO_MS);
  }

  function limparSobreposicao() {
    const ctx = sobreposicao.getContext('2d');
    ctx.clearRect(0, 0, sobreposicao.width, sobreposicao.height);
  }

  // Converte coordenadas do vídeo para a tela (o vídeo é exibido com object-fit: cover).
  function mapaVideoTela() {
    const vw = video.videoWidth, vh = video.videoHeight;
    const cw = sobreposicao.clientWidth, ch = sobreposicao.clientHeight;
    const s = Math.max(cw / vw, ch / vh);
    return { s, ox: (cw - vw * s) / 2, oy: (ch - vh * s) / 2, cw, ch };
  }

  // Moldura-sugestão, em pixels do vídeo. Serve só de referência: o cartão pode
  // ficar em qualquer posição da tela, desde que apareça inteiro.
  function moldura() {
    const m = mapaVideoTela();
    const visX0 = -m.ox / m.s, visY0 = -m.oy / m.s;
    const visW = m.cw / m.s, visH = m.ch / m.s;
    const s = Math.min((visW * FRACAO_LARGURA_GUIA) / LAYOUT.largura, (visH * 0.62) / LAYOUT.altura);
    const w = LAYOUT.largura * s, h = LAYOUT.altura * s;
    const x0 = visX0 + (visW - w) / 2;
    const y0 = visY0 + (visH - h) / 2 - visH * 0.03;
    return { x0, y0, s, w, h };
  }

  // Parte do vídeo que aparece na tela (o vídeo é exibido com object-fit: cover).
  function areaVisivel() {
    const m = mapaVideoTela();
    const x0 = Math.max(0, -m.ox / m.s), y0 = Math.max(0, -m.oy / m.s);
    const x1 = Math.min(video.videoWidth, (m.cw - m.ox) / m.s);
    const y1 = Math.min(video.videoHeight, (m.ch - m.oy) / m.s);
    return { x0, y0, x1, y1 };
  }

  // Desenha a moldura-sugestão (só os cantos) e, se houver, o cartão encontrado.
  // cartao: { cantos: [[x,y]×4] em px do vídeo, quadrados: [[x,y]...], pronto: bool }
  function desenharMoldura(g, cartao, capturando) {
    const m = mapaVideoTela();
    const dpr = window.devicePixelRatio || 1;
    if (sobreposicao.width !== Math.round(m.cw * dpr) || sobreposicao.height !== Math.round(m.ch * dpr)) {
      sobreposicao.width = Math.round(m.cw * dpr);
      sobreposicao.height = Math.round(m.ch * dpr);
    }
    const ctx = sobreposicao.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, m.cw, m.ch);
    const tela = (x, y) => [x * m.s + m.ox, y * m.s + m.oy];

    // Cantos da moldura-sugestão.
    const [ax, ay] = tela(g.x0, g.y0);
    const bw = g.w * m.s, bh = g.h * m.s;
    const t = Math.min(bw, bh) * 0.12;
    ctx.lineWidth = 3;
    ctx.strokeStyle = 'rgba(255,255,255,0.55)';
    ctx.beginPath();
    [[ax, ay, 1, 1], [ax + bw, ay, -1, 1], [ax + bw, ay + bh, -1, -1], [ax, ay + bh, 1, -1]].forEach(([x, y, dx, dy]) => {
      ctx.moveTo(x + dx * t, y); ctx.lineTo(x, y); ctx.lineTo(x, y + dy * t);
    });
    ctx.stroke();

    if (!cartao) return;
    const cor = capturando || cartao.pronto ? '#22c55e' : '#facc15';
    ctx.lineWidth = 4;
    ctx.strokeStyle = cor;
    ctx.beginPath();
    cartao.cantos.forEach(([x, y], i) => {
      const [px, py] = tela(x, y);
      if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
    });
    ctx.closePath();
    ctx.stroke();
    if (capturando) {
      ctx.fillStyle = 'rgba(34,197,94,0.25)';
      ctx.fill();
    }
    ctx.fillStyle = cor;
    cartao.quadrados.forEach(([x, y]) => {
      const [px, py] = tela(x, y);
      ctx.beginPath();
      ctx.arc(px, py, 5, 0, Math.PI * 2);
      ctx.fill();
    });
  }

  function detectarQuadro() {
    const L = estado.leitor;
    if (!L.ativo || L.ocupado) return agendarDeteccao();
    if (!video.videoWidth) return agendarDeteccao();

    const g = moldura();
    // Enquanto procura, analisa toda a parte visível do vídeo; depois de encontrar o cartão,
    // analisa só a região em volta dele (mais resolução com o mesmo custo).
    const v = areaVisivel();
    const r = L.roi || v;
    const tamanho = L.roi ? TAMANHO_ANALISE : TAMANHO_ANALISE_TELA;
    const cx0 = Math.floor(r.x0), cy0 = Math.floor(r.y0);
    const cx1 = Math.ceil(r.x1), cy1 = Math.ceil(r.y1);
    const k = Math.min(1, tamanho / Math.max(cx1 - cx0, cy1 - cy0));
    const w = Math.max(1, Math.round((cx1 - cx0) * k)), h = Math.max(1, Math.round((cy1 - cy0) * k));
    canvasDeteccao.width = w; canvasDeteccao.height = h;
    const ctx = canvasDeteccao.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(video, cx0, cy0, cx1 - cx0, cy1 - cy0, 0, 0, w, h);
    const img = ctx.getImageData(0, 0, w, h);
    const gray = OMR.rgbaParaCinza(img.data, w, h);
    const det = OMR.detectarCartao(gray, w, h, LAYOUT, { tamanhoDeteccao: tamanho, minContrasteAneis: 0, minQuadrados: 6 });

    // Converte o que foi encontrado para pixels do vídeo e avalia se dá para ler.
    let cartao = null;
    let problema = 'ausente';
    if (det.ok) {
      const vid = (q) => [cx0 + q[0] / k, cy0 + q[1] / k];
      const mm = (x, y) => vid(OMR.aplicarH(det.H, x, y));
      const cantos = [mm(0, 0), mm(LAYOUT.largura, 0), mm(LAYOUT.largura, LAYOUT.altura), mm(0, LAYOUT.altura)];
      const dist = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1]);
      const lados = [dist(cantos[0], cantos[1]), dist(cantos[1], cantos[2]), dist(cantos[2], cantos[3]), dist(cantos[3], cantos[0])];
      const diag = (dist(cantos[0], cantos[2]) + dist(cantos[1], cantos[3])) / 2;
      const pxPorMm = diag / Math.hypot(LAYOUT.largura, LAYOUT.altura);
      const quadrados = det.pares.map((p) => vid(p.img));
      // Erro da grade: quadrado encontrado × posição prevista pela homografia.
      let erroMax = 0;
      det.pares.forEach((p) => {
        const prev = mm(p.mm[0], p.mm[1]);
        erroMax = Math.max(erroMax, dist(prev, vid(p.img)) / pxPorMm);
      });
      const inclinacao = Math.max(lados[0] / lados[2], lados[2] / lados[0], lados[1] / lados[3], lados[3] / lados[1]);
      const folga = 2;
      const dentro = cantos.every(([x, y]) => x >= v.x0 + folga && x <= v.x1 - folga && y >= v.y0 + folga && y <= v.y1 - folga);
      const movimento = L.cantosAnteriores
        ? Math.max(...cantos.map((c, i) => dist(c, L.cantosAnteriores[i]))) / diag
        : 1;
      L.cantosAnteriores = cantos;

      if (det.pares.length < MIN_QUADRADOS_CAPTURA || erroMax > ERRO_MAX_GRADE_MM) problema = 'parcial';
      else if (!dentro) problema = 'fora';
      else if (pxPorMm < MIN_PX_POR_MM) problema = 'longe';
      else if (inclinacao > MAX_INCLINACAO) problema = 'inclinado';
      else if (movimento > MAX_MOVIMENTO) problema = 'movendo';
      else problema = null;

      cartao = { cantos, quadrados, pronto: problema === null };

      // Região a analisar no próximo quadro: o cartão com folga de 30% de cada lado.
      const xs = cantos.map((c) => c[0]), ys = cantos.map((c) => c[1]);
      const folgaRoi = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)) * 0.3;
      L.roi = {
        x0: Math.max(v.x0, Math.min(...xs) - folgaRoi), y0: Math.max(v.y0, Math.min(...ys) - folgaRoi),
        x1: Math.min(v.x1, Math.max(...xs) + folgaRoi), y1: Math.min(v.y1, Math.max(...ys) + folgaRoi),
      };
    } else {
      L.cantosAnteriores = null;
      L.roi = null;
    }
    desenharMoldura(g, cartao, false);

    // Depois de uma leitura, espera o cartão sair da tela.
    if (L.aguardandoTroca) {
      const presente = det.ok && det.pares.length >= 6;
      if (!presente) L.quadrosSemCartao++; else L.quadrosSemCartao = 0;
      if (L.quadrosSemCartao >= 2) {
        L.aguardandoTroca = false;
        statusLeitor('Pronto — mostre o próximo cartão');
      } else {
        statusLeitor('Lido. Tire o cartão e mostre o próximo');
      }
      L.estaveis = 0;
      return agendarDeteccao();
    }

    if (problema === null && Date.now() >= (L.bloqueioAte || 0)) {
      L.estaveis++;
      if (L.estaveis >= QUADROS_ESTAVEIS) {
        L.estaveis = 0;
        desenharMoldura(g, cartao, true);
        capturar(cartao.cantos);
        return;
      }
      statusLeitor('Segure firme…');
    } else {
      L.estaveis = 0;
      const dicas = {
        ausente: 'Mostre o cartão inteiro na tela',
        parcial: 'Mostre os 12 quadrados pretos',
        fora: 'Afaste: o cartão precisa caber inteiro na tela',
        longe: 'Aproxime o celular',
        inclinado: 'Deixe o celular paralelo ao cartão',
        movendo: 'Segure firme…',
      };
      statusLeitor(problema ? dicas[problema] : 'Aguarde…');
    }
    agendarDeteccao();
  }

  // cantos: os 4 cantos do cartão em px do vídeo (captura automática);
  // sem cantos (botão de captura manual), usa a imagem inteira.
  async function capturar(cantos) {
    const L = estado.leitor;
    if (L.ocupado || !video.videoWidth) return;
    L.ocupado = true;
    statusLeitor('Lendo…');
    // Quadro em resolução cheia, recortado em volta do cartão (com margem).
    let x0 = 0, y0 = 0, x1 = video.videoWidth, y1 = video.videoHeight;
    if (cantos) {
      const xs = cantos.map((c) => c[0]), ys = cantos.map((c) => c[1]);
      const margem = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)) * 0.1;
      x0 = Math.max(0, Math.floor(Math.min(...xs) - margem)); y0 = Math.max(0, Math.floor(Math.min(...ys) - margem));
      x1 = Math.min(video.videoWidth, Math.ceil(Math.max(...xs) + margem));
      y1 = Math.min(video.videoHeight, Math.ceil(Math.max(...ys) + margem));
    }
    const c = document.createElement('canvas');
    c.width = x1 - x0; c.height = y1 - y0;
    c.getContext('2d').drawImage(video, x0, y0, x1 - x0, y1 - y0, 0, 0, x1 - x0, y1 - y0);
    try {
      const res = await processarCanvas(c);
      if (!res.ok) {
        statusLeitor(MOTIVOS[res.motivo] || 'Não consegui ler. Tente de novo.');
        L.ocupado = false;
        return agendarDeteccao();
      }
      await congelarResultado(c, x0, y0, res.H, res.leitura);
      await decidirLeitura(res.leitura, res.escrita);
    } catch (e) {
      console.error(e);
      statusLeitor('Erro na leitura: ' + e.message);
      agendarDeteccao();
    } finally {
      L.ocupado = false;
    }
  }

  // ---------------------------------------------------------------------------
  // Retorno da leitura: som, vibração e tela congelada com a correção por cima
  // ---------------------------------------------------------------------------
  let audioCtx = null;
  function prepararSom() {
    try {
      if (!audioCtx) audioCtx = new (window.AudioContext || window.webkitAudioContext)();
      if (audioCtx.state === 'suspended') audioCtx.resume();
    } catch (e) { audioCtx = null; }
  }

  function bipe(notas) {
    if (!audioCtx) return;
    try {
      let t = audioCtx.currentTime;
      notas.forEach(([freq, dur]) => {
        const osc = audioCtx.createOscillator();
        const vol = audioCtx.createGain();
        osc.type = 'sine';
        osc.frequency.value = freq;
        vol.gain.setValueAtTime(0.0001, t);
        vol.gain.exponentialRampToValueAtTime(0.25, t + 0.01);
        vol.gain.exponentialRampToValueAtTime(0.0001, t + dur);
        osc.connect(vol).connect(audioCtx.destination);
        osc.start(t);
        osc.stop(t + dur + 0.02);
        t += dur + 0.04;
      });
    } catch (e) { /* sem som */ }
  }

  function esperar(ms) { return new Promise((r) => setTimeout(r, ms)); }

  // Desenha o quadro capturado (parado) e a correção por cima, na posição em que o cartão estava.
  async function congelarResultado(frame, fx0, fy0, H, leitura) {
    const av = estado.avaliacao;
    const atencao = motivoAtencao(leitura);
    const conferir = !!atencao;
    if (conferir) { vibrar([180]); bipe([[520, 0.12], [420, 0.16]]); }
    else { vibrar([50, 40, 50]); bipe([[880, 0.07], [1320, 0.09]]); }

    const m = mapaVideoTela();
    const dpr = window.devicePixelRatio || 1;
    if (sobreposicao.width !== Math.round(m.cw * dpr) || sobreposicao.height !== Math.round(m.ch * dpr)) {
      sobreposicao.width = Math.round(m.cw * dpr);
      sobreposicao.height = Math.round(m.ch * dpr);
    }
    const ctx = sobreposicao.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, m.cw, m.ch);
    ctx.drawImage(frame, fx0 * m.s + m.ox, fy0 * m.s + m.oy, frame.width * m.s, frame.height * m.s);
    ctx.fillStyle = 'rgba(0,0,0,0.25)';
    ctx.fillRect(0, 0, m.cw, m.ch);

    // mm do cartão → tela
    const p = (mx, my) => {
      const q = OMR.aplicarH(H, mx, my);
      return [(q[0] + fx0) * m.s + m.ox, (q[1] + fy0) * m.s + m.oy];
    };
    const centro = p(LAYOUT.questoes.colunas[0], LAYOUT.questoes.linhas[0]);
    const borda = p(LAYOUT.questoes.colunas[0] + LAYOUT.raioBolha, LAYOUT.questoes.linhas[0]);
    const raio = Math.max(5, Math.hypot(borda[0] - centro[0], borda[1] - centro[1]) * 1.15);
    const VERDE = '#22c55e', VERMELHO = '#ef4444', AZUL = '#3b82f6';

    function anel(mx, my, cor, preencher, tracejado) {
      const [x, y] = p(mx, my);
      ctx.beginPath();
      ctx.arc(x, y, raio, 0, Math.PI * 2);
      if (preencher) { ctx.fillStyle = cor + '66'; ctx.fill(); }
      ctx.setLineDash(tracejado ? [4, 3] : []);
      ctx.lineWidth = 3;
      ctx.strokeStyle = cor;
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Matrícula: dígitos lidos em azul; coluna não lida em vermelho.
    LAYOUT.matricula.colunas.forEach((cx, c) => {
      const li = LAYOUT.matricula.valores.indexOf(leitura.final[c]);
      if (li >= 0) anel(cx, LAYOUT.matricula.linhas[li], AZUL, true);
      else {
        const a = p(cx, LAYOUT.matricula.linhas[0] - 3), b = p(cx, LAYOUT.matricula.linhas[9] + 3);
        ctx.strokeStyle = VERMELHO; ctx.lineWidth = 3;
        ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke();
      }
    });

    // Questões
    const alts = LAYOUT.questoes.alternativas;
    leitura.respostas.forEach((r, i) => {
      const cy = LAYOUT.questoes.linhas[i];
      const g = av.gabarito[i];
      const gi = alts.indexOf(g);
      if (r === '*') {
        const a = p(LAYOUT.questoes.colunas[0] - 3, cy), b = p(LAYOUT.questoes.colunas[4] + 3, cy);
        ctx.strokeStyle = VERMELHO; ctx.lineWidth = 3;
        ctx.beginPath(); ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]); ctx.stroke();
        if (gi >= 0) anel(LAYOUT.questoes.colunas[gi], cy, VERDE, false);
        return;
      }
      if (!r) {
        if (gi >= 0) anel(LAYOUT.questoes.colunas[gi], cy, VERDE, false, true);
        return;
      }
      const ri = alts.indexOf(r);
      if (!g || g === 'X') { anel(LAYOUT.questoes.colunas[ri], cy, AZUL, true); return; }
      if (r === g) { anel(LAYOUT.questoes.colunas[ri], cy, VERDE, true); return; }
      anel(LAYOUT.questoes.colunas[ri], cy, VERMELHO, true);
      anel(LAYOUT.questoes.colunas[gi], cy, VERDE, false);
    });

    // Quadro com o resultado, acima do cartão.
    const n = calcularNota(av, leitura.respostas);
    const linha1 = `Matrícula ${leitura.final}`;
    const linha2 = `${n.acertos} de ${leitura.respostas.length} · ${n.nota == null ? 'sem gabarito' : 'nota ' + fmtNum(n.nota, 2)}`;
    const topo = p(LAYOUT.largura / 2, 0);
    const bw = Math.min(m.cw - 24, 320), bh = conferir ? 84 : 62;
    const bx = (m.cw - bw) / 2;
    const by = Math.max(70, topo[1] - bh - 16);
    ctx.fillStyle = conferir ? 'rgba(180,83,9,0.95)' : 'rgba(0,150,70,0.95)';
    if (ctx.roundRect) { ctx.beginPath(); ctx.roundRect(bx, by, bw, bh, 12); ctx.fill(); }
    else ctx.fillRect(bx, by, bw, bh);
    ctx.fillStyle = '#fff';
    ctx.textAlign = 'center';
    ctx.font = '700 18px system-ui, sans-serif';
    ctx.fillText(linha1, m.cw / 2, by + 26);
    ctx.font = '600 15px system-ui, sans-serif';
    ctx.fillText(linha2, m.cw / 2, by + 48);
    if (conferir) {
      ctx.font = '700 14px system-ui, sans-serif';
      ctx.fillText('⚠ ' + atencao, m.cw / 2, by + 72);
    }
    ctx.textAlign = 'start';

    statusLeitor(conferir ? 'Atenção: ' + atencao : 'Confira e decida');
  }

  // Leitura de foto da galeria: sempre abre a conferência (nada é salvo sem decisão).
  async function tratarLeitura(leitura) {
    pausarLeitor();
    $('#leitor').classList.add('oculto');
    document.body.classList.remove('sem-rolagem');
    telaRevisao(leitura, { origem: 'leitor' });
  }

  // Tela congelada: espera a decisão — Refazer, Salvar e continuar ou Corrigir.
  function esperarDecisao() {
    return new Promise((resolve) => {
      const barra = $('#leitor-decisao');
      const base = document.querySelector('.leitor-base');
      const vv = window.visualViewport;
      // Com o teclado aberto, sobe a barra para ficar logo acima dele.
      const acompanharTeclado = () => {
        const cobertura = vv ? Math.max(0, window.innerHeight - vv.height - vv.offsetTop) : 0;
        barra.style.bottom = cobertura + 'px';
      };
      if (vv) vv.addEventListener('resize', acompanharTeclado);
      barra.classList.remove('oculto');
      base.classList.add('oculto');
      const fim = (escolha) => {
        $('#dec-final').blur();
        if (vv) vv.removeEventListener('resize', acompanharTeclado);
        barra.style.bottom = '';
        barra.classList.add('oculto');
        base.classList.remove('oculto');
        $('#dec-refazer').onclick = $('#dec-salvar').onclick = $('#dec-corrigir').onclick = null;
        resolve(escolha);
      };
      $('#dec-refazer').onclick = () => fim('refazer');
      $('#dec-salvar').onclick = () => fim('salvar');
      $('#dec-corrigir').onclick = () => fim('corrigir');
    });
  }

  // Campo "Matrícula" da tela congelada: mostra o que foi lido e aceita a digitação.
  function prepararCampoMatricula(leitura, escrita) {
    const campo = $('#dec-final');
    const dica = $('#dec-final-dica');
    // Dígitos escritos à mão pelo estudante, ampliados, ao lado do campo.
    const cvEscrita = $('#dec-escrita');
    if (escrita) {
      cvEscrita.width = escrita.width; cvEscrita.height = escrita.height;
      cvEscrita.getContext('2d').drawImage(escrita, 0, 0);
      cvEscrita.classList.remove('oculto');
    } else {
      cvEscrita.classList.add('oculto');
    }
    const lida = leitura.final;
    const incompleta = lida.includes('?');
    const repetida = !incompleta && estado.leituras.some((x) => x.final === lida);
    campo.value = incompleta ? '' : lida;
    campo.placeholder = incompleta ? lida.replace(/\?/g, '_') : '';
    // Nome do estudante (quando a avaliação está vinculada ao Q-Acadêmico).
    const av = estado.avaliacao;
    function quem(final) {
      const m = alunoDoFinal(av, final);
      if (!m) return { texto: '', problema: false };
      if (m.aluno) return { texto: m.aluno.nome, problema: false };
      if (m.ambiguo) return { texto: `${m.ambiguo.length} estudantes terminam em ${final}`, problema: true };
      return { texto: 'Não está na turma deste diário', problema: true };
    }
    const q0 = quem(lida);
    campo.classList.toggle('alerta', incompleta || repetida || q0.problema);
    dica.textContent = incompleta
      ? 'Não lida por completo — digite os 3 dígitos'
      : repetida ? 'Já lida nesta avaliação — confira'
        : q0.texto || 'Toque para corrigir';
    if (!incompleta && repetida && q0.texto) dica.textContent += ' · ' + q0.texto;
    campo.oninput = () => {
      campo.value = campo.value.replace(/\D/g, '').slice(0, 3);
      campo.classList.toggle('alerta', campo.value.length > 0 && campo.value.length < 3);
      if (campo.value.length === 3) {
        const q = quem(campo.value);
        const base = campo.value === lida ? 'Igual à leitura' : `Digitada (lida: ${lida})`;
        dica.textContent = q.texto ? `${q.texto} · ${base}` : base;
        campo.classList.toggle('alerta', q.problema);
        campo.blur();   // fecha o teclado ao completar
      }
    };
    campo.onkeydown = (ev) => { if (ev.key === 'Enter') campo.blur(); };
  }

  // Aplica o que foi digitado no campo "Matrícula". Devolve false se estiver pela metade.
  function aplicarMatriculaDigitada(leitura) {
    const campo = $('#dec-final');
    const v = campo.value;
    if (!v) return true;                      // vazio: fica o que foi lido
    if (v.length < 3) return false;
    leitura.final = v;
    const lidoOriginal = (leitura.leituraOriginal || {}).final;
    leitura.corrigida = v !== lidoOriginal;
    return true;
  }

  // Se a matrícula já foi lida nesta avaliação, pergunta o que fazer.
  // Devolve false quando o salvamento deve ser cancelado.
  async function resolverRepetida(l) {
    if (l.final.includes('?')) return true;
    const dup = estado.leituras.find((x) => x.final === l.final && x.id !== l.id);
    if (!dup) return true;
    const escolha = await perguntar(`Já existe um cartão com final ${l.final} nesta avaliação.`, [
      { rotulo: 'Cancelar', valor: 'cancelar' },
      { rotulo: 'Manter os dois', valor: 'manter' },
      { rotulo: 'Substituir o anterior', valor: 'substituir', classe: 'btn-perigo' },
    ]);
    if (escolha === 'cancelar') return false;
    if (escolha === 'substituir') {
      await DB.excluirLeitura(dup.id);
      estado.leituras = estado.leituras.filter((x) => x.id !== dup.id);
    }
    return true;
  }

  async function decidirLeitura(leitura, escrita) {
    const L = estado.leitor;
    prepararCampoMatricula(leitura, escrita);
    for (;;) {
      const escolha = await esperarDecisao();
      if (escolha === 'refazer') {
        statusLeitor('Leitura descartada — mostre o cartão de novo');
        L.aguardandoTroca = false;
        L.bloqueioAte = Date.now() + PAUSA_APOS_REFAZER_MS;
        break;
      }
      if (!aplicarMatriculaDigitada(leitura)) {
        await perguntar('Digite os 3 dígitos finais da matrícula, ou apague o campo para manter o que foi lido.',
          [{ rotulo: 'OK', valor: true, classe: 'btn-primario' }]);
        continue;
      }
      if (escolha === 'corrigir') {
        pausarLeitor();
        $('#leitor').classList.add('oculto');
        document.body.classList.remove('sem-rolagem');
        telaRevisao(leitura, { origem: 'leitor' });
        return;
      }
      // salvar
      if (leitura.final.includes('?')) {
        const escolhaInc = await perguntar('A matrícula está incompleta. Digite os 3 dígitos no campo Matrícula, ou salve assim mesmo (o cartão aparecerá com alerta na tabela).',
          [{ rotulo: 'Digitar', valor: 'digitar' }, { rotulo: 'Salvar assim mesmo', valor: 'salvar', classe: 'btn-primario' }]);
        if (escolhaInc === 'digitar') { setTimeout(() => $('#dec-final').focus(), 50); continue; }
      }
      if (!(await resolverRepetida(leitura))) continue;
      leitura.revisada = true;
      await DB.salvarLeitura(leitura);
      estado.leituras.push(leitura);
      atualizarContador();
      toast(`✓ Salvo: <b>${esc(leitura.final)}</b>`, 1800);
      L.aguardandoTroca = true;
      break;
    }
    L.estaveis = 0;
    L.quadrosSemCartao = 0;
    limparSobreposicao();
    agendarDeteccao();
  }

  // Fotos escolhidas da galeria: processa uma por vez.
  async function carregarImagemArquivo(arquivo) {
    const bmp = await createImageBitmap(arquivo, { imageOrientation: 'from-image' }).catch(() => createImageBitmap(arquivo));
    const max = 2400;
    const s = Math.min(1, max / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * s); c.height = Math.round(bmp.height * s);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    if (bmp.close) bmp.close();
    return c;
  }

  async function processarFilaGaleria() {
    const L = estado.leitor;
    if (L.ocupado) return;
    const arquivo = L.filaGaleria.shift();
    if (!arquivo) { agendarDeteccao(); return; }
    L.ocupado = true;
    statusLeitor(`Lendo ${arquivo.name}…`);
    try {
      const c = await carregarImagemArquivo(arquivo);
      const res = await processarCanvas(c);
      L.ocupado = false;
      if (!res.ok) {
        await perguntar(`${arquivo.name}: ${MOTIVOS[res.motivo] || 'não consegui ler.'}`, [{ rotulo: 'Continuar', valor: true, classe: 'btn-primario' }]);
        return processarFilaGaleria();
      }
      await tratarLeitura(res.leitura);
    } catch (e) {
      L.ocupado = false;
      console.error(e);
      await avisar(`${arquivo.name}: erro ao abrir a imagem (${e.message}).`);
      processarFilaGaleria();
    }
  }

  // ===========================================================================
  // Tela: revisão / correção de um cartão
  // ===========================================================================
  async function telaRevisao(leituraOriginal, opcoes) {
    estado.tela = 'revisao';
    const av = estado.avaliacao;
    const l = JSON.parse(JSON.stringify(Object.assign({}, leituraOriginal, { imagem: null })));
    l.imagem = leituraOriginal.imagem;
    const doLeitor = opcoes.origem === 'leitor';
    const jaSalva = opcoes.jaSalva || !doLeitor;
    const voltar = () => (doLeitor ? voltarAoLeitor() : telaAvaliacao(av));
    definirTopo('Conferir cartão', async () => {
      if (doLeitor && !jaSalva) {
        const ok = await perguntar('Descartar esta leitura?', [{ rotulo: 'Continuar conferindo', valor: false }, { rotulo: 'Descartar', valor: true, classe: 'btn-perigo' }]);
        if (!ok) return;
      }
      voltar();
    });

    const alts = LAYOUT.questoes.alternativas;
    const outros = estado.leituras.filter((x) => x.id !== l.id);

    conteudo.innerHTML = `
      <div class="revisao-imagens">
        <canvas id="rev-cartao" class="rev-cartao"></canvas>
        <div class="rev-escrita">
          <span class="discreto">Escrito à mão:</span>
          <canvas id="rev-escrita"></canvas>
        </div>
      </div>

      <div class="rev-barra">
        <div id="rev-nota" class="rev-nota"></div>
        <div class="rev-barra-botoes">
          ${jaSalva ? '<button id="rev-excluir" class="btn btn-perigo">Excluir</button>' : '<button id="rev-descartar" class="btn btn-perigo">Descartar</button>'}
          <button id="rev-salvar" class="btn btn-primario">${doLeitor ? 'Salvar e continuar' : 'Salvar'}</button>
        </div>
      </div>

      <div id="rev-alertas" class="alertas"></div>
      <p class="discreto">Para corrigir, use os campos abaixo (opcional).</p>

      <div class="rev-matricula">
        <span>Final da matrícula</span>
        ${[0, 1, 2].map((i) => `<input class="dig" data-i="${i}" inputmode="numeric" maxlength="1" value="${esc(l.final[i] === '?' ? '' : l.final[i])}">`).join('')}
      </div>

      <div class="rev-questoes">
        ${l.respostas.map((r, i) => {
          const duv = !l.revisada && l.alertas && l.alertas.duvidosa && l.alertas.duvidosa.includes(i + 1);
          return `<div class="rev-linha ${duv ? 'rev-duvidosa' : ''}" data-q="${i}">
            <span class="gab-num">${i + 1}</span>
            ${alts.map((a) => `<button type="button" class="chip" data-v="${a}">${a}</button>`).join('')}
            <button type="button" class="chip chip-especial" data-v="" title="Em branco">∅</button>
            <button type="button" class="chip chip-especial" data-v="*" title="Marcação dupla">✱</button>
            <span class="rev-gab">${av.gabarito[i] ? (av.gabarito[i] === 'X' ? 'anulada' : 'gab. ' + av.gabarito[i]) : ''}</span>
          </div>`;
        }).join('')}
      </div>

      <p class="discreto">Lido em ${fmtDataHora(l.lidaEm)}. ∅ = em branco · ✱ = marcação dupla (vale zero).</p>`;

    // Imagens
    const cvCartao = $('#rev-cartao');
    const cvEscrita = $('#rev-escrita');
    let bitmap = null;
    if (l.imagem) {
      try { bitmap = await createImageBitmap(l.imagem); } catch (e) { bitmap = null; }
    }

    function desenhar() {
      if (!bitmap) { cvCartao.classList.add('oculto'); return; }
      cvCartao.width = bitmap.width; cvCartao.height = bitmap.height;
      const ctx = cvCartao.getContext('2d');
      ctx.drawImage(bitmap, 0, 0);
      const px = (mm) => (mm + 0.5) * PX_POR_MM_IMAGEM;
      const raio = (LAYOUT.raioBolha + 0.35) * PX_POR_MM_IMAGEM;
      ctx.lineWidth = 2.5;
      // Matrícula
      LAYOUT.matricula.colunas.forEach((cx, c) => {
        const d = l.final[c];
        const li = LAYOUT.matricula.valores.indexOf(d);
        if (li >= 0) {
          ctx.strokeStyle = '#16a34a';
          ctx.beginPath(); ctx.arc(px(cx), px(LAYOUT.matricula.linhas[li]), raio, 0, Math.PI * 2); ctx.stroke();
        }
      });
      // Questões
      l.respostas.forEach((r, i) => {
        const cy = px(LAYOUT.questoes.linhas[i]);
        const duv = !l.revisada && l.alertas && l.alertas.duvidosa && l.alertas.duvidosa.includes(i + 1);
        if (r === '*' || !r) {
          ctx.strokeStyle = r === '*' ? '#dc2626' : '#94a3b8';
          const x0 = px(LAYOUT.questoes.colunas[0]) - raio, x1 = px(LAYOUT.questoes.colunas[4]) + raio;
          ctx.strokeRect(x0, cy - raio, x1 - x0, raio * 2);
          return;
        }
        const ci = alts.indexOf(r);
        const g = av.gabarito[i];
        ctx.strokeStyle = duv ? '#f59e0b' : (!g || g === 'X') ? '#2563eb' : g === r ? '#16a34a' : '#dc2626';
        ctx.beginPath(); ctx.arc(px(LAYOUT.questoes.colunas[ci]), cy, raio, 0, Math.PI * 2); ctx.stroke();
      });
      // Recorte ampliado dos dígitos escritos à mão
      const cx = LAYOUT.matricula.caixasEscritas;
      const sx = px(cx.x0), sy = px(cx.y0), sw = (cx.x1 - cx.x0) * PX_POR_MM_IMAGEM, sh = (cx.y1 - cx.y0) * PX_POR_MM_IMAGEM;
      cvEscrita.width = Math.round(sw * 2.5); cvEscrita.height = Math.round(sh * 2.5);
      const c2 = cvEscrita.getContext('2d');
      c2.imageSmoothingQuality = 'high';
      c2.drawImage(bitmap, sx, sy, sw, sh, 0, 0, cvEscrita.width, cvEscrita.height);
    }

    function atualizar() {
      conteudo.querySelectorAll('.rev-linha').forEach((linha) => {
        const i = +linha.dataset.q;
        linha.querySelectorAll('.chip').forEach((c) => c.classList.toggle('chip-sel', c.dataset.v === l.respostas[i]));
      });
      const rep = finaisRepetidos(outros.concat([l]));
      const al = alertasDe(l, rep);
      $('#rev-alertas').innerHTML = al.map((a) => `<span class="alerta alerta-${a.tipo}">${esc(a.texto)}</span>`).join('');
      const n = calcularNota(av, l.respostas);
      $('#rev-nota').innerHTML = `Acertos: <b>${n.acertos}</b> de ${l.respostas.length} · Nota: <b>${n.nota == null ? '— (gabarito incompleto)' : fmtNum(n.nota, 2)}</b>`;
      desenhar();
    }

    conteudo.querySelector('.rev-questoes').addEventListener('click', (ev) => {
      const chip = ev.target.closest('.chip');
      if (!chip) return;
      const i = +chip.closest('.rev-linha').dataset.q;
      l.respostas[i] = chip.dataset.v;
      atualizar();
    });
    conteudo.querySelectorAll('.dig').forEach((inp) => inp.addEventListener('input', () => {
      inp.value = inp.value.replace(/\D/g, '').slice(-1);
      const digs = [...conteudo.querySelectorAll('.dig')].map((x) => x.value || '?');
      l.final = digs.join('');
      if (inp.value && inp.nextElementSibling && inp.nextElementSibling.classList.contains('dig')) inp.nextElementSibling.focus();
      atualizar();
    }));

    async function salvar() {
      if (l.final.includes('?')) {
        const ok = await perguntar('A matrícula está incompleta. Salvar assim mesmo? (Ela aparecerá com alerta na tabela.)',
          [{ rotulo: 'Corrigir', valor: false }, { rotulo: 'Salvar', valor: true, classe: 'btn-primario' }]);
        if (!ok) return;
      }
      const dup = outros.find((x) => x.final === l.final && !l.final.includes('?'));
      if (dup) {
        const escolha = await perguntar(`Já existe um cartão com final ${l.final} nesta avaliação.`, [
          { rotulo: 'Cancelar', valor: 'cancelar' },
          { rotulo: 'Manter os dois', valor: 'manter' },
          { rotulo: 'Substituir o anterior', valor: 'substituir', classe: 'btn-perigo' },
        ]);
        if (escolha === 'cancelar') return;
        if (escolha === 'substituir') {
          await DB.excluirLeitura(dup.id);
          estado.leituras = estado.leituras.filter((x) => x.id !== dup.id);
        }
      }
      const orig = l.leituraOriginal || {};
      l.corrigida = l.final !== orig.final || respostasTexto(l.respostas) !== respostasTexto(orig.respostas || []);
      l.revisada = true;
      await DB.salvarLeitura(l);
      const idx = estado.leituras.findIndex((x) => x.id === l.id);
      if (idx >= 0) estado.leituras[idx] = l; else estado.leituras.push(l);
      if (doLeitor) {
        estado.leitor.aguardandoTroca = !estado.leitor.filaGaleria.length;
        estado.leitor.quadrosSemCartao = 0;
      }
      voltar();
    }

    $('#rev-salvar').addEventListener('click', salvar);
    const bDesc = $('#rev-descartar');
    if (bDesc) bDesc.addEventListener('click', () => {
      if (doLeitor) { estado.leitor.aguardandoTroca = true; estado.leitor.quadrosSemCartao = 0; }
      voltar();
    });
    const bExc = $('#rev-excluir');
    if (bExc) bExc.addEventListener('click', async () => {
      const ok = await perguntar(`Excluir a leitura do cartão ${l.final}?`, [{ rotulo: 'Cancelar', valor: false }, { rotulo: 'Excluir', valor: true, classe: 'btn-perigo' }]);
      if (!ok) return;
      await DB.excluirLeitura(l.id);
      estado.leituras = estado.leituras.filter((x) => x.id !== l.id);
      voltar();
    });

    atualizar();
    window.scrollTo(0, 0);
  }

  // ===========================================================================
  // Eventos do leitor
  // ===========================================================================
  $('#leitor-fechar').addEventListener('click', fecharLeitor);
  $('#leitor-capturar').addEventListener('click', () => {
    estado.leitor.aguardandoTroca = false;
    capturar();
  });
  $('#leitor-galeria').addEventListener('change', (ev) => {
    const arquivos = [...ev.target.files];
    ev.target.value = '';
    if (!arquivos.length) return;
    estado.leitor.filaGaleria.push(...arquivos);
    processarFilaGaleria();
  });
  $('#leitor-lanterna').addEventListener('click', async () => {
    const L = estado.leitor;
    if (!L.track) return;
    try {
      L.lanterna = !L.lanterna;
      await L.track.applyConstraints({ advanced: [{ torch: L.lanterna }] });
    } catch (e) { L.lanterna = false; }
  });

  // Desliga a câmera quando o app vai para segundo plano e religa ao voltar
  // (só se o leitor estiver na tela; uma conferência em andamento não é perdida).
  document.addEventListener('visibilitychange', () => {
    const naTelaDoLeitor = !$('#leitor').classList.contains('oculto');
    if (document.hidden) {
      if (estado.leitor.stream) pararCamera();
    } else if (naTelaDoLeitor) {
      voltarAoLeitor();
    }
  });

  // ===========================================================================
  // Service worker (funcionamento offline) e armazenamento persistente
  // ===========================================================================
  function registrarServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    navigator.serviceWorker.register('sw.js').then((reg) => {
      const mostrar = (sw) => {
        $('#aviso-atualizacao').classList.remove('oculto');
        $('#btn-atualizar').onclick = () => sw.postMessage('atualizar');
      };
      if (reg.waiting && navigator.serviceWorker.controller) mostrar(reg.waiting);
      reg.addEventListener('updatefound', () => {
        const novo = reg.installing;
        novo.addEventListener('statechange', () => {
          if (novo.state === 'installed' && navigator.serviceWorker.controller) mostrar(novo);
        });
      });
    }).catch((e) => console.warn('Service worker não registrado:', e));
    let recarregando = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (recarregando) return;
      recarregando = true;
      location.reload();
    });
  }

  async function pedirArmazenamentoPersistente() {
    try {
      if (navigator.storage && navigator.storage.persist && !(await navigator.storage.persisted())) {
        await navigator.storage.persist();
      }
    } catch (e) { /* sem suporte */ }
  }

  // ===========================================================================
  // Início
  // ===========================================================================
  $('#versao').textContent = 'v' + VERSAO_APP;
  registrarServiceWorker();
  pedirArmazenamentoPersistente();
  telaInicio();
})();
