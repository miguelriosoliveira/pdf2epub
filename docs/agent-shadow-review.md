# Shadow review prospectivo de agentes

Este processo mede pareceres de agente em PRs Classe A antes da primeira
decisão humana. Não aprova PRs, não altera permissões e não faz merge. A
aprovação humana e o Environment `agent-governance-review` continuam obrigatórios.

## Escopo da Classe A

- `documentation`: apenas `docs/**`, `README.md`, `ROADMAP.md` e `GLOSSARY.md`.
- `formatting`: apenas documentação ou `test/**`; um maintainer confirma que a
  alteração não muda comportamento de produção.
- `additive-test`: apenas `test/**`; um maintainer confirma que os testes são
  aditivos e não enfraquecem proteção existente.

Qualquer outro path bloqueia a avaliação. Isso inclui código de produção,
dependências, CI, policy, schemas, OCR, publicação, segurança e segredos.
Paths `test/**` continuam classificados como risco médio pela policy geral;
eles entram na Classe A somente pela regra estreita acima e pela confirmação
humana registrada.

## Vereditos e evidência

Cada PR tem um registro JSON estrito com:

- número e data de criação do PR, lidos do histórico do GitHub;
- `requirementsReview` e `standardsReview` separados, cada um com identidade
  abstrata do avaliador, resultado, findings críticos, timestamp e binding de
  `headSha`, `baseSha`, versão e hash da policy;
- `humanReference`, ligado aos mesmos valores, com rótulos separados para
  requisitos e padrões, confirmação de escopo, primeira decisão humana e
  decisão registrada;
- resultado posterior (`pending`, `not-merged`, `clean`, `escaped-defect`,
  `rollback` ou `bypass`) e referência de auditoria para resultados adversos;
- espera e duração da execução, custo do provedor, intervenções humanas e
  minutos de intervenção. Valores indisponíveis usam um motivo enumerado; custo
  só é registrado como medido quando a origem é `provider-billed`.

O início da amostra prospectiva é `2026-12-30T23:21:19Z`. Um PR só conta para a
amostra se tiver sido criado a partir desse instante, se os dois vereditos
forem conclusivos, tiverem SHAs iguais entre si e com o binding humano, e
tiverem sido produzidos antes da primeira decisão humana. O processo aceita
somente PRs futuros avaliados nessa ordem; uma nova avaliação de PR já decidido
não conta. Mudança de head, base, policy ou paths invalida o registro. Veredito
inconclusivo, divergência na policy, path proibido ou classificação de alto
risco bloqueia o PR.

## Comandos

Confira uma avaliação contra os refs atuais do PR:

```bash
pnpm agent:governance shadow-check \
  --record /caminho/registro.json \
  --base origin/branch-base \
  --head origin/branch-do-pr
```

O resultado `awaiting-human-reference` indica que os dois pareceres atuais
podem aguardar a primeira decisão humana. Esse registro ainda não conta para a
amostra. Depois da decisão, grave os rótulos humanos e a primeira decisão real
do histórico do PR. Rode o comando de novo se a base, head, policy ou paths
mudar.

Crie um ledger como array JSON com registros redigidos. O relatório verifica a
policy atual, conta PRs distintos, mede falsos positivos e negativos e mostra
se o piloto está bloqueado, pronto, ativo, pausado ou completo:

```bash
pnpm agent:governance shadow-report \
  --records /caminho/shadow-records.json \
  --evaluation-evidence /caminho/evaluation-evidence.json \
  --head HEAD
```

Quando o registro tem `phase: "pilot"`, confira-o com o mesmo ledger para
garantir que o piloto já está pronto, não está pausado e ainda tem espaço:

```bash
pnpm agent:governance shadow-check \
  --record /caminho/registro-do-piloto.json \
  --records /caminho/shadow-records.json \
  --evaluation-evidence /caminho/evaluation-evidence.json \
  --base origin/branch-base \
  --head origin/branch-do-pr
```

## Limites e promoção

Além dos 20 PRs, o relatório exige uma evidência separada da suíte #58. O
arquivo `evaluation-evidence.json` guarda `version`, o SHA-256 do catálogo, dos
resultados baseline/candidate e do relatório de comparação, a quantidade de
casos, pelo menos três repetições por lado, cobertura humana de todos os casos,
zero falhas críticas e zero casos inconclusivos, além de um ID abstrato do
revisor e a data da revisão. Um humano registra `assessment: "stable"`; o
comando confere se o hash do catálogo ainda corresponde à versão atual. Os
arquivos de resultados podem ficar fora do repositório, e o registro não aceita
transcripts nem o conteúdo das respostas.

Sem a evidência estável da suíte, o relatório fica bloqueado mesmo que existam
20 PRs. Também são exigidos registros atuais e conclusivos, rótulos humanos
separados, outcomes resolvidos, zero falsos negativos e zero findings críticos
omitidos. Para espera do agente e da ferramenta, duração, custo, intervenções e
minutos de intervenção, o relatório apresenta quantidade medida/indisponível,
total, mínimo, mediana e máximo. Um total sem medidas é `null`, não zero. O
relatório preserva a contagem de falsos positivos sem convertê-la em passe
automático. Não lê nem grava transcripts, prompts, diffs ou saída de ferramentas.

Depois que o relatório indicar `ready`, um maintainer pode começar o piloto com
até 10 PRs Classe A, registrando cada um com `phase: "pilot"`. O estado
`ready` é somente uma condição mensurável para a decisão do maintainer; não
concede permissão a agente. O primeiro defeito escapado, rollback ou bypass faz
o relatório retornar `paused` e bloquear novos PRs do piloto. Registre a
referência de auditoria do evento antes de retomar qualquer avaliação.

Mudanças em código de governança, scripts, policy ou CI não são Classe A e não
podem ser usadas para completar a amostra. Os registros históricos existentes
não contam: o contador só aceita PRs cujos dois pareceres precedem a primeira
decisão humana.
