# Baseline de desempenho e oportunidades (#66)

- **Data:** 2027-01-02
- **SHA medido:** `bf61acb8898bfc6952c899c30dd3d0685707695a`
- **Base:** `c4bedbffa619d6d15280a803efb37fe19ed8003b`

## Decisão

Não há evidência para otimizar conversão ou OCR. Quatro medições Ubuntu válidas
indicam que `threads` com isolamento pode reduzir a duração da suíte em 0,6–4,0%,
com delta de memória do cgroup 25–29% maior. A vantagem de tempo é pequena e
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

O provider Tesseract guarda os modelos em um cache estável sob o diretório de
temporários do sistema, fora do checkout. Isso impede que o download de
`eng.traineddata` deixe a árvore Git suja durante a verificação de estado e
evita baixar o modelo novamente entre os runs do mesmo job.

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
gerados no checkout e outcomes de cobertura inconsistentes. Quatro comparações
válidas foram executadas no mesmo código de benchmark: o
[`run 53331210822`](https://github.com/miguelriosoliveira/pdf2epub/actions/runs/53331210822)
no commit `3efaf0d` e o
[`run 53332058831`](https://github.com/miguelriosoliveira/pdf2epub/actions/runs/53332058831)
no commit `3b8aa52`, além do
[`run 53333071057`](https://github.com/miguelriosoliveira/pdf2epub/actions/runs/53333071057)
no commit `bf61acb`, e o
[`run 53333782524`](https://github.com/miguelriosoliveira/pdf2epub/actions/runs/53333782524)
no commit `2438cb6`. Cada artefato bruto, retido por sete dias pelo GitHub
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
tiveram mais delta de memória com `threads`. Isso sustenta
a comparabilidade do benchmark, mas deixa o ganho de tempo incerto e pequeno
diante do custo de memória. É uma comparação desta carga de CI, não um benchmark
de conversão nem uma estimativa de custo.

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

## Oportunidades ranqueadas

| Rank | Hipótese e baseline                                                                                                                                                 | Método e condições adversas                                                                                                                         | Benefício estimado                                                                | Incerteza                                                                                                                            | Risco de merge                                                           | Disposição                                                                                                                                                                                           |
| ---: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
|    1 | `pool: 'threads'` com isolamento: em quatro jobs Ubuntu, medianas 13,608–16,466 s contra 14,093–16,565 s em `forks`; delta de memória 710–748 MB contra 568–585 MB. | Quatro jobs, seis pares contrabalançados por job, seed e cobertura iguais; todos incluem a qualificação de 50 páginas e têm artefatos brutos.       | 0,099–0,583 s (0,6–4,0%) mais rápido; delta de memória 142–166 MB (25–29%) maior. | Alta: um runner, quatro jobs; 20/24 pares favoreceram `threads`, mas o ganho é pequeno; memória do cgroup é amostrada a cada 100 ms. | Alto: `vitest.config.ts` é configuração de teste classificada como alto. | Não adotado: ganho pequeno diante do custo de memória consistente. Revisão independente em `f758633` encontrou e motivou a correção do resumo de três jobs; a conclusão de manter `forks` permanece. |
|    2 | Tornar único o diretório de evidência do verificador. Uma repetição imediata no mesmo segundo colidiu; cinco execuções espaçadas passaram.                          | Reproduzir duas invocações em um segundo e comparar com execuções espaçadas; confirmar em mais de um timestamp e head.                              | Nenhum ganho de runtime; evita perder uma amostra e repetir a medição.            | Baixa para a colisão observada; média para a frequência em uso real.                                                                 | Alto: `src/verification/**` é código classificado como alto.             | Candidato de confiabilidade; revisão independente deve tentar refutar a causa.                                                                                                                       |
|    3 | Procurar setup removível na CI. `ci` mede 97 s e cobertura 11 s; macOS mede 83 s e o teste Vision 53 s.                                                             | Capturar duração por etapa para amostras pareadas de Linux e macOS, incluindo sucesso e falha; comparar checkout, instalação e testes.              | Não estimável sem duração por etapa.                                              | Alta: amostra pequena de jobs, não de todos os passos.                                                                               | Alto: alterações de workflow.                                            | Não alterar cache, runner, setup ou sharding ainda.                                                                                                                                                  |
|    4 | Medir espera, runtime e recursos dos agentes antes de otimizar tool calls. O schema existe, mas não há amostra real consentida.                                     | Obter conjunto opt-in redigido de producers nativos; conferir valores indisponíveis e retries sem exportar prompts, respostas ou caminhos pessoais. | Desconhecido; não estimar custo ou economia.                                      | Alta até haver dados.                                                                                                                | Alto para coleta de telemetria e dados de custo.                         | Sem alteração nem acesso a contas nesta PR.                                                                                                                                                          |
|    — | Otimizar OCR ou coverage. O baseline Vision de 50 páginas mede 16–22% de overhead.                                                                                  | Verificações determinísticas, teste Vision repetido e qualificação #9; faltam métricas frias e I/O.                                                 | Nenhum benefício comprovado.                                                      | Média para runtime aquecido; alta para estado frio e I/O.                                                                            | Médio para produto.                                                      | Rejeitado por falta de gargalo medido.                                                                                                                                                               |

## Verificação independente e próximos passos

Este PR entrega o relatório primeiro e não implementa otimizações. Na revisão
independente do SHA `f758633`, um revisor em contexto separado conferiu o quarto
job e encontrou que a linha ranqueada de `threads` ainda descrevia só os três
jobs anteriores. A linha foi atualizada para quatro jobs, 20/24 pares de wall
favoráveis a `threads` e o mesmo custo de memória de 25–29%; a revisão não
encontrou evidência para trocar o pool padrão. O revisor também confirmou que
os workloads frios/quentes de produto e métricas externas de disco/I/O/rede
continuam sem medição suficiente. A colisão de artefatos e a leitura do
baseline de CI ainda precisam de desafios independentes próprios antes de
qualquer implementação.

O custo efetivo de CI e de providers continua desconhecido. Não se estimou
fatura, não se consultou conta e nenhum valor desconhecido foi tratado como
zero.
