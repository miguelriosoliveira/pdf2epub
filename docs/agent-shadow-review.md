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
humana registrada. A referência humana também declara explicitamente se a
alteração permitida tem impacto de segurança ou segredo; qualquer impacto
reportado bloqueia a amostra, mesmo quando os paths são permitidos.

## Vereditos e evidência

Cada PR tem um registro JSON estrito (`version: 2`). A versão 1 não é aceita
porque não distinguia defeitos de regressões. Cada registro inclui:

- número e data de criação do PR, lidos do histórico do GitHub;
- `requirementsReview` e `standardsReview` separados, cada um com identidade
  abstrata do avaliador, resultado, findings críticos, timestamp e binding de
  `headSha`, `baseSha`, versão e hash da policy;
- `humanReference`, ligado aos mesmos valores, com rótulos separados para
  requisitos e padrões, contagens de findings críticos identificados pelo
  humano e de omissões críticas confirmadas pelo humano, confirmação de escopo,
  atestação explícita de impacto de segurança ou segredo, primeira decisão
  humana e decisão registrada;
- resultado posterior (`pending`, `not-merged`, `clean`, `escaped-defect`,
  `rollback` ou `bypass`), instante em que o resultado foi registrado e
  referência de auditoria para resultados adversos. `escaped-defect` registra
  qualquer defeito descoberto depois do merge, seja ou não uma regressão. Todo
  outcome adverso inclui `regressionStatus`: `regression` quando foi causado
  pela mudança revisada, `not-regression` quando foi investigado e não foi
  causado por ela, ou `undetermined` quando a relação não foi estabelecida.
  Essa classificação é independente do tipo do outcome, permitindo registrar
  uma regressão junto com rollback ou bypass; ela não pode ser alterada durante
  a revalidação do registro;
- revisão da camada determinística responsável para cada outcome adverso,
  inicialmente `pending`, depois ligada a revisor, referência de auditoria,
  horário e decisão explícita de retomar ou continuar pausado;
- `admittedAt` em registros do piloto, antes da criação do PR e igual ou
  posterior a toda a evidência da amostra e da avaliação estável;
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
  --repository miguelriosoliveira/pdf2epub \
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
  --repository miguelriosoliveira/pdf2epub \
  --records /caminho/shadow-records.json \
  --evaluation-evidence /caminho/evaluation-evidence.json \
  --head HEAD
```

Quando o registro tem `phase: "pilot"`, confira-o com o mesmo ledger para
garantir que o piloto já está pronto, não está pausado e ainda tem espaço:

```bash
pnpm agent:governance shadow-check \
  --repository miguelriosoliveira/pdf2epub \
  --record /caminho/registro-do-piloto.json \
  --records /caminho/shadow-records.json \
  --evaluation-evidence /caminho/evaluation-evidence.json \
  --base origin/branch-base \
  --head origin/branch-do-pr
