# Servidor intermediário (Cloudflare Worker)

O app roda no navegador do celular, e o navegador não pode falar direto com o
Q-Acadêmico (o site não autoriza outras origens). Este Worker faz a ponte.

- **Não grava nada:** nem senha, nem cookies, nem dados de estudantes.
- **Só fala com** `https://antigo.qacademico.ifce.edu.br`.
- **Só aceita chamadas** vindas de `https://profpaulosantiago.github.io`.
- **Grava notas só** quando o app pede `/lancar`, o que acontece depois da confirmação
  do professor; em seguida relê a página e confere nota por nota.

## Rotas (todas POST, corpo JSON)

| Rota | Entrada | Saída |
|---|---|---|
| `/login` | `usuario`, `senha` | `sessao` |
| `/diarios` | `sessao`, opcional `ano`, `periodo` | anos, períodos, diários com etapas |
| `/avaliacoes` | `sessao`, `pauta`, `etapa`, `nEtapa` | avaliações da etapa |
| `/alunos` | `sessao`, `pauta`, `nEtapa`, `avaliacao` | estudantes, notas atuais, nota máxima |
| `/lancar` | `sessao`, `pauta`, `nEtapa`, `avaliacao`, `notas` `{codMatricula: "7,5"}` | conferência nota por nota |

Com a sessão expirada, o Q-Acadêmico responde "Página inexistente"; o Worker devolve
`sessaoExpirada: true` e o app entra de novo sozinho.

## Publicação

Cloudflare → Workers & Pages → criar Worker com o nome `leitor-cartoes-servidor` →
editar código → colar o conteúdo de `worker.js` → Deploy.
Endereço: `https://leitor-cartoes-servidor.paulo-santiago.workers.dev`
