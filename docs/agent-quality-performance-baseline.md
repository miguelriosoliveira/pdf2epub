# Baseline de desempenho e oportunidades (#66)

- **Data:** 2026-12-30
- **SHA medido:** `bf4f1e1cac5aad6022e40565e273a2c0c06fed8e`
- **Base:** `e1a264983c5500e81f39d3f861cd739d30b89ef8`

## Decisão

Não há evidência para otimizar conversão ou OCR. Há uma candidata mensurada na
suíte: o pool `threads` preservando isolamento baixou o tempo mediano local em
11%, mas elevou o RSS máximo reportado em cerca de 557 MB. O RSS total
simultâneo por worker e por job não foi medido. Não mudar a configuração
antes da revisão independente e de uma medição equivalente no runner de CI.
Desabilitar isolamento globalmente falhou oito testes numa ordem embaralhada
com seed fixo; o controle isolado passou os mesmos testes.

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

A instalação usa Vitest 5.1.2. A CLI local aceita `--no-isolate`,
`--sequence.shuffle` e `--sequence.seed`; não tem o subcomando `vitest doctor`.
O experimento usou flags diretas, sem alterar configuração. Consulte a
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

| Rank | Hipótese e baseline                                                                                                                        | Método e condições adversas                                                                                                                                 | Benefício estimado                                                     | Incerteza                                                            | Risco de merge                                                           | Disposição                                                                     |
| ---: | ------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------ |
|    1 | `pool: 'threads'` com isolamento: mediana local 4,67 s contra 5,25 s em `forks`; RSS máximo reportado 866 MB contra 309 MB.                | Três runs por pool, cobertura, isolamento e seed iguais; todos passaram. Medir RSS total no CI e explicar a pequena diferença de cobertura antes de adotar. | 0,58 s (11%) menos no Vitest local; sem estimativa de CI.              | Média para tempo local; alta para RSS total e runner.                | Alto: `vitest.config.ts` é configuração de teste classificada como alto. | Candidato; revisão independente deve desafiar o ganho e o custo de memória.    |
|    2 | Tornar único o diretório de evidência do verificador. Uma repetição imediata no mesmo segundo colidiu; cinco execuções espaçadas passaram. | Reproduzir duas invocações em um segundo e comparar com execuções espaçadas; confirmar em mais de um timestamp e head.                                      | Nenhum ganho de runtime; evita perder uma amostra e repetir a medição. | Baixa para a colisão observada; média para a frequência em uso real. | Alto: `src/verification/**` é código classificado como alto.             | Candidato de confiabilidade; revisão independente deve tentar refutar a causa. |
|    3 | Procurar setup removível na CI. `ci` mede 97 s e cobertura 11 s; macOS mede 83 s e o teste Vision 53 s.                                    | Capturar duração por etapa para amostras pareadas de Linux e macOS, incluindo sucesso e falha; comparar checkout, instalação e testes.                      | Não estimável sem duração por etapa.                                   | Alta: amostra pequena de jobs, não de todos os passos.               | Alto: alterações de workflow.                                            | Não alterar cache, runner, setup ou sharding ainda.                            |
|    4 | Medir espera, runtime e recursos dos agentes antes de otimizar tool calls. O schema existe, mas não há amostra real consentida.            | Obter conjunto opt-in redigido de producers nativos; conferir valores indisponíveis e retries sem exportar prompts, respostas ou caminhos pessoais.         | Desconhecido; não estimar custo ou economia.                           | Alta até haver dados.                                                | Alto para coleta de telemetria e dados de custo.                         | Sem alteração nem acesso a contas nesta PR.                                    |
|    — | Otimizar OCR ou coverage. O baseline Vision de 50 páginas mede 16–22% de overhead.                                                         | Verificações determinísticas, teste Vision repetido e qualificação #9; faltam métricas frias e I/O.                                                         | Nenhum benefício comprovado.                                           | Média para runtime aquecido; alta para estado frio e I/O.            | Médio para produto.                                                      | Rejeitado por falta de gargalo medido.                                         |

## Verificação independente e próximos passos

Este PR entrega o relatório primeiro e não implementa otimizações. A revisão
independente deve tentar refutar a colisão de artefatos, a leitura do baseline
de CI e a conclusão de que não há gargalo comprovado em produto. Só uma
hipótese que sobreviver à revisão pode virar mudança de código, com benchmark
antes/depois na mesma configuração, rollback e checks apropriados.

O custo efetivo de CI e de providers continua desconhecido. Não se estimou
fatura, não se consultou conta e nenhum valor desconhecido foi tratado como
zero.

## Medições suplementares no `main` (2027-01-01)

Repeti os benchmarks no `main` limpo em `01d2f59b6c59f15a526efca247e85d960297934e`, em Apple M6 / macOS 27.3.1 / Node v26.15.1. O manifesto sanitizado e as amostras estão em [agent-quality-performance-evidence.json](agent-quality-performance-evidence.json), sob `currentMainSupplemental`.

### Scan Apple Vision de 50 páginas