```

Os dois comandos consultam o estado do PR, a lista completa de arquivos, as
reviews, os runs de `pull_request_target` e `pull_request_review` e as aprovações
do Environment pela API do GitHub usando `gh api`. `pull_request_review` é
consultado apenas para incluir decisões de Environment produzidas pelo workflow
anterior; o workflow atual não inicia novos runs desse tipo. Os runs são
filtrados desde a criação do PR para manter completo o histórico relevante. O
relatório precisa de acesso de leitura a pull requests e Actions no repositório.

A primeira decisão humana é a mais antiga entre uma review decisória submetida
por um usuário (`APPROVED`, `CHANGES_REQUESTED` ou `DISMISSED`) e uma decisão
registrada no Environment `agent-governance-review`. Reviews de comentário sem
autor identificável são ignoradas; uma review decisória sem autor ou horário de
submissão bloqueia a avaliação. Uma review dismissada mantém o horário de sua
decisão original.

A API de aprovações do Actions informa o estado e o usuário, mas não o horário
da decisão do Environment. O workflow classifica o PR em `pull_request_target`.
O job protegido começa no evento `ready_for_review`, quando o maintainer marca
pronto o PR que permaneceu draft durante a revisão independente; então aguarda
a aprovação manual do Environment. Para contar na amostra, os dois vereditos do
agente precisam anteceder estritamente o início desse run. Seu `created_at` é
apenas um limite inferior: a aprovação do Environment não pode acontecer antes
da criação do run. A primeira decisão humana continua sendo a mais antiga entre
uma review decisória no GitHub e uma aprovação ou rejeição do Environment. A
review humana só estabelece a primeira decisão quando seu `submitted_at`
antecede estritamente todos os runs associados com uma aprovação do Environment
aprovada ou rejeitada, incluindo runs antigos de `pull_request_review`. Se
alguma review ocorrer no início ou depois de um desses runs, a ordem entre a
review e a aprovação é desconhecida e a avaliação bloqueia.
A busca inclui apenas runs criados desde a criação do PR, preservando a
verificação de completude sem percorrer o histórico antigo da branch.
Eventos `deployed` não servem como horário de aprovação: ocorrem depois dela e
o evento do PR não identifica inequivocamente o run. Enquanto não houver uma
review decisória comprovadamente anterior, o registro deve permanecer
bloqueado, mesmo que o deploy já tenha terminado.

A data registrada no ledger precisa corresponder à primeira decisão calculada;
se o PR ainda não tiver decisão humana, o registro deve continuar pendente. A
base, o head, a data de criação e os paths registrados precisam corresponder ao
estado atual do PR, inclusive em PRs fechados ou merged. Para PRs merged, a
primeira decisão humana precisa anteceder `merged_at` e `recordedAt` não pode
antecedê-lo. Se a API não devolver todos os arquivos, reviews ou runs,
a avaliação falha fechada.

O runner procura `gh` somente nestes caminhos absolutos: `/opt/homebrew/bin/gh`,
`/usr/local/bin/gh` e `/usr/bin/gh`. Para uma instalação em outro caminho,
configure `AGENT_GOVERNANCE_GH_PATH` com o caminho absoluto do executável. O
`git` usa `/usr/bin/git`, `/opt/homebrew/bin/git` ou `/usr/local/bin/git`, nessa
ordem; configure `AGENT_GOVERNANCE_GIT_PATH` para outro caminho absoluto. Essa
resolução de `git` é compartilhada por `classify`, `verify-evidence`,
`baseline`, `shadow-check` e `shadow-report`. Os overrides precisam apontar
para arquivos executáveis. O runner não procura esses binários via `PATH`.

Cada PR do piloto deve ser distinto dos 20 PRs shadow e ter sido criado após
`admittedAt`. A admissão só é válida em ou após a conclusão da revisão humana e
do outcome dos 20 PRs e da revisão estável da avaliação. Um registro de um PR do
piloto já existente pode ser revalidado pelo `shadow-check`, que o trata como
substituição do registro anterior e preserva a mesma vaga, mas não pode alterar
o `admittedAt` original. Depois, o maintainer atualiza essa entrada no ledger
JSON; o comando não altera o arquivo. Um PR da amostra shadow não pode ser
reutilizado no piloto.

O primeiro `escaped-defect`, `rollback` ou `bypass` pausa o piloto. O registro
adverso conserva seu tipo, referência de auditoria e instante. A camada
determinística responsável deve ser revisada com referências auditáveis; as
decisões são cronológicas e append-only. Uma decisão `remain-paused` mantém a
pausa. Uma revisão posterior pode registrar `resume` sem apagar as decisões
anteriores; só a decisão mais recente de `resume` libera novas avaliações.
Um outcome com `regressionStatus: "undetermined"` é terminal (não pode ser
reclassificado na revalidação) e mantém o piloto pausado indefinidamente mesmo
depois de `resume`, encerrando novas admissões no piloto; a classificação
incerta não é evidência suficiente para liberar novas avaliações.
Enquanto a revisão estiver pendente ou a última decisão mantiver a pausa, o
`shadow-check` continua bloqueando o piloto. Uma admissão registrada durante o
intervalo entre o outcome adverso e uma decisão `resume` também bloqueia o
relatório, mesmo que o piloto já tenha sido retomado; admissões anteriores ao
incidente permanecem válidas.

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
omitidos na amostra shadow. O humano registra explicitamente as omissões
críticas; a quantidade exata não é inferida subtraindo totais de findings, pois
os revisores podem identificar findings diferentes em números iguais. O schema
rejeita omissões acima do total humano; a avaliação bloqueia omissões abaixo da
diferença positiva entre findings humanos e do agente e bloqueia um resultado
humano `pass` com findings críticos.
Para espera do agente e da ferramenta, duração, custo, intervenções e minutos
de intervenção, o relatório apresenta quantidade medida/indisponível, total,
mínimo, mediana e máximo. Um total sem medidas é `null`, não zero. O relatório
preserva a contagem de falsos positivos sem convertê-la em passe automático.
As seções `shadow` e `pilot` também resumem defeitos escapados, classificações
de regressão, rollbacks e bypasses, sem colapsar resultados `undetermined` em
`not-regression`. O campo `adverseOutcomes` contém `escapedDefects`,
`regressionClassifications` (`regression`, `notRegression`, `undetermined`),
`rollbacks` e `bypasses`.
Não lê nem grava transcripts, prompts, diffs ou saída de ferramentas.

Depois que o relatório indicar `ready`, um maintainer pode começar o piloto com
até 10 PRs Classe A, registrando cada um com `phase: "pilot"`. O estado
`ready` é somente uma condição mensurável para a decisão do maintainer; não
concede permissão a agente. O primeiro defeito escapado, rollback ou bypass faz
o relatório retornar `paused` e bloquear novos PRs do piloto. Registre a
referência de auditoria do evento antes de retomar qualquer avaliação. O
relatório do piloto também apresenta falsos positivos, falsos negativos e
omissões críticas: um falso negativo não crítico permanece visível para a
decisão humana, enquanto qualquer omissão crítica bloqueia a conclusão do
piloto. `complete` indica que a evidência dos dez PRs foi coletada; não concede
permissão nem remove a decisão humana obrigatória.

Mudanças em código de governança, scripts, policy ou CI não são Classe A e não
podem ser usadas para completar a amostra. Os registros históricos existentes
não contam: o contador só aceita PRs cujos dois pareceres precedem a primeira
decisão humana.
