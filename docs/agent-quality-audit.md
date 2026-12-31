# Auditoria de qualidade do codebase e eficácia dos testes (#65)

**Data:** 2026-12-30
**Revisão auditada:** `c0601084b613d352bac07168f1c239b5093b995e`
**Base da revisão:** `e1a264983c5500e81f39d3f861cd739d30b89ef8`
**Adendo de revisão de UI e contra-revisão:** 2026-12-31

## Resultado

Esta é uma auditoria somente leitura. Nenhum arquivo de produção, teste ou
fixture foi removido ou alterado. O inventário completo está em
[`agent-quality-audit-scope.csv`](agent-quality-audit-scope.csv): 68 arquivos
em `src/`, 8 scripts e 71 arquivos em `test/`. A planilha classifica cada
arquivo de teste com contagem de casos e duração observada quando disponíveis.

Dos 61 arquivos de teste Vitest, 59 ficam como **keep** e dois entram como
**simplify-fixture-setup**. Nenhum teste foi considerado candidato a remoção.
Os três testes Python também ficam como **keep**. Não foi encontrado bug novo
durante o diagnóstico; os achados são uma oportunidade pequena de reduzir
duplicação nos fixtures de privacidade e lacunas de cobertura que merecem
trabalho separado.

## Método e superfície revisada

O escopo é todo arquivo versionado sob `src/`, `scripts/` e `test/`, mais
`package.json`, a configuração TypeScript/Vitest e os workflows de CI que
definem como essa suite é executada. A contagem vem de `git ls-files`; o
manifesto preserva os caminhos exatos. Foram conferidos imports e reexports,
testes ignorados, asserts de aparência tautológica, compatibilidade legada,
tratamento de estados discriminados, áreas de baixa cobertura e execuções
históricas de CI.

Os padrões investigados foram: testes que não podem falhar; asserts
tautológicos; wrappers sem responsabilidade ou consumidores; comentários que
repetem o código; compatibilidade legada sem uso; estados impossíveis;
lógica duplicada; abstrações sem consumidores.

### Seletores da interface e acessibilidade

O único arquivo de teste que cobre a interface de revisão é
`test/web/server.test.ts`. Os dois casos que executam o script da página usam
`documentStub.getElementById()` para os controles de edição e preview; o caso
de comparação de OCR encontra o botão filho por `textContent`. Nenhum deles
consulta controles por role, nome acessível ou label associado. O stub também
não preserva `tagName`, role, atributos ARIA nem comportamento de teclado, então
essas verificações podem continuar passando se um botão deixar de ser um
controle nativo ou perder sua semântica acessível. Isso é uma lacuna confirmada
na cobertura dos testes, não evidência de um defeito de acessibilidade no
produto.

Na implementação de `src/web/server.ts`, os controles principais são elementos
nativos `<button>` com texto visível; o seletor de páginas e o editor têm
`aria-label`, e Edit/Preview ficam em um grupo com nome acessível e estado
`aria-pressed`. Os três comandos dinâmicos dos blocos sinalizados também são
botões nativos com nomes visíveis. O HTML fornece semântica básica, mas os
testes atuais não confirmam role, nome, label ou teclado. Não há referências a
`data-testid` em `src/` ou `test/`; portanto, não há seletor desse tipo em
controles de usuário a justificar. O relatório não adiciona um teste de
acessibilidade dedicado, que continua sendo uma verificação distinta.

## Baseline local

Ambiente: Darwin, Node `v26.15.1`. O comando canônico `pnpm test:cov` foi
executado dez vezes completas, em série:

| Medida                         |                             Resultado |
| ------------------------------ | ------------------------------------: |
| Execuções completas            |                        10/10 passaram |
| Vitest por execução            | 580 passaram, 6 pulados, 586 no total |
| Python por execução            |                            3 passaram |
| Wall time total, mediana       |                              5,600 ms |
| Wall time total, mínimo–máximo |                        5,508–5,830 ms |

