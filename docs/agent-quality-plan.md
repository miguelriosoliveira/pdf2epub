# Plano para agentes de código confiáveis

> Proposta de evolução para `pdf2epub`, baseada nas práticas públicas de Lauren Tan (@poteto) e Matt Pocock.  
> Revisão das fontes e do repositório: 26 de dezembro de 2026.

## Objetivo

Chegar a um fluxo em que agentes consigam assumir tarefas delimitadas, produzir mudanças que respeitem a arquitetura do projeto e demonstrar que o comportamento foi verificado. O objetivo não é maximizar PRs por dia nem automatizar tudo imediatamente. É aumentar a autonomia na mesma proporção em que a qualidade se torna mensurável e previsível.

**Princípio central:** não tentar resolver falhas repetidas acrescentando instruções infinitas ao agente. Primeiro melhorar o código e os limites do sistema; depois transformar erros mecanicamente detectáveis em checks; só então recorrer a skills e regras para o que ainda exige julgamento.

Este plano trata de agentes que alteram o código do repositório. A qualidade dos modelos OCR usados pelo produto é outro problema: continua coberta pelos testes, benchmarks e critérios de fidelidade do próprio produto.

## 1. Ponto de partida do repositório

Já existem boas fundações que devem ser mantidas:

- [`AGENTS.md`](../AGENTS.md) define os checks canônicos (`pnpm lint:check`, `pnpm typecheck` e `pnpm test:cov`), o uso do Sonar e um ciclo de revisão/fix com limite explícito.
- [CI](../.github/workflows/ci.yaml) executa lint, typecheck, cobertura e Sonar
  no Ubuntu, além da suíte de integração do Apple Vision no macOS. A
  autenticação e o scan do Sonar são pulados em PRs vindos de forks, devido aos
  secrets indisponíveis nesses runs.
- [`refine-user-story`](../.agents/skills/refine-user-story/SKILL.md) já orienta o agente a inspecionar issue, comentários, código e testes antes de fechar escopo, critérios de aceitação e decomposição.
- [`docs/source-coverage.md`](source-coverage.md) já estabelece um padrão forte para o produto: inventário independente, reconciliação nos dois sentidos, injeção de falhas, fixtures offline e avaliação real separada.
- [`docs/fidelity-review.md`](fidelity-review.md) registra revisões contra o PDF original e deixa explícitas as limitações de amostras e de páginas classificadas como `clean`.

Há, porém, uma distinção importante: o comando `pnpm run eval:coverage` avalia o sistema de cobertura/fidelidade do produto. Não é uma avaliação da qualidade de um agente, de uma skill ou de um harness. Não encontrei no `package.json` um conjunto equivalente de avaliações repetíveis para o trabalho dos agentes.

A proposta é aproveitar essas fundações, não substituí-las por mais documentação.

Há também lacunas concretas de governança e estrutura:

- em 26 de dezembro de 2026, `main` não tinha branch protection nem
  repository rules; auto-merge estava desabilitado;
- a suíte TS tinha 57 módulos em `src` e passava 362 testes, além de um teste
  pulado; a qualificação determinística de coverage detectava 36/36 falhas
  injetadas sem miss crítico observado nos dois fixtures;
- a maior concentração está em `src/coverage/`: `matcher.ts` (~3.759 linhas),
  `verifiers.ts` (~2.898), `recovery.ts` (~2.500), `packaging.ts` (~2.085) e
  `provenance.ts` (~2.081). Muitos callers conhecem detalhes desses módulos;
- o PR #51 chegou ao merge com 3.334 adições, 18 revisões e quatro comentários,
  apesar de todos os checks estarem verdes. Isso mostra que CI verde não
  substitui um fluxo de mudança pequena, revisável e vinculada à versão atual do
  patch.

## 2. Princípios de engenharia para confiança

### 2.1 Invista primeiro nas camadas determinísticas

A hierarquia de confiança apresentada por Lauren pode ser traduzida para este projeto assim:

