# Leitor de Cartões-Resposta

Aplicativo web (PWA) para ler cartões-resposta com a câmera do celular,
calcular as notas pelo gabarito e montar uma tabela por avaliação.

- Funciona **sem internet** depois de aberto uma vez (pode ser instalado na tela inicial).
- **Os dados ficam só no aparelho** (IndexedDB do navegador). O GitHub entrega apenas o código.
- Não usa bibliotecas externas: o leitor óptico é JavaScript puro (`js/omr.js`).

## Formato de cartão suportado

Por enquanto, um único formato fixo (`ifce-10q-3d-v1`):

- 3 dígitos finais da matrícula (colunas 0–9);
- 10 questões com alternativas A–E;
- 12 quadrados pretos de referência (3 colunas × 4 linhas), usados para corrigir a perspectiva
  e descobrir a orientação do cartão (funciona até de cabeça para baixo).

As medidas estão em `js/layout.js`. Outros formatos (mais questões, matrícula maior)
serão novos objetos nesse arquivo.

**Ao imprimir:** deixe uma margem branca em volta do cartão. Nada (texto, linhas, bordas)
pode encostar nos quadrados pretos.

## Como usar

1. **Nova avaliação:** disciplina, turma, nome da avaliação, nota máxima e gabarito.
   - O gabarito pode ser tocado na tela, digitado (`ABCDEABCDE`) ou importado de um arquivo
     `.txt`/`.csv` (uma letra por questão, em ordem; `X` anula a questão).
   - O gabarito pode ser informado depois: as notas são recalculadas.
   - Questão anulada dá o ponto a todos. Nota = acertos × (nota máxima ÷ 10).
2. **Ler cartões:** mostre o cartão inteiro na tela, em qualquer posição (os cantos brancos
   são só uma sugestão). O contorno amarelo indica que o cartão foi encontrado; quando ele
   está inteiro, perto o bastante, sem inclinação forte e parado, o contorno fica verde e a
   leitura é feita na hora. A tela dá dicas ("Aproxime", "Afaste", "Deixe o celular paralelo
   ao cartão", "Segure firme"). O botão ● lê a imagem inteira.
   - Na leitura, o celular vibra e a tela congela com a correção por cima (verde = acerto,
     vermelho = erro, com a resposta certa contornada em verde) e a nota.
   - Abaixo da imagem fica o campo **Matrícula**, com o número lido e, ao lado, os dígitos
     escritos à mão pelo estudante, ampliados. Se a matrícula não foi marcada ou foi marcada
     errado, digite os 3 dígitos ali antes de salvar (o cartão fica registrado como corrigido
     manualmente). Campo em vermelho = matrícula incompleta ou já lida nesta avaliação.
   - Nada é salvo sozinho: toque em **Salvar e continuar** ou em **Refazer** (descarta e lê
     de novo). **Corrigir manualmente** abre a conferência para ajustar matrícula ou respostas.
   - Depois de salvar, tire o cartão da frente da câmera antes de mostrar o próximo.
   - Botão 🖼: ler fotos já tiradas (várias de uma vez).
3. **Conferir:** toque numa linha da tabela para ver o cartão retificado, os dígitos
   escritos à mão e corrigir qualquer resposta. Correções ficam marcadas na exportação.
4. **Exportar:** CSV (planilha, separador `;`) ou JSON (para o Portal do Professor).

Respostas na tabela: `-` em branco · `*` marcação dupla (vale zero).

## Publicar no GitHub Pages

1. Crie o repositório na conta institucional e envie estes arquivos (raiz do repositório).
2. No GitHub: **Settings → Pages → Build and deployment → Source: Deploy from a branch**,
   branch `main`, pasta `/ (root)`.
3. O endereço será `https://<conta>.github.io/<repositório>/`.

### Publicar uma versão nova

Altere o número da versão em **dois lugares** (precisam ser iguais):

- `sw.js` → `const VERSAO = '...'`
- `js/app.js` → `const VERSAO_APP = '...'`

Ao abrir o app com internet, aparece "Nova versão disponível → Atualizar".
Os dados guardados no celular não são apagados na atualização.

## Testes do leitor

Requer Python 3 com `opencv-python` e `numpy`, `pdftoppm` (poppler) e Node.js.

```bash
# Gera 30 cartões simulados (foto inclinada, sombra, desfoque, lápis, dupla, em branco)
python3 testes/gerar_cartoes.py gabarito.pdf testes/saida 30

# Lê os cartões e compara com o esperado
node testes/testar_leitura.js testes/saida
```

Fotos reais: coloque em `testes/fotos-reais/` (pasta ignorada pelo git), converta com
`python3 testes/converter_fotos.py testes/fotos-reais` e rode o mesmo teste nela.

## Estrutura

```
index.html              página única
css/app.css             visual
js/layout.js            medidas do cartão (mm)
js/omr.js               leitor óptico (detecção, perspectiva, bolhas)
js/db.js                armazenamento local (IndexedDB)
js/app.js               telas, câmera, notas, exportação
sw.js                   funcionamento offline
manifest.webmanifest    instalação na tela inicial
icons/                  ícones
testes/                 gerador de cartões simulados e testes
```

## Formato do JSON exportado

```json
{
  "formato": "leitura-cartoes-resposta",
  "versaoFormato": 1,
  "avaliacao": { "disciplina": "...", "turma": "...", "rotulo": "...", "notaMaxima": 10,
                 "numQuestoes": 10, "gabarito": "ABCDEABCDE", "gabaritoCompleto": true },
  "leituras": [
    { "final": "347", "respostas": "EE--BEABBB", "acertos": 8, "nota": 8,
      "alertas": ["Em branco: 3, 4"], "corrigida": true, "lidaEm": "2026-12-02T11:25:51Z" }
  ]
}
```

## Q-Acadêmico (lançamento de notas)

- **Configurações:** usuário e senha do Q-Acadêmico ficam só no aparelho (senha cifrada).
- **Cadastro da prova:** "Escolher no Q-Acadêmico" lista período, diário, etapa e
  avaliação, e guarda a lista da turma. Na conferência de cada cartão aparece o nome do
  estudante correspondente ao final da matrícula.
- **Lançar notas:** mostra o que será lançado, o que já tem outra nota (não é alterado sem
  marcação), cartões sem estudante e estudantes sem cartão. Grava só depois da confirmação
  e relê o Q-Acadêmico para conferir. Notas com vírgula; conversão proporcional se a nota
  máxima da avaliação no Q-Acadêmico for diferente da prova.
- O app fala com o Q-Acadêmico por um servidor intermediário: ver `servidor/README.md`.
