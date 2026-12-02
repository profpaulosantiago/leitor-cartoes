/*
 * Leitor óptico de cartões-resposta (OMR) em JavaScript puro.
 *
 * Funciona no navegador (como window.OMR) e no Node (require), para testes.
 * Não usa nenhuma biblioteca externa.
 *
 * Etapas:
 *  1. Converter a imagem para tons de cinza e reduzir para detecção.
 *  2. Binarizar com limiar adaptativo e separar componentes conectados.
 *  3. Selecionar os componentes com forma de quadrado preto cheio.
 *  4. Encaixar a grade 3 × 4 de quadrados de referência (com teste de orientação).
 *  5. Calcular a homografia (mm do cartão → pixels da foto), global e por bloco.
 *  6. Medir o preenchimento de cada bolha em relação ao papel e à tinta locais.
 *  7. Decidir marcada / em branco / dupla / duvidosa.
 */
(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.OMR = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // ---------------------------------------------------------------------------
  // Parâmetros de decisão (serão recalibrados com fotos reais)
  // ---------------------------------------------------------------------------
  const PARAMS = {
    tamanhoDeteccao: 1000,   // maior lado da imagem reduzida usada para achar os quadrados
    limiarMarcada: 0.45,     // preenchimento a partir do qual a bolha conta como marcada
    limiarVazia: 0.20,       // abaixo disto a bolha é considerada vazia
    margemDuvida: 0.20,      // diferença mínima entre a 1ª e a 2ª bolha mais escuras
    minQuadrados: 10,        // quadrados de referência que precisam ser encontrados (de 12)
    minContrasteAneis: 0.18, // contraste mínimo dos contornos das bolhas (qualidade/orientação)
  };

  // ---------------------------------------------------------------------------
  // Imagem
  // ---------------------------------------------------------------------------
  function rgbaParaCinza(data, w, h) {
    const g = new Uint8Array(w * h);
    for (let i = 0, j = 0; i < g.length; i++, j += 4) {
      g[i] = (data[j] * 77 + data[j + 1] * 150 + data[j + 2] * 29) >> 8;
    }
    return g;
  }

  // Redução por média de blocos (fator inteiro) seguida de amostragem.
  function reduzir(gray, w, h, maxLado) {
    const maior = Math.max(w, h);
    if (maior <= maxLado) return { gray, w, h, escala: 1 };
    const escala = maxLado / maior;
    const nw = Math.max(1, Math.round(w * escala));
    const nh = Math.max(1, Math.round(h * escala));
    const out = new Uint8Array(nw * nh);
    const fx = w / nw, fy = h / nh;
    for (let y = 0; y < nh; y++) {
      const sy0 = Math.floor(y * fy), sy1 = Math.max(sy0 + 1, Math.floor((y + 1) * fy));
      for (let x = 0; x < nw; x++) {
        const sx0 = Math.floor(x * fx), sx1 = Math.max(sx0 + 1, Math.floor((x + 1) * fx));
        let soma = 0, n = 0;
        for (let yy = sy0; yy < sy1 && yy < h; yy++) {
          const base = yy * w;
          for (let xx = sx0; xx < sx1 && xx < w; xx++) { soma += gray[base + xx]; n++; }
        }
        out[y * nw + x] = n ? Math.round(soma / n) : 255;
      }
    }
    return { gray: out, w: nw, h: nh, escala: nw / w };
  }

  // Limiar adaptativo pela média local (imagem integral).
  function binarizar(gray, w, h, janela, fracao) {
    const W1 = w + 1;
    const integral = new Float64Array(W1 * (h + 1));
    for (let y = 0; y < h; y++) {
      let linha = 0;
      for (let x = 0; x < w; x++) {
        linha += gray[y * w + x];
        integral[(y + 1) * W1 + (x + 1)] = integral[y * W1 + (x + 1)] + linha;
      }
    }
    const r = janela >> 1;
    const bin = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      const y0 = Math.max(0, y - r), y1 = Math.min(h, y + r + 1);
      for (let x = 0; x < w; x++) {
        const x0 = Math.max(0, x - r), x1 = Math.min(w, x + r + 1);
        const area = (x1 - x0) * (y1 - y0);
        const soma = integral[y1 * W1 + x1] - integral[y0 * W1 + x1] - integral[y1 * W1 + x0] + integral[y0 * W1 + x0];
        if (gray[y * w + x] * area < soma * (1 - fracao)) bin[y * w + x] = 1;
      }
    }
    return bin;
  }

  // Componentes conectados (vizinhança-4) com estatísticas de forma.
  function componentes(bin, w, h, areaMin, areaMax) {
    const visitado = new Uint8Array(w * h);
    const pilha = new Int32Array(w * h);
    const pixels = new Int32Array(w * h);
    const lista = [];
    for (let inicio = 0; inicio < bin.length; inicio++) {
      if (!bin[inicio] || visitado[inicio]) continue;
      let topo = 0, n = 0;
      pilha[topo++] = inicio;
      visitado[inicio] = 1;
      let sx = 0, sy = 0, minX = w, maxX = 0, minY = h, maxY = 0;
      while (topo) {
        const p = pilha[--topo];
        pixels[n++] = p;
        const x = p % w, y = (p - x) / w;
        sx += x; sy += y;
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
        if (x > 0 && bin[p - 1] && !visitado[p - 1]) { visitado[p - 1] = 1; pilha[topo++] = p - 1; }
        if (x < w - 1 && bin[p + 1] && !visitado[p + 1]) { visitado[p + 1] = 1; pilha[topo++] = p + 1; }
        if (y > 0 && bin[p - w] && !visitado[p - w]) { visitado[p - w] = 1; pilha[topo++] = p - w; }
        if (y < h - 1 && bin[p + w] && !visitado[p + w]) { visitado[p + w] = 1; pilha[topo++] = p + w; }
      }
      if (n < areaMin || n > areaMax) continue;
      const cx = sx / n, cy = sy / n;
      let d2max = 0;
      for (let k = 0; k < n; k++) {
        const x = pixels[k] % w, y = (pixels[k] - x) / w;
        const d2 = (x - cx) * (x - cx) + (y - cy) * (y - cy);
        if (d2 > d2max) d2max = d2;
      }
      lista.push({
        x: cx, y: cy, area: n,
        bw: maxX - minX + 1, bh: maxY - minY + 1,
        // Quadrado cheio: ~0,707 · Círculo cheio: ~0,564
        formato: Math.sqrt(d2max) / Math.sqrt(n),
      });
    }
    return lista;
  }

  function ehQuadrado(c) {
    const densidade = c.area / (c.bw * c.bh);
    const aspecto = c.bw / c.bh;
    return c.formato > 0.6 && c.formato < 0.86 && densidade > 0.45 && aspecto > 0.4 && aspecto < 2.5;
  }

  // ---------------------------------------------------------------------------
  // Homografia
  // ---------------------------------------------------------------------------
  function resolverLinear(A, b) {
    const n = b.length;
    const M = A.map((linha, i) => linha.concat([b[i]]));
    for (let c = 0; c < n; c++) {
      let piv = c;
      for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[piv][c])) piv = r;
      if (Math.abs(M[piv][c]) < 1e-12) return null;
      [M[c], M[piv]] = [M[piv], M[c]];
      for (let r = 0; r < n; r++) {
        if (r === c) continue;
        const f = M[r][c] / M[c][c];
        for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
      }
    }
    return M.map((linha, i) => linha[n] / linha[i]);
  }

  function normalizador(pts) {
    let mx = 0, my = 0;
    pts.forEach((p) => { mx += p[0]; my += p[1]; });
    mx /= pts.length; my /= pts.length;
    let d = 0;
    pts.forEach((p) => { d += Math.hypot(p[0] - mx, p[1] - my); });
    d /= pts.length;
    const s = d > 0 ? Math.SQRT2 / d : 1;
    return { mx, my, s };
  }

  // Homografia por mínimos quadrados (DLT normalizada), src (mm) → dst (px).
  function homografia(src, dst) {
    if (src.length < 4) return null;
    const ns = normalizador(src), nd = normalizador(dst);
    const A = [], b = [];
    for (let i = 0; i < src.length; i++) {
      const x = (src[i][0] - ns.mx) * ns.s, y = (src[i][1] - ns.my) * ns.s;
      const u = (dst[i][0] - nd.mx) * nd.s, v = (dst[i][1] - nd.my) * nd.s;
      A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
      A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
    }
    const AtA = Array.from({ length: 8 }, () => new Array(8).fill(0));
    const Atb = new Array(8).fill(0);
    for (let r = 0; r < A.length; r++) {
      for (let i = 0; i < 8; i++) {
        Atb[i] += A[r][i] * b[r];
        for (let j = 0; j < 8; j++) AtA[i][j] += A[r][i] * A[r][j];
      }
    }
    const h = resolverLinear(AtA, Atb);
    if (!h) return null;
    const Hn = [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
    // Desfaz as normalizações: H = Td^-1 · Hn · Ts
    const Ts = [ns.s, 0, -ns.s * ns.mx, 0, ns.s, -ns.s * ns.my, 0, 0, 1];
    const TdInv = [1 / nd.s, 0, nd.mx, 0, 1 / nd.s, nd.my, 0, 0, 1];
    const H = mult3(TdInv, mult3(Hn, Ts));
    return H.map((v) => v / H[8]);
  }

  function mult3(a, b) {
    const r = new Array(9);
    for (let i = 0; i < 3; i++)
      for (let j = 0; j < 3; j++)
        r[i * 3 + j] = a[i * 3] * b[j] + a[i * 3 + 1] * b[3 + j] + a[i * 3 + 2] * b[6 + j];
    return r;
  }

  function aplicarH(H, x, y) {
    const z = H[6] * x + H[7] * y + H[8];
    return [(H[0] * x + H[1] * y + H[2]) / z, (H[3] * x + H[4] * y + H[5]) / z];
  }

  // Ajusta uma homografia calculada na imagem reduzida para a imagem original.
  function escalarH(H, fator) {
    return [H[0] * fator, H[1] * fator, H[2] * fator, H[3] * fator, H[4] * fator, H[5] * fator, H[6], H[7], H[8]];
  }

  // Pixels por milímetro em torno de um ponto do cartão.
  function escalaLocal(H, x, y) {
    const a = aplicarH(H, x, y), b = aplicarH(H, x + 1, y), c = aplicarH(H, x, y + 1);
    return (Math.hypot(b[0] - a[0], b[1] - a[1]) + Math.hypot(c[0] - a[0], c[1] - a[1])) / 2;
  }

  // ---------------------------------------------------------------------------
  // Amostragem
  // ---------------------------------------------------------------------------
  function amostrar(gray, w, h, x, y) {
    if (x < 0 || y < 0 || x > w - 1 || y > h - 1) return 255;
    const x0 = Math.floor(x), y0 = Math.floor(y);
    const x1 = Math.min(x0 + 1, w - 1), y1 = Math.min(y0 + 1, h - 1);
    const fx = x - x0, fy = y - y0;
    const a = gray[y0 * w + x0], b = gray[y0 * w + x1], c = gray[y1 * w + x0], d = gray[y1 * w + x1];
    return (a * (1 - fx) + b * fx) * (1 - fy) + (c * (1 - fx) + d * fx) * fy;
  }

  // Contraste entre o contorno impresso das bolhas e o papel em volta.
  function contrasteAneis(gray, w, h, H, layout) {
    const r = layout.raioBolha;
    const centros = [];
    layout.matricula.colunas.forEach((cx) => layout.matricula.linhas.forEach((cy) => centros.push([cx, cy])));
    layout.questoes.linhas.forEach((cy) => layout.questoes.colunas.forEach((cx) => centros.push([cx, cy])));
    let soma = 0;
    const N = 16;
    centros.forEach(([cx, cy]) => {
      let anel = 0, fora = 0;
      for (let k = 0; k < N; k++) {
        const a = (2 * Math.PI * k) / N, ca = Math.cos(a), sa = Math.sin(a);
        let m = 255;
        for (const dr of [-0.25, 0, 0.25]) {
          const p = aplicarH(H, cx + (r + dr) * ca, cy + (r + dr) * sa);
          m = Math.min(m, amostrar(gray, w, h, p[0], p[1]));
        }
        anel += m;
        const q = aplicarH(H, cx + 1.45 * r * ca, cy + 1.45 * r * sa);
        fora += amostrar(gray, w, h, q[0], q[1]);
      }
      anel /= N; fora /= N;
      soma += fora > 0 ? (fora - anel) / fora : 0;
    });
    return soma / centros.length;
  }

  // ---------------------------------------------------------------------------
  // Detecção do cartão
  // ---------------------------------------------------------------------------
  function gradeCanonica(layout) {
    const q = layout.quadrados, pts = [];
    q.linhas.forEach((y, li) => q.colunas.forEach((x, ci) => pts.push({ x, y, li, ci })));
    return pts;
  }

  // Tenta encaixar a grade dado um mapeamento dos 4 cantos.
  function encaixar(cantosImg, candidatos, layout) {
    const q = layout.quadrados;
    const W = q.colunas.length - 1, L = q.linhas.length - 1;
    const cantosMm = [
      [q.colunas[0], q.linhas[0]], [q.colunas[W], q.linhas[0]],
      [q.colunas[W], q.linhas[L]], [q.colunas[0], q.linhas[L]],
    ];
    let H = homografia(cantosMm, cantosImg);
    if (!H) return null;
    const grade = gradeCanonica(layout);
    let pares = [];
    // Duas passadas: associa quadrados previstos aos candidatos e recalcula a homografia.
    for (let passada = 0; passada < 2; passada++) {
      const usados = new Set();
      const novos = [];
      grade.forEach((g) => {
        const p = aplicarH(H, g.x, g.y);
        const tol = 1.6 * escalaLocal(H, g.x, g.y);
        let melhor = -1, dmin = Infinity;
        candidatos.forEach((c, i) => {
          if (usados.has(i)) return;
          const d = Math.hypot(c.x - p[0], c.y - p[1]);
          if (d < dmin) { dmin = d; melhor = i; }
        });
        if (melhor >= 0 && dmin <= tol) {
          usados.add(melhor);
          novos.push({ mm: [g.x, g.y], img: [candidatos[melhor].x, candidatos[melhor].y], li: g.li, ci: g.ci });
        }
      });
      if (novos.length < 4) return null;
      const Hn = homografia(novos.map((p) => p.mm), novos.map((p) => p.img));
      if (!Hn) return null;
      H = Hn;
      pares = novos;
    }
    return { H, pares };
  }

  function detectarCartao(gray, w, h, layout, opcoes) {
    const P = Object.assign({}, PARAMS, opcoes || {});
    const red = reduzir(gray, w, h, P.tamanhoDeteccao);
    const janela = Math.max(31, Math.round(Math.max(red.w, red.h) / 12)) | 1;
    const bin = binarizar(red.gray, red.w, red.h, janela, 0.2);
    const areaMax = Math.pow(Math.max(red.w, red.h) / 10, 2);
    const todos = componentes(bin, red.w, red.h, 20, areaMax);
    let candidatos = todos.filter(ehQuadrado);
    if (candidatos.length < 4) return { ok: false, motivo: 'poucos_quadrados', candidatos: candidatos.length };

    // Os quadrados de referência são os maiores blocos cheios do cartão:
    // mantém só os candidatos com área parecida com a dos 12 maiores.
    const areas = candidatos.map((c) => c.area).sort((a, b) => b - a);
    const refArea = areas[Math.min(areas.length - 1, 5)];
    candidatos = candidatos.filter((c) => c.area > refArea * 0.45 && c.area < refArea * 2.2);
    if (candidatos.length > 40) candidatos = candidatos.sort((a, b) => b.area - a.area).slice(0, 40);
    if (candidatos.length < 4) return { ok: false, motivo: 'poucos_quadrados', candidatos: candidatos.length };

    // Os 4 cantos da grade estão no contorno externo (envoltória convexa) dos candidatos.
    // Testa cada combinação de 4 pontos desse contorno e as 4 rotações possíveis.
    let casco = envoltoria(candidatos);
    if (casco.length > 12) casco = casco.sort((a, b) => b.area - a.area).slice(0, 12), casco = envoltoria(casco);
    let melhor = null;
    const n = casco.length;
    for (let a = 0; a < n; a++)
      for (let b = a + 1; b < n; b++)
        for (let c = b + 1; c < n; c++)
          for (let d = c + 1; d < n; d++) {
            let quad = [casco[a], casco[b], casco[c], casco[d]].map((p) => [p.x, p.y]);
            if (areaSinal(quad) < 0) quad = quad.reverse();
            for (let rot = 0; rot < 4; rot++) {
              const cantos = [0, 1, 2, 3].map((k) => quad[(k + rot) % 4]);
              const enc = encaixar(cantos, candidatos, layout);
              if (!enc || enc.pares.length < P.minQuadrados) continue;
              if (melhor && enc.pares.length + 20 < melhor.pontuacao) continue;
              const contraste = contrasteAneis(red.gray, red.w, red.h, enc.H, layout);
              const pontuacao = enc.pares.length + contraste * 20;
              if (!melhor || pontuacao > melhor.pontuacao) melhor = Object.assign(enc, { contraste, pontuacao, rot });
            }
          }

    if (!melhor) return { ok: false, motivo: 'grade_nao_encontrada', candidatos: candidatos.length };
    if (melhor.contraste < P.minContrasteAneis) {
      return { ok: false, motivo: 'imagem_sem_nitidez', contraste: melhor.contraste };
    }

    const fator = 1 / red.escala;
    const pares = melhor.pares.map((p) => ({ mm: p.mm, img: [p.img[0] * fator, p.img[1] * fator], li: p.li, ci: p.ci }));
    return {
      ok: true,
      H: escalarH(melhor.H, fator),
      pares,
      quadradosEncontrados: pares.length,
      contraste: melhor.contraste,
      rotacao: melhor.rot,
    };
  }

  // Envoltória convexa (cadeia monótona). Devolve os candidatos do contorno.
  function envoltoria(pts) {
    const p = pts.slice().sort((a, b) => a.x - b.x || a.y - b.y);
    if (p.length <= 3) return p;
    const cruz = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
    const inf = [], sup = [];
    for (const q of p) {
      while (inf.length >= 2 && cruz(inf[inf.length - 2], inf[inf.length - 1], q) <= 0) inf.pop();
      inf.push(q);
    }
    for (let i = p.length - 1; i >= 0; i--) {
      const q = p[i];
      while (sup.length >= 2 && cruz(sup[sup.length - 2], sup[sup.length - 1], q) <= 0) sup.pop();
      sup.push(q);
    }
    sup.pop(); inf.pop();
    return inf.concat(sup);
  }

  // Área com sinal (positiva quando a ordem é a mesma do cartão: ↖ ↗ ↘ ↙).
  function areaSinal(q) {
    let s = 0;
    for (let i = 0; i < q.length; i++) {
      const [x1, y1] = q[i], [x2, y2] = q[(i + 1) % q.length];
      s += x1 * y2 - x2 * y1;
    }
    return s / 2;
  }

  // Homografia de um bloco usando só os quadrados das colunas indicadas.
  function homografiaBloco(det, colunas) {
    const pares = det.pares.filter((p) => colunas.includes(p.ci));
    if (pares.length < 5) return det.H;
    return homografia(pares.map((p) => p.mm), pares.map((p) => p.img)) || det.H;
  }

  // ---------------------------------------------------------------------------
  // Leitura das bolhas
  // ---------------------------------------------------------------------------
  function percentil(arr, p) {
    if (!arr.length) return 0;
    const s = Float64Array.from(arr).sort();
    return s[Math.min(s.length - 1, Math.max(0, Math.floor(p * (s.length - 1))))];
  }

  // Nível de tinta: mediana do interior dos quadrados pretos encontrados.
  function nivelTinta(gray, w, h, det, layout) {
    const meio = layout.quadrados.lado * 0.3;
    const vals = [];
    det.pares.forEach((p) => {
      for (let dy = -meio; dy <= meio; dy += meio / 2)
        for (let dx = -meio; dx <= meio; dx += meio / 2) {
          const q = aplicarH(det.H, p.mm[0] + dx, p.mm[1] + dy);
          vals.push(amostrar(gray, w, h, q[0], q[1]));
        }
    });
    return percentil(vals, 0.5);
  }

  function medirBolha(gray, w, h, H, cx, cy, r, tinta) {
    const pxmm = escalaLocal(H, cx, cy);
    const passo = Math.max(0.08, 1 / pxmm);
    // Papel: amostras no anel entre as bolhas. Ajusta um plano (brilho = a + b·dx + c·dy)
    // para acompanhar sombras e luz desigual; descarta amostras escuras (marcas vizinhas).
    const papel = [];
    for (let k = 0; k < 32; k++) {
      const a = (2 * Math.PI * k) / 32;
      for (const f of [1.35, 1.55]) {
        const dx = f * r * Math.cos(a), dy = f * r * Math.sin(a);
        const q = aplicarH(H, cx + dx, cy + dy);
        papel.push([dx, dy, amostrar(gray, w, h, q[0], q[1])]);
      }
    }
    let plano = ajustarPlano(papel);
    for (let it = 0; it < 2 && plano; it++) {
      const bons = papel.filter(([dx, dy, v]) => v > plano[0] + plano[1] * dx + plano[2] * dy - 12);
      if (bons.length < 12) break;
      plano = ajustarPlano(bons) || plano;
    }
    if (!plano) plano = [percentil(papel.map((p) => p[2]), 0.75), 0, 0];

    // Interior: disco de raio 0,65 r (evita o contorno impresso).
    const ri = r * 0.65;
    let soma = 0, n = 0;
    for (let dy = -ri; dy <= ri; dy += passo) {
      for (let dx = -ri; dx <= ri; dx += passo) {
        if (dx * dx + dy * dy > ri * ri) continue;
        const q = aplicarH(H, cx + dx, cy + dy);
        const v = amostrar(gray, w, h, q[0], q[1]);
        const branco = plano[0] + plano[1] * dx + plano[2] * dy;
        const faixa = Math.max(25, branco - tinta);
        soma += Math.min(1, Math.max(0, (branco - v) / faixa));
        n++;
      }
    }
    return n ? soma / n : 0;
  }

  // Mínimos quadrados para v = a + b·x + c·y.
  function ajustarPlano(amostras) {
    let n = 0, sx = 0, sy = 0, sv = 0, sxx = 0, syy = 0, sxy = 0, sxv = 0, syv = 0;
    amostras.forEach(([x, y, v]) => {
      n++; sx += x; sy += y; sv += v; sxx += x * x; syy += y * y; sxy += x * y; sxv += x * v; syv += y * v;
    });
    if (n < 3) return null;
    return resolverLinear([[n, sx, sy], [sx, sxx, sxy], [sy, sxy, syy]], [sv, sxv, syv]);
  }

  // Decide o valor de um grupo de bolhas (uma questão ou um dígito).
  function decidir(fills, rotulos, P) {
    const ordem = fills.map((f, i) => [f, i]).sort((a, b) => b[0] - a[0]);
    const [f1, i1] = ordem[0];
    const f2 = ordem[1][0];
    const marcadas = fills.filter((f) => f >= P.limiarMarcada).length;
    if (f1 < P.limiarVazia) {
      return { valor: '', status: 'branco', duvidosa: f1 > P.limiarVazia * 0.7 };
    }
    if (marcadas >= 2) {
      return { valor: '*', status: 'dupla', duvidosa: false, marcadas: fills.map((f, i) => (f >= P.limiarMarcada ? rotulos[i] : null)).filter(Boolean) };
    }
    const duvidosa = f1 < P.limiarMarcada || f1 - f2 < P.margemDuvida;
    return { valor: rotulos[i1], status: 'marcada', duvidosa };
  }

  function lerCartao(gray, w, h, layout, det, opcoes) {
    const P = Object.assign({}, PARAMS, opcoes || {});
    const r = layout.raioBolha;
    const tinta = nivelTinta(gray, w, h, det, layout);
    const Hm = homografiaBloco(det, layout.matricula.blocoColunasQuadrados);
    const Hq = homografiaBloco(det, layout.questoes.blocoColunasQuadrados);

    const m = layout.matricula;
    const digitos = m.colunas.map((cx) => {
      const fills = m.linhas.map((cy) => medirBolha(gray, w, h, Hm, cx, cy, r, tinta));
      return Object.assign({ fills }, decidir(fills, m.valores, P));
    });

    const q = layout.questoes;
    const questoes = q.linhas.slice(0, q.quantidade).map((cy) => {
      const fills = q.colunas.map((cx) => medirBolha(gray, w, h, Hq, cx, cy, r, tinta));
      return Object.assign({ fills }, decidir(fills, q.alternativas, P));
    });

    const final = digitos.map((d) => (d.status === 'marcada' ? d.valor : '?')).join('');
    const alertas = resumirAlertas(digitos, questoes);
    return { layout: layout.id, final, digitos, questoes, alertas, tinta, contraste: det.contraste };
  }

  function resumirAlertas(digitos, questoes) {
    const a = {
      matricula: 'ok',
      branco: [], dupla: [], duvidosa: [],
    };
    if (digitos.some((d) => d.status === 'dupla')) a.matricula = 'dupla';
    else if (digitos.some((d) => d.status === 'branco')) a.matricula = 'incompleta';
    else if (digitos.some((d) => d.duvidosa)) a.matricula = 'duvidosa';
    questoes.forEach((q, i) => {
      if (q.status === 'branco') a.branco.push(i + 1);
      if (q.status === 'dupla') a.dupla.push(i + 1);
      if (q.duvidosa) a.duvidosa.push(i + 1);
    });
    return a;
  }

  // ---------------------------------------------------------------------------
  // Retificação (imagem "de frente" do cartão para exibir e guardar)
  // ---------------------------------------------------------------------------
  function retificarRGBA(rgba, w, h, H, x0, y0, x1, y1, pxPorMm) {
    const ow = Math.round((x1 - x0) * pxPorMm), oh = Math.round((y1 - y0) * pxPorMm);
    const out = new Uint8ClampedArray(ow * oh * 4);
    for (let j = 0; j < oh; j++) {
      const my = y0 + (j + 0.5) / pxPorMm;
      for (let i = 0; i < ow; i++) {
        const mx = x0 + (i + 0.5) / pxPorMm;
        const z = H[6] * mx + H[7] * my + H[8];
        const px = (H[0] * mx + H[1] * my + H[2]) / z;
        const py = (H[3] * mx + H[4] * my + H[5]) / z;
        const o = (j * ow + i) * 4;
        if (px < 0 || py < 0 || px > w - 1 || py > h - 1) {
          out[o] = out[o + 1] = out[o + 2] = 255; out[o + 3] = 255;
          continue;
        }
        const xa = Math.floor(px), ya = Math.floor(py);
        const xb = Math.min(xa + 1, w - 1), yb = Math.min(ya + 1, h - 1);
        const fx = px - xa, fy = py - ya;
        for (let c = 0; c < 3; c++) {
          const a = rgba[(ya * w + xa) * 4 + c], b = rgba[(ya * w + xb) * 4 + c];
          const cc = rgba[(yb * w + xa) * 4 + c], d = rgba[(yb * w + xb) * 4 + c];
          out[o + c] = (a * (1 - fx) + b * fx) * (1 - fy) + (cc * (1 - fx) + d * fx) * fy;
        }
        out[o + 3] = 255;
      }
    }
    return { data: out, width: ow, height: oh };
  }

  return {
    PARAMS,
    rgbaParaCinza,
    reduzir,
    detectarCartao,
    lerCartao,
    retificarRGBA,
    aplicarH,
    homografia,
    resumirAlertas,
  };
});