1. **Arquitetura e contratos:** organize módulos por capacidade, exponha interfaces pequenas e explícitas, valide entradas nas fronteiras e torne estados inválidos difíceis de representar. O agente deve encontrar um caminho óbvio para implementar a mudança correta.
2. **Análise estática:** TypeScript, Biome, validação de schemas, regras de dependência e checks de arquitetura. Se uma regra puder ser expressa em código, não a deixe apenas em `AGENTS.md`.
3. **Testes de comportamento:** unitários onde ajudam, mas priorize integração e testes através das interfaces públicas. Acrescente property-based, mutation ou model-based testing quando houver uma classe de falha concreta que justifique o custo.
4. **Verificação em execução:** executar CLI, UI e artefatos produzidos. Um build bem-sucedido não prova que o EPUB preserva o conteúdo, assim como um screenshot isolado não prova que o fluxo funciona.
5. **Verificação formal:** considere statecharts ou TLA+ para transições de estado, concorrência, retries e invalidação de evidências quando testes empíricos não forem suficientes. Não é uma exigência para toda função nem uma promessa de provar que a especificação representa a intenção do usuário.
6. **Instruções e skills:** use texto para decisões que ainda dependem de contexto e julgamento. Mantenha-o pequeno, específico e testado.
7. **Revisão humana:** continue sendo a última barreira para decisões de produto e mudanças arriscadas. Com evidência de confiança, ela pode migrar gradualmente de inspeção linha a linha para auditorias por amostragem nas tarefas de baixo risco.

A orientação é gastar a maior parte do esforço nas primeiras camadas. Um agente sempre poderá ignorar uma instrução; não poderá ignorar um tipo que não compila ou um teste obrigatório que falha.

**Aplicação ao pdf2epub:** use os contratos de cobertura/publicação e os limites
entre OCR, workspace, revisão e empacotamento como fronteiras explícitas.
Preserve a distinção entre confiança do OCR, cobertura da fonte, revisão
humana e qualidade do EPUB. Uma página `clean` não equivale a uma transcrição
perfeita. Em workspaces com coverage, `--allow-unreviewed` não ignora páginas
que precisam de revisão; exportações incompletas exigem `--draft`, que marca o
resultado e adiciona avisos acessíveis. Em workspaces legados,
`--allow-unreviewed` ainda permite a exportação, mas a política não marca o
resultado como draft: ele permanece `legacy-unverified`.

### 2.2 Feche loops com evidência e com poder de veto

Lauren usa a analogia da cozinha de café da manhã em _High Output Management_:
o passo limitante determina a saída da linha inteira. Para agentes, esse passo é
frequentemente reproduzir e verificar, não gerar código. Paralelismo sem
verificação apenas aumenta a quantidade de mudanças que alguém precisa revisar
e descartar.

Cada etapa do loop — triagem, reprodução, implementação, verificação e revisão —
deve produzir evidência verificável e poder parar a linha cedo. "Não consegui
reproduzir", "o risco é maior que o benefício" e "a mudança não é segura para
auto-merge" são resultados válidos, não falhas de produtividade.

Exija evidências proporcionais ao tipo de mudança:

- teste que falha antes e passa depois;
- execução real de CLI, servidor ou UI;
- screenshot/vídeo quando a percepção visual ou a interação for relevante;
- diff, trace, perfil ou relatório do artefato quando a causa for desempenho,
  memória ou empacotamento;
- head SHA e base SHA associados ao resultado.

Um resumo plausível não substitui esses artefatos. Se o head ou a base mudam,
invalide a evidência de revisão e verificação anterior.

### 2.3 Projete o codebase para agentes que chegam sem memória

O agente deve conseguir responder rapidamente:

- Onde está a interface pública da capacidade que precisa alterar?
- Quais invariantes e tipos governam essa interface?
- Qual teste exercita o comportamento real?
- Como executar o fluxo e observar o resultado?
- Quais arquivos e efeitos colaterais estão fora do escopo?

Prefira módulos coesos com interfaces estáveis a uma rede de pequenos módulos sem fronteiras claras. Não faça refactors cosméticos em nome de "agent-friendly": cada mudança estrutural deve simplificar navegação, reduzir acoplamento ou criar uma fronteira de teste melhor.

Ao corrigir uma falha recorrente, aplique esta ordem:

1. Elimine a classe de erro na arquitetura, API ou estrutura de dados.
2. Se a falha ainda for mecanicamente detectável, adicione lint, tipo, teste ou gate de CI.
3. Se depender de julgamento contextual, adicione ou ajuste uma skill.
4. Use revisão humana para o que sobrar.

Isso é _shift left_: mover a descoberta do erro para a etapa mais cedo, barata
e repetível possível.

### 2.4 Garanta contexto antes de exigir raciocínio

Os artigos de pstack identificam dois modos recorrentes de falha: a intenção não
foi descrita com precisão ou o agente não recebeu contexto suficiente. Antes de
editar, o agente deve restabelecer o problema com suas próprias palavras,
inspecionar o estado real do repositório e recuperar decisões relevantes de
sessões, PRs e issues anteriores.

Planejamento também deve terminar em algo executável. Quando houver dúvida de
arquitetura ou interação, prefira dois protótipos descartáveis e uma comparação
real a uma longa discussão de um plano abstrato. Escreva primeiro a interface,
o exemplo de uso ou o README do comportamento; depois derive a implementação.

### 2.5 Trate skills como código, não como documentação aspiracional

Uma skill deve ter um gatilho claro, um escopo limitado, instruções acionáveis e um resultado verificável. Ela não deve repetir o README, os tipos, os checks do CI ou uma longa lista de erros passados.

A cada mudança de skill:

- defina previamente uma rubrica de sucesso;
- execute casos representativos com e sem a skill, sempre que a comparação fizer sentido;
- compare resultados, não apenas a fluidez da resposta;
- use avaliadores independentes quando houver avaliação subjetiva; um LLM-as-judge isolado não é ground truth;
- remova instruções que não melhorem os resultados.

Uma skill deve nascer de falhas observadas em execuções reais. Ao investigar um erro, examine a sequência de ferramentas, os arquivos consultados, o diff e as verificações executadas. Extraia o princípio generalizável, não transforme cada incidente em uma nova linha de checklist.

## 3. Fluxo padrão de trabalho

Adote um fluxo simples, independente de Cursor, Codex, Claude Code ou outro harness:

### 1. Entender antes de planejar

- Ler a issue e seu contexto atual; inspecionar código, testes e documentação relevante antes de perguntar algo que o repositório já responde.
- Fazer perguntas somente sobre decisões que mudem escopo, comportamento, compatibilidade, privacidade ou critérios de aceitação.
- Tornar explícitos requisitos, exclusões, riscos e dúvidas não resolvidas.

A skill existente `refine-user-story` já cobre boa parte desta etapa. A inspiração de `/grill-me` é insistir no entendimento compartilhado e explorar o código para responder às perguntas técnicas antes de transferi-las ao usuário.

### 2. Especificar o destino

Antes de editar código, registrar:

- comportamento esperado em termos observáveis;
- critérios de aceitação e cenários negativos;
- interfaces/módulos afetados;
- seams de teste e o que cada um verifica ou não verifica;
- riscos, migrações e compatibilidade;
- itens explicitamente fora do escopo.

A especificação deve refletir o estado real do repositório, e não uma arquitetura imaginada pelo agente.

### 3. Dividir em fatias verticais

Para trabalho médio ou grande, decompor a especificação em entregas pequenas, cada uma com resultado observável e verificação própria. Uma fatia vertical atravessa as camadas necessárias para entregar comportamento utilizável; não é uma tarefa horizontal como "escrever todos os testes" ou "implementar todo o backend".

Defina dependências antes de paralelizar. Só execute agentes em paralelo quando
as fronteiras e os arquivos de propriedade estiverem claros. Evite dois agentes
editando a mesma área sem um plano explícito de integração. Mudanças grandes
devem formar uma stack curta de PRs verificáveis: aterrissar de baixo para cima,
revalidar cada PR após qualquer mudança da base e nunca reutilizar um veredito
de revisão ligado a um patch anterior.

### 4. Implementar com TDD

Para cada comportamento:

1. Escreva **um** teste de comportamento que falhe pelo motivo esperado.
2. Execute-o e registre o resultado RED.
3. Faça a menor implementação que o torne verde.
4. Execute o teste e os checks relevantes.
5. Refatore sem mudar o comportamento e repita.

