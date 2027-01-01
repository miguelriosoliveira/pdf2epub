# Governança de agentes e baseline de confiança

Este documento descreve os controles executáveis introduzidos para a Etapa 0 do
[plano de confiança](agent-quality-plan.md). Ele não habilita auto-merge nem
substitui o Environment de aprovação humana. O protocolo de shadow review
prospectivo está em [agent-shadow-review.md](agent-shadow-review.md); seus
comandos medem e bloqueiam registros, mas não aprovam nem fazem merge de PRs.

## Política de risco por paths

`.github/agent-policy.yml` é a fonte versionada para classificação:

- `low`: documentação e páginas de produto sem comportamento executável;
- `medium`: testes;
- `high`: código, scripts, dependências, CI, governança, configuração e paths
  não mapeados.

O risco final é o maior risco entre os arquivos modificados. A política escolhe
explicitamente os paths de baixo e médio risco; tudo o que não estiver mapeado
é alto por padrão. Mudanças em `.github/agent-policy.yml`,
`.github/CODEOWNERS` e `AGENTS.md` são sempre altas, mesmo que uma política
alterada tente rebaixá-las.

Classificar o diff entre duas refs:

```bash
pnpm agent:governance classify --base origin/main --head HEAD
```

O comando lê a política no commit de `HEAD` e produz JSON com o risco de cada
arquivo, o risco máximo e os motivos.

Para um array JSON obtido por uma fonte confiável, como a API de PR do
`pull_request_target`, use:

```bash
pnpm agent:governance classify-paths --paths-file /caminho/files.txt
```

## CODEOWNERS

`.github/CODEOWNERS` associa todos os paths — inclusive os futuros paths que
ficam altos por default — a um responsável humano. O GitHub pode solicitar uma
review, mas o autor não pode aprovar o próprio PR. O ruleset não exige aprovação
de PR (`required_approving_review_count: 0` e `require_code_owner_review: false`):
a aprovação obrigatória é o deployment protegido no Environment
`agent-governance-review`. Seu reviewer configurado é o maintainer, e
`prevent_self_review: false` permite que ele aprove o deployment do próprio PR.

O workflow confiável usa `pull_request_target` para classificar mudanças. O
maintainer mantém o PR como draft enquanto coleta os pareceres independentes e
marca-o pronto (`ready_for_review`) depois; esse evento inicia o job protegido,
que aguarda a aprovação manual do Environment. Depois da aprovação, o job
confirma que head e base ainda correspondem aos SHAs classificados. Se houver
nova mudança depois de marcar pronto, retorne o PR a draft e marque-o pronto de
novo para solicitar a aprovação dos SHAs atuais. Não é necessária uma review
decisória no GitHub antes do Environment. O workflow faz checkout apenas da
branch padrão e lê os arquivos alterados pela API do GitHub; não executa código,
policy, lockfile ou scripts do PR. Assim, alterar o classificador,
`agent-policy.yml` ou o próprio workflow na proposta não muda o gate que avalia
a proposta.

PRs que já estavam prontos antes desta mudança — como o #86 — precisam ser
convertidos para draft e novamente marcados como prontos depois que a correção
chegar a `main`; isso emite `ready_for_review` para o workflow confiável atual.

Não use `pull_request_review` para iniciar o Environment protegido: GitHub
executa a definição desse workflow a partir do merge commit do PR. A policy
Actions atual permite `pull_request_target` e `pull_request_review` somente
para `.github/workflows/agent-governance.yaml`; o workflow usa apenas
`pull_request_target`. O relatório ainda consulta os dois tipos de run para
preservar decisões de Environment feitas antes da migração;
`pull_request_review` não inicia novos runs nem o Environment protegido.
Para atualizar a regra por API, encontre a policy pelos detalhes do workflow
(a listagem retorna resumos):

```bash
workflow_path=".github/workflows/agent-governance.yaml"
policy_ids="$(gh api --paginate \
  'repos/miguelriosoliveira/pdf2epub/actions/policies?per_page=100' \
  --jq '.policies[].id')"
matching_policy_ids=()
while IFS= read -r candidate_id; do
  [ -n "$candidate_id" ] || continue
  candidate="$(gh api \
    "repos/miguelriosoliveira/pdf2epub/actions/policies/${candidate_id}")"
  if printf '%s' "$candidate" | jq -e --arg workflow_path "$workflow_path" \
    '.conditions.workflow_path.include == [$workflow_path] and (.conditions.workflow_path.exclude // []) == []' \
    >/dev/null; then
    matching_policy_ids+=("$candidate_id")
  fi
done <<< "$policy_ids"
if [ "${#matching_policy_ids[@]}" -ne 1 ]; then
  printf 'expected exactly one policy scoped to %s, found %s\n' \
    "$workflow_path" "${#matching_policy_ids[@]}" >&2
  exit 1
fi
policy_id="${matching_policy_ids[0]}"
gh api --method PUT \
  "repos/miguelriosoliveira/pdf2epub/actions/policies/${policy_id}" \
  -H "X-GitHub-Api-Version: 2026-03-10" \
  --input - <<'JSON'
{
  "name": "main agent governance event",
  "enforcement": "active",
  "conditions": {
    "workflow_path": {
      "include": [".github/workflows/agent-governance.yaml"],
      "exclude": []
    }
  },
  "rules": [
    {
      "type": "restrict_action_events",
      "parameters": {
        "allowed_events": ["pull_request_target", "pull_request_review"]
      }
    }
  ]
}
JSON
```

O canário de uma mudança de governança deve alterar apenas um path em `docs/**`.
Ele precisa classificar como `low`, aguardar a aprovação do Environment e
concluir com os SHAs de head e base ainda idênticos aos revistos.