O probe não observou flakiness nessas dez execuções; isso não prova que ela não
existe. Uma tentativa anterior dentro do sandbox falhou com `listen EPERM` e
erro de IPC do fsmonitor. Ela foi identificada como restrição ambiental,
excluída do baseline e seguida por dez execuções completas fora dessas
restrições.

Uma execução Vitest com o reporter JSON produziu as durações por arquivo no
manifesto. Os maiores valores observados foram:

| Arquivo                                    | Casos | Duração observada |
| ------------------------------------------ | ----: | ----------------: |
| `test/coverage/benchmark-workload.test.ts` |     7 |          3,822 ms |
| `test/ocr/vision-provider.test.ts`         |    11 |          3,556 ms |
| `test/coverage/provenance.test.ts`         |    36 |          3,128 ms |
| `test/coverage/metrics.test.ts`            |    14 |          3,046 ms |
| `test/agent-governance/telemetry.test.ts`  |    44 |          1,884 ms |

Os testes rodam em paralelo; durações por arquivo não são aditivas. Os três
arquivos mais extensos são `provenance.test.ts` (3,917 linhas),
`recovery.test.ts` (1,699) e `report.test.ts` (1,491). Eles têm escopo amplo
e alto custo de manutenção, mas protegem decisões críticas de publicação e
evidência; tamanho, isoladamente, não é evidência para remoção.

### Testes condicionais

Os seis testes pulados têm condições explícitas:

- Um exercita o caminho de ACL no Windows e só roda no Windows.
- Cinco dependem de `PDF2EPUB_TEST_CTCI=1`: três fluxos de OCR/figuras e dois
  testes de renderização do Apple Vision.

O workflow de integração macOS executa separadamente `pnpm test:vision`.
Esses skips não são removidos nem tratados como proteção executada no baseline
local.

### Cobertura

No último `pnpm test:cov`:

| Área                 |                Statements/linhas |                 Branches | Funções |
| -------------------- | -------------------------------: | -----------------------: | ------: |
| TypeScript           | 88.48% statements; 90.62% linhas |                   77.31% |  95.09% |
| Python em `scripts/` |                        22% total | 18 de 270 ramos parciais |       — |

Os gates Vitest configurados são 89% linhas, 75% branches, 94% funções e 87%
statements; a execução atual passa os quatro limites.

O relatório lcov cobre 67 módulos TypeScript executáveis; o arquivo de
declarações `src/types/nspell.d.ts` não gera linhas executáveis. Os módulos
TypeScript com menores coberturas de linha foram `src/web/markdown-preview.ts`
(3/7, 43%), `src/cli/index.ts` (121/187, 65%) e
`src/ocr/tesseract-provider.ts` (162/234, 69%). O CLI também tem 51% de
cobertura de branches.

Em Python, `scripts/pdf-ocr.py` tem 20% e `scripts/prose_style.py` 29%, com
três testes no único arquivo `test/python/test_sonar_helpers.py`. Esses testes
exercitam helpers reais com dependências simuladas, mas não protegem a maior
parte do fluxo OCR/PDF. Isso é uma lacuna de teste de risco médio, não prova de
que os testes atuais sejam inúteis. Uma expansão de cobertura deve ser uma
issue/PR separada, com casos de comportamento observável.

## Baseline de CI e histórico de falhas

Consulta aos workflows do GitHub de 2026-11-30 a 2026-12-30:

- 168 execuções do workflow `CI`: 150 sucesso e 18 falhas.
- As 18 falhas afetaram 21 jobs: 8 etapas de lint, 4 de `Test with coverage`,
  7 de integração Apple Vision e 2 instalações de dependências.
- Não há `run_attempt > 1` registrado nessa janela. Portanto, a API não mostra
  reruns explícitos; isso não elimina a possibilidade de novas execuções do
  mesmo SHA por eventos distintos.
