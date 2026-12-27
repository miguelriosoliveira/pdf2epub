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

**Decisão de roteamento aprovada para agentes (27 dez. 2026):** a Política D é
o caminho padrão. O `local-coder` (alternativa B) não deve ser escolhido
implicitamente nem usado como fallback: ele só pode ser acionado por opt-in
explícito do maintainer e executa de forma assíncrona. A Etapa 2 encerra ao
registrar essa escolha; a Etapa 3 deve implementar esse contrato sem alterar a
política de confiança, os gates ou a necessidade de evidência.

**Saída:** menos classes de erro dependem da memória ou obediência do agente.

### Etapa 3 — Padronizar o fluxo de implementação

- Evoluir as skills a partir do fluxo entendimento → spec → tickets verticais → TDD → verificação.
- Implementar a política de roteamento aprovada na Etapa 2, mantendo a Política
  D como padrão e `local-coder` restrito a opt-in assíncrono.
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

## 7. Operação observável: aprender com o histórico real dos agentes

A coleção de prompts de [Theo (@theo), 24 dez. 2026](https://x.com/theo/status/2136193752117252340) acrescenta uma camada operacional ao plano: usar o trabalho real dos agentes para localizar gargalos, criar avaliações e melhorar continuamente o codebase e as ferramentas. Trate os prompts como hipóteses de auditoria, não como autorização para executar grandes mudanças em massa.

### 7.1 Preservação de histórico entre harnesses

Manter histórico útil por pelo menos seis meses nos ambientes de coding agents usados no projeto, sempre que cada ferramenta oferecer suporte a essa retenção. Inventariar as configurações por máquina e harness (por exemplo, Claude Code, Codex e outros que estejam efetivamente em uso); não presumir que um mesmo ajuste exista ou tenha o mesmo significado em todas as versões.

O histórico deve permitir reconstruir uma execução, não armazenar indiscriminadamente tudo:

- Identificador pseudônimo da sessão, projeto, harness e versão, modelo/provider, revisão das instruções e skills aplicadas.
- Sequência de chamadas de ferramentas, timestamps, duração, espera, retries, exit status e resultado.
- Relação com issue, PR, branch, head/base SHA e commit, quando existir.
- Tokens e custo real, quando a fonte os disponibilizar. Valor ausente deve ser null com motivo, nunca zero inventado.
- Recursos de execução quando relevantes: CPU, memória máxima/residente, concorrência e duração de subprocessos.

Não versionar transcrições, PDFs, prompts com dados privados, outputs potencialmente sensíveis ou credenciais no repositório. Aplicar redaction de segredos, minimização de dados, armazenamento local/privado protegido e uma política de exclusão. A retenção de seis meses é um objetivo operacional sujeito às capacidades e políticas de cada harness, não justificativa para preservar dados sensíveis sem necessidade. Quando uma ferramenta não oferece histórico estruturado, documentar a lacuna e avaliar um adaptador/exportação explícita; não fingir que há cobertura.

### 7.2 Medir esperas, ferramentas e recursos

Separar dois domínios que não devem ser confundidos:

- **Eficiência do agente:** tempo de fila, espera por ferramenta/API, execução da ferramenta, raciocínio/modelo quando mensurável, retries, tokens e custo por tarefa.
- **Performance do produto:** CPU, RAM, I/O, rede, duração e throughput do pdf2epub, incluindo subprocessos Python e OCR.

Construir uma baseline antes de otimizar. Capturar latências por ferramenta e por etapa, preferencialmente com distribuição P50/P95, e separar tempo de espera de tempo de execução. Para CPU/RAM, medir o processo e a máquina sob a mesma carga, sem atribuir ao código um gargalo causado pelo runner ou pelo modelo.

Auditorias de compute devem identificar tarefas limitadas por CPU, memória ou disponibilidade de execução. Ajustar concorrência com base em medições; não copiar um número fixo de subagentes (como 30) nem paralelizar por padrão. Cada tarefa paralela precisa de fronteira independente, ownership de arquivos, contexto e critério de integração. Worktrees e PRs separados ajudam somente quando o custo de coordenação e revisão é inferior ao ganho.

Ao procurar um ganho grande de performance, não assumir que existe um ganho de 10x. Medir a situação atual, formular hipóteses, tentar refutá-las e testar condições adversas relevantes (PDFs grandes, máquinas limitadas, rede lenta ou interrompida, pouco espaço em disco e modelos frios). Publicar apenas resultados com números antes/depois reproduzíveis.

### 7.3 Converter falhas históricas em avaliações

O histórico é uma fonte para descobrir casos de eval, mas não é automaticamente ground truth. Para cada falha recorrente:

1. Identificar a execução original, a configuração e a sequência de ferramentas.
2. Remover dados privados e reproduzir o problema em um estado controlado.
3. Confirmar que o caso reproduz a falha antes de usá-lo como avaliação.
4. Definir o resultado correto e os critérios de falha independentemente da solução proposta.
5. Adicionar o caso a uma suíte versionada e editável, sem depender de serviços pagos ou dados secretos.
6. Iterar em prompt, skill, ferramenta ou arquitetura e executar novamente a suíte completa para detectar regressões.

Preservar parte dos casos fora do contexto fornecido ao agente para reduzir overfitting. Comparar configurações sob o mesmo estado inicial, permissões, modelo quando aplicável e política de retries. Uma avaliação que não reproduz o incidente ou só pode ser aprovada pelo mesmo modelo que implementou a mudança não é evidência suficiente.

A suite de avaliações de agentes da Etapa 4 deve consumir esses casos quando estiverem disponíveis. Ela continua separada de testes de produto e de evals de cobertura/OCR.

## 8. Auditorias de qualidade e eficiência

As auditorias abaixo são ciclos de diagnóstico antes de serem projetos de implementação. Começam em modo somente leitura, produzem baseline e achados rastreáveis e só depois geram PRs pequenos. Não são um convite para remover código, testes ou issues em massa.

### 8.1 Auditoria de código desnecessário (slop audit)

Construir um catálogo de padrões concretos a investigar: testes que não detectam regressões, wrappers sem responsabilidade, comentários que duplicam o código, abstrações sem consumidores, compatibilidade legada sem suporte efetivo, tratamento de estados impossíveis e lógica duplicada.

Ler todos os arquivos de produção e testes dentro do escopo definido, sem apresentar uma amostra como auditoria completa. Para cada finding:

- Registrar path, linhas, padrão, evidência, impacto e risco.
- Entregar a um segundo revisor/agente a tarefa de provar que o código não pode ser removido; verificar imports, configuração, entry points, scripts de build, dynamic loading, plugins e consumidores externos.
- Consolidar duplicatas e contar cada trecho uma única vez.
- Separar código desnecessário de dívida técnica, estilo controverso e bugs reais.

A primeira entrega é um relatório somente leitura, com categorias, contagem, risco e bugs encontrados. Não alterar código nessa fase. Só abrir PR de remoção depois da revisão independente, dos testes de regressão e da aprovação correspondente ao risco.

### 8.2 Avaliar a eficácia dos testes

Antes de remover ou simplificar testes, registrar duração total da suíte, duração por arquivo/job, wall time e fila do CI, frequência e tipos de falha. Repetir a suíte completa dez vezes pode funcionar como triagem inicial de flakiness, mas não prova que ela não existe; combinar com histórico de CI e observação posterior.

Relacionar falhas de CI e regressões reais dos últimos 30 dias com os testes que as detectaram ou deveriam ter detectado. Classificar cada teste como manter, simplificar ou candidato a remoção, considerando:

- comportamento importante que protege e regressões que já detectou;
- se verifica código do projeto ou somente o framework;
- se tipos/análise estática já cobrem a propriedade;
- se consegue falhar diante de uma implementação incorreta;
- qualidade dos fixtures, mocks e asserts;
- duração, flakiness e custo de manutenção.

Usar mutation testing em áreas candidatas para testar se alterações relevantes são detectadas. Um score de mutation, cobertura de linhas ou tempo isoladamente não decide o valor de um teste. Toda remoção precisa de evidência, revisão independente e comparação da suíte antes/depois; não reduzir a proteção só para diminuir o tempo.

### 8.3 Melhorar CI com medições

Usar uma janela recente representativa (por exemplo, 30 dias) para medir tempo de fila, duração por job/step, retries, taxa de falha e custo efetivo. Procurar paralelismo seguro, cache de dependências/modelos, instalação repetida, jobs redundantes, sharding e desperdício de runners.

Avaliar provedores ou runners alternativos apenas com benchmark equivalente de duração, custo, compatibilidade e manutenção. Não adotar metas arbitrárias de 2x ou 4x: primeiro identificar o caminho crítico e declarar o benefício realmente obtido. Criar um PR pequeno por melhoria, com:

- baseline e números antes/depois, sob cargas equivalentes;
- economia estimada para 30 dias, identificada como estimativa;
- risco de merge (baixo, médio ou alto), superfície afetada e rollback;
- resultado dos checks e confirmação de que a confiabilidade não caiu.

### 8.4 Custos e latência do produto

Auditar chamadas repetidas, consultas que retornam dados não usados, caches ausentes, payloads grandes, logs excessivos e jobs executados sem necessidade. Consultar contas/faturas somente quando houver acesso autorizado e dados confiáveis; não inferir custo a partir de volume de requests.

Antes de implementar cada oportunidade, um revisor independente deve tentar refutar a hipótese. Construir somente as que sobreviverem e tiverem medição antes/depois. Alterações em billing, autenticação, migrações, persistência ou exclusão de dados permanecem bloqueadas para decisão humana explícita. Fazer um PR por ganho isolado e acompanhar CI e comentários de revisão até a conclusão.

### 8.5 Higiene de issues e PRs

Uma revisão de backlog pode examinar todos os itens abertos, confrontando cada issue/PR com o código atual, commits recentes, comentários, dependências e itens já encerrados. Classificar como resolvido, duplicado, obsoleto, fora de escopo, ainda relevante ou incerto.

Essa auditoria deve ser somente leitura primeiro. Preservar itens tocados por maintainer nos últimos sete dias, apresentar totais, exemplos representativos (incluindo os menos certos) e propostas de comentários. Só depois de aprovação explícita, reconsultar a atividade de cada item imediatamente antes de fechá-lo e registrar a justificativa. Não fechar em massa com base somente em idade, baixo volume de comentários ou na suposição de que código é barato de reescrever.

### 8.6 Regras para paralelismo e PRs de otimização

- Paralelizar apenas investigação e implementação que não disputem a mesma área ou recurso; limitar concorrência por CPU/RAM e pelos rate limits das ferramentas.
- Separar descoberta de implementação. Um agente propõe a hipótese; outro tenta falsificá-la antes de abrir o trabalho de implementação.
- Um ganho por PR, com baseline, risco, evidência, rollback e responsável por acompanhar CI/reviews.
- Ordenar resultados por benefício medido e risco, sem esconder incerteza em uma pontuação agregada.
- Merge automático não é consequência de encontrar um ganho: aplica-se a política de risco, as evidências SHA-bound e as etapas de autonomia já definidas neste plano.

### Como encaixar estas auditorias no trabalho em andamento

Estas frentes complementam, mas não devem interromper, a sequência já aprovada de governança (#53), verificação do produto (#59), contratos de publicação (#60), workflow (#57), avaliações (#58) e shadow review (#61).

A prioridade é:

1. Manter a configuração de histórico e começar a capturar metadados com redaction desde já, sem esperar por todas as integrações.
2. Usar o baseline existente como ponto de partida e melhorar progressivamente as medidas de tempo, intervenções e custo; não inventar dados históricos que não foram registrados.
3. Alimentar #58 com falhas históricas reproduzíveis, preservando a suíte pequena no começo e expandindo conforme surgirem casos de valor.
4. Rodar auditorias de tool/compute, testes, slop, CI e custos como diagnósticos separados; transformar apenas achados comprovados em issues/PRs.
5. Tratar a limpeza de backlog como operação de manutenção com aprovação humana, não como requisito para considerar agentes confiáveis.

O objetivo não é maximizar a quantidade de agentes em paralelo, de código removido ou de PRs abertos. É aumentar o throughput de mudanças corretas e reduzir espera, intervenção e custo sem aumentar defeitos escapados.

## 9. O que não copiar literalmente

As práticas dos autores devem ser adaptadas, não imitadas sem contexto:

- Lauren descreve restrições agressivas de arquitetura em seu ambiente, inclusive banir comentários ou certos padrões. Isso não justifica proibir comentários ou APIs no pdf2epub sem demonstrar que são fontes recorrentes de erro e sem uma alternativa melhor.
- Métodos formais não garantem que a especificação esteja certa. Use-os para reduzir ambiguidade e verificar propriedades relevantes, sempre combinados com execução real.
- Skills não substituem bons contratos, testes ou entendimento de produto.
- A meta não é permitir que um agente faça merge de qualquer mudança. É reconhecer quais classes de mudança podem ser delegadas com evidência suficiente.
- O número de PRs, a largura de paralelismo e os claims de aumento de 100-1000x
  são sinais de contexto da autora, não metas para este projeto. O objetivo
  local é reduzir intervenção humana sem aumentar defeitos escapados, reversões
  ou mudanças fora da política.

## 10. Referências

### Lauren Tan (@poteto)

- [Loops You Can Trust — 24 jun. 2026](https://x.com/poteto/article/2069824386283319343): bottleneck de verificação, loops com veto, evidência visual/trace e pequenas fatias.
- [The Complete Guide to pstack Pt. 1 — 31 ago. 2026](https://x.com/poteto/article/2094457600259842065): verification skill como infraestrutura, Feature Map, CLI composável e manutenção da verificação.
- [The Complete Guide to pstack Pt. 2 — 9 set. 2026](https://x.com/poteto/article/2097732320606507506): contexto de alta qualidade, restatement, recall, protótipos, arquitetura e planos executáveis.
- [Arquivo comunitário dos artigos](https://poteto.fyi/en/articles/): usado para localizar e confrontar os resumos; as páginas X acima são as fontes originais. A página de X não ofereceu extração textual confiável nesta sessão.
- [All Code Is Slop (Except Mine) — AI Engineer, 14 nov. 2026](https://www.youtube.com/watch?v=O_zcc6Xl12g): palestra sobre arquitetura, restrições, CI, runtime e verificação formal.
- [Entrevista sobre XAI/Grok Bot — transcrição anotada](https://poteto.fyi/en/interviews/lauren-tan-xai-grokbot/): verificação como primeira skill, feature maps, avaliações de skills e correções empurradas para arquitetura/CI. É um arquivo comunitário, não uma publicação oficial da autora.
- [pstack — Cursor plugins](https://github.com/cursor/plugins/tree/main/pstack): referência prática para criação/manutenção de skills de verificação e outras rotinas de engenharia.

### Theo (@theo)

- [Thread: “IF YOU HAVE A CLAUDE SUB, YOU HAVE A RESET THAT EXPIRES IN 12 HOURS! USE IT!!!” — 24 dez. 2026](https://x.com/theo/status/2136193752117252340): fonte primária das propostas de retenção de histórico dos agentes, auditoria de gargalos de compute e tool calls, melhoria de performance/custos, transformação de falhas reais em evals, auditorias de slop/testes, otimização de CI e higiene de backlog. As propostas foram adaptadas com medição, revisão independente, privacidade e aprovação humana; não são instruções para executar remoções ou otimizações em massa sem evidência.

### Matt Pocock

- [5 Agent Skills I Use Every Day](https://www.aihero.dev/5-agent-skills-i-use-every-day): entendimento, especificação, tarefas verticais, TDD e arquitetura.
- [My Skill Makes Claude Code GREAT At TDD](https://www.aihero.dev/skill-test-driven-development-claude-code): red-green-refactor, testes honestos e fatias verticais.
- [Essential AI Coding Feedback Loops For TypeScript Projects](https://www.aihero.dev/essential-ai-coding-feedback-loops-for-type-script-projects): typecheck, testes, hooks e feedback de execução.
- [How To Make Codebases AI Agents Love](https://www.aihero.dev/how-to-make-codebases-ai-agents-love): módulos profundos, interfaces explícitas e progressive disclosure.
- [mattpocock/skills](https://github.com/mattpocock/skills): implementação aberta das skills e processos citados.

---

**Resultado esperado:** agentes melhores não porque receberam um prompt maior, mas porque o repositório, os testes, as ferramentas de verificação e o processo de trabalho tornam a qualidade observável e repetível.