## Evidência vinculada a SHAs

Evidências novas de entrega usam o formato versão 2 descrito no
[fluxo de implementação](agent-implementation-workflow.md). Ele acrescenta a
tarefa, a verificação do produto, riscos não resolvidos e o resultado final aos
campos de governança abaixo. O parser continua aceitando a versão 1 para
evidências históricas.

Uma evidência legada versão 1 tem esta forma:

```json
{
	"version": 1,
	"headSha": "<40 ou 64 caracteres hex>",
	"baseSha": "<40 ou 64 caracteres hex>",
	"policyVersion": 1,
	"policySha256": "<SHA-256 da política no head>",
	"risk": "low",
	"checks": [
		{ "name": "pnpm lint:check", "status": "passed" },
		{ "name": "pnpm typecheck", "status": "passed" },
		{ "name": "pnpm test:cov", "status": "passed" }
	],
	"findings": [],
	"decision": "eligible-for-shadow"
}
```

`eligible-for-shadow` só é válido com risco baixo ou médio, todos os checks em
`passed` e nenhum finding não resolvido. Risco alto só pode ser `human-review` ou
`blocked`.

Validar um arquivo contra o estado atual:

```bash
pnpm agent:governance verify-evidence \
  --evidence /caminho/evidence.json \
  --base origin/main \
  --head HEAD
```

O comando falha se `headSha`, `baseSha`, `policyVersion` ou `policySha256`
mudou. Um rebase, novo commit, atualização da base ou mudança no conteúdo da
política exige nova verificação.

## Baseline de confiança

`.github/agent-baseline/tasks.yml` contém oito tarefas históricas e
`report.json` é regenerado deterministamente:

```bash
pnpm agent:governance baseline \
  --input .github/agent-baseline/tasks.yml \
  --output .github/agent-baseline/report.json
```

O relatório distingue `shadow-candidate` de `human-review`. Ele é uma
observação inicial, não uma permissão. A próxima etapa deve executar shadow
review e substituir medições históricas limitadas por observações instrumentadas.
Cada custo é um número em USD ou, quando o histórico não foi instrumentado,
`null` acompanhado por `costReason`. O resumo separa tarefas medidas das não
medidas e nunca apresenta custo desconhecido como zero.

## Proteção de `main`

`.github/agent-ruleset-main.json` é a configuração desejada do ruleset:

- exige pull request;
- exige branch atualizada;
- exige `ci`, `macOS Vision integration` e `Agent governance`;
- exige uma deployment aprovada no Environment `agent-governance-review`; o
  scan do Sonar já
  faz parte do job `ci` quando aplicável e é pulado em PRs de forks;
- exige resolução de review threads;
- permite apenas rebase merge;
- impede force-push, exclusão e bypass por ator;
- descarta revisões obsoletas após novo push.

Na amostra prospectiva de shadow review, uma decisão desse Environment conta
como decisão humana. Como a API de aprovações não inclui o instante da decisão,
`docs/agent-shadow-review.md` usa apenas o início do run como limite inferior:
um parecer de PR só conta se for comprovadamente anterior a todos os runs com
decisão de Environment. Se essa ordem não puder ser provada, a cronologia fica
desconhecida e a avaliação é bloqueada. O evento `deployed` não comprova quando
a aprovação ocorreu.

O repositório requer instalação por GitHub API:

```bash
gh api --method POST \
  repos/miguelriosoliveira/pdf2epub/rulesets \
  --input .github/agent-ruleset-main.json
```

Reaplique alterações como `PATCH` ao ruleset existente depois de obter seu ID:

```bash
gh api repos/miguelriosoliveira/pdf2epub/rulesets
gh api --method PUT \
  repos/miguelriosoliveira/pdf2epub/rulesets/<id> \
  --input .github/agent-ruleset-main.json
```

Inspecione a configuração efetiva antes de declarar a etapa concluída:

```bash
gh api repos/miguelriosoliveira/pdf2epub/rulesets
gh api repos/miguelriosoliveira/pdf2epub/rules/branches/main
```

### Bootstrap da primeira implantação

Como `pull_request_target` só lê workflows que já existem na branch padrão, o
primeiro PR que adiciona `.github/workflows/agent-governance.yaml` não pode
gerar seu próprio check confiável. Para essa única implantação:

1. mantenha PR obrigatório, branch atualizada, `ci`, integração macOS,
   histórico linear e as proibições de force-push, exclusão e bypass;
2. remova temporariamente apenas `Agent governance` dos required status checks
   e o required deployment `agent-governance-review` do ruleset efetivo;
3. faça merge do PR com revisão humana explícita e todos os demais checks
   verdes;
4. confirme que o workflow, a política, o ruleset versionado e o Environment
   estão presentes em `main`;
5. abra um PR canário como draft, colete os pareceres, marque-o pronto,
   aprove o deployment protegido e confirme que o job `Agent governance`
   executa a política de `main`;
6. aplique novamente o `.github/agent-ruleset-main.json` completo e inspecione o
   resultado efetivo antes de permitir outros merges.

Essa exceção é temporária e exclusiva do PR que instala o workflow confiável.
Ela não remove os demais checks nem habilita push direto.

Mudanças futuras nos checks obrigatórios devem atualizar o ruleset versionado,
as instruções deste documento e os testes de evidência no mesmo PR.

O Environment está versionado em `.github/agent-environments.json`. Ele tem o
maintainer como reviewer obrigatório, permite que ele revise trabalho iniciado
pela própria conta e não permite bypass por administradores. Configure-o pela
API de Environments:

```bash
jq '."agent-governance-review"' .github/agent-environments.json |
  gh api --method PUT \
    repos/miguelriosoliveira/pdf2epub/environments/agent-governance-review \
    --input -
```