- A mediana do workflow foi 94 s, variando de 29 a 167 s. `created_at` e
  `run_started_at` têm resolução de segundos; a API retornou diferença zero
  em muitos runs, então esse conjunto não permite estimar queue time com
  precisão útil.

Para tempos por job/etapa, foi selecionada uma execução bem-sucedida mais
recente por cada dia ativo da janela (11 dias; timestamps arredondados para
segundos):

| Job/etapa                            | Amostras | Mediana | P95 observado (nearest-rank) | Mínimo–máximo |
| ------------------------------------ | -------: | ------: | ---------------------------: | ------------: |
| Job `ci`                             |       11 |    97 s |                        154 s |      20–154 s |
| `Test with coverage`                 |        8 |    11 s |                         22 s |        9–22 s |
| `SonarQube Scan`                     |        8 |    68 s |                        106 s |      42–106 s |
| Job `macOS Vision integration`       |       11 |    83 s |                        106 s |      67–106 s |
| `Run Apple Vision integration tests` |       11 |    53 s |                         73 s |       42–73 s |

Custos efetivos de CI não estavam disponíveis nessa leitura; nenhum custo foi
estimado.

### Falhas e regressões observadas

- Em [CI run 52481427962](https://github.com/miguelriosoliveira/pdf2epub/actions/runs/52481427962),
  duas variantes de
  `test/coverage/provenance.test.ts > preserves a user edit when migration resumes … the manifest switch`
  falharam em uma migração interrompida. O fix
  [`c4315b9`](https://github.com/miguelriosoliveira/pdf2epub/commit/c4315b9)
  preservou a edição humana. Essas variantes são evidência protegida: não
  simplificar sem reproduzir o caso e preservar a edição.
- [CI run 52533249168](https://github.com/miguelriosoliveira/pdf2epub/actions/runs/52533249168)
  falhou porque `pdfinfo` não estava instalado. A configuração atual adiciona
  `poppler-utils`; esse histórico aponta para um pré-requisito de ambiente,
  não para um teste inútil.
- [CI run 52154073012](https://github.com/miguelriosoliveira/pdf2epub/actions/runs/52154073012)
  expôs uma expectativa de teste incompatível com checkout de branch única no
  teste `resolves bounded Git facts through a fixed executable`. O teste foi
  ajustado em `a8252a4`; isso não foi classificado como regressão do produto.
- Em [CI run 51871009434](https://github.com/miguelriosoliveira/pdf2epub/actions/runs/51871009434),
  os testes passaram, mas a cobertura global de statements ficou em 86.95%,
  abaixo do gate de 87%. É um gate de regressão de cobertura.
- O teste atual
  `test/coverage/benchmark-workload.test.ts > binds dirty and untracked benchmark inputs to checked-out commit identity without inherited Git overrides`
  protege contra variáveis `GIT_*` herdadas de hooks que faziam o fixture
  consultar o repositório externo em vez do clone temporário. A correção em
  `scripts/eval-coverage.ts` remove esse contexto herdado do subprocesso. É
  evidência protegida para a fronteira de execução do benchmark.
- Sete falhas da etapa Apple Vision ocorreram em experimentos de runner/Node.
  Quatro repetiram a expectativa de OCR de código em
  `vision-provider.test.ts`; uma falhou ao esperar o motivo `code:verify`;
  duas execuções no runner macOS 27 receberam resultados nulos do Vision.
  Os logs não isolam uma mudança do produto de diferenças de runner/modelo.
  Esses testes ficam protegidos, mas a causa das diferenças permanece incerta.
- As oito falhas de lint e as duas falhas de instalação de dependências foram
  bloqueios de CI detectados antes do merge; não justificam remover testes.

O histórico local de agentes disponível para a janela é incompleto. O registro
em [`agent-execution-history.md`](agent-execution-history.md) descreve uma
falha de ferramenta do Copilot CLI com exit 128, sem evidência suficiente para
atribuir falha à execução inteira. O caso redigido
`agent-evals/cases/local-copilot-shell-tool-exit-128.json` reproduz apenas
essa forma observável. Não há histórico confiável para correlacionar custos,
latências ou recursos por agente nos 30 dias.

## Catálogo de padrões e disposição

| Padrão                                     | Evidência verificada                                                                                                                                                        | Disposição                                    |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| Testes sem asserts ou asserts tautológicos | Nenhum `expect(true)` ou `toEqual(true)`; os usos de `toBeDefined` e o único `toBeTruthy` verificam resultados encontrados.                                                 | Nenhum candidato                              |
| Wrappers sem responsabilidade/consumidores | `src/nlp/index.ts` implementa a transformação OCR→documento e é importado por pipeline e testes; `src/ocr/index.ts` escolhe o provider e é usado por CLI, web e reparo LLM. | Manter                                        |
| Comentários que repetem o código           | Não foi encontrado um trecho isolado cuja remoção preserve a explicação de invariantes ou a intenção de segurança.                                                          | Nenhum candidato                              |
| Compatibilidade legada sem consumidor      | Os caminhos `legacy-unverified` e sua política aparecem em exportação, documentação e testes de publicação.                                                                 | Manter compatibilidade                        |
| Estados impossíveis                        | Schemas estritos, unions discriminadas e verificações de exhaustividade protegem eventos, evidências e decisões de publicação.                                              | Manter os checks                              |
| Lógica/testes duplicados                   | Os dois reproductions de privacidade repetem a construção de um evento normalizado.                                                                                         | Simplificação de fixture, sem remover asserts |
| Abstrações sem consumidores                | Nenhuma abstração foi aprovada para remoção apenas por não ter um caller estático; superfícies de CLI/configuração e imports indiretos foram considerados.                  | Nenhum candidato                              |

### Único candidato de simplificação

`test/agent-governance/review-repro.test.ts` (linhas 7–55) e
`test/agent-governance/review-repro-round2.test.ts` (linhas 7–55) criam
fixtures de evento normalizado quase iguais. A comparação encontrou 44 linhas
idênticas dentro de dois blocos de 49 linhas; há 54 linhas únicas no conjunto.
Os dados variam em harness, provider e IDs, e os dez casos cobrem formatos de
credencial diferentes. A oportunidade é extrair só o construtor comum de
fixture; manter todos os dez asserts e os dois formatos de credencial.

**Risco:** baixo para uma extração mecânica com defaults explícitos; médio se
os cenários forem combinados ou perderem seus valores de origem. **Possíveis
consumidores:** apenas esses dois arquivos de teste. Não há import de runtime,
configuração de build, carregamento dinâmico ou consumidor público conhecido.
Na contra-revisão independente, o revisor comparou as duas suites e recomendou
manter ambos os perfis e todos os asserts: eles diferem em harness, provider e
IDs e cobrem padrões de credencial diferentes. Não encontrou evidência de que
um perfil substitua a cobertura do outro. Se uma refatoração futura for
aprovada, limitar-se ao construtor comum de fixture e manter explícitos esses
valores de origem. Nenhum código ou teste foi alterado nesta auditoria.

## Limites e próximos passos

- Não foi executado mutation testing: não há candidato de remoção e a
  dependência não está configurada. O score de cobertura não foi usado como
  critério de valor do teste.
- A amostra de dez execuções é apenas triagem de flakiness. As falhas de OCR
  entre runners e a pouca cobertura Python continuam como incertezas observadas.
- A mudança de setup duplicado, se aprovada pela revisão independente, pertence
  a uma PR focada posterior; esta PR da #65 permanece diagnóstica e não altera
  código/testes.
- A revisão independente do candidato de simplificação está registrada acima;
  a hipótese aceita é extrair apenas a construção comum do fixture, preservando
  os dois perfis, os dez casos e todos os asserts. Esta PR continua diagnóstica
  e não altera código/testes.
