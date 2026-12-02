/*
 * Testa o leitor (js/omr.js) com uma pasta de imagens .pgm.
 *
 * Uso:
 *   node testes/testar_leitura.js <pasta>
 *
 * Se a pasta tiver um esperado.json (criado por gerar_cartoes.py),
 * compara o que foi lido com o esperado. Sem ele, só mostra as leituras
 * (útil para fotos reais convertidas em .pgm).
 */
'use strict';
const fs = require('fs');
const path = require('path');
const LAYOUTS = require('../js/layout.js');
const OMR = require('../js/omr.js');

function lerPGM(arquivo) {
  const buf = fs.readFileSync(arquivo);
  let pos = 0;
  const tokens = [];
  while (tokens.length < 4) {
    while (/\s/.test(String.fromCharCode(buf[pos]))) pos++;
    if (buf[pos] === 35) { while (buf[pos] !== 10) pos++; continue; }
    let t = '';
    while (!/\s/.test(String.fromCharCode(buf[pos]))) t += String.fromCharCode(buf[pos++]);
    tokens.push(t);
  }
  pos++;
  if (tokens[0] !== 'P5') throw new Error('Formato não suportado: ' + tokens[0]);
  const w = parseInt(tokens[1], 10), h = parseInt(tokens[2], 10);
  return { w, h, gray: new Uint8Array(buf.buffer, buf.byteOffset + pos, w * h) };
}

function respostasComoTexto(questoes) {
  return questoes.map((q) => (q.status === 'branco' ? '-' : q.status === 'dupla' ? '*' : q.valor)).join('');
}

const pasta = process.argv[2];
if (!pasta) { console.log('Uso: node testes/testar_leitura.js <pasta>'); process.exit(1); }
const layout = LAYOUTS[LAYOUTS.padrao];
const arqEsperado = path.join(pasta, 'esperado.json');
const esperado = fs.existsSync(arqEsperado) ? JSON.parse(fs.readFileSync(arqEsperado, 'utf8')) : null;

let total = 0, detectados = 0, matriculasOk = 0, questoesOk = 0, questoesTotal = 0, duvidas = 0;
const falhas = [];

fs.readdirSync(pasta).filter((f) => f.endsWith('.pgm')).sort().forEach((arquivo) => {
  const nome = arquivo.replace(/\.pgm$/, '');
  const { w, h, gray } = lerPGM(path.join(pasta, arquivo));
  total++;
  const t0 = Date.now();
  const det = OMR.detectarCartao(gray, w, h, layout);
  if (!det.ok) {
    console.log(`${nome}: NÃO DETECTADO (${det.motivo})`);
    falhas.push(nome);
    return;
  }
  detectados++;
  const r = OMR.lerCartao(gray, w, h, layout, det);
  const ms = Date.now() - t0;
  const resp = respostasComoTexto(r.questoes);
  const nDuv = r.alertas.duvidosa.length + (r.alertas.matricula === 'duvidosa' ? 1 : 0);
  duvidas += nDuv;
  let linha = `${nome}: final=${r.final} respostas=${resp} quadrados=${det.quadradosEncontrados} contraste=${det.contraste.toFixed(2)} duvidosas=[${r.alertas.duvidosa}] ${ms}ms`;
  if (esperado && esperado[nome]) {
    const e = esperado[nome];
    const okMat = e.final === r.final;
    if (okMat) matriculasOk++;
    let acertos = 0;
    for (let i = 0; i < e.respostas.length; i++) if (e.respostas[i] === resp[i]) acertos++;
    questoesOk += acertos; questoesTotal += e.respostas.length;
    linha += `  | esperado final=${e.final} respostas=${e.respostas} ${okMat && acertos === e.respostas.length ? 'OK' : '<<< DIFERENTE'}`;
    if (!(okMat && acertos === e.respostas.length)) falhas.push(nome);
  }
  console.log(linha);
});

console.log('\n==== Resumo ====');
console.log(`Imagens: ${total} | detectadas: ${detectados}`);
if (esperado) {
  console.log(`Matrículas corretas: ${matriculasOk}/${detectados}`);
  console.log(`Questões corretas: ${questoesOk}/${questoesTotal}`);
  console.log(`Marcações sinalizadas como duvidosas: ${duvidas}`);
  console.log(`Cartões com diferença: ${falhas.length ? falhas.join(', ') : 'nenhum'}`);
}
