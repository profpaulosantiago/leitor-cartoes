/*
 * Modelos de cartão-resposta.
 *
 * Todas as medidas estão em milímetros, com origem no canto superior
 * esquerdo do cartão (como no PDF original, 94,55 × 88,90 mm).
 * Medidas tiradas do gabarito.pdf (EvalBee + Inkscape) renderizado a 400 dpi.
 *
 * Para criar um novo formato no futuro, basta acrescentar outro objeto
 * em LAYOUTS com a mesma estrutura.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.LAYOUTS = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const ifce10q3d = {
    id: 'ifce-10q-3d-v1',
    nome: 'Cartão IFCE — 10 questões (A–E), 3 dígitos da matrícula',
    largura: 94.551,
    altura: 88.9,

    // Centros dos 12 quadrados pretos de referência (3 colunas × 4 linhas).
    quadrados: {
      lado: 3.81,
      colunas: [1.873, 47.244, 92.615],
      linhas: [1.873, 30.226, 58.61, 86.963],
    },

    raioBolha: 2.066,

    // Bloco "FINAL DA MATRÍCULA": uma coluna por dígito, uma linha por valor (0–9).
    matricula: {
      digitos: 3,
      colunas: [16.066, 21.717, 27.368],
      linhas: [13.208, 18.859, 24.574, 30.226, 35.877, 41.593, 47.244, 52.959, 58.61, 64.262],
      valores: ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9'],
      // Quadradinhos onde o estudante escreve os dígitos à mão (só para exibição).
      caixasEscritas: { x0: 12.4, y0: 4.1, x1: 30.9, y1: 10.9 },
      // Coluna de quadrados usada para corrigir a perspectiva deste bloco.
      blocoColunasQuadrados: [0, 1],
    },

    // Bloco "RESPOSTAS": uma linha por questão, uma coluna por alternativa.
    questoes: {
      quantidade: 10,
      colunas: [61.404, 67.12, 72.771, 78.422, 84.138],
      linhas: [13.208, 18.859, 24.574, 30.226, 35.877, 41.593, 47.244, 52.959, 58.61, 64.262],
      alternativas: ['A', 'B', 'C', 'D', 'E'],
      blocoColunasQuadrados: [1, 2],
    },
  };

  return {
    padrao: ifce10q3d.id,
    [ifce10q3d.id]: ifce10q3d,
  };
});