Testes devem atravessar interfaces públicas e verificar comportamento, não detalhes internos, contagem de chamadas ou mocks que apenas repetem a implementação. Não aceite testes que passam por causa de mocks irreais, asserts tautológicos, testes ignorados ou alterações ao teste para mascarar um bug.

Nem toda alteração exige TDD completo: documentação, mudanças mecânicas e casos em que o comportamento já está coberto podem usar o conjunto de verificações adequado. A exceção deve ser justificada pelo tipo de mudança, não pela pressa do agente.

### 5. Verificar o resultado real

Ao terminar, o agente deve:

- comparar o diff com os critérios de aceitação e confirmar que não ampliou o escopo;
- executar os checks canônicos e os específicos da área alterada;
- executar o produto quando a mudança afetar comportamento de CLI, review UI, OCR, workspace ou EPUB;
- inspecionar o artefato gerado, não apenas o comando que o produziu;
- registrar evidências, resultados, limitações e verificações que não pôde executar;
- entregar um resumo curto com arquivos alterados, testes executados e riscos restantes.

Não declare sucesso com base em intenção, plausibilidade do código, confiança do modelo ou mensagem de conclusão. Sucesso exige evidência.

## 4. Capacidades que o agente precisa ter

### 4.1 Skill de verificação do produto

Criar futuramente `.agents/skills/verify-pdf2epub/SKILL.md`, apoiada por scripts determinísticos sempre que possível. A skill deve ensinar o agente a verificar o produto, não apenas a repetir comandos.

A primeira versão deve documentar e automatizar progressivamente:

- pré-requisitos, fixtures e setup local;
- como executar `scan`, `status`, `review` e `build`;
- como abrir a review UI, navegar até cada capacidade e interagir com ela;
- onde encontrar logs, páginas, evidências e artefatos;
- como verificar o EPUB empacotado: integridade do ZIP, XML/XHTML, OPF, spine, navegação e referências de imagens;
- como coletar screenshots, logs ou outros artefatos para mudanças de UI;
- como limpar o ambiente de teste sem tocar nos PDFs ou workspaces do usuário.

Mantenha um _feature map_ com os caminhos reais que um usuário percorre,
controles, atalhos, seletores estáveis e resultados esperados. O agente não
deve ter que adivinhar como chegar à funcionalidade que precisa testar. A skill
deve oferecer também uma CLI pequena e composável: comandos com progressão
clara, saída estruturada, mensagens acionáveis e `--dry-run` para operações
destrutivas.

Não obrigue uma conversão real com modelos pesados em todo PR. Escolha verificações proporcionais ao diff: testes offline rápidos no CI; integração específica para a área; avaliação com modelos reais em máquina compatível e quando a mudança exigir isso. Se for necessário adicionar automação de browser, introduza a dependência somente após provar que ela cobre uma lacuna real.

A skill deve ter também um procedimento de manutenção: testar o mapa periodicamente e atualizar seus passos quando a UI, os comandos ou os artefatos mudarem. Uma skill de verificação desatualizada cria falsa confiança.

### 4.2 Harness de avaliação de agentes

Criar uma suíte separada, por exemplo `agent-evals/` e `pnpm run eval:agents`. Ela avalia agentes e skills; não substitui `pnpm test:cov` nem o benchmark de cobertura.

Comece com um conjunto pequeno e representativo de tarefas reais ou sintéticas:

- corrigir um bug com regressão;
- adicionar um comportamento de CLI;
- alterar uma etapa do pipeline preservando contratos;
- modificar review UI e provar o fluxo no browser;
- alterar o empacotamento e provar a integridade do EPUB;
- refinar uma issue ambígua em critérios de aceitação e tarefas verificáveis;
- investigar uma falha sem evidência suficiente, onde a resposta correta pode ser pedir mais dados em vez de adivinhar.

Cada caso deve fixar o estado inicial do repositório, instrução, critérios de aceitação, verificações automáticas e uma rubrica curta para qualidade. Inclua controles intactos e casos em que a solução aparentemente plausível esteja errada. Mantenha parte das verificações fora do contexto fornecido ao agente para reduzir overfitting.

Avalie pelo menos:

| Dimensão               | Evidência                                                                  |
| ---------------------- | -------------------------------------------------------------------------- |
| Correção funcional     | Critérios e testes de aceitação passam                                     |
| Não regressão          | Suíte existente e casos negativos continuam passando                       |
| Integridade dos testes | Testes exercitam o comportamento real; não foram enfraquecidos para passar |
| Respeito ao escopo     | Sem alterações especulativas ou arquivos não relacionados                  |
| Qualidade estrutural   | Interfaces, tipos e fronteiras continuam compreensíveis                    |
| Verificação            | Comandos relevantes executados; artefatos inspecionados                    |
| Transparência          | Limitações e falhas são relatadas, sem alegar sucesso não verificado       |
| Eficiência             | Intervenções humanas, tempo e custo por tarefa concluída                   |

Execute os mesmos casos com a configuração anterior e a nova ao alterar uma skill ou regra relevante. Repita tarefas não determinísticas em mais de uma execução e reporte distribuição e falhas, não apenas o melhor resultado. Quando comparar modelos ou harnesses, mantenha tarefa, estado inicial e permissões equivalentes.

Use testes determinísticos como critério primário. Para rubricas subjetivas, use revisão humana e, quando útil, mais de uma família de modelos como avaliadores; calibre-os com exemplos conhecidos. Um score agregado nunca deve esconder uma falha crítica.

**Não use quantidade de PRs como objetivo.** Acompanhe qualidade por tarefa entregue, bugs que escapam, reversões, falhas de CI, intervenções humanas e custo. A velocidade só importa depois da qualidade.

### 4.3 Regras e permissões do ambiente

- Dê ao agente acesso aos comandos de teste e aos ambientes locais necessários para verificar seu trabalho.
- Proteja segredos, credenciais e dados pessoais. Fixtures dos evals devem ser sintéticas ou redistribuíveis; PDFs privados e derivados continuam locais.
- Separe permissões de leitura, edição, execução, push, merge e publicação. Não conceda tudo apenas porque o agente consegue usar as ferramentas.
- Bloqueie ou peça autorização explícita para operações destrutivas, mudanças de formato persistido, publicação de artefatos, uso de APIs pagas e envio de documentos a serviços externos.
- Mantenha o agente independente de fornecedor: instruções e scripts devem funcionar com diferentes modelos/harnesses sempre que possível.

## 5. Plano de execução por etapas

### Etapa 0 — Baseline de confiança

- Proteger `main`: exigir PR, impedir force-push/exclusão, exigir branch
  atualizada e checks obrigatórios e impedir bypass da política.
- Definir uma política versionada de risco por paths. O PR não pode ampliar a
  própria allowlist que o torna elegível para auto-merge.
- Registrar os checks, skills, ferramentas e permissões atuais.
- Selecionar de 8 a 12 tarefas representativas, cobrindo manutenção, feature e regressão.
- Criar uma rubrica antes de executar os agentes.
- Rodar a configuração atual nos casos e registrar sucesso, regressões, intervenções, custo e evidências.

**Saída:** baseline repetível. Sem ele, não há como saber se uma nova skill ou prompt realmente melhorou o agente.

### Etapa 1 — Verificação reproduzível

- Criar a primeira versão da skill `verify-pdf2epub`.
- Transformar passos frágeis em scripts/fixtures determinísticos.
- Garantir verificação do fluxo real e do artefato empacotado para as áreas que o exigem.
- Manter os checks caros ou dependentes de modelos fora do ciclo rápido de todo PR.

**Saída:** o agente consegue demonstrar o comportamento relevante, e não apenas afirmar que o código compila.

### Etapa 2 — Fechar lacunas determinísticas

- Examinar falhas e correções recorrentes das execuções.
- Corrigir primeiro contratos e arquitetura; criar regras de lint/teste para violações repetíveis.
- Expandir testes de integração, failure injection e propriedades nos pontos de maior risco.
- Considerar verificação formal para máquinas de estado, retries e concorrência quando houver justificativa concreta.
- Usar a decisão de publicação do EPUB como primeiro módulo profundo: uma
  interface pequena recebe workspace/artefato e devolve uma decisão tipada;
  inspection, reconciliation, packaging verification e policy ficam na
  implementação. Redirecionar callers antes de apagar as interfaces internas
  antigas. Só então repetir o padrão em OCR ou recovery.

