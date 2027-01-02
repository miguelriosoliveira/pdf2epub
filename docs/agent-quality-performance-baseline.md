# Baseline de desempenho e oportunidades (#66)

- **Data:** 2027-01-02
- **SHA medido:** `bf61acb8898bfc6952c899c30dd3d0685707695a`
- **Base:** `c4bedbffa619d6d15280a803efb37fe19ed8003b`

## Decisão

Não há evidência para otimizar conversão ou OCR. Cinco medições Ubuntu válidas
indicam que `threads` com isolamento pode reduzir a duração da suíte em 0,6–4,0%,
com delta de memória do cgroup 25–30% maior. A vantagem de tempo é pequena e
variou entre jobs; não mudar a configuração antes de uma revisão independente
e de uma decisão explícita sobre o custo de memória. Desabilitar isolamento
globalmente falhou oito testes numa ordem embaralhada com seed fixo; o controle
isolado passou os mesmos testes.

Também há uma falha pequena de reprodutibilidade no diretório de evidência do
verificador: duas execuções iniciadas no mesmo segundo colidiram. Ela não reduz
o tempo do produto; só pode descartar uma amostra rápida.

Os dados do agente e o custo efetivo continuam desconhecidos. O schema de #64
representa espera, execução, CPU, memória, subprocessos, retries, tokens e
custo, mas os testes de #64 usam eventos sintéticos. Não foi lido o store local
privado de telemetria, e não há produtores nativos medidos para os harnesses.

## Baselines

### CI