Usei o PDF sintético `notes-50.pdf`, gerado por `test/fixtures/coverage/generate.ts` (25.649 bytes; SHA-256 `a2e02cf50f785788e33a789cc0d9b3fc01a55ad1b33ccc8247f08ad3f5ea55fa`). Executei três scans CLI em workspaces novos, com Apple Vision, 220 dpi e lotes de dez páginas.

| Execução | Tempo do scan reportado | Wall time do comando | CPU user / system | RSS máximo reportado pelo comando | Workspace alocado |
| -------: | ----------------------: | -------------------: | ----------------: | --------------------------------: | ----------------: |
|        1 |                   3,7 s |               4,57 s |     2,40 / 0,81 s |                 264.519.680 bytes |         1.432 KiB |
|        2 |                   3,6 s |               4,19 s |     2,42 / 0,73 s |                 266.502.144 bytes |         1.432 KiB |
|        3 |                   3,6 s |               4,19 s |     2,41 / 0,74 s |                 269.418.496 bytes |         1.432 KiB |

A mediana reportada para o scan local foi 3,6 s, cerca de 13,9 páginas/s neste fixture. A medição inclui reconhecimento, gravações no workspace, persistência de proveniência e atualização de coverage; não isola o tempo do motor OCR. Cada execução processou 50 páginas, deixou 20 limpas e 30 para revisão, com 30 blocos sinalizados. Não executei a publicação: esses resultados não demonstram que o livro possa ser publicado. Nenhuma chamada a provider de LLM ocorreu; a estimativa de fallback impressa pela CLI não é gasto real.

Cada scan usou um processo Node novo, mas o helper Swift já estava compilado e os caches do macOS e do Vision não foram controlados. O RSS vem de `/usr/bin/time -l` para o comando cronometrado; não separa o pico de memória do processo Swift. Não medi pico de disco temporário, I/O ou bytes de rede.

### Publicação offline de 50 páginas, sem modelo

Executei `pnpm eval:coverage -- --iterations 20 --json` no mesmo SHA. O workload usa duas iterações de aquecimento e 20 pares sobre uma workspace sintética preparada; não executa OCR. A etapa principal de cada par percorre 50 páginas, 130 relações e 170 regiões verificadas. O benchmark também executa uma recuperação separada por amostra, usando a fixture padrão `notes.pdf` de cinco páginas com falha `delete-formula`; a duração de `runRecovery` é somada aos tempos `verificationOnMs` e `pairedAddedMs`. As amostras estão em `recoveryMs`. O processo e o JIT estavam aquecidos; o cache de páginas do sistema não foi controlado.

- Sem verificação, no workspace de 50 páginas: mediana 37,92 ms (MAD 1,91 ms).
- Com verificação e publicação, incluindo a recuperação separada de cinco páginas: mediana 50,90 ms (MAD 1,59 ms).
- Recuperação isolada: mediana 0,255 ms (MAD 0,022 ms; intervalo 0,215–0,839 ms).
- Adicional pareado incluindo recuperação: mediana 13,03 ms; mediana das razões dos 20 pares 35,2%; intervalo bootstrap pareado de 95%: 28,5–40,6%; p90: 51,3%. Os 35,2% são a mediana das razões par a par, não a divisão entre as medianas de 13,03 ms e 37,92 ms.
- Derivando sem recuperação ao subtrair cada amostra `recoveryMs` antes do resumo: mediana `verificationOn` 50,63 ms, adicional pareado mediano 12,77 ms e mediana das razões 34,5%; intervalo bootstrap de 95%: 27,9–39,9%; p90: 50,7%.
- Pico observado no processo Node durante o comando incluindo recuperação: RSS 270.663.680 bytes e heap 58.555.312 bytes. Scratch disk observado: 0 bytes; store de coverage: 229.662 bytes.

Isto mede uma etapa preparada de workspace/publicação e uma recuperação sintética, não o OCR nem o tempo total de conversão. Não aponta uma otimização de produto comprovada.

### Integração repetida de Vision

Também rodei `pnpm test:vision` quatro vezes no fixture sintético de 13 páginas. Cada run passou em oito testes e pulou três casos opt-in. O primeiro compilou o helper Swift: 5,38 s de wall time e RSS máximo reportado de 296.468.480 bytes. Nos três processos seguintes, com o helper reutilizado, o wall time ficou entre 2,74 e 2,86 s, e o RSS reportado entre 135.233.536 e 135.888.896 bytes. Cada execução usou um processo Node novo; o estado dos caches do sistema e do modelo Vision permaneceu sem controle. Esse teste verifica chamadas nativas e renderização, não throughput de conversão.

### Disposição

As medições atuais acrescentam um scan real-modelo de 50 páginas e uma medição pareada do caminho de publicação offline. Não surgiu uma otimização de OCR ou conversão para implementar. Ainda não há par frio/quente controlado para o modelo Vision, pico de RSS do processo completo com subprocesso Swift, pico de temporários do scan, bytes de I/O/rede, custo efetivo dos providers ou telemetria nativa de agentes. Esses campos continuam desconhecidos; esta atualização não fecha #66.