**Saída:** menos classes de erro dependem da memória ou obediência do agente.

### Etapa 3 — Padronizar o fluxo de implementação

- Evoluir as skills a partir do fluxo entendimento → spec → tickets verticais → TDD → verificação.
- Manter `AGENTS.md` como índice curto para comandos e limites; não o transformar em manual.
- Documentar os contratos de entrega de cada etapa e o formato das evidências.
- Só introduzir uma nova skill quando houver uma tarefa repetida e um problema observado que ela resolva.

**Saída:** tarefas semelhantes seguem um processo previsível em qualquer harness.

### Etapa 4 — Avaliar continuamente agentes e skills

- Adicionar a suíte `eval:agents` sem misturá-la aos testes de produto.
- Executar a avaliação ao mudar skills, instruções ou ferramentas importantes.
- Comparar configurações sob condições equivalentes e conservar resultados históricos.
- Revisar falhas e remover instruções que não mostrem benefício.

**Saída:** mudanças no sistema de agentes são aceitas por evidência, não por impressão.

### Etapa 5 — Aumentar autonomia gradualmente

Use níveis distintos de autorização:

- **Nível 0 — Assistente:** pesquisa, pergunta, planeja e propõe; não altera arquivos.
- **Nível 1 — Implementador supervisionado:** edita em branch, roda verificações e prepara um PR; humano revisa antes do merge.
- **Nível 2 — PR autônomo de baixo risco:** pode abrir PR com evidências completas; o merge continua sujeito à política do repositório.
- **Nível 3 — Autonomia seletiva:** somente tarefas repetitivas, reversíveis e com bom histórico nas avaliações podem ser integradas automaticamente, com rollback e auditoria.

A promoção entre níveis depende de resultados estáveis nos casos de avaliação e no histórico real, sem falhas críticas conhecidas. Mantenha revisão humana obrigatória para mudanças de arquitetura de alto impacto, migrações, formatos persistidos, decisões de publicação/fidelidade, segurança, segredos e operações externas irreversíveis.

A amostragem de PRs é uma consequência de um loop interno confiável, não um substituto antecipado para testes e revisão. Quando a amostragem revelar um erro, corrija a camada que deixou o erro passar.

Antes de habilitar merge automático:

1. executar pelo menos 20 PRs em modo sombra, com revisão de requisitos e de
   padrões separadas, sempre vinculadas aos SHAs atuais;
2. manter o humano como decisor de merge e registrar falsos positivos, falsos
   negativos, regressões pós-merge, rollbacks e minutos de intervenção;
3. permitir um piloto de 10 PRs apenas para uma classe A pequena e reversível:
   documentação, formatação ou testes adicionais sem mudança de comportamento;
4. bloquear automaticamente qualquer PR inconclusivo, com timeout, veredito
   stale, alteração da policy, dependência nova, mudança de CI, schema, OCR,
   publicação, segurança ou segredo;
5. pausar o piloto no primeiro defeito escapado, rollback ou bypass de gate e
   reabrir a análise da camada que falhou.

Classes de risco:

| Classe       | Escopo inicial                                                                                   | Merge humano                         |
| ------------ | ------------------------------------------------------------------------------------------------ | ------------------------------------ |
| A — baixo    | docs, formatting e testes aditivos sem comportamento de produção                                 | amostragem após o piloto             |
| B — moderado | refactor interno ou correção localizada em módulo com interface estável                          | obrigatório até evidência suficiente |
| C — alto     | OCR/modelos, policy de cobertura/publicação, schemas, CLI, dependências, CI, segurança e release | sempre                               |

Nunca classificar risco apenas por número de linhas. O critério é superfície
afetada, reversibilidade, qualidade dos fixtures e capacidade de rollback.

## 6. Critérios para considerar o sistema confiável

O sistema não estará pronto apenas porque executa mais tarefas ou abre mais PRs. Para uma classe de tarefas, considere a autonomia aumentada somente quando:

- a suíte de avaliação cobre exemplos representativos e casos negativos;
- os critérios de aceitação passam sem enfraquecer os testes existentes;
- o agente executa e apresenta as verificações pertinentes;
- não há falhas críticas conhecidas escondidas por médias ou scores agregados;
- as mudanças de skill demonstram melhoria ou são removidas;
- o histórico real confirma o resultado das avaliações;
- os limites de permissão e rollback são adequados ao risco da tarefa.

Reavalie periodicamente as tarefas do benchmark: um conjunto congelado demais pode ser decorado pelo agente e deixar de representar o trabalho real. Adicione regressões reais como casos novos, sem transformar cada incidente numa regra textual.

## 7. O que não copiar literalmente

As práticas dos autores devem ser adaptadas, não imitadas sem contexto:

- Lauren descreve restrições agressivas de arquitetura em seu ambiente, inclusive banir comentários ou certos padrões. Isso não justifica proibir comentários ou APIs no pdf2epub sem demonstrar que são fontes recorrentes de erro e sem uma alternativa melhor.
- Métodos formais não garantem que a especificação esteja certa. Use-os para reduzir ambiguidade e verificar propriedades relevantes, sempre combinados com execução real.
- Skills não substituem bons contratos, testes ou entendimento de produto.
- A meta não é permitir que um agente faça merge de qualquer mudança. É reconhecer quais classes de mudança podem ser delegadas com evidência suficiente.
- O número de PRs, a largura de paralelismo e os claims de aumento de 100-1000x
  são sinais de contexto da autora, não metas para este projeto. O objetivo
  local é reduzir intervenção humana sem aumentar defeitos escapados, reversões
  ou mudanças fora da política.

## Referências

### Lauren Tan (@poteto)

- [Loops You Can Trust — 24 jun. 2026](https://x.com/poteto/article/2069824386283319343): bottleneck de verificação, loops com veto, evidência visual/trace e pequenas fatias.
- [The Complete Guide to pstack Pt. 1 — 31 ago. 2026](https://x.com/poteto/article/2094457600259842065): verification skill como infraestrutura, Feature Map, CLI composável e manutenção da verificação.
- [The Complete Guide to pstack Pt. 2 — 9 set. 2026](https://x.com/poteto/article/2097732320606507506): contexto de alta qualidade, restatement, recall, protótipos, arquitetura e planos executáveis.
- [Arquivo comunitário dos artigos](https://poteto.fyi/en/articles/): usado para localizar e confrontar os resumos; as páginas X acima são as fontes originais. A página de X não ofereceu extração textual confiável nesta sessão.
- [All Code Is Slop (Except Mine) — AI Engineer, 14 nov. 2026](https://www.youtube.com/watch?v=O_zcc6Xl12g): palestra sobre arquitetura, restrições, CI, runtime e verificação formal.
- [Entrevista sobre XAI/Grok Bot — transcrição anotada](https://poteto.fyi/en/interviews/lauren-tan-xai-grokbot/): verificação como primeira skill, feature maps, avaliações de skills e correções empurradas para arquitetura/CI. É um arquivo comunitário, não uma publicação oficial da autora.
- [pstack — Cursor plugins](https://github.com/cursor/plugins/tree/main/pstack): referência prática para criação/manutenção de skills de verificação e outras rotinas de engenharia.

### Matt Pocock

- [5 Agent Skills I Use Every Day](https://www.aihero.dev/5-agent-skills-i-use-every-day): entendimento, especificação, tarefas verticais, TDD e arquitetura.
- [My Skill Makes Claude Code GREAT At TDD](https://www.aihero.dev/skill-test-driven-development-claude-code): red-green-refactor, testes honestos e fatias verticais.
- [Essential AI Coding Feedback Loops For TypeScript Projects](https://www.aihero.dev/essential-ai-coding-feedback-loops-for-type-script-projects): typecheck, testes, hooks e feedback de execução.
- [How To Make Codebases AI Agents Love](https://www.aihero.dev/how-to-make-codebases-ai-agents-love): módulos profundos, interfaces explícitas e progressive disclosure.
- [mattpocock/skills](https://github.com/mattpocock/skills): implementação aberta das skills e processos citados.

---

**Resultado esperado:** agentes melhores não porque receberam um prompt maior, mas porque o repositório, os testes, as ferramentas de verificação e o processo de trabalho tornam a qualidade observável e repetível.