A janela de 30 dias e o método estão documentados na
[auditoria de #65](agent-quality-audit.md). O workflow teve 168 execuções, 150
sucessos e 18 falhas. Os 21 jobs que falharam incluem oito etapas de lint,
quatro de teste com cobertura, sete de Vision e duas instalações. Não houve
`run_attempt > 1` na API. A mediana do workflow foi 94 s; o tempo de fila não
tem resolução suficiente para estimativa útil e custo efetivo não estava
disponível.

Uma amostra de uma execução bem-sucedida por dia ativo dá 97 s de mediana para
o job `ci`. As medianas de etapas amostradas separadamente são 11 s para `Test
with coverage` e 68 s para `SonarQube Scan`; não são tempos pareados nem
aditivos. O job `macOS Vision integration` tem mediana de 83 s, dos quais a
etapa de teste mede 53 s. As amostras e a variação estão na auditoria de #65.

Esses dados não separam checkout, instalação de dependências, instalação de
ferramentas e execução por etapa em quantidade suficiente para atribuir o
tempo restante a trabalho removível. Os erros de Vision também misturam
expectativas de OCR e falhas `nilError` em runners diferentes. Nenhum ganho de
cache, setup ou sharding pode ser estimado com segurança.

### Telemetria de agentes

O contrato de #64 consegue representar `waitDurationMs`,
`executionDurationMs`, retries, duração de subprocessos, CPU, memória, tokens e
custo faturado. Os testes cobrem seis contratos sintéticos e o store privado;
eles não provam que Codex, Copilot, Antigravity, Cursor, OpenCode ou Pi emitam
esses campos nativamente. O histórico disponível para a auditoria de #65 tem
uma falha isolada de ferramenta Copilot, sem duração completa nem recursos.

| Medida                         | Baseline observado                                |
| ------------------------------ | ------------------------------------------------- |
| Espera e duração de ferramenta | Desconhecidas para sessões reais                  |
| CPU, memória e subprocessos    | Desconhecidos para sessões reais                  |
| Tokens e custo por provider    | Desconhecidos; nenhuma conta ou fatura consultada |
| Retries por sessão             | Desconhecidos para sessões reais                  |

Não há hipótese de economia nem de latência que possa ser quantificada antes
de haver observações reais, redigidas e autorizadas.

### Verificador determinístico de produto

`pnpm verify:pdf2epub` usa o fixture sintético de uma página descrito no
[mapa de verificação](verify-pdf2epub-feature-map.md); ele valida o CLI, o
servidor local de review e o EPUB, sem OCR real ou download de modelo. Seis
execuções no mesmo SHA passaram e produziram pacote válido sem erros:

| Medida                                     |  Mediana |      Intervalo |
| ------------------------------------------ | -------: | -------------: |
| Fluxo medido no JSON de evidência          | 165,5 ms |     153–175 ms |
| Scan sintético                             |    42 ms |       41–45 ms |
| Status                                     |     1 ms |           1 ms |
| Inicialização e checagens do review server |    13 ms |       13–20 ms |
| Build do EPUB                              |    11 ms |       11–12 ms |
| Invocação externa `pnpm verify:pdf2epub`   | 622,3 ms | 562,5–640,1 ms |

O tempo externo inclui inicialização de `pnpm` e Node, portanto não é tempo de
conversão. A carga sintética não mede throughput de OCR, pico de memória,
trabalho temporário máximo, I/O ou rede. Os JSONs completos ficaram em
`.cache/verify-pdf2epub/`; o manifesto sanitizado com os valores por execução
está em [agent-quality-performance-evidence.json](agent-quality-performance-evidence.json).

Uma tentativa de repetição sem intervalo teve uma execução bem-sucedida e a
seguinte recusou sobrescrever `output.epub` no diretório nomeado até o segundo.
Cinco repetições seguintes, espaçadas por 1,2 s, passaram. Esse resultado
reproduz a colisão de nome; não mede ganho de runtime. A causa está em
[`src/verification/cli.ts`](../src/verification/cli.ts): `defaultArtifactDir`
remove os milissegundos do timestamp. O verificador se recusa a sobrescrever
os artefatos existentes em [`src/verification/product.ts`](../src/verification/product.ts).

### Pool do Vitest e isolamento

`pnpm test:cov` passou com 580 testes e seis skips. O Vitest reportou 61
workers isolados, cerca de 116 ms de startup por arquivo e uma estimativa de
ao menos 525 ms de redução se `isolate` fosse desligado. Esse hint não é uma
medição de benefício seguro. Com `isolate: false` e ordem embaralhada usando o
seed `1000`, a suite falhou em 8 testes; com isolamento ligado e a mesma ordem,
os 580 testes passaram e os mesmos seis foram pulados. Portanto, não desligar
isolamento para a suite toda.

Também comparei `pool: 'forks'` e `pool: 'threads'` com cobertura ligada,
isolamento ligado e a mesma ordem embaralhada (`--sequence.seed=1000`). Cada
configuração rodou três vezes em processos novos. Todos os seis runs passaram
em 580 testes e pularam seis.

| Pool      | Duração mediana do Vitest |   Intervalo | RSS máximo mediano |              Intervalo do RSS |
| --------- | ------------------------: | ----------: | -----------------: | ----------------------------: |
| `forks`   |                    5,25 s | 5,18–5,27 s |  309.084.160 bytes | 308.019.200–316.964.864 bytes |
| `threads` |                    4,67 s | 4,48–4,70 s |  866.123.776 bytes | 861.306.880–880.918.528 bytes |

O pool `threads` reduziu 0,58 s (11%) na duração do Vitest. O RSS máximo
reportado subiu 557.039.616 bytes (2,8×). O wall time externo caiu de 5,56 s
para 4,99 s na mediana. O total de RSS simultâneo por worker e por job não foi
medido, então esse valor é um alerta de memória, não uma comparação completa
do consumo total. São amostras locais com o mesmo seed, não uma projeção de
CI; a memória total do runner e a repetição em Linux/macOS ainda não foram
medidas.

No primeiro par, a cobertura reportada diferiu em dois statements, um branch,
uma função e uma linha entre os pools, apesar da mesma ordem e dos mesmos
testes. Ambos passaram os gates configurados, mas essa diferença também
precisa ser explicada antes de adotar a troca.

Esse ganho não justifica a troca antes de a revisão avaliar o custo de memória.

### Medição comparativa no runner Ubuntu

Em 2027-01-01 foi preparado `.github/workflows/vitest-pool-benchmark.yaml` para
medir `forks` e `threads` no mesmo job `ubuntu-latest`. O runner executa seis
pares em ordem contrabalançada, com isolamento, cobertura, shuffle e seed 1000
iguais. Cada run guarda tempo externo, contagens de testes, resumo e digest das
coberturas, `lcov.info`, SHA e status do checkout antes e depois de medir, logs e
amostras de `memory.current` e `cpu.stat` do cgroup v2. O digest bruto do
LCOV preserva o arquivo original. A comparação normaliza contagens positivas de
linhas, branches e funções para um hit. Também exclui da comparação de outcomes
o par de branches em `src/coverage/metrics.ts:1404` que informa se um limite de
tempo foi atingido; esse resultado pode mudar com o pool enquanto a suíte
continua passando. As demais coordenadas, os zeros e branches não executados
são preservados. Um LCOV com codificação inválida ou sintaxe de registro
inválida conserva o digest bruto e invalida a comparação. Os testes do próprio
benchmark ficam fora dos runs comparativos.
A lista exata é registrada em `metadata.method.excludedHarnessTests` no JSON
bruto. Testes sintéticos que medem qualificação e tempos quase instantâneos são
excluídos pelo padrão em `metadata.method.testNamePattern`, pois o ruído do
runner pode mudar seus gates de tempo e não representa uma diferença entre
pools. A suíte normal de `pnpm test:cov` continua incluindo esses testes. O
parser valida `LF`/`LH` contra
os registros `DA`, `FNF`/`FNH` contra `FN`/`FNDA`, e `BRF`/`BRH` contra
`BRDA`; cada nome `FN` precisa ter exatamente um `FNDA` com o mesmo nome. O
resultado só é completo quando memória e CPU foram medidas em todos os runs. O
artefato fica disponível por sete dias.

Só o harness comparativo define `PDF2EPUB_TESSERACT_CACHE_PATH`, apontando para
um diretório temporário estável compartilhado pelos pares e fora do checkout
medido. Sem essa variável, o provider mantém a chamada padrão de Tesseract.js;
esta configuração não muda o cache padrão do conversor nem propõe otimização
de cache do produto.

O workflow só dispara ao enviar a branch
`feat/66-vitest-pool-benchmark` ou por `workflow_dispatch`. Este documento
registra o método para o Ubuntu. A evidência deve ser gravada fora do checkout;
a CLI rejeita um diretório de saída dentro da árvore medida para que os próprios
artefatos não invalidem a integridade do checkout. O script invalida a
comparação se os testes falharem, mudarem as contagens de resultados, divergirem
outcomes fora do par temporal explicitamente excluído, o SHA ou o status do
checkout mudar entre os pontos de inspeção, a telemetria de memória ou CPU
ficar incompleta, ou o cgroup exigido não estiver disponível.

As primeiras comparações Ubuntu foram invalidadas por `pdfinfo`, arquivos
gerados no checkout e outcomes de cobertura inconsistentes. O run
[`53323681268`](https://github.com/miguelriosoliveira/pdf2epub/actions/runs/53323681268),
no SHA `237aa84`, também foi invalidado: os seis runs passaram, mas os outcomes
de cobertura divergiram e o checkout mudou. Seus tempos e recursos não entram
na comparação. Cinco comparações válidas foram executadas no mesmo código de benchmark: o
[`run 53331210822`](https://github.com/miguelriosoliveira/pdf2epub/actions/runs/53331210822)
no commit `3efaf0d` e o
[`run 53332058831`](https://github.com/miguelriosoliveira/pdf2epub/actions/runs/53332058831)
no commit `3b8aa52`, além do
[`run 53333071057`](https://github.com/miguelriosoliveira/pdf2epub/actions/runs/53333071057)
no commit `bf61acb`, e o
[`run 53333782524`](https://github.com/miguelriosoliveira/pdf2epub/actions/runs/53333782524)
no commit `2438cb6`, além do
[`run 53336518034`](https://github.com/miguelriosoliveira/pdf2epub/actions/runs/53336518034)
no commit `8290244`. Cada artefato bruto, retido por sete dias pelo GitHub
Actions, contém `benchmark.json`, os 12 LCOVs, resultados JSON e logs por run.

No Ubuntu 26.04, Node 26.15.1 e Vitest 5.1.2, em cada job válido os pools
passaram seis vezes com 619 testes aprovados, zero falhas e 17 pendentes. O
conjunto conserva o teste de qualificação de 50 páginas e exclui três probes
sintéticos de tempo, além dos três testes do próprio harness. A ordem foi
contrabalançada, com isolamento, shuffle e seed 1000 iguais. Todos os checks de
comparabilidade passaram: contagens iguais, outcomes de cobertura comparáveis,
checkout imutável e telemetria completa de CPU e memória do cgroup.

| Run         | Pool      | Mediana externa |       Intervalo | Delta mediano de memória do cgroup |
| ----------- | --------- | --------------: | --------------: | ---------------------------------: |
| 53331210822 | `forks`   |        14,093 s | 14,012–15,510 s |                  574.828.544 bytes |
| 53331210822 | `threads` |        13,608 s | 13,418–13,621 s |                  739.287.040 bytes |
| 53332058831 | `forks`   |        16,565 s | 15,920–17,767 s |                  567.851.008 bytes |
| 53332058831 | `threads` |        16,466 s | 15,598–17,164 s |                  710.146.048 bytes |
| 53333071057 | `forks`   |        14,268 s | 13,641–14,571 s |                  579.579.904 bytes |
| 53333071057 | `threads` |        13,837 s | 13,136–14,393 s |                  745.412.608 bytes |
| 53333782524 | `forks`   |        14,549 s | 14,219–15,031 s |                  585.187.328 bytes |
| 53333782524 | `threads` |        13,966 s | 13,841–14,051 s |                  748.199.936 bytes |
| 53336518034 | `forks`   |        14,446 s | 13,984–16,675 s |                  581.339.136 bytes |
| 53336518034 | `threads` |        14,073 s | 13,831–14,648 s |                  753.379.328 bytes |

No primeiro job, `threads` foi 485 ms (3,4%) mais rápido na diferença entre
medianas, com delta pareado mediano de 498 ms; os seis pares favoreceram
`threads`. No segundo, a diferença entre medianas caiu a 99 ms (0,6%), o delta
pareado mediano foi 205 ms e quatro dos seis pares favoreceram `threads`. No
terceiro, a diferença entre medianas foi 431 ms (3,0%), o delta pareado mediano
foi 269 ms e quatro dos seis pares favoreceram `threads`. Em todos os jobs, a
mediana de memória foi 142–166 MB (25–29%) maior com `threads`; cinco ou seis
pares de cada job também tiveram mais delta de memória nesse pool. No quarto
job, a diferença entre medianas foi 583 ms (4,0%), o delta pareado mediano foi
588 ms e os seis pares favoreceram `threads`; cinco dos seis pares também
tiveram mais delta de memória com `threads`. No quinto job, a diferença entre
medianas foi 372 ms (2,6%), o delta pareado mediano foi 174 ms e cinco dos seis
pares favoreceram `threads`; cinco também tiveram mais delta de memória nesse
pool. Entre os cinco jobs, 25/30 pares favoreceram `threads`, enquanto o delta
de memória foi 142–172 MB (25–30%) maior. Isso sustenta a comparabilidade do
benchmark, mas deixa o ganho de tempo incerto e pequeno diante do custo de
memória. É uma comparação desta carga de CI, não um benchmark de conversão nem
uma estimativa de custo.

A única exceção declarada de cobertura é o par de branches do gate temporal em
`src/coverage/metrics.ts:1404`, cujo resultado pode variar conforme o
escalonamento do pool; os LCOVs originais permanecem no artefato. Uma regressão
no restante da cobertura ainda invalida a comparação. O harness inclui um caso
de falha que prova que variar apenas esse gate mantém comparabilidade, enquanto
uma diferença em outro branch continua inválida.

Limites para a leitura futura: a memória e CPU observadas pertencem ao cgroup do
runner, incluem o baseline do job e podem incluir outros processos; a memória é
amostrada a cada 100 ms e picos menores podem escapar. O caminho, limites do
cgroup, intervalo e testes excluídos ficam no JSON bruto para indicar o escopo.
A medição não calcula custo financeiro de Actions. Não trocar o pool padrão
antes de revisão independente e decisão sobre o custo de memória; a comparação
de cobertura segue a exceção temporal explícita acima.

A instalação usa Vitest 5.1.2. A CLI local aceita `--no-isolate`,
`--sequence.shuffle` e `--sequence.seed`, e também inclui o subcomando
`vitest doctor` (confirmado por `vitest doctor --help`). O experimento usou
flags diretas, sem alterar configuração. Consulte a
[configuração de isolamento](https://vitest.dev/config/isolate) e o
[guia de desempenho do Vitest](https://vitest.dev/guide/improving-performance).

### Apple Vision

No SHA atual, quatro execuções de `pnpm test:vision` fora do sandbox usaram
`test/fixtures/vision-regressions.pdf`, um fixture de 13 páginas. Cada
execução passou em 8 testes e pulou 3 casos opt-in. A suíte contém várias
requisições sobre páginas repetidas; seus tempos não devem ser convertidos em
throughput por página.

| Medida do comando completo                   | Mediana |                     Intervalo |
| -------------------------------------------- | ------: | ----------------------------: |
| Wall time                                    |  2,47 s |                   2,45–2,49 s |
| Pico de RSS reportado por `/usr/bin/time -l` |       — | 118.128.640–118.439.936 bytes |
| CPU user                                     |  1,02 s |                   1,01–1,02 s |
| CPU system                                   |  0,44 s |                   0,44–0,45 s |

Esses são quatro processos novos executados em sequência; o cache do macOS e a
residência do modelo Vision não foram controlados. O sandbox devolveu `nilError`
em cinco casos e bloqueou `sysctl`; a mesma suíte passou fora dele. O erro do
sandbox não foi contado como falha do produto.

O registro de qualificação final de #9 também documenta a carga real-modelo de
50 páginas no Apple M6, Node 26.15.1, 220 dpi, batches de dez e aquecimento
prévio de cinco páginas. Os caminhos de código de OCR, coverage, CLI, web e
verificador não diferem entre o head dessa qualificação (`36007ec`) e este
SHA. O log registra três pares: sem verificação em 2,996–3,085 s, com
verificação em 3,582–3,653 s, overhead de 16,3–21,9%, RSS Node de 253,7–261,3
MiB, heap de até 101,9 MiB, armazenamento de coverage de 474.029 bytes e zero
scratch observado na amostragem. Os 170 regions foram contabilizados; o EPUB
draft passou validação, mas reteve dez alertas de OCR e não era publicável
normalmente.

Esse benchmark usou um par medido por processo após aquecimento. Estado frio do
modelo, caches do sistema, memória do subprocesso Swift e arquivos temporários
do sistema não foram isolados. Os JSONs brutos históricos citados no log de #9
não estão neste checkout; por isso, os tempos servem de baseline histórico
documentado, não de uma nova análise independente dos registros brutos.

### Scan CLI com Apple Vision no fixture sintético

No head `78b8772`, executei três scans completos do fixture
`test/fixtures/vision-regressions.pdf` (13 páginas, 7.257 bytes; SHA-256
`48ddfe2f4f9b46ebe4756920a25c88e42ebc468936a4f37ea17d1d7cbf8ea335`) em
processos Node novos, com `--engine macos-vision --batch-size 10`. A saída de
cada run foi escrita fora do checkout. Ambiente: macOS 27.3.1, arm64, Node
26.15.1.

| Run | Wall time | CPU user | CPU system | RSS máximo reportado |          Workspace escrito |
| --: | --------: | -------: | ---------: | -------------------: | -------------------------: |
|   1 |    5,02 s |   2,54 s |     0,83 s |    302.088.192 bytes | 393.789 bytes, 31 arquivos |
|   2 |    2,03 s |   0,94 s |     0,30 s |    179.355.648 bytes | 393.789 bytes, 31 arquivos |
|   3 |    2,08 s |   0,96 s |     0,30 s |    179.339.264 bytes | 393.789 bytes, 31 arquivos |

A mediana dos três tempos de parede foi 2,08 s (intervalo 2,03–5,02 s), ou
6,25 páginas/s pela mediana; a faixa observada foi 2,59–6,40 páginas/s. A
mediana do RSS reportado foi 179.355.648 bytes. Todos os runs digitalizaram 13
páginas; 10 ficaram limpas e três precisaram de revisão.

O primeiro run compilou o helper Swift do Vision, ausente no checkout
temporário; os dois processos seguintes reutilizaram o binário compilado. Isso
explica parte da diferença de tempo e não representa um estado frio do modelo.
O estado do cache do Apple Vision e do sistema operacional não foi controlado.
O fixture é sintético e o engine foi selecionado explicitamente; portanto, esta
medição não representa um livro nem a conversão padrão e não sustenta uma
afirmação de qualidade de OCR. O tamanho persistido do workspace foi medido
depois de cada run; pico de armazenamento temporário, recursos isolados dos
processos filhos e uso de rede não foram medidos.

## Oportunidades ranqueadas

Os ranks ordenam a evidência disponível e a ação mais útil para reduzir a
incerteza; não representam economia estimada nem impacto esperado no produto.

| Rank | Hipótese e baseline                                                                                                                                                                                                                                       | Método e condições adversas                                                                                                                                             | Benefício estimado                                                                                        | Incerteza                                                                                                                           | Risco de merge                                                           | Disposição                                                                                                                                                                                           |
| ---: | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
|    1 | `pool: 'threads'` com isolamento: em cinco jobs Ubuntu, medianas 13,608–16,466 s contra 14,093–16,565 s em `forks`; delta de memória 710–753 MB contra 568–585 MB.                                                                                        | Cinco jobs, seis pares contrabalançados por job, seed e cobertura iguais; todos incluem a qualificação de 50 páginas e têm artefatos brutos.                            | 0,099–0,583 s (0,6–4,0%) mais rápido; delta de memória 142–172 MB (25–30%) maior.                         | Alta: um runner, cinco jobs; 25/30 pares favoreceram `threads`, mas o ganho é pequeno; memória do cgroup é amostrada a cada 100 ms. | Alto: `vitest.config.ts` é configuração de teste classificada como alto. | Não adotado: ganho pequeno diante do custo de memória consistente. Revisão independente em `f758633` encontrou e motivou a correção do resumo de três jobs; a conclusão de manter `forks` permanece. |
|    2 | Procurar setup removível na CI. `ci` mede 97 s e cobertura 11 s; macOS mede 83 s e o teste Vision 53 s. O [run 53333782524](https://github.com/miguelriosoliveira/pdf2epub/actions/runs/53333782524) gastou ~18 s instalando Poppler no job de benchmark. | Baseline de 30 dias e log detalhado de um job; capturar durações por etapa/cache em runs Ubuntu e macOS pareados e testar uma mudança por A/B controlado.               | Economia desconhecida; ~18 s é duração observada de setup num job de benchmark, não economia demonstrada. | Alta: uma medição de setup no job de benchmark; sem decomposição pareada de etapas da CI principal.                                 | Alto: alterações de workflow.                                            | Revisor confirmou candidato mensurável no job de benchmark, mas não economia na CI principal. Medir setup, cache e duração total pareados antes de alterar cache, runner, setup ou sharding.         |
|    3 | Medir espera, runtime e recursos dos agentes antes de otimizar tool calls. O schema existe, mas não há amostra real consentida nem adapter nativo.                                                                                                        | Piloto opt-in de viabilidade em um harness e runs rotineiros selecionados antes; primeiro reportar disponibilidade/proveniência dos campos, depois resumos comparáveis. | Nenhuma economia estimada; só verificar se há métricas utilizáveis.                                       | Alta: fixtures sintéticas; wait agrega camadas; recursos sem janela uniforme; amostra selecionada pode ser enviesada.               | Alto para coleta de telemetria e dados de custo.                         | Revisor não encontrou dado para otimizar tool calls. Não resumir latência/custo como representativos sem definições consistentes e método de amostragem.                                             |
|    4 | Perfilar o overhead da verificação. No head final `36007ec`, três pares Vision aquecidos de 50 páginas mediram +0,502–0,657 s (16,3–21,9%); `0a807f8` mediu +86–139% em outro head.                                                                       | Timers por etapa (inventory/reconciliation/recovery) em runs pareados frios/quentes; process-tree RSS/CPU, temporários e I/O.                                           | Nenhum ganho de código estimado; o próximo passo é medir as etapas.                                       | Alta: heads diferentes; caches frios não controlados; RSS Swift, temporários e I/O sem medição; JSONs brutos históricos ausentes.   | Médio para produto.                                                      | Revisor encontrou overhead aquecido real, mas só uma hipótese de profiling. Não otimizar sem confirmar etapas, estado frio/quente e relevância para uso do produto.                                  |

**Achado de confiabilidade fora do ranking:** duas invocações seriais do
verificador no mesmo segundo escolhem o mesmo diretório porque
`defaultArtifactDir` remove os milissegundos; a segunda recusa os artefatos
existentes. Não há evidência da frequência em uso real. O revisor também
identificou uma condição concorrente ainda não testada: dois processos podem
passar pela checagem inicial e disputar os mesmos arquivos. Uma criação
exclusiva do diretório com retry/sufixo é uma hipótese de correção reversível
se execução repetida ou paralela for um uso esperado. Ela não tem benefício de
runtime medido e permanece fora das oportunidades de performance ranqueadas.

## Verificação independente e próximos passos

Este PR entrega o relatório primeiro e não implementa otimizações. Na revisão
independente do SHA `f758633`, um revisor em contexto separado conferiu o quarto
job e encontrou que a linha ranqueada de `threads` ainda descrevia só os três
jobs anteriores. A linha foi atualizada para quatro jobs, 20/24 pares de wall
favoráveis a `threads` e custo de memória de 25–29%; a revisão não encontrou
evidência para trocar o pool padrão. O quinto job, no run `53336518034`, depois
manteve a vantagem pequena: 25/30 pares favoreceram `threads`, com 142–172 MB
(25–30%) mais memória. A decisão de manter `forks` continua. O revisor também confirmou que
os workloads frios/quentes de produto e métricas externas de disco/I/O/rede
continuam sem medição suficiente.

Revisores em contextos separados desafiaram a colisão e o setup no SHA
`c0a6a72`. Para a colisão, confirmaram a causa no código e o impacto serial
limitado, sem estimar frequência; também apontaram que o teste não cobre duas
inicializações concorrentes, que podem passar pela checagem inicial e disputar
arquivos. Para o setup, o log do [run 53333782524](https://github.com/miguelriosoliveira/pdf2epub/actions/runs/53333782524)
mostrou cerca de 18 s na instalação de ferramentas, 0,415 s na instalação de
dependências em cache e alguns segundos no setup de Node/cache. A duração de
18 s é observada apenas no job de benchmark; não demonstra economia na CI
principal. A próxima evidência necessária são tempos pareados de etapas e
cache em execuções Linux/macOS normais, seguidos de A/B controlado de uma única
mudança. Nenhuma otimização foi implementada.

Um terceiro revisor em contexto separado desafiou a proposta de telemetria no
mesmo SHA. O schema só separa espera e execução quando o producer registra
campos com proveniência confiável; não há adapter nativo, os seis fixtures são
sintéticos, a espera mistura fila e provider, e não há janela uniforme para
CPU/memória. Um piloto pequeno deve escolher runs rotineiros de um harness antes
da coleta, primeiro reportar presença e proveniência por campo e só então
resumir valores com definição consistente. Não há base para otimizar chamadas
nem estimar custo agora.

Um quarto revisor desafiou a rejeição de otimização de OCR/coverage. O head final
`36007ec` mediu overhead aquecido de 16,3–21,9% em três pares, mas a qualificação
anterior `0a807f8` mediu 86,2–139,4% em outro head. Esses resultados não são
comparáveis como uma série; o anterior sustenta investigar inventory,
reconciliation e recovery, não concluir que continuem sendo gargalos. A revisão
encontrou uma hipótese de profiling por etapa, mas nenhum benefício de código
demonstrado. Cold start, estado de cache, processo Swift, temporários, CPU,
I/O e rede continuam sem evidência suficiente.

O custo efetivo de CI e de providers continua desconhecido. Não se estimou
fatura, não se consultou conta e nenhum valor desconhecido foi tratado como
zero.
