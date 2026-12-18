# Validador do preview de schema não bloqueia DML (23/10/2026) — resolvido no código, aguardando merge

`scripts/production-schema-preview.sh` passa o conteúdo do SQL como nome de arquivo para o `grep`
na checagem de `UPDATE|DELETE|INSERT|MERGE|COPY|CREATE OR REPLACE`. O `grep` falha, a condição é
falsa e o arquivo passa: um `UPDATE` ou `DELETE` numa migration não é bloqueado por essa linha.
Comprovado com SQL fictício em 23/10/2026; o defeito já existia na `main`. A migration
`20261023120000_agenda_activity_planning_split` não tem DML, e o smoke `production-schema-safety`
prova isso no próprio arquivo.

Resolvido no código em 24/10/2026, aguardando merge: a checagem lê o SQL sem comentários, sem
diferenciar maiúsculas, e bloqueia `UPDATE`, `DELETE`, `INSERT`, `MERGE`, `COPY`, `TRUNCATE` e
`CREATE OR REPLACE` (os `ON DELETE`/`ON UPDATE` de chave estrangeira não contam). A única exceção é
o backfill já aprovado de `20260904120000_orders_operational_view`, amarrado ao id, ao sha256 do
manifesto e ao token `ALLOW_DATA_BACKFILL`.

Resolvido no código em 26/10/2026, aguardando merge: os comentários são removidos por
`scripts/sql-strip-comments.mjs`, que respeita strings (inclusive `''` e `E'...'`), identificadores
entre aspas, `$$`/`$tag$` e `/* */` aninhado. Um `--` dentro desses trechos não esconde mais nada.
SQL sem fechamento ou com `standard_conforming_strings` é bloqueado. As checagens também rodam em
cada instrução colapsada numa linha, então palavras-chave quebradas em linhas diferentes são vistas.
Resta: o padrão destrutivo `ALTER TABLE ... TYPE` também casa com identificadores como
`"ClientType"`, e SQL dinâmico (`EXECUTE` dentro de `DO`) não é analisado.

# Progresso 1.0B.2-H — descendentes ainda isolados

Adapters de AgendaStop e Activity somente-Agenda existem apenas como prova. Integração dos acessos legados, decisão sobre multi-parent, includes filtrados e saneamento de vínculos históricos seguem abertos. CASCADE/SET NULL continuam exigindo cuidado e não foram alterados.

# Progresso 1.0B.2-E — ownership relacional ainda isolado

Permanecem por migrar acessos de Opportunity/Activity em controllers, dashboard, agenda, IA,
automações, ERP e scripts, inclusive includes, groupBy, operações por ID, cascades e merges.
Activity dual-parent é deliberadamente negada nesta subfase: suportá-la requer comparação e
atomicidade comprovadas no banco, não filtragem ou mock TypeScript. AgendaEvent ainda não é fonte
autorizada; User nunca substitui ownership tenant. Consulte o
[brief](sprints/SPRINT_1_0B_2_E_TENANT_RELATIONAL_OWNERSHIP.md).

`tenantId` nullable, backfill, constraints e RLS seguem fora de escopo. `READY_FOR_TENANT_AWARE_RUNTIME = NO`.

## Dívida herdada — Sprint 1.0B.2-D

# Progresso 1.0B.2-D — propagação por domínio ainda incompleta

O repository isolado de Client prova o contrato, mas acessos Prisma produtivos, ownership transitiva
de Opportunity/Activity, User, uniques/lock ERP, raw SQL, caches, includes e transações ainda
precisam ondas próprias antes de runtime tenant-aware. Consulte o
[brief](sprints/SPRINT_1_0B_2_D_TENANT_DATA_ACCESS_PROPAGATION.md).

# Dívida técnica — achados da Sprint 0.1

> **Progresso 1.0B.2-C (08/08/2026):** TenantContext e resolver fail-closed existem como
> scaffolding isolado com testes A×B sintéticos e compatibilidade legada default-only. TD-ER-004D
> permanece aberto porque JWT, middleware, data access, cache, jobs e RBAC não foram ativados;
> TD-ER-005 permanece integralmente aberto. `TENANCY_MODE=disabled`, sem produção ou cutover.

> **Gate 1.0B.2 (08/08/2026):** a decisão humana explícita autorizou somente o desenvolvimento
> incremental do estágio EXPAND. `READY_FOR_1_0B_2_DEVELOPMENT = YES`, mas
> `READY_FOR_MULTI_TENANT_CUTOVER = NO`; TD-ER-004/004B permanecem abertas e não houve implementação,
> produção ou alteração de dados. Consulte o
> [registro do gate](sprints/SPRINT_1_0B_1_GATE_APPROVAL_FOR_1_0B_2.md).

Este backlog contém somente achados desta auditoria. Ele não implementa correções, não duplica
incidentes e não altera seu estado. `INC-5050-4484`, `INC-ERP-5050` e `INC-PROD-2026-07`
continuam nas fontes oficiais; são dependências referenciadas, não novos itens. Schema e cutover
local foram comprovados posteriormente, sem comprovar restore ou encerramento dos incidentes.

## P0 — risco imediato a dados, segurança ou produção

### TD-ER-001 — Endpoint diagnóstico público expõe metadado de credencial

- **Estado:** correção mesclada na PR #766; aberto até deploy e evidência por SHA.
- **Artefato operacional:** validação sanitizada preparada em
  [`../scripts/production-auth-security-validate.sh`](../scripts/production-auth-security-validate.sh)
  e governada pela [Sprint 0.4](sprints/SPRINT_0_4_SECURITY_RESTORE_OPERATIONAL_VALIDATION.md); a
  existência do artefato não encerra o item.

- **Descrição:** `/debug/admin` não exige autenticação e retorna, quando encontra usuário, prefixo e
  presença material do hash de senha.
- **Fonte:** [`apps/api/src/app.ts`](../apps/api/src/app.ts), rota `/debug/admin`.
- **Severidade:** Crítica.
- **Impacto:** disclosure de identidade e material derivado de credencial; facilita enumeração e
  análise da superfície de autenticação.
- **Dependências:** gate de segurança; confirmar exposição efetiva sem inferir produção pelo Git.
- **Critério de encerramento:** rota ausente ou estritamente protegida em todos os ambientes, com
  teste negativo não autenticado e evidência por SHA/deploy; nenhum hash ou prefixo na resposta.
- **Sprint sugerida:** Épico 1 — Fechamento dos P0 e incidentes.

### TD-ER-002 — Login registra dados pessoais e metadados de hash

- **Estado:** correção mesclada na PR #766; aberto até deploy e evidência por SHA.
- **Artefato operacional:** o mesmo validador compara contratos inválidos e examina somente o
  intervalo sanitizado; execução por SHA ainda é obrigatória.

- **Descrição:** fluxo de login escreve e-mail, ID, prefixo/comprimento de hash e resultado de
  comparação em `console`/eventos.
- **Fonte:** [`apps/api/src/controllers/authController.ts`](../apps/api/src/controllers/authController.ts).
- **Severidade:** Crítica.
- **Impacto:** exposição de dados pessoais e metadados de autenticação em logs, com retenção e acesso
  não comprovados.
- **Dependências:** programa LGPD e política de observabilidade sanitizada.
- **Critério de encerramento:** logs de autenticação minimizados e sanitizados; testes garantem
  ausência de e-mail, ID desnecessário, hash/prefixo/comprimento e resultado de comparação.
- **Sprint sugerida:** Épico 1 — Fechamento dos P0 e incidentes.

### Dependências P0 já existentes — sem duplicação

- `INC-5050-4484`: permanece **EM HOMOLOGAÇÃO**, conforme [`DOCUMENTO_MESTRE.md`](DOCUMENTO_MESTRE.md).
- `INC-ERP-5050`: causa raiz continua não comprovada, conforme
  [`investigations/erp-5050-root-cause-analysis.md`](investigations/erp-5050-root-cause-analysis.md).
- `INC-PROD-2026-07`: schema/cutover e validação funcional estão comprovados; permanece corrigido
  aguardando encerramento, estabilidade prolongada e restore isolado, conforme
  [`STATUS_ATUAL.md`](STATUS_ATUAL.md).

## P1 — bloqueia plataforma comercial

| ID | Descrição | Fonte | Severidade | Impacto | Dependências | Critério de encerramento | Sprint sugerida |
|---|---|---|---|---|---|---|---|
| TD-ER-003 | Restauração e objetivos de recuperação não comprovados — **correção/validação em 🔵 PR na Sprint 0.3; não encerrado** | [`ops/backup.md`](ops/backup.md), [`ops/backup-restore-readiness.md`](ops/backup-restore-readiness.md), [harness](../scripts/smoke/production-backup-restore-postgres.sh), [operação Sprint 0.4](sprints/SPRINT_0_4_SECURITY_RESTORE_OPERATIONAL_VALIDATION.md), [`../restore.sh`](../restore.sh), [`STATUS_ATUAL.md`](STATUS_ATUAL.md) | Crítica | Perda de dados/continuidade não demonstrada | Merge, check Docker, ensaio autorizado e validação operacional | Restore integral ensaiado com checksum, pré/pós-condições, RPO/RTO e evidência aprovada; teste sintético isolado não basta | Épico 1 |
| TD-ER-004 | Tenancy inexistente/incompleta em dados, identidade e processamento — arquitetura/control plane concluídos em código na Sprint 1.0A; isolamento não implementado | [`TENANCY_ASSESSMENT.md`](TENANCY_ASSESSMENT.md), [ADR 003 aceita](adr/003-shared-schema-tenant-boundary.md), [`apps/api/prisma/schema.prisma`](../apps/api/prisma/schema.prisma) | Crítica | Acesso cruzado por consultas, IDs, FK, cache, job, log, JWT, webhook ou ERP e alegação comercial indevida | Aceite da ADR, identidade, segurança, DBA, restore e SLO | Roadmap 1.0A–1.0F concluído; FK/unique compostas, repository/RLS e testes negativos provam isolamento de banco, cache, jobs, logs e integrações | Épico 4 |
| TD-ER-005 | Gestão de sessão sem rotação/revogação comprovada | [`apps/api/src/controllers/authController.ts`](../apps/api/src/controllers/authController.ts), [`apps/api/src/utils/jwt.ts`](../apps/api/src/utils/jwt.ts) | Alta | Refresh token roubado segue válido até expirar | Política de identidade | Política aprovada; rotação, revogação e testes de replay/logout comprovados | Épico 2 |
| TD-ER-006 | Programa LGPD não documentado | [`ENTERPRISE_READINESS.md`](ENTERPRISE_READINESS.md#matriz-por-dimensão) | Crítica | Direitos, retenção e base legal não demonstráveis | Inventário de dados e jurídico | ROPA, bases legais, retenção, DSAR, responsáveis e evidências de execução aprovados | Épico 2 |
| TD-ER-007 | Oferta, onboarding, licenciamento e suporte ausentes da documentação | [`product/README.md`](product/README.md), [`DOCUMENTO_MESTRE.md`](DOCUMENTO_MESTRE.md) | Alta | Comercialização e operação não repetíveis | Segurança, isolamento e owners | Oferta, limites, termos, provisioning, onboarding/offboarding e suporte aprovados/testados | Épico 5 |

## P2 — importante para escala ou qualidade

### Decomposição oficial do TD-ER-004 (Sprint 0.6)

| Subitem | Lacuna | Gate de encerramento |
| --- | --- | --- |
| TD-ER-004A | Parcialmente cumprido: migration aplicada, tenant default preparado, 8 memberships reconciliadas, runtime validado disabled e evidência operacional preservada; adapter ainda não integrado ao runtime | permanece aberto até o adapter/runtime ser integrado sob gate próprio e o critério completo ser revisado; não confundir control plane default-only com Multiempresa |
| TD-ER-004B | Não iniciado: 23 models centrais sem tenant e quatro Communications parciais | backfill reconciliado; tenant obrigatório e FKs/uniques compostas |
| TD-ER-004C | zero repositories e Prisma/raw SQL sem boundary comum | data-access deny-by-default e teste arquitetural sem escape implícito |
| TD-ER-004D | JWT/RBAC, caches, logs, jobs e locks globais | namespace/contexto tenant e testes concorrentes A×B |
| TD-ER-004E | UltraFV3, IA, CNPJ e webhook/WhatsApp sem isolamento integral | credenciais, quota, conta externa, idempotência e auditoria por tenant |
| TD-ER-004F | ausência de prova, rollout e rollback multiempresa | RLS defensiva, restore/carga/IDOR verdes e piloto por coorte aprovado |

Os subitens detalham, mas não duplicam, TD-ER-004. Nenhum está encerrado. TD-ER-004A possui
prova operacional de migration, default, reconciliação, runtime disabled e evidências, mas continua
aberto porque seu critério também exige integração do adapter/runtime. TD-ER-004B continua **não
iniciado**; esta PR não altera models empresariais nem inicia 1.0B.2. TD-ER-004 geral não é encerrado.

| ID | Descrição | Fonte | Severidade | Impacto | Dependências | Critério de encerramento | Sprint sugerida |
|---|---|---|---|---|---|---|---|
| TD-ER-008 | Ausência de suíte E2E browser e acessibilidade verificável | [`.github/workflows/docker-compose-ci.yml`](../.github/workflows/docker-compose-ci.yml), [`manual-test-checklist.md`](manual-test-checklist.md) | Alta | Regressões de jornada, teclado e leitor de tela | Ambiente estável | Jornadas críticas automatizadas, nível WCAG definido e evidência CI por SHA | Épico 3 |
| TD-ER-009 | SLOs e alertas externos não implementados/comprovados | [`dashboard-saude-plataforma.md`](dashboard-saude-plataforma.md) | Alta | Detecção tardia e resposta sem dono | Observabilidade e suporte | SLIs/SLOs, alertas com owner/runbook e exercício comprovado | Épico 3 |
| TD-ER-010 | Capacidade e performance não caracterizadas | [`dashboard-saude-plataforma.md`](dashboard-saude-plataforma.md) | Alta | Saturação e custo imprevisíveis | SLOs e workload | Cenários de carga, metas, resultados, gargalos e limites publicados | Épico 3 |
| TD-ER-011 | Catálogo/versionamento de APIs e integrações ausente | [`erp-ultrafv3-integration-technical.md`](erp-ultrafv3-integration-technical.md), [`communications/secure-omnichannel-foundation.md`](communications/secure-omnichannel-foundation.md) | Alta | Quebras e responsabilidades ambíguas | Arquitetura e owners | Contratos versionados, depreciação, idempotência, quotas e testes de provider documentados | Épico 2 |
| TD-ER-012 | Raw SQL sem inventário/revisão central de risco | Busca em `apps/api/src/services` por `$queryRaw`/`$executeRaw` | Média | Segurança e performance variam por implementação | DBA e padrões de dados | Inventário revisado com parametrização, plano, limites e testes de cada query crítica | Épico 3 |

## P3 — melhoria planejável

| ID | Descrição | Fonte | Severidade | Impacto | Dependências | Critério de encerramento | Sprint sugerida |
|---|---|---|---|---|---|---|---|
| TD-ER-013 | Documentação de arquitetura e produto contém apenas páginas introdutórias | [`architecture/README.md`](architecture/README.md), [`roadmap/README.md`](roadmap/README.md), [`product/README.md`](product/README.md) | Média | Conhecimento concentrado e análise de impacto lenta | Inventário oficial | Mapas atuais de domínio/componentes/ownership e visão de produto vinculados ao mestre | Épico 3 |
| TD-ER-014 | TODO/FIXME sem triagem única | Busca estruturada em `apps/api/src` e `apps/web/src` | Baixa | Dívida pode permanecer invisível ou misturada a texto/dados | Owners por domínio | Ocorrências técnicas confirmadas triadas; falsos positivos descartados e itens válidos rastreados | Épico 6 |

## TD-MT-EXPAND-ROOTS — constraints transitórias após 1.0B.2-A

Os roots da primeira onda possuem ownership nullable, mas uniques empresariais continuam globais, em especial `AppConfig.key`, Product código+classe, metas/territórios por seller e `ErpSyncLock.scope`. A 1.0B.2-D deve migrar data access e medir colisões; a fase constrain posterior substitui constraints somente após backfill e prova A×B. NULL significa registro não migrado e não pode gerar fallback para `tenant-default-v1`.

### Progresso 1.0B.2-B

Plan/dry-run, batches, hashes, quarentena e reconciliação foram implementados com ledger mínimo em
evidência imutável e apply apenas no harness. TD-ER-004B continua aberto: nenhuma linha real mudou;
lock/autoridade operacional seguem para 1.0B.2-C e não há isolamento runtime.

### Progresso 1.0B.2-F

A FK composta de Activity foi comprovada apenas em PostgreSQL descartável. TD-ER-004B permanece aberto: divergências históricas precisam diagnóstico/remediação, `Client.tenantId` segue nullable, o schema Prisma e runtime não receberam a relação, e a política XOR continua ativa.

## TD-ER-005 — integração e descendentes de Agenda/Timeline

Os adapters 1.0B.2-G não estão no runtime. AgendaStop e Activity por Agenda ainda exigem prova própria; acessos em routes, IA, automações, ERP, webhooks, health e scripts permanecem não migrados. Multi-parent segue negado e `tenantId` nullable. Resolver por fluxos, sem inferir tenant de seller ou HTTP.

### TD-TENANCY-READ-PILOT — certificar dataset de preview

**Aberto.** O seed de preview prova `tenantId`/memberships sintéticos desde 1.0B.2-J, mas isso não prova estabilidade produtiva nem encerra o piloto. Manter `TENANT_READ_PILOT_ENABLED=false` fora do preview/testes e exigir evidência A×B isolada.

### Observação prolongada do shadow preview
**Aberto.** O dataset sintético e o gate MATCH estão certificados na 1.0B.2-J, mas estabilidade prolongada ainda não autoriza runtime tenant-aware, backfill ou produção.

### Progresso 1.0B.2-K — observação bounded do shadow

O gate proposto cobre 10 ciclos/40 reads sintéticos, correlação interna, isolamento de logs e rerun com volume reutilizado. TD-TENANCY-READ-PILOT permanece aberto: a prova é curta, não produtiva e ainda `NOT_PROVEN` até checks reais verdes. Rate limit, timeout, atraso/retenção de logs e estabilidade temporal produtiva seguem como dívida; não há autorização de runtime, backfill ou cutover.
# TD-TENANT-DATA-READINESS — evidência produtiva e delegate real pendentes

O contrato 1.0B.2-L e o harness sintético não provam dados produtivos, escala, performance nem completude de um futuro adapter Prisma. Permanecem pendentes autorização formal, delegate read-only revisado, execução controlada, evidência por SHA e decisão humana antes de planejar; backfill produtivo e runtime continuam bloqueados.
# TD-PREFLIGHT-GATED-PLAN — operação produtiva permanece bloqueada

O registry em memória prova replay/concorrência somente no processo de teste. Antes de qualquer planejamento formal ainda são necessários storage/lock distribuído revisado, política de expiração, evidência produtiva autorizada, auditoria imutável e provas de escala. READY sintético não representa produção, e plano dry-run não autoriza apply, DML ou ledger produtivo.
# Pendências após a prova 1.0B.2-N

O head `029fab54d32413d0e94308227c0ae591144b7ee7` passou Preview Deploy 31432019343 e Docker
Compose CI 31432019733/job 93597451158, incluindo o gate PostgreSQL do ledger. A prova técnica está
verde (`PREFLIGHT_PLAN_LEDGER_POSTGRES = PASS`); os itens abaixo são limites produtivos, não falhas
da prova descartável.

- **Ledger produtivo continua bloqueado:** DDL/migration Prisma, adapter, papéis, retenção,
  observabilidade e operação HA não foram desenhados/aprovados.
- **Escala não provada:** faltam volume, contenção, WAL, timeout, pool, restore e crash de host.
- **Auditoria de rejeição:** conflito abortado não pode persistir evento na mesma transação;
  qualquer trilha autônoma futura exige desenho próprio sem payload empresarial.

# Pendências do deploy em duas fases e do repositório (07/10/2026)

Registradas após o primeiro cutover sem rebaseline em `b3a662a` (run `37662560135`). Nenhuma foi
corrigida neste registro.

### TD-DEPLOY-RETENTION-DELETE — retenção real de releases

**Resolvido (04/11/2026), com resíduos abaixo.** `scripts/oci-backups-retention.sh` remove as pastas
`/var/log/gest-o/oci-backups/<commit>/` superadas e, com `--expect-tags=M`, as tags
`gest-o-<role>:*`, `-release` e `-rollback` cuja imagem não é de nada que fica. A proteção é
explícita: imagem em uso (inclusive por container parado), rollback atual, `build.tsv` pendente,
pasta mantida e rebaseline. Ela não depende da recusa do `docker image rm` sem `-f`.

Depois de cada `phase=cutover` saudável, o deploy roda a retenção sozinho, pela chamada
`scripts/production-post-cutover-maintenance.sh`, que nunca falha o deploy e imprime
`DEPLOY_RETENTION=OK|FAILED`. No mesmo passo roda o cache de build com mais de 7 dias. O alerta
acima de 80% está no VPS Drift Detection. Detalhes em [`DEPLOY_GUIDE.md`](DEPLOY_GUIDE.md) ("Disco
da VPS").

**Resíduos:**

- Tags `gest-o-<role>-rebaseline:*`, pastas de rebaseline (`no_release_record`) e
  `/var/log/gest-o/rebaseline/` continuam manuais.
- A biblioteca `production-release-artifact.sh` segue só reportando (`RELEASE_RETENTION=report`).
  Ela é congelada na evidência do cutover e usada pelo `rollback.sh`.
- Imagens que já estavam sem nenhuma tag (dangling) não são tratadas.

### TD-DEPLOY-RELEASE-PIN-LOG — `RELEASE_PIN` duplicado no log do cutover

**Aberto, baixo.** No cutover, `release_pin` roda ao validar a imagem alvo
(`scripts/deploy-production.sh`) e de novo dentro de `release_save`
(`scripts/lib/production-release-artifact.sh`), gerando duas linhas por papel (a segunda com
`state=existing`). O comportamento é idempotente; o ruído atrapalha a leitura da evidência.

### TD-NPM-AUDIT-CRITICAL — vulnerabilidade crítica em dependência

**Aberto.** `npm audit` em 07/10/2026: 17 vulnerabilidades (1 crítica, 7 altas, 9 moderadas).
- **Crítica:** `proxy-addr` 2.0.7, transitiva via `express` 4.22.2 em `apps/api`
  ([GHSA-jqcg-44mw-7w3h](https://github.com/advisories/GHSA-jqcg-44mw-7w3h), IP spoofing via
  IPv6 mapeado em IPv4 em trust subnet).
- **Altas:** `vite` e `tailwindcss` (diretas na web) e as transitivas `braces`, `micromatch`,
  `fast-glob`, `chokidar` e `source-map-js`.
Critério: atualização em PR próprio, com `npm audit` sem críticas e CI verde.

### TD-MAIN-FAILING-TESTS — 4 testes relatados como falhando na `main`

**Aberto, a identificar.** Relatado pelo operador: 4 testes falhando na `main`. Não reproduzido no CI
da `main` em `b3a662a`: Docker Compose CI `37654389601` e Production Deploy Safety `37654389855`
estão verdes, com `# fail 0` em todas as suítes. Identificar quais testes e em que ambiente falham
antes de corrigir.

**CRLF resolvido; restam falhas de ambiente Windows.** O índice já estava todo em LF; o CRLF vinha do
`core.autocrlf=true` do Git for Windows no checkout. O PR `chore/gitattributes-eol-lf` criou o
`.gitattributes` com `eol=lf` (nenhum arquivo precisou ser renormalizado). Em clones locais no Windows
(Git Bash), rodando cada script de `test:production-deploy` e `test:architecture-docs` separadamente:
9 de 13 falhavam antes e 8 de 13 falham depois. Voltou a passar `production-deploy-safety.mjs`. As 8
restantes não são de quebra de linha:

- 7 scripts `.sh` (`production-preflight-mode`, `production-deploy-real-call-graph`,
  `production-env-resolution`, `prepare-canonical-production-env`, `production-build-evidence`,
  `production-release-artifact`, `production-cutover-no-rebuild`): `id -gn` sai com status 1 no Git
  Bash ("cannot find name for group ID"), e o `set -e` encerra o teste.
- `production-rebaseline-safety.mjs`: `mkdir`/`chmod` sem permissão no diretório temporário do Windows.

No CI (Linux) todos passam.

**Decidido: testes de deploy em shell só em Linux/WSL e no CI.** Esses testes verificam dono e
permissões de arquivo no padrão Linux. No Windows nativo (Git Bash) passam 4 de 12 scripts de
`test:production-deploy`, com três causas: `id -gn` não encontra o nome do grupo, `stat -c '%U:%G'`
devolve o grupo como `UNKNOWN` (por isso um fallback para `id -g` não resolveria: o dono esperado não
casaria) e `chmod` falha na pasta temporária. Os testes não foram alterados; a referência é o CI.
Registrado na seção de comandos do `CLAUDE.md`.

### TD-WORKFLOW-SCRIPT-STOP-ELSE — `else` sob `script_stop` no `preview.yml`

**Resolvido.** Os 4 `else` em linha própria do step SSH do `preview.yml` foram reescritos sem
`else`, sem mudar o comportamento de nenhum ramo: a condição vira uma flag avaliada uma vez e dois
`if` sem `else` (site nginx), ou `cmd && X=0 || X="$?"` numa linha seguida de `if` de uma linha
(login, token, `wait`). O `script_stop: true` continua no step. A allowlist de
`scripts/smoke/production-deploy-safety.mjs` foi removida: qualquer `else`/`elif` em linha própria
sob `script_stop` volta a falhar o teste.

Defeito original, o mesmo do VPS Drift Detection (regra em `DEPLOY_GUIDE.md`): quando a condição era
falsa, a checagem que o `drone-ssh` injeta logo depois do `else` encerrava o script com o status não
zero da condição (exit 1 no caso comum), sem executar o ramo. Alcançabilidade antes da correção, só
pela leitura do código (linhas anteriores à correção):

- `cleanup_current_run_on_failure` (trap EXIT, linha ~231, sem nginx anterior): **alcançável** no primeiro preview de uma PR que falha depois de gravar o site nginx; pula a remoção do site, o `nginx -t`/reload e o `rm -rf` do diretório do preview.
- login do shadow proof (linha ~481, `curl` falhou): **alcançável** quando a API não responde (o `curl` sem `-f` só falha por conexão/timeout); pula o marcador de login e o `fail_shadow_proof login`, mas o trap `emergency_shadow_cleanup` ainda faz o rollback do piloto.
- extração do token (linha ~491): **pouco provável**, só com login HTTP 200 sem `accessToken` (regressão de contrato da API); pula `fail_shadow_proof token_extraction`, e o trap ainda faz o rollback.
- `wait` das requisições (linha ~512): **alcançável** quando um `curl` em background falha por conexão/timeout durante os ciclos; pula o registro do exit code e a classificação, e o trap ainda faz o rollback.

### TD-REPO-ROOT-STRAY-FILES — arquivos soltos na raiz

**Removidos da raiz; continuam no histórico.** Os 37 arquivos vazios com nomes de fragmentos de
código (restos de redirecionamento de shell, por exemplo `(`, `void`, `setForm(initialForm)`) e os
dois arquivos com conteúdo, `build-web-log.txt` e `row.status`, que continham identificação de
usuário/host de terminal, foram removidos no PR `chore/remove-root-stray-files`. O `.gitignore`
passou a ignorar `*.log`, `/build-*-log.txt` e `/row.status`. O conteúdo continua acessível no
histórico do git; avaliar tornar o repositório privado.

### TD-BACKUP-UNUSED-CANONICAL-FN — função de backup usada só por teste

**Aberto, baixo.** `backup_validate_canonical_pair_and_freshness`
(`scripts/lib/production-backup-common.sh:18-24`), que exige o par fixo `production.sql.gz`, só é
chamada pelo teste `scripts/smoke/production-backup-canonical-freshness-safety.sh`. Nenhum script,
workflow, `erp-production-recovery.sh` ou o preflight a usa. O comentário da linha 27 ("remains strict
for its existing callers") cita chamadores que não existem mais.

`backup_bind_canonical_pair` **está em uso e deve ficar**: `backup_validate_pair_and_freshness` a
chama (linha 31), e o preparador de backup chama esta em
`scripts/prepare-production-recovery-backup.sh:412` (`PRODUCTION_BACKUP_CANONICAL_PAIR=VALIDATED`
no run `37658861500`).

Critério: remover a função e o comentário em PR futuro, junto com o ajuste do teste, com
`npm run test:production-backup-recovery` e o CI verdes.

### TD-SMOKE-PR18A2-HTTP — `smoke:pr18a2-http` falha com 403

**Resolvido.** O `npm run smoke:pr18a2-http -w @salesforce-pro/api`
(`apps/api/src/scripts/pr18a2HttpRegression.ts`) falhava com `403 !== 200` em
`GET /api/erp/ultrafv3/scheduler/status`. Causa: desde o PR #861 o `authMiddleware` relê o usuário
no banco, e o mock do smoke devolvia só `{ id }`, sem `role` (e sem `email`/`region`). A regra de
permissão da rota não mudou. Corrigido no PR #932, que ajustou o mock do smoke.

### TD-WINDOWS-SHARED-CLEAN-RM — `npm run build` falha no PowerShell

**Aberto, baixo.** No Windows, `npm run build` falha quando chamado pelo PowerShell: o script
`clean` de `packages/shared` usa `rm -rf dist`, e o `cmd.exe` (shell padrão dos scripts npm no
Windows) não tem `rm`. Pelo Git Bash funciona, porque o `rm` está no `PATH`.

### TD-OPPORTUNITY-CLOSE-PATHS — dois caminhos para encerrar oportunidade

**Aberto.** A tela de detalhes (`apps/web/src/pages/OpportunityDetailsPage.tsx`) encerra a
oportunidade por `PUT /opportunities/:id`, e o pipeline (`apps/web/src/pages/OpportunitiesPage.tsx`)
por `PATCH /opportunities/:id/close`. Unificar em um único caminho em PR próprio.

### TD-PRODUCT-SEARCH-MIN-CHARS — busca de produtos a partir de 2 caracteres

**Aberto, decisão atual: manter.** A busca de produtos da oportunidade
(`apps/web/src/pages/OpportunitiesPage.tsx`) só responde a partir de 2 caracteres e busca por
“contém”, então códigos ERP de 1 dígito não são encontrados pelo código.

### TD-PREVIEW-SEED-LEGACY-PRODUCTS — produtos antigos do seed do preview

**Aberto, baixo.** Os 7 produtos antigos do seed do preview (`apps/api/prisma/seedPreview.ts`,
`erpPriceId` “P1001”, filial “01”) nunca aparecem na busca. Remover em ajuste futuro.

### TD-PREVIEW-SEED-LOCAL — seed do preview não roda no compose local

**Aberto, baixo.** Desde o PR #936, o seed do preview exige `DEPLOYMENT_ENV=preview` e não roda mais
no `docker-compose` local (que usa `DEPLOYMENT_ENV=local`).

### TD-CLIENT-SEGMENT-ADDRESS — `segment` do cliente recebe o endereço do ERP

**Aberto.** A sincronização de parceiros do UltraFV3 (`apps/api/src/services/ultraFv3SyncService.ts`)
grava o endereço mapeado no campo `Client.segment`. A busca de clientes (`GET /clients`) também
procura em `segment`. Corrigir o mapeamento (e decidir o que fazer com os valores já gravados) em PR
próprio; não foi alterado no PR da projeção de dados do ERP.

### TD-ERP-PAID-TITLES-STALE — títulos pagos ou ausentes do retorno nunca saem do Client

**Aberto.** A sincronização de `/partnerTitles` (`apps/api/src/services/ultraFv3SyncService.ts`) só
atualiza clientes presentes no retorno do ERP. Um cliente que quitou todos os títulos deixa de vir no
retorno e mantém `partnerTitles`, `openTitlesTotal` e `overdueTitlesTotal` antigos, então o banner de
crédito fica desatualizado. A correção exige saber quando o retorno é um snapshot completo por
vendedor; não foi feita no PR da sincronização financeira por vendedor.

Fase 2 **habilitada** (`PARTNER_TITLE_CLEARING_ENABLED = true` em `ultraFv3SyncService.ts`; regra em
`planPartnerTitleClears`, `ultraFv3FinancialMerge.ts`) após a validação da simulação em produção
(14/10/2026): o cliente fora da carteira do dono saiu como `notInOwnerPortfolio` e os quitados
conferidos no ERP estavam previstos para limpar. A rodada por vendedor grava `partnerTitles` `[]`,
`openTitlesTotal` 0 e `overdueTitlesTotal` 0 só nos clientes planejados (`financialProfile` intacto) e
registra no metrics do ErpSyncRun de `partnerTitles` os clientes limpos (`titleClearing.clearedClients`,
`mode` `"enabled"`), os motivos de bloqueio e `titleClearWritten`. Rollback: reverter o PR que trocou a
flag (volta ao modo simulação). A sincronização com credencial global (`syncPartnerTitles`) continua
sem limpeza.

Retorno completo = envelope do conector (`message` = `"OK"`, `data` em array, sem campo de paginação;
total, se vier, igual ao recebido). Travas: por dono, `returnShrank` quando o número de clientes no
retorno dele cai mais de 50% **e** mais de 5 em relação à rodada bem-sucedida anterior
(`erp.ultrafv3.partnerTitles.sellerCoverage`; sem rodada anterior, valem só as demais condições); por
rodada, teto absoluto de 300 limpezas (`massClearGuard`, bloqueia tudo). O acúmulo de títulos já pagos
não dispara nenhuma das duas.

Carteira do dono na mesma rodada (obrigatória): só limpa se o código do cliente veio no `/partners` do
vendedor dono na mesma rodada, no retorno bruto (antes do filtro `IDN_CLIENTE`). Fora da carteira:
`notInOwnerPortfolio`. `/partners` do dono não rodou, falhou ou teve erro de paginação:
`ownerPortfolioUnproven`. Motivo: na simulação em produção (14/10/2026), um cadastro alterado no ERP
ficou sem vendedor e saiu da carteira do dono. Os títulos em aberto dele deixaram de vir no
`/partnerTitles` de qualquer vendedor, mas no CRM o dono continuou o mesmo (o filtro `IDN_CLIENTE` não
atualiza não-clientes), então o cliente seria limpo por engano. O mesmo vale para um cliente que mude de
carteira ou fique sem vendedor. O botão, o scheduler e a Sincronização Completa passam a carteira do
passo `partners` para o passo `partnerTitles` (`partnerPortfolioRound` em `RunSyncOptions`). Títulos
rodados sem `/partners` na mesma rodada não limpam ninguém. A métrica `titleClearOwnerPortfolios`
registra quantos vendedores tiveram a carteira comprovada na rodada.

Limitação conhecida: o cliente que sai da carteira do dono fica com os títulos antigos (bloqueado, não
limpo) até o dono no CRM ser corrigido ou o cadastro voltar para a carteira dele no ERP.

### TD-ERP-PARTNER-TITLES-NON-SALES — títulos que não são de venda entram no banner de risco

**Resolvido no código, aguardando deploy.** O `/partnerTitles` traz, além das receitas de venda, outros
tipos em `DSCRECEITA` (devoluções de adiantamento a cliente, funcionário e fornecedores, REEMBOLSO,
PRESTAÇÃO DE SERVIÇOS, EMPRÉSTIMO PARTICULAR), que entravam no banner de crédito como dívida do cliente.

Decisão de negócio: só contam como título a receber do cliente `VENDAS`, `VENDA ENTREGA FUTURA` e
`VENDA AMBULANTE`, comparados de forma exata depois de normalizar (maiúsculas, sem acento, espaços
aparados e colapsados; sem prefixo ou "contém"). `DSCRECEITA` ausente ou vazio conta (fail-open). Qualquer
outro tipo preenchido deixa de ser gravado em `partnerTitles` e fica fora de `openTitlesTotal`,
`overdueTitlesTotal`, do atraso calculado pelos títulos, do banner e da tabela da tela.

Regra em `isSalesReceivableTitle` (`ultraFv3FinancialMerge.ts`), aplicada só na gravação, nos dois
caminhos de `ultraFv3SyncService.ts` (todos os vendedores e o legado `syncPartnerTitles`). Busca,
cobertura, completude, `planPartnerTitleClears`, travas e o cache bruto em `appConfig` continuam com o
retorno bruto: cliente que veio só com títulos que não são de venda conta como presente e é gravado com
`[]` e totais 0. Sem filtro na leitura. O Histórico do run de `partnerTitles` registra
`nonSalesTitlesDropped`, `nonSalesTitlesByType` (tipo normalizado → contagem, sem códigos de cliente) e
`titlesWithoutType`.

Dado gravado só se corrige na próxima sincronização de títulos que inclua o cliente. Risco: se o ERP
renomear um tipo de venda, os títulos dele somem do banner sem erro; conferir `nonSalesTitlesByType` no
Histórico. Para reverter: reverter o PR; a sincronização seguinte volta a gravar todos os tipos (sem
migration nem mudança de schema).

### TD-CLIENT-COLLECTION-RULE — cliente em cobrança fora das sugestões de venda

**Resolvido no código, aguardando deploy (decisão da diretoria de 22/10/2026).** Cliente com qualquer título de
venda vencido há mais de 30 dias (dia de Brasília), de qualquer valor, está "em cobrança". A regra fica em
`packages/shared/src/clientCollection.ts` (`COLLECTION_OVERDUE_DAYS`, `isClientInCollection`); os dias são os do
"Maior atraso em aberto" (`buildClientDelayMetrics`), só com títulos `isSalesReceivableTitle`, em
`apps/api/src/services/clientCollection.ts`. Sem coluna nova: lê `partnerTitles` só de quem tem `openTitlesTotal` ou
`overdueTitlesTotal` > 0.

Sai de: prioridades do dia e "Minha IA Comercial", planejamento semanal (e encaixes da Agenda), Assistente
Comercial (prioridades, sem comprar, esfriando, primeira venda, oportunidades por prioridade, ações sugeridas,
audiência de campanha), IA Comercial do gestor, alerta de esfriando e automação de inativos recentes (a simulação
mostra "Em cobrança (fora)"). Sugestão inteligente e resumo do cliente recomendam só apoiar a regularização; a IA
recebe só a situação "Em cobrança". Lista em `/clientes?cobranca=1` e contagem na Central do Dia.

Pendente: a mensagem de WhatsApp do assistente, a inteligência da timeline e a mensagem de venda da oportunidade
ainda usam a abordagem da carteira (podem sugerir reativação para cliente em cobrança). O peso de ler
`partnerTitles` não foi medido em produção; se pesar, a alternativa é gravar o vencimento mais antigo na
sincronização (exige migration e aprovação).

### TD-SYSTEM-TIMELINE-NOTES — registros de sistema viravam "observação recente"

**Resolvido no código, aguardando deploy.** A sincronização UltraFV3 (`createUltraFv3ClientAuditEvent` em
`ultraFv3SyncService.ts`), os saneamentos e a limpeza da carteira gravam auditoria na `TimelineEvent` com
`type=status`, sem oportunidade e com o vendedor dono em `ownerSellerId` (não há autor de sistema). A Sugestão
inteligente pegava o evento mais novo do cliente e mostrava esse texto como "Observação recente". Critério estrutural
em `apps/api/src/services/sellerObservation.ts`: observação do vendedor é só `type=comentario` com oportunidade (o
único formato que o usuário grava). Aplicado na observação da Sugestão inteligente, no contexto do cliente enviado à
IA (inclui a mensagem de WhatsApp do assistente) e no insight da oportunidade. Nada foi apagado no banco. O Resumo
automático do cliente passou a usar a situação oficial da carteira e a mesma recomendação da Sugestão inteligente.

Pendente: a timeline do cliente e a inteligência da timeline continuam mostrando os registros de sistema, porque eles
têm o mesmo formato dos eventos de agenda e visita (`status` sem oportunidade); separar exige marcar a origem do
evento (coluna nova, migration e aprovação). As prioridades do dia ainda leem qualquer evento da oportunidade como
observação. A atividade criada pela automação de inativos (`Contato automático: …`) não tem marcação de origem e
continua entrando como observação no Resumo automático.

### TD-AGENDA-WEEKLY-PLAN-TODAY — planejamento semanal sugeria dias passados e agrupava ligação por cidade

**Resolvido no código, aguardando deploy.** `planningIntelligenceService.ts` sugere só de max(início da semana,
hoje pela data de Brasília) em diante; follow-up e atividade vencidos ficam presos em hoje (antes, na segunda); dias
que já passaram mostram só os compromissos, agrupados pela data de Brasília. Só visita e compromisso presencial
(`roteiro_visita`, `reuniao_presencial`) definem a cidade do dia e só visita busca o dia da mesma cidade; ligação,
WhatsApp, follow-up, proposta e revisão não. Textos da tela do planejamento e da Agenda Inteligente em português
("Sugestão do sistema"/"Sugestão da IA", carga, período, confiança), sem "determinístico", "Fallback" e "Haversine".

Pendente: semana inteira no passado deixa todas as sugestões em `unallocatedPriorities` e a carga aparece como "Carga
alta" (`overloaded`). Prazos de follow-up e atividade continuam com a data UTC (`dateOnly`). A chave dos cards
(`data-clientId`) se repete quando o mesmo cliente tem duas ações no dia (aviso do React). O cabeçalho mostra as datas
em ISO (`2026-10-19`). O aviso fixo "Cache em memória…" segue em `warnings` (não aparece na tela). Proximidade por mapa
fica para outro PR.

### TD-AGENDA-WEEKLY-PLAN-ACTIONS — sugestão do planejamento semanal sem ação

**Resolvido no código, aguardando deploy.** Cada sugestão do planejamento semanal tem "Agendar", "Registrar" e
"Abrir" (`WeeklyCommercialPlan.tsx`, funções em `weeklyPlanActions.ts`). "Agendar" cria o compromisso pela rota que a
Agenda já usa (`POST /agenda/events`) no dia da sugestão, às 9h (manhã ou sem período) ou 14h (tarde) de Brasília;
visita entra como `reuniao_presencial` e o resto como `followup`. "Registrar" abre a Nova atividade em Atividades
(`/atividades?open=create&…`, o mesmo caminho da Agenda) com tipo, cliente, oportunidade, data e "Atividade já
realizada" marcada. "Abrir" vai para a oportunidade ou, sem ela, para o cliente. Gerente e diretor criam no nome do
vendedor do planejamento (`resolveOwnerId`); vendedor só no próprio. Sem migration: o vínculo é cliente + oportunidade
na semana. `planningIntelligenceService.ts` não sugere cliente que já tem compromisso na semana (de segunda a sexta,
inclusive parada de roteiro) ou atividade criada desde segunda, com a mesma oportunidade quando os dois têm uma; a
atividade pendente não esconde a própria sugestão "Concluir atividade".

Pendente: `POST /agenda/events` não confere se o cliente e a oportunidade são do vendedor (já era assim). Não existe
tipo de compromisso "ligação" (`AgendaEventType`), por isso ligação, WhatsApp, proposta e revisão viram `followup`.
Qualquer compromisso ou atividade do cliente na semana, mesmo criado fora do planejamento, tira o cliente das
sugestões. A atividade salva pela tela de Atividades grava o vencimento à meia-noite UTC (21h do dia anterior em
Brasília). Depois de "Agendar", os totais do topo só se atualizam ao recarregar. WhatsApp fica para a integração de
WhatsApp.

### TD-AGENDA-SCHEDULE-DIALOG-TIMEZONE — "Agendar" sem confirmação, horário em UTC e plano só até sexta

**Resolvido no código, aguardando deploy.** "Agendar" abre uma janela com dia, horário (manhã 09:00, tarde 14:00) e
duração da sugestão, editáveis, e só grava em Confirmar. A Agenda Inteligente (`agendaIntelligenceService.ts`) calcula
e mostra os horários no relógio de Brasília (antes 09:00 aparecia 12:00), o que também corrige o horário no Assistente
Comercial (`listDaySchedule`). Só roteiro, parada e reunião presencial contam como visita: follow-up e reunião online
não pedem coordenada nem entram no excesso de visitas. O vendedor vê só a ordem do dia (horário, tipo, cidade e
sobreposição); a análise de rota fica para gerente e diretor. Sem `weekStart` (a Agenda), o planejamento cobre os
próximos 5 dias úteis a partir de hoje, entrando na semana seguinte, com 8 ações e 3 visitas por dia; vencimento no
fim de semana vai para o próximo dia útil. Datas do cabeçalho em `dd/mm`.

Resolvido no código (PR 3 da separação Agenda × Atividades, aguardando deploy): a página da Agenda (`AgendaPage.tsx`:
calendário, lista, formulários `datetime-local`, `formatDayKey`) usava o fuso do aparelho e passou a usar sempre o
horário de Brasília (`lib/brazilDate.ts`). Fora dela, o painel da Agenda Inteligente e o Planejamento semanal não foram
revisados quanto ao fuso.

Pendente: os encaixes da Agenda Inteligente
chamam o planejamento com `weekStart` = dia escolhido, então a "semana" começa nesse dia e pode incluir sábado e
domingo. Compromisso ou atividade desta semana continuam tirando o cliente das sugestões também nos dias da semana
seguinte. Sugestão por proximidade fica para o PR de proximidade.

### TD-ERP-DUE-DATE-ISO-DEPENDENCY — vencimento dos títulos lido com `new Date()` na sincronização

**Aberto, baixo.** Em consulta somente leitura à produção (12/10/2026), 100% dos `DATA_VENCIMENTO`
gravados em `Client.partnerTitles` estavam em ISO com hora (ex.: `2025-12-10T03:00:00.000Z`). O
`isTitleOverdue` da sincronização (`apps/api/src/services/ultraFv3SyncService.ts`), que calcula o
`overdueTitlesTotal` do banner de crédito, e o status "vencido" de cada linha na tela do cliente
(`apps/web/src/pages/ClientDetailsPage.tsx`) usam `new Date(String(DATA_VENCIMENTO))` e dependem
desse formato: `dd/mm/aaaa` seria lido como mês/dia e `dd.mm.aaaa` seria inválido. O atraso em aberto
calculado pela API (`parseErpDueDay` em `clientErpProjection.ts`) já aceita os três formatos. Se o ERP
mudar o formato, trocar os dois pontos acima por `parseErpDueDay`.

### TD-ERP-REFERENCE-SELLER-ALPHABETICAL — vendedor de referência escolhido por ordem alfabética

**Aberto.** Sem credencial global, `resolveReferenceCredentials` (`ultraFv3SyncService.ts`) e o status do
scheduler (`erpSyncScheduler.ts`) usam o primeiro vendedor ativo com Login FV3 em ordem alfabética
para os catálogos. Não há configuração explícita: cadastrar ou desativar um vendedor pode trocar a
credencial usada sem aviso.

### TD-ERP-SYNC-RUN-ORPHAN-RUNNING — ErpSyncRun interrompido fica como `running` para sempre

**Aberto.** Se a API reinicia no meio de uma sincronização (por exemplo, num cutover), o `ErpSyncRun`
em andamento nunca é finalizado e aparece como `running` no Histórico indefinidamente. Isso vale para
a Sincronização Completa (`syncAll`), o botão de todos os vendedores (`sellerPortfolio`), o scheduler
(`automatic`) e os runs por escopo e vendedor. Os locks expiram pelo TTL e liberam novas execuções,
mas o run órfão continua visível e pode confundir a UI e a leitura do Histórico. Não corrigido no PR
da sincronização financeira por vendedor.

### TD-ERP-CREDIT-FIELDS — campos de limite, bloqueio e crédito duvidoso não confirmados

**Aberto.** O `creditAlert` da API (`apps/api/src/services/clientErpProjection.ts`) usa só atraso
médio, maior atraso em aberto, cheques devolvidos e `overdueTitlesTotal`. Os nomes reais dos campos
de limite de crédito, bloqueio e crédito duvidoso no `/financialProfiles` do UltraFV3 não foram
confirmados; incluí-los no alerta e na lista de permitidos só depois de confirmar com o ERP.

### TD-WINDOWS-URL-PATHNAME — scripts que montam caminho com `URL.pathname` falham no Windows

**Aberto, baixo.** `apps/api/src/scripts/commercialAutomationsSmoke.ts` (`smoke:commercial-automations`)
usa `new URL(..., import.meta.url).pathname` e, no Windows nativo, abre `C:\C:\...` (ENOENT). O
`verify-brand-assets` do build do web mostra o mesmo padrão nos avisos (`/C:/...`), sem falhar o
build. Em Linux e no CI funciona. Trocar por `fileURLToPath` em PR próprio.

### TD-ERP-REFERENCE-EMPTY-CACHE-OPEN — revalidação de referências libera o envio com cache vazio

**Aberto.** `assertReferenceCode` (`apps/api/src/services/erpOrderService.ts`) só rejeita forma de
pagamento, condição de recebimento ou operação não liberada quando o cache sincronizado
(`erp.ultrafv3.paymentMethods`, `erp.ultrafv3.receivingConditions`, `erp.ultrafv3.operations`) existe e
tem linhas. Com o cache ausente ou vazio, a revalidação retorna sem bloquear e o pedido segue para o
ERP com o código informado. A listagem da tela fica vazia nesse caso, mas um envio direto pela API passa.
Mantido assim no PR #949; tornar fail-closed em PR próprio.

### TD-ERP-AVERAGE-DELAY-TOLERANCE — média de atraso do ERP até 4 dias não gera aviso de crédito

**Decisão de negócio, registrada.** Vencimento em sábado, domingo ou feriado é liquidado no próximo
dia útil, e o `DIAS_MEDIAATRASO` do ERP fica entre 1 e 4 dias para clientes que pagam em dia. O
`creditAlert` (`buildClientCreditAlert` em `apps/api/src/services/clientErpProjection.ts`) só usa a
média como motivo quando ela passa de `ERP_AVERAGE_DELAY_TOLERANCE_DAYS = 4` (4 não gera; 4,1 e 5
geram). Títulos vencidos, maior atraso em aberto pelos títulos e cheques devolvidos seguem sem
tolerância. A média continua visível no Perfil Financeiro. Para reverter, voltar a constante para `0`
(regra anterior: qualquer média acima de 0 gera atenção) e ajustar o teste de tolerância em
`clientErpProjection.test.ts`.

### TD-PLATFORM-HEALTH-PARENT-RUN — Saúde perdia a execução-pai fora das 100 linhas recentes

**Corrigido na branch `fix/platform-health-parent-run`.** A Saúde da Plataforma lia só as 100 linhas
mais recentes de `ErpSyncRun` e procurava a execução-pai entre elas. Cada rodada grava dezenas de
etapas, então a execução-pai saía da lista e a tela mostrava "Sem registro", "Sem execução-pai" e
`-1` em "Sincronização parada". Agora `loadPlatformHealthRuns` (`platformHealthService.ts`) busca as
execuções-pai direto, pelo mesmo critério de `platformHealthProjection.ts` (`syncAll` manual e
`automatic` do scheduler). "Sincronização parada" conta a partir da última execução-pai com sucesso,
só alerta dentro da janela do scheduler e nunca mostra número negativo. O "Executar agora" passou a gravar `metrics.origin = "run_now"` e não comprova
mais a execução automática na Saúde.

Fica em aberto:
- A Integração ERP (`getErpAutomaticSyncState` em `apps/api/src/jobs/erpSyncScheduler.ts`) ainda conta
  o "Executar agora" como última execução do scheduler.
- Execuções do "Executar agora" gravadas antes desta correção não têm `origin` e continuam contando
  como automáticas até a próxima rodada real do scheduler.

### TD-ERP-OPEN-ORDER-ERRORS — card "Erro" e banner ERP contavam erros já superados

**Corrigido na branch `fix/erp-open-order-errors`.** O card "Erro" da Integração ERP, o banner
"Alerta operacional ERP" e o 207 de `GET /erp/ultrafv3/healthcheck` contavam toda tentativa
`ErpOrderSync` com `status = error`. Um reenvio cria outra tentativa e a antiga fica `error` para
sempre, então o alerta não apagava. Agora contam só oportunidades com erro em aberto: tentativa
`error` sem resolução manual e sem tentativa `sent` criada depois na mesma oportunidade. A regra fica
em `findOpenErpOrderErrorOpportunityIds` (`packages/shared`), e `getErpOrderOperationalSummary`
(`erpOrderOperationalSummary.ts`) também alimenta os cards "Pedidos sincronizados" e "Pedidos com
erro" da Saúde. O total de tentativas com erro aparece como "N no histórico".

Fica em aberto:
- A conferência de status (`syncErpOrderStatuses`) consulta de hora em hora todas as tentativas
  `sent/pending/error` sem resolução manual, sem limite de data. Tentativas recusadas pelo ERP no
  POST nunca são localizadas e somam em `nonCriticalOrderStatusErrors` a cada rodada. (Recusas
  definitivas saem da conferência em TD-ERP-ORDER-STATUS-UNMATCHED-WRITES.)
- `GET /erp/ultrafv3/diagnostics` ainda expõe `errorOrders` (histórico) no nível de cima.

### TD-ERP-ORDER-STATUS-UNMATCHED-WRITES — conferência de status gravava situação sem pedido casado

**Corrigido na branch `fix/order-status-no-unmatched-writes`.** Entre o PR #856 (que passou a usar
`extractOperationalStatus(response)`) e o commit `1d8ce315`, a conferência gravava em
`operationalStatusRaw`/`operationalOrderStatus` a situação do primeiro registro da resposta do
`/orderStatus`, mesmo com outcome `unknown`, e criava evento "situação atualizada" na timeline.
Tentativas `error` recusadas pelo ERP no POST ganharam assim uma situação falsa. Agora:
- só há gravação de situação, `orderStatus`, histórico e timeline com registro do ERP casado e outcome
  diferente de `unknown` (`buildErpOrderStatusReconciliation`). Com `unknown` grava só a conferência;
- tentativa `error` com recusa definitiva no POST não é mais consultada. A de resultado incerto
  (timeout/rede, mesma regra do bloqueio de reenvio) é consultada e casada só pela chave de
  importação (`planErpOrderStatusLookup`);
- recusa confirmada não sobrescreve mais o `erpResponse` original; o resultado fica em
  `lastStatusPayload` e em `syncErrors` (que o bloqueio de reenvio já lia);
- o aviso da rodada separa "não localizado(s) no ERP" de "falha na chamada ao ERP"
  (`orderStatusNotFound`, `orderStatusCallFailures`; `nonCriticalOrderStatusErrors` segue como soma).

Fica em aberto:
- **Limpeza de dados (PR separado, com aprovação):** tentativas `error` que ficaram com situação falsa
  (`operationalStatusRaw`/`operationalOrderStatus`) e os eventos "Pedido ERP …: situação atualizada"
  criados na rodada de 08/09/2026. Esta correção impede novos casos, mas não apaga os antigos.
- **Casamento pelo número em tentativas `sent`:** o ERP aceita `NUM_PEDIDO` repetido e há pedidos
  antigos (antes da sequência 9000xx) com o mesmo número em várias oportunidades.
  `classifyUltraFv3OrderLookup` aceita o primeiro registro com a mesma chave **ou** o mesmo número,
  inclusive dentro da resposta da consulta pela chave. Proposta: dar preferência ao registro com a
  chave de importação. Quando o casamento vier só pelo número, exigir registro único com `PARCEIRO` e
  `VENDEDOR` iguais aos do `payloadSent`. Com mais de um registro ou divergência, outcome `unknown`, sem
  gravar situação.
- **Cliente criado no CRM com código inexistente no ERP:** o POST /orders envia `Client.code` como
  `PARCEIRO` e o ERP recusa por FK. Proposta (PR separado): bloquear o envio com mensagem clara quando
  o código do cliente não existir no cadastro de parceiros do ERP.
- Uma conferência `unknown` grava em `syncErrors` o registro da conferência no lugar da falha original.
  Com isso, uma tentativa `error` por timeout deixa de parecer incerta para o bloqueio de reenvio
  (`isUncertainErpOrderFailure` lê `syncErrors` antes de `erpResponse`), apesar da mensagem
  "reenvio permanece bloqueado". O comportamento já existia e não foi alterado aqui.
- A consulta manual `POST /orders/:id/status-consultation` responde 502 ("falhou") quando o pedido só
  não foi localizado (`errorCount` soma não localizado e falha de chamada).

### TD-DATE-FILTERS-BRASILIA — filtros de período fora do dia de Brasília

**Corrigido na branch `fix/inclusive-brasilia-date-filters` (PR #958).** "De D1 até D2" passou a ser
de D1 00:00 ao fim de D2 em Brasília (UTC-3 fixo) em Oportunidades, Relatórios (encerradas), Pedidos,
Dashboard, scores mensais, consistência, destaques semanais, contagem mensal de atividades, Territórios
e auditoria da Saúde. Instantes usam `brazilDayRange`; data pura gravada como meia-noite UTC
(`proposalDate`, `expectedCloseDate`) usa `calendarDayRange` (`apps/api/src/utils/dateRange.ts`,
`periodFilters.ts`). Na web, mês e dia padrão vêm de `apps/web/src/lib/brazilDate.ts`.

Fica em aberto:
- **`Activity.date`/`Activity.dueDate` têm semântica mista (decisão de negócio):** atividade executada
  grava o instante real; as demais gravam a data escolhida como meia-noite UTC. Nenhum recorte único
  acerta os dois. Afeta `/activities?month`, `/activity-kpis`, `weekly-missions`, `weekly-visits`,
  `weekly-discipline`, `planned-vs-realized`, `discipline-ranking`, a parte de execução do
  `commercial-score` e `getActivityCountByTypeInMonth`. Antes de corrigir, decidir se o campo é dia ou
  instante e normalizar os dados.
- "Atrasada" (`getUtcTodayStart`, também o `now` das prioridades do dia) usa o dia UTC: das 21h à
  meia-noite de Brasília já conta o dia seguinte. No plano comercial de IA (`planningIntelligenceService`)
  a semana padrão já segue o dia de Brasília, mas a distribuição por dia (`dateOnly`) ainda usa o dia UTC.
- Datas padrão de cadastro na web ainda usam `toISOString()` (nova atividade pelo atalho móvel, entrega
  prevista do pedido em `OpportunityDetailsPage`, data de entrada da oportunidade rápida na Agenda).
- Código morto: `getWeekRangeFromStart` (`crudRoutes.ts`) e `startOfDay`/`endOfDay` em
  `conversationalCrmService.ts`.

### TD-ERP-REJECTED-ATTEMPTS-AS-ORDERS — tentativas recusadas pelo ERP contavam como pedido

**Corrigido na branch `fix/orders-exclude-rejected-attempts`.** Pedido válido = tentativa
`ErpOrderSync` aceita pelo ERP (`status = sent`), regra única em `isValidErpOrder` /
`VALID_ERP_ORDER_SYNC_STATUS` (`packages/shared`). Tentativas `error` e `pending` ficam fora de
"Sincronizados" na Integração ERP e na Saúde (`getErpOrderOperationalSummary`) e do ganho efetivo
usado por dashboard, relatórios, metas e oportunidade (`effectiveWonContribution`). Na tela Pedidos e
em "Pedidos do cliente" (`summarizeOrders`), `pending` entra em "Pedidos" e "Valor total" (card
"Aguardando") e `error` fica fora, só no card "Recusados pelo ERP". A tentativa `error` aparece como
"Recusado pelo ERP" com a mensagem curta do erro, sem situação nem quantidades do ERP.

Fica em aberto:
- 5 tentativas `error` em produção ainda guardam situação FINALIZADO falsa no banco (limpeza em PR
  próprio). A tela e os totais já as ignoram.
- `erpClientAuditService` (scripts de auditoria/reparo de cliente) e a contagem de dependências do
  desligamento de vendedor contam todas as tentativas; mantidos de propósito (registros, não pedidos).

### TD-CLIENT-CODE-CRM-TYPED — código do cliente digitado ou importado no CRM

**Corrigido na branch `fix/client-code-erp-only`.** `Client.code` passa a vir só da sincronização
de parceiros do ERP. `POST`/`PUT /clients` recusam `code` com 400 (sem descarte silencioso); o
cadastro de novo cliente não mostra o campo e a edição o mostra só como leitura. A importação de
planilha não grava mais `code` nem `erpUpdatedAt` (o código da planilha só serve para achar cliente
existente). Pedido ERP de cliente sem código responde 422 antes de ler tentativas, criar tentativa ou
reservar número, e os botões "Gerar/Reenviar pedido ERP" ficam desabilitados com a orientação.
Teste: `test:client-code-erp-only` (API e web), fora do CI como os demais testes HTTP de rota.

Fica em aberto:
- Clientes que já têm código digitado ou importado (ver consulta read-only fora do repo): podem
  coincidir com parceiro real do ERP. Revisão e limpeza em PR próprio.
- Cliente criado no CRM sem CPF/CNPJ não é ligado pelo Partner Sync quando o parceiro do ERP tem
  documento: o sync cria outro cliente e o do CRM fica sem código (pedido bloqueado). Proposta:
  documento obrigatório no cadastro do CRM e fluxo de vínculo/fusão para os existentes.
- A importação ainda grava `lastPurchaseDate` e `lastPurchaseValue` da planilha (dados de
  faturamento que o sync não grava hoje); decidir se passam a ser só do ERP.
- `PUT /companies/:id` e `/clients/diagnostics/merge-duplicates` não gravam código novo (o primeiro
  descarta `code` pelo schema; o segundo só marca `__MERGED__` no duplicado arquivado).

### TD-ERP-TABLE2-VARIATION-CATALOG — Tabela 2 sem preço desde 28/09/2026

**Resolvido no código, aguardando deploy.** Desde o `1d7e0e29` (28/09), `resolveErpPriceVariationPercent`
descartava qualquer regra com `PRAZO_MEDIO` preenchido, e todas as regras da Tabela 2 vêm com 999. As 177 linhas
`calculated_from_variation` viraram `absent` e a reconciliação da Camada 2 não voltou a gravá-las. Agora
(`erpPriceVariationPolicy.ts`): prazo médio vazio, 0 ou 999 ou mais = sem restrição, vale no catálogo; prazo menor só
vale no pedido e fica fora. Regra com produto, filial, parceiro, cidade (`CIDADE`/`CODCIDADE`), UF, forma, condição,
grupo fiscal, marca, categoria, credencial ou nível de agrupamento preenchidos continua fora. Vigência por
`DTA_VIGENCIA_INI`/`DTA_VIGENCIA_FIN` (dia de Brasília, último dia incluído; data ilegível descarta a regra).
`ACRESCIMO_PESO` e `OPERADOR` não são lidos. A base passa a ser a Tabela 1 sem filial e sem legacy com a precedência
da busca (`resolveVariationBasePrice`); o zero explícito mais novo de `/prices` bloqueia. A linha derivada `absent`
volta a `available` na próxima sincronização. O log da Camada 2 traz `derivedVariationPricesRestored` e as regras por
situação (`variationRulesCatalog`, `…Restricted`, `…PaymentTerm`, `…OutOfValidity`, `…Invalid`).

Pendente: o preço do pedido não usa a condição de pagamento (o item leva o preço do catálogo e o pedido só envia
`CODCONDREC`), então regra com prazo médio menor que 999 não tem efeito no CRM. O significado de `OPERADOR` nas regras
de variação não está no código; o percentual é aplicado como acréscimo (negativo reduz). Na busca da Tabela 1, um zero
explícito de `/prices` sem tabela não esconde o produto quando há linha positiva do catálogo na Tabela 1 (a Tabela 2
já bloqueia). Há linhas duplicadas por produto (legacy, prices e products sem tabela, e linhas de filial); a limpeza
fica para um script próprio.

### TD-SELLER-DASHBOARD-MY-WEEK — Dashboard do vendedor com rankings em que ele só via a si mesmo

**Resolvido no código, aguardando deploy.** Para o vendedor, os blocos de ranking do Dashboard (Destaques da Semana,
Ranking Disciplina, Score Comercial do Mês, Consistência e Performance da equipe) mostravam só ele, sempre em 1º.
Agora o vendedor vê "Minha semana" (`apps/web/src/lib/sellerWeek.ts`): os números de `/reports/discipline-ranking`
de segunda até hoje contra o mesmo período da semana passada (segunda até o mesmo dia da semana, em dias de
Brasília; na segunda-feira compara só a segunda), sem posição, medalha ou colegas; Carteira e Curva ABC sobem para
logo depois do objetivo do mês. Gerente e diretor sem mudança. As visitas de "Minha semana" são as concluídas pela
data informada (`date`), igual à disciplina: `/reports/discipline-ranking` ganhou `visitsDone` e `visitGoal` (só o
Dashboard usa a rota; os campos novos não mudam nenhuma tela existente).
Conferência no servidor das rotas que o Dashboard chama (`/dashboard/summary`, `/sales-series`, `/portfolio`,
`/activity-kpis`, `/activities`, `/reports/discipline-ranking`, `/weekly-highlights`, `/consistency`,
`/score-monthly`, `/weekly-visits`): todas já filtravam o vendedor; a única sobra era o `rank` do
`/reports/score-monthly`, que deixou de ir para o vendedor. Teste: `test:seller-dashboard-scope` (API) e
`test:seller-week` (web).

Pendente (fora deste PR):
- `/reports/weekly-visits` continua contando visitas concluídas pela data prevista (`dueDate`), semana inteira; a
  disciplina, as metas de atividade e "Minha semana" usam a data informada (`date`). Não mudou porque é a base do
  ranking semanal de visitas (com medalhas) da tela Execução Comercial (`CommercialExecutionReportPage.tsx`): ali,
  uma visita feita em outra semana da prevista ainda conta na semana prevista. As missões semanais
  (`/reports/weekly-missions`, com a meta semanal de visitas) não usam essa rota e já contam pela `date`.
- (Resolvido em “TD-DEAD-CODE-SCREEN-FIXES”: os ramos `vendedor` sem uso no `DashboardPage.tsx` e as condições de "Posição" do Score
  Comercial do Mês.)
- Em desenvolvimento (React StrictMode), o Dashboard pode ficar em "Carregando dashboard..." na primeira carga: o
  primeiro efeito é abortado e o segundo reaproveita a requisição abortada em `dashboardInFlightRef`. Em produção
  não há o efeito duplo. Já era assim antes deste PR.

### TD-DISCIPLINE-AGENDA-PLANNED — disciplina com planejado = executado ou só roteiros

**Resolvido no código, aguardando deploy** (PR 4 da separação Agenda × Atividades). A disciplina semanal usava
planejado = executado; o ranking de disciplina, o score comercial e o planejado × realizado contavam só roteiros
como planejado (1 por roteiro) e qualquer atividade como executada, com taxa acima de 100% e pontualidade sempre 100%.
Agora a regra é única (`packages/shared/src/agendaDiscipline.ts`, carregada por `services/agendaDiscipline.ts`):
planejado = compromissos da Agenda no período (cada parada de roteiro conta 1; roteiro sem paradas conta 1 pelo
status; `vencido` fica fora); concluído = compromisso realizado ou parada realizada; não realizado (com motivo) e
sem conclusão separados; "a fazer" (ainda no futuro) e atividade sem compromisso vinculado ("fora da Agenda") não
entram na taxa. "Não realizado" fica neutro até 20% dos elegíveis do período (`DISCIPLINE_NOT_DONE_NEUTRAL_SHARE`);
o excesso conta contra. Pontual = concluído no mesmo dia planejado (Brasília), pela data informada na atividade
(`date`) ou pelo `checkOutAt` da parada; sem data, o item fica fora da pontualidade. Corte do histórico
(`DISCIPLINE_HISTORY_CUTOFF`, segunda 26/10/2026 00:00 de Brasília): antes dele o "sem conclusão" fica neutro e o
roteiro realizado sem paradas resolvidas conta 1 concluído. Missões, consistência e destaques não mudaram.

Pendente (fora deste PR):
- O fator de volume do ranking de disciplina compara o planejado com a meta **semanal** de visitas mesmo quando o
  período é o mês (`/reports/discipline-ranking`).
- `GET /reports/weekly-discipline` não tem consumidor no web (na lista de rotas sem consumidor de “TD-DEAD-CODE-SCREEN-FIXES”).
- `getCurrentWeekRangeFromBrazilNow` fecha a semana em meia-noite UTC (domingo 21h de Brasília), não em Brasília.
- O motivo de "não realizado" é texto livre: não dá para separar motivo justificável (chuva, estrada) sem categoria.
- Central do Dia: "Followups pendentes" e os alertas leem o `followUpDate` da oportunidade, não os follow-ups da
  Agenda. (A Rotina contando atividades não concluídas e a lista do celular com pendentes antigas foram corrigidas em
  “TD-SELLER-CENTRAL-LEAN”.)
- Os testes `test:agenda-discipline` (API) e `test:central-day-agenda` (web) não rodam no CI.

### TD-CLIENTS-ABC-FILTER — fatias da Curva ABC levavam a um filtro que não existia

**Resolvido no código, aguardando deploy.** As fatias do donut "Curva ABC de clientes (últimos 90 dias)" do
Dashboard abriam `/clientes?classe=A|B|C`, parâmetro que nem a tela nem a API liam. Agora a regra fica numa função
só, usada pelo Dashboard e pela lista: `classifyAbcCurve` (`packages/shared/src/abcCurve.ts`) e `loadClientAbcCurve`
(`apps/api/src/services/clientAbcCurve.ts`). `GET /clients?abc=A|B|C` filtra pela classe e devolve `abcClass` em
cada linha; a tela Clientes tem o filtro "Curva ABC" (lido e gravado em `?abc=`), mostra o selo "Classe X" com o
filtro ativo, e o donut abre `/clientes?abc=X` com o vendedor escolhido (`ownerSellerId`).

Regra (decisões do Giancarlos, 24/10/2026):
- Carteira = dono do cliente (`Client.ownerSellerId`), sem arquivados; faturamento = todos os ganhos efetivos do CRM
  desses clientes (`loadEffectiveWonContributions`: pedido cancelado no ERP zera o ganho), seja quem for o dono da
  oportunidade. Antes, o faturamento vinha pelo dono da oportunidade e entravam clientes arquivados e de outros
  vendedores.
- Janela de 90 dias de Brasília que termina no menor entre hoje e o fim do mês escolhido no Dashboard (antes, o fim
  do mês, mesmo no futuro). A lista usa sempre hoje: com o Dashboard num mês passado, o link abre a classe de hoje.
- Só entra quem faturou mais que zero: 20% / 50% arredondados para cima. Cliente sem compra na janela (ou só com
  ganho cancelado) não tem classe; antes contava em C, então o número de C e o "% Classe A" do Dashboard mudam.
- Empate de valor desempata pelo id do cliente.
- A classe é relativa à carteira do recorte (vendedor: a dele; gestão: todos ou o vendedor filtrado); UF, região,
  tipo, situação e "Em cobrança" só recortam a lista.

Teste: `test:client-abc-filter` (API, dados fictícios) e `test:client-list-filters` (web). Os dois não rodam no CI.

Pendente (fora deste PR):
- Próximo passo: faturamento real do ERP. A curva usa só ganhos do CRM; compras feitas direto no ERP não entram. O
  CRM não tem histórico de vendas do ERP por cliente com data: `partnerTitles` são só parcelas a receber de títulos
  de venda (sem data de emissão; parcela paga sai, venda à vista nunca aparece), `ErpOrderSync` só tem pedidos
  criados no CRM (já contados pela oportunidade) e `financialProfile` só traz a última fatura (`DATA_ULTFATURA`,
  `VALOR_ULTFATURA`), a primeira e o `VALOR_MEDIO`. Precisa de dado novo do ERP (notas ou vendas por cliente com
  data de emissão) e de regra para não contar em dobro o pedido do CRM já faturado.
- O KPI "Classe A • X%" do Dashboard continua dividindo os clientes A pelo total da carteira (com quem não comprou).

### TD-SELLER-CENTRAL-LEAN — Central do Dia do vendedor com blocos repetidos

**Resolvido no código, aguardando deploy** (item 9 da investigação da visão do vendedor). A mesma oportunidade com
follow-up vencido aparecia em até 5 lugares (faixa vermelha, Oportunidades críticas, Alertas Inteligentes,
Prioridades do dia, Followups pendentes), "Minha IA Comercial" repetia a 1ª prioridade e "Followups pendentes"
deixava os atrasados de fora. Agora o vendedor tem um retorno próprio em `HomePage.tsx`, igual no desktop e no
celular: "Comece por aqui", "Minha lista de hoje", "Agenda de hoje" (com as atividades concluídas hoje, decisão do
Giancarlos de 25/10/2026), "Meu ritmo" e "Alertas da carteira". A lista vem de `buildSellerDayList`
(`apps/web/src/lib/sellerDayList.ts`): chave = oportunidade (ou cliente), as 5 primeiras prioridades do dia, as
oportunidades críticas e os follow-ups vencidos e de hoje, em dias de Brasília; cliente em cobrança fica fora (só na
contagem dos alertas); o item de "Comece por aqui" é excluído. Um motivo por item, na ordem follow-up vencido,
follow-up hoje, proposta sem retorno, oportunidade atrasada, esfriando (motivo "Esfriando" da prioridade), prioridade;
a lista segue essa ordem e, no mesmo motivo, a ordem das prioridades do dia. Mostra 8 itens e "Ver todas".

Corrigido para todos os perfis (decisão do Giancarlos de 25/10/2026; o layout da gestão não muda): a Rotina Comercial
do Dia conta só atividades concluídas hoje, e a lista "Atividades do dia" do celular mostra só as concluídas hoje e as
pendentes que vencem hoje (`apps/web/src/lib/centralDayActivities.ts`, dias de Brasília; antes, fuso do aparelho).

Teste: `test:seller-central` (web, dados fictícios). Não roda no CI.

Pendente (fora deste PR):
- (Resolvido em “TD-COOLING-PROPOSALS-FILTERS”: os links de "Clientes esfriando" e "Propostas sem retorno" e a regra
  única da contagem e da etiqueta.)
- O texto "Comece por esta ação" dentro de "Comece por aqui" repete o título; mantido como estava.
- (Resolvido em “TD-DEAD-CODE-SCREEN-FIXES”: a condição do vendedor em volta do Top 3 no desktop da gestão; o bloco continua.)

### TD-COOLING-PROPOSALS-FILTERS — links dos alertas abriam listas mais largas e regras divergentes

**Resolvido no código, aguardando deploy.** "Clientes esfriando" abria todos os ativos e "Propostas sem retorno"
abria todas as propostas abertas; a contagem de propostas (`lastActivityAt || updatedAt || lastContactAt ||
followUpDate`, mais de 7×24h, contando cliente em cobrança) divergia da etiqueta da "Minha lista de hoje" (7 dias ou
mais, sem cobrança) e do `pipelineOfDay` (dia do aparelho). Decisões do Giancarlos de 25/10/2026:

- Esfriando: `GET /clients?status=esfriando` (constante `COOLING_STATUS_FILTER`, `packages/shared/src/portfolioStatus.ts`),
  a regra oficial (`isClientCoolingActive`) no escopo do usuário, sem arquivados e **sem cliente em cobrança**, como o
  alerta (`listPortfolioSegment`). Combina com UF, região, tipo, vendedor e ABC; com "Em cobrança" a lista fica vazia.
  Na tela Clientes, opção "Esfriando" na Situação, lida da URL. O selo continua "Ativo" (esfriando não é 5ª situação).
- Proposta sem retorno: uma função só, `isProposalWithoutResponse` (`packages/shared/src/proposalNoResponse.ts`):
  etapa proposta e último contato (`lastContactAt`; sem ele, `followUpDate`) há **mais de 7 dias de Brasília** (7 não
  entra, 8 entra). Usada pela contagem dos alertas (vendedor e gestão), pela etiqueta da lista, pelo `pipelineOfDay`,
  pelo filtro `actionToday` da tela de Oportunidades e, como corte (`proposalNoResponseCutoff`), pelo filtro
  `GET /opportunities?noResponse=true` (e `/opportunities/summary`). O filtro tira cliente arquivado e cliente em
  cobrança, como a contagem. Na tela de Oportunidades, caixa "Propostas sem retorno" (painel e lista), lida da URL.
- Origem do último contato: ao registrar atividade com oportunidade (`POST /activities`, "Concluir" do compromisso,
  resultado "realizada" da parada de roteiro e contato por WhatsApp), a API leva `Opportunity.lastContactAt` para a
  data da atividade quando ela é mais recente (`advanceOpportunityLastContactInTx`, `updateMany` condicional: nunca
  volta a data).
- Histórico: `apps/api/src/scripts/backfillOpportunityLastContact.ts`, simulação por padrão (transação READ ONLY, só
  contagens) e `--apply --expect=N` (transação serializável, grava só se o total for N). Não foi rodado.

Quem mais lê `lastContactAt`: o score de prioridade ("Sem contato na oportunidade há N dias"), as prioridades do dia,
a timeline inteligente e o "último contato" do Cliente 360 já usam o maior valor entre `lastContactAt` e as
atividades, então não mudam na prática. Mudam: `opportunityInsight` e a mensagem de venda da IA
(`opportunitySalesMessage`, "N dias sem retorno"), que leem só `lastContactAt` e a timeline: a visita de parada de
roteiro (que não grava timeline) passa a contar; e o "Último contato" do painel da oportunidade mostra a data real.

Testes (dados fictícios): `test:cooling-proposals-filters`, `test:backfill-opportunity-last-contact` e
`test:opportunity-last-contact-edit` (API), `test:agenda-activity-split` estendido (API), `test:proposals-no-response`
e `test:opportunity-last-contact` (web). Não rodam no CI.

Pendente (fora deste PR):
- (Resolvido no mesmo PR: o contato por WhatsApp também avança `lastContactAt`; o formulário da oportunidade mostra o
  dia de Brasília, só envia o campo quando o usuário muda o dia, com a hora atual de Brasília
  (`apps/web/src/lib/opportunityLastContact.ts`), e `PUT /opportunities/:id` só avança a data: anterior ou vazia é
  ignorada, e o resto da edição é gravado.)
- Não existe fluxo para gerente ou diretor corrigir o último contato para uma data anterior: hoje ninguém volta a data
  por edição. Se for preciso, criar uma correção explícita (com registro de quem corrigiu).
- A importação de oportunidades (`POST /opportunities/import`, atualização de oportunidade existente) ainda grava o
  `lastContactAt` da planilha e pode voltar a data.
- Segurança, anterior a este PR: `PUT /opportunities/:id` lê e atualiza a oportunidade só pelo id, sem o escopo do
  vendedor (`sellerWhere`) nem do tenant; o `GET` e o `DELETE` filtram. Um vendedor que souber o id edita a
  oportunidade de outro. Corrigir em PR próprio.
- A tela Clientes lê da URL só situação, vendedor, ABC e cobrança; UF, região e tipo não (o link com `uf=` não filtra).
- Tela de Oportunidades: `overdue` e `noResponse` da URL só ligam o filtro; voltar no navegador não o desliga.
- `HomePage.tsx`: os campos `updatedAt` e `lastActivityAt` do tipo `Opportunity` não vêm da API (sem uso agora).
- Com a regra única, o filtro `actionToday` ("Follow-ups vencidos hoje/atrasados") passou de 7 para mais de 7 dias.
- Os testes `test:agenda-activity-split`, `test:portfolio-without-purchase-cooling`, `test:commercial-automations` e
  o `weeklyPlanActions.http.test.ts` (dentro de `test:portfolio-priority-planning`) não rodam no CI; os três últimos já
  falham na `main` no Windows local, sem relação com este PR.

### TD-TERRITORY-CONFIG-TENANT — cidades sem tenant fora da configuração, KML/KMZ com erro de duplicidade e transferência travada

**Resolvido no código, aguardando deploy.** Sintomas em produção (21/10/2026): vendedores com "0 cidades" na
configuração, mas com as cidades no mapa; confirmação do KML/KMZ com `Unique constraint failed on the fields:
(sellerId, state, city)`; município do PR como "não encontrado"; nome do arquivo com acento quebrado; transferência de
vendedor inativo que não finalizava. Causas e decisões do Giancarlos de 25/10/2026:

- `tenantId` vazio: a configuração, a contagem e a prévia filtravam `SellerTerritoryCity` por `tenantId`; o mapa
  (`/territories/coverage`) não. Cadastro manual, lote e "Salvar" (`PUT /territories/config/sellers/:id/cities`)
  gravavam sem `tenantId`. SELECT de 25/10/2026: 344 cidades sem tenant, todas com código IBGE. Agora as rotas gravam
  o `tenantId`, e a leitura (`getTerritoryTenantScope`) inclui as linhas sem tenant **só quando há exatamente um tenant
  ativo**; com mais de um, vale apenas o `tenantId` exato. É uma exceção consciente à regra de TD-MT-EXPAND-ROOTS
  ("NULL não gera fallback"): não há fallback em instalação ambígua e a API não grava nada sozinha.
- Script `apps/api/src/scripts/backfillTerritoryCityTenant.ts`: preenche o `tenantId` das cidades sem tenant com o
  único tenant ativo (recusa se houver zero ou mais de um). Simulação por padrão (transação READ ONLY, só contagens) e
  `--apply --expect=N` (transação serializável, grava só se o total for N; `updateMany` com `tenantId: null`). Não foi
  rodado; na produção a simulação deve mostrar 344.
- Duplicidade: a confirmação montava as chaves do vendedor só com linhas do tenant e comparava por IBGE **ou** nome,
  conforme a linha tivesse código. Agora casa por IBGE ou nome normalizado, pula as já vinculadas (contadas em
  `alreadyLinked`) e usa `createMany` com `skipDuplicates`.
- Catálogo: era baixado em tempo de execução de um GeoJSON público (sem 2 municípios de SC e 1 de MS) e, se a rede
  falhasse, caía para 9 cidades até reiniciar. Agora é a lista do IBGE embutida
  (`apps/api/src/services/territoryOfficialCities.data.ts`, PR 399, SC 295, MS 79). "Irati" estava no catálogo, mas
  existe no PR e em SC e a prévia descartava nomes repetidos. Regra: UF escrita no marcador ("Irati - PR", "Irati/PR",
  "Irati (PR)", "Irati, PR" ou o estado por extenso); senão a UF com mais cidades resolvidas no arquivo; empate fica
  "Ambígua (PR/SC)" com escolha na prévia. Repetidos entre PR, SC e MS: Bandeirantes, Catanduvas, Douradina, Irati,
  Palmeira, Rio Negro, Santa Helena e Turvo.
- Nome do arquivo: o corpo do upload é lido como latin1; o nome agora é decodificado em UTF-8.
- Transferência: a busca de terceiro usava `OR: [{ ibgeCode: city.ibgeCode || undefined }, …]` (sem IBGE, casaria
  qualquer linha da UF); o botão Confirmar ficava desabilitado com qualquer conflito; e o token da prévia cobria todas as
  cidades enquanto a confirmação enviava só as transferíveis. Agora (`planTerritoryTransfer`): cidade que o destino já
  tem é "Já é do destino" e a linha da origem é **retirada (`deleteMany`) só na confirmação** feita por gerente ou
  diretor na tela, na mesma transação, com auditoria na timeline; cidade de terceiro ativo é conflito, fica na origem e
  não bloqueia; as demais mudam de dono na mesma linha, com `tenantId` preenchido. O token cobre as linhas da origem e
  a classificação de cada uma; qualquer mudança entre prévia e confirmação devolve 409 sem aplicar nada.

Testes (dados fictícios): `test:territory-config` (API: catálogo, rotas HTTP com Prisma simulado e índice único,
script e `sellerOffboarding`). Não roda no CI.

Pendente (fora deste PR):
- O mapa da tela Territórios desenha os contornos pelo GeoJSON público (`TerritoriosPage.tsx`): os 3 municípios que
  faltam nele (Balneário Rincão, Pescaria Brava, Paraíso das Águas) ficam sem contorno no mapa.
- `findTerritoryCityLinkedToOtherSeller` e `findExistingTerritoryCityByNormalizedKey` (cadastro manual e edição) e o
  `PUT` de substituição não filtram por tenant; com um único tenant não muda nada.
- A prévia do KML/KMZ continua bloqueando a importação inteira quando há conflito com vendedor ativo.
- Para um nome ambíguo, só dá para escolher candidato livre (ou já vinculado); candidato de outro vendedor aparece
  desabilitado.

### TD-PLANNING-VISIT-PROXIMITY — planejamento semanal agrupava visitas só pelo nome igual da cidade

**Resolvido no código, aguardando deploy.** O planejamento da Agenda colocava no mesmo dia visitas em cidades distantes
(ex.: Francisco Beltrão e Pitanga, 203 km em linha reta). Decisões do Giancarlos de 25/10/2026: dados públicos do IBGE
(sem Google, sem custo); raio ajustável, começando em 70 km em linha reta, medido entre todas as visitas do dia; visita
fora do território agrupada normalmente, com aviso; gerente e diretor alteram o raio; rota por link do Google Maps.

- Conferência dos clientes ativos com o catálogo (SELECT só leitura de 25/10/2026, só UF, cidade e contagem): 2.175
  clientes; 2.116 achados; 25 com "d oeste" sem apóstrofo, resolvidos pela normalização; 24 fora de PR/SC/MS (SP, MG,
  RS), sem coordenada; 10 com UF ou nome a corrigir no ERP (lista abaixo), sem coordenada até a correção.
- Cadastro do ERP a corrigir (não corrigido no CRM; o sistema não adivinha a UF): PR "caarapó" (5), PR "naviraí" (3) e
  PR "sete quedas" (1), municípios do MS; PR "são sebastião" (1), não existe no PR.

Pendente (fora deste PR):

- O centroide é o centro geométrico do município, não a sede; em municípios grandes (principalmente MS) a distância
  real até a cidade pode ser bem diferente.
- Roteiro com várias paradas usa só a cidade do compromisso (ou da primeira parada) no agrupamento e na rota.
- Compromisso da agenda e atividade sem cliente não têm UF: o município é achado pelo nome quando é único em PR/SC/MS ou
  desempatado pelo território; senão fica sem coordenada. Atividade com cidade própria usa a UF do cliente.
- O link da rota é montado na API; depois de "Agendar" para outro dia, a rota do dia de origem só se atualiza ao
  recarregar.
- A chave `planning.visitClusterRadiusKm` é única no `AppConfig` (vale para a empresa toda, não por tenant), como as
  demais configurações.

### TD-CLIENT-ADDRESS-IBGE — UF e cidade do cliente em texto livre (cidades do MS gravadas com UF PR)

**Resolvido no código, aguardando deploy.** Diagnóstico de 25/10/2026 (SELECTs só leitura, sem dados de cliente): 10
clientes ativos com UF PR e cidade de outro estado ou inexistente no PR (Caarapó 5, Naviraí 3, Sete Quedas 1, São
Sebastião 1) — todos criados à mão no CRM, sem código do ERP, sem tenant e fora do `/partners`; 8 deles em 31/05/2026,
sem documento e digitados no formulário de Clientes (UF em texto livre). A sincronização de parceiros não é a causa
(ela grava UF e cidade do ERP quando processa o parceiro). Decisões do Giancarlos de 25/10/2026: catálogo do IBGE do
Brasil inteiro para o cliente (território segue PR/SC/MS); as duas importações validam o par; script com simulação.

- Script: `node dist/scripts/fixManualClientAddress.js` (simulação) e `--apply --expect=N`. Alvo: clientes não
  arquivados, sem código do ERP, com par fora da lista; corrige quando o nome existe numa única UF (esperado: os 9 do MS)
  e preenche o tenant; "São Sebastião" (várias UFs) só no relatório.

Pendente (fora deste PR):

- Clientes sem `tenantId` em produção (SELECT de 25/10/2026, 1 tenant ativo): 1.973 de 5.665 — 71 ativos sem código
  do ERP, 241 arquivados sem código e 1.661 arquivados com código. O script só cuida dos que têm endereço fora da lista.
  Os ativos: ver “TD-CLIENT-TENANT-BACKFILL”.
- A rota `POST /companies` (sem uso pelo web) ainda cria cliente com "Não informado"/"NI"; investigada em
  “TD-DEAD-CODE-SCREEN-FIXES”, remoção a decidir.
- Clientes com código do ERP e endereço fora da lista (ex.: "NI" da sincronização) seguem como o ERP manda.
- (Resolvido em “TD-DEAD-CODE-SCREEN-FIXES”: a edição de cliente mostra "Editar cliente".)
- `routeAuthorization.http.test.ts` já falha na `main` (falta simular `erpOrderSync`), sem relação com este PR.

### TD-CLIENT-TENANT-BACKFILL — clientes ativos sem tenant

**Mergeado (#1000) e rodado em produção:** os 62 clientes ativos sem tenant foram atualizados; SELECT de 28/10/2026:
0 clientes ativos sem tenant, de 2.175 ativos. Levantamento anterior, SELECT de 25/10/2026 (1 tenant ativo, só contagens): 62 clientes
ativos sem `tenantId`, todos sem código do ERP (os 9 do MS já foram corrigidos pelo #999); 8 deles de vendedor
inativo. Nenhum casaria com parceiro do cache do `/partners` pela regra da sincronização (0 trocas de dono, 0
mesclas, 0 ambíguos). Nenhum caminho de produção cria cliente sem tenant depois do #999. Decisões do Giancarlos de
25/10/2026: critério do único tenant ativo (mesmo do #997/#999), auditoria por cliente, só os ativos.

- Script: `node dist/scripts/backfillClientTenant.js` (simulação, transação READ ONLY) e `--apply --expect=N`
  (transação serializável; recusa com zero ou mais de um tenant ativo). Grava só `Client.tenantId` e uma linha em
  `ClientCodeAudit` por cliente (`origin` "Script", `metadata.operation` "tenant_backfill"). Saída só com contagens.
- Efeito para o usuário: listas, carteira, ABC, automações e IA não mudam (não filtram por tenant). Passam a
  funcionar pedido no ERP, transferência de responsável, exclusão de oportunidade, IA da oportunidade e
  edição/exclusão de contato; checagem de duplicados por nome + cidade + UF, importação de clientes e diagnóstico de
  CNPJ duplicado passam a ver esses clientes.

Pendente (fora deste PR):

- 1.902 arquivados sem tenant (241 sem código, 1.661 com código): com tenant, o scheduler passaria a casá-los com o
  `/partners` e a reativar os que o ERP marca como cliente (exceto os da limpeza da carteira). Decidir antes.
- Transferir a carteira dos 8 clientes de vendedor inativo.
- `ensureSmokeBootstrap.ts` e os seeds de preview/teste criam cliente sem tenant (não rodam em produção). No compose
  do CI, o `ensureSeedTenant` preenche o tenant depois do seed; o `seedTestFixture.ts` segue sem tenant (ver
  “TD-SEED-GUARD”).

### TD-AGENDA-NOT-DONE-REASONS — motivo de "Não realizado" em texto livre e resultado da parada fora da fila offline

**Código pronto, aguardando merge.** Decisões do Giancarlos de 26/10/2026: catálogo fixo em
`packages/shared/src/agendaNotDoneReasons.ts`, só validação na aplicação com as colunas atuais (sem migration, sem
mudança no manifesto nem nas gates de schema); mapeamento dos códigos antigos da parada só na leitura (chuva e
estrada → `clima_estrada`; reagendar → "Outro (Precisa reagendar)"); resultado da parada na fila offline com a lista
"Não enviados"; primeiro resultado vale; fila de 72 h, item expirado vai para "Não enviados" com aviso.

- Agenda: `POST /agenda/events/:id/not-done` recebe `reasonCode` (+ `description` em "outro") e grava em
  `notDoneReason` o código ou "outro: descrição". Texto livre (`reason`) não é mais aceito: uma aba antiga do web
  aberta durante o deploy recebe "Escolha o motivo de não ter sido realizado." e precisa recarregar.
- Rota: `PATCH /agenda-events/:stopId/result` aceita só os códigos do catálogo; "outro" exige o resumo. Com resultado já
  gravado, devolve o atual com `applied: false` (antes regravava e criava de novo linha do tempo e próximo passo).
- Fila (`routeStopQueue.ts`): check-in, check-out e resultado por parada, primeira ação de cada tipo vale, envio em
  ordem e parada no primeiro erro de rede. "Não enviados" fica só no aparelho (`localStorage`, por usuário), sem
  prazo, até o vendedor reenviar, corrigir (resultado de parada do roteiro aberto) ou descartar.
- Relatório: `/reports/planned-vs-realized` devolve `notDoneByReason` por vendedor e da equipe; a taxa não muda.

Pendente (fora deste PR):

- (Resolvido em “TD-DEAD-CODE-SCREEN-FIXES”: o modo de execução antigo e o modal de resultado da parada saíram da `AgendaPage.tsx`.)
- O banco não impede código fora do catálogo (validação só na API); um texto livre antigo que comece com
  "<código>: " seria lido como o código.
- (Resolvido em “TD-DEAD-CODE-SCREEN-FIXES”: a linha do tempo da parada não realizada mostra o motivo do catálogo.)
- "Realizada" registrada sem internet não carrega as oportunidades do cliente; se o servidor recusar pela regra do
  próximo passo, o item vai para "Não enviados" e o vendedor corrige no formulário.
- Item de "Não enviados" de outro roteiro só pode ser reenviado ou descartado na tela do roteiro aberto.
- No Windows, `npm run test:*` da API falha no `prisma generate` quando a DLL do Prisma está em uso (EPERM); os testes
  rodam direto com `npx tsx` (o schema não mudou).

### TD-DEAD-CODE-SCREEN-FIXES — código morto na web e pequenos erros de tela

**Resolvido no código, aguardando merge.** Sem mudança de regra de negócio.

- Agenda: saiu o modo de execução antigo do roteiro (`onCheckInStop`, `onCheckOutStop`, o modal "Resultado da
  visita" e o estado que só ele usava). A execução oficial é a `RouteExecutionPage`; as rotas de check-in, check-out
  e resultado da parada continuam.
- Agenda: saíram "Registrar visita" e "Abrir cliente 360" da gaveta do roteiro, desativados para sempre e sem função
  planejada (a parada se registra em Executar roteiro; o roteiro tem vários clientes).
- Dashboard: saíram os ramos `vendedor` de `disciplineRankingVisible`, `consistencyRankingVisible` e
  `monthlyScoreVisible` e as condições do vendedor no Score Comercial do Mês (desde "Minha semana", o vendedor nem
  carrega esses blocos). Na Central do Dia da gestão (desktop), saiu só a condição morta em volta de "Top 3 da semana".
- Cliente: a edição mostra "Editar cliente" e "Atualize os dados do cliente."; o cadastro continua igual
  (`apps/web/src/lib/crudModalHeading.ts`).
- "Servidor indisponível. Verifique conexão." (`apps/web/src/lib/networkError.ts`): só avisa em queda de rede e em
  tempo esgotado. Cancelamento (`isCancel`, `ERR_CANCELED`, sinal abortado) e abort do navegador (`ECONNABORTED`
  com "Request aborted") não avisam. O tempo esgotado usa o mesmo código e é separado pela mensagem do axios.
- Linha do tempo: parada não realizada grava "Compromisso não realizado: Visita em roteiro (...). Motivo: <motivo do
  catálogo>" (antes "Compromisso cancelado", sem motivo). Os registros antigos não são reescritos.

Testes: `apps/web/tests/clientFormTitle.test.ts` e `apps/web/tests/networkError.test.ts` (dados fictícios) e o caso
`stop_timeline_reason` em `agendaActivitySplit.http.test.ts`. Como o CI lista cada script no workflow, os dois
testes novos do web estão encadeados em scripts que o CI já roda (o JSON não aceita comentário):
`test:client-address-label` roda também `clientFormTitle.test.ts`, e `test:route-execution` roda também
`networkError.test.ts`.

`POST /companies` e o "NI" (investigado, nada mudou): `/companies` (GET, POST, PUT, DELETE em `crudRoutes.ts`) é o
alias que sobrou da unificação de Empresas em Clientes (fev/2026). Nenhuma chamada no web nem em scripts; só o
`DELETE /companies/:id` é coberto em `routeAuthorization.http.test.ts`. "NI" é a UF "Não informado": o POST grava
`city: "Não informado"` e `state: "NI"` porque o `companySchema` não tem cidade nem UF. A sincronização do ERP também
grava "NI" quando o parceiro vem sem UF (`ultraFv3SyncService.ts`).

Pendente (fora deste PR): rotas da API sem consumidor no web (busca por uso literal e montado no web, nos scripts e
nos testes, em 26/10/2026). Nenhuma foi removida; a remoção fica para um PR de limpeza da API, com decisão rota por rota.

- Sem consumidor: `GET /reports/weekly-discipline` (só teste), `GET /activities/monthly-counts`,
  `PATCH /activities/:id/done`, `POST /agenda/events/:id/stops`, `PATCH /agenda/events/:id/stops/reorder`,
  `PATCH /users/:id/region`, `GET /users/:id/delete-diagnostics`, `/companies*`, `POST /clients/import/preview` (só
  teste), `POST /clients/import/simulate`, `GET /clients/:id/ai-context`, `GET /knowledge-documents/ai-context`,
  `GET /ai/knowledge-preview`, `GET /ai/status` e `PUT /ai/usage-config` (só teste), `PUT/DELETE /contacts/:id` (o
  web usa `/clients/:id/contacts/:contactId`) e o CRUD de `/cultures` (o web usa `/technical/cultures`).
- Sem consumidor hoje, com uso previsto (não remover): `POST /commercial-automations/run` e
  `GET /commercial-automations/history` (ativação da automação de inativos); `POST /territories/config/cities/bulk`
  e `PUT/DELETE /territories/config/cities/:id` (KMZ e edição de cidades); o CRUD de `/goals` (metas).
- Operação e diagnóstico (curl/docs, sem tela; não dá para afirmar que estão sem uso): `/erp/ultrafv3/diagnostics`,
  `healthcheck`, `price-diagnostics`, `scheduler/status`, `order-debug/:opportunityId`,
  `order-readiness/:opportunityId`, `/erp/investigate`, `POST /erp-sync/automatic/run-now`,
  `/erp-orders/preflight`, `protocol-test` e `zero-num-pedido-dry-run`, `/opportunities/:id/erp/payload-audit`,
  `debug-payload` e `last-order-error`, `/erp-integration/salesmen-diagnostic`, `/clients/diagnostics/*`,
  `POST /erp/ultrafv3/sync/partners/by-user/:userId` e os GETs de leitura do `ultraFv3Routes.ts` (`health`,
  `products`, `partners`, `price-variations`, `prices`, `order-status`).

### TD-CLIENT-ESTIMATED-VALUE — "valor estimado do cliente" é aproximação

**Em uso no planejamento da Agenda (aguardando deploy).** O CRM não tem compras do ERP por cliente com data (ver
TD-CLIENTS-ABC-FILTER). Decisão do Giancarlos de 27/10/2026: até o ERP enviar notas ou vendas por cliente, o planejamento
usa o "valor estimado do cliente" (`apps/api/src/services/clientEstimatedValue.ts`), o maior entre:

- (a) os ganhos efetivos do CRM nos 365 dias de Brasília até hoje, na mesma base da Curva ABC (pedido cancelado no ERP
  zera o ganho; qualquer dono da oportunidade);
- (b) o `VALOR_ULTFATURA` do `financialProfile`, só quando o `DATA_ULTFATURA` cai nos mesmos 365 dias (senão 0).

Na tela e no código o nome é "valor estimado do cliente", nunca faturamento nem valor comprado. A distribuição foi
conferida com um SELECT só de leitura (contagens e valores agregados) antes de definir as faixas.

Pendente: quando o ERP enviar notas ou vendas por cliente com data de emissão, trocar a base pelo faturamento real dos
12 meses (com regra para não contar em dobro o pedido do CRM já faturado) e rever as faixas.

### TD-PLANNING-VISIT-SUGGESTIONS — planejamento semanal sem visitas depois da separação Agenda × Atividades

**Resolvido no código, aguardando deploy.** Depois de #987–#989 o planejamento só gerava visita a partir de atividade
pendente de visita, que não existe mais: vendedores recebiam 0 visitas (havia vendedor com 30 ações e 0 visitas).
Regra da diretoria de 26/10/2026, decisões do Giancarlos de 27/10/2026:

- Última visita = último check-out de parada de roteiro ou última atividade presencial realizada (`visita`,
  `visita_tecnica`, `reuniao_presencial`) do cliente, de qualquer vendedor (`clientLastVisit.ts`).
- Visita sugerida para cliente não arquivado: valor estimado do cliente a partir da faixa 1 e mais de 45 dias sem
  visita; a partir da faixa 2 e mais de 90 dias; esfriando a partir da faixa 2 (visita no lugar da ligação de
  reativação); oportunidade em negociação a partir do valor configurado (visita no lugar de ligação ou revisão).
  Proposta continua proposta, follow-up vencido continua follow-up, inativo recente continua ligação. Atividade
  pendente de visita antiga continua gerando visita.
- Faixas em `AppConfig` (`planning.visitTier1MinEstimatedValue` = 20.000, `planning.visitTier2MinEstimatedValue` =
  5.000, `planning.visitOpportunityMinValue` = 20.000), editáveis por gerente e diretor na Disciplina Semanal, junto
  do raio. A API recusa faixa 2 maior ou igual à faixa 1.
- Ordem do plano: follow-ups vencidos, propostas e atividades pendentes sempre entram; depois as visitas, até 3 por dia
  aberto; depois ligações, revisões e reativações pelo score, até 30 ações.
- Paradas de roteiro contam no limite de 3 visitas por dia (roteiro sem parada conta 1) e no contador de visitas da
  carga, que soma as sugeridas e as já marcadas na Agenda.

Testes (dados fictícios): `planningVisitSuggestions.test.ts`, `clientEstimatedValue.test.ts` e
`planningVisitRules.http.test.ts`, encadeados em `test:agenda-activity-split` (o CI roda) e em
`test:portfolio-priority-planning`.

Pendente (fora deste PR):

- ~~`AgendaStop` não tem índice em `clientId`~~ **Resolvido no código em 03/11/2026, aguardando merge e apply:**
  migration `20261103120000_opportunity_origin_agenda_stop_client_index` cria
  `AgendaStop_clientId_checkOutAt_idx` em `AgendaStop("clientId", "checkOutAt")` (`@@index([clientId, checkOutAt])`),
  que serve o `groupBy` da última visita. Ordem de deploy em `DEPLOY_GUIDE.md`.
- As chaves das faixas são únicas no `AppConfig` (empresa toda, não por tenant), como o raio.

Territórios Comerciais (no mesmo PR): a tela abria no primeiro vendedor por nome, mesmo inativo; o aviso "transferência
necessária" aparecia para inativo com 0 cidades; e o diretor via "Seu perfil permite apenas visualizar" num vendedor
inativo. Agora a tela abre no primeiro ativo, o aviso só aparece com cidades e o texto diz o caso real (inativo: só
transferência, ou sem cidades). Diretor e gerente continuam editando vendedor ativo (`territoryConfig.http.test.ts`,
`territorySellerSelection.test.ts`).

Pendente (fora deste PR): a API aceita `PUT /territories/config/sellers/:sellerId/cities` (e as demais rotas de edição
de cidades) para vendedor inativo; só a tela bloqueia. Não alterado.

### TD-WRITE-CLIENT-SCOPE — rotas de escrita aceitam cliente fora da carteira

Mergeado (#1006) em 28/10/2026: `POST /opportunities` e a troca de `clientId` em
`PUT /opportunities/:id` buscam o cliente com `sellerWhere` somado ao tenant (`resolveRequestTenantId`), para todos
os perfis. Fora do escopo ou inexistente: 403 "Cliente fora da sua carteira." sem revelar se o cliente existe;
arquivado no escopo: 409 com a mensagem atual. O `PUT` também passou a buscar a oportunidade com `sellerWhere` +
tenant (fora do escopo: 404 "Oportunidade não encontrada"); antes buscava só pelo id e o vendedor editava a
oportunidade de outro. Vendedor continua sem poder trocar o dono (403). Teste com dados fictícios em
`routeAuthorization.http.test.ts` (o CI roda).

Escopo hoje: `sellerWhere` (`apps/api/src/utils/access.ts`) restringe o vendedor à própria carteira; gerente e diretor
veem todo o tenant (`?sellerId=` só filtra). Não existe escopo regional de gerente: o campo `User.region` não entra em
nenhuma regra de acesso.

Demais rotas de escrita — resolvido no código em 28/10/2026, aguardando merge. Mesma regra e o mesmo helper
(`findOpportunityClientInScope`); arquivado no escopo mantém a resposta atual de cada rota. Oportunidade no escopo =
`sellerWhere` + tenant do cliente dela; compromisso no escopo = vendedor só os próprios + vínculo ativo do vendedor do
compromisso com o tenant (o `AgendaEvent` não recebe `tenantId`, ver abaixo). Testes com dados fictícios em
`routeAuthorization.http.test.ts`; `weeklyPlanActions` e `agendaActivitySplit` ajustados só no necessário.

| Rota | Agora |
|---|---|
| `POST /contacts` | Cliente no escopo (403); arquivado segue aceito. |
| `POST /activities` | Sem oportunidade: cliente no escopo (403). Com oportunidade do usuário: vale o cliente dela, mesmo de outra carteira; cliente diferente segue 400. Oportunidade fora: 404 "Oportunidade não encontrada"; compromisso fora: 404 "Evento da agenda não encontrado.". |
| `PUT /activities/:id` | `clientId` (403), `opportunityId` e `agendaEventId` (404) conferidos só quando mudam; reenviar o mesmo valor segue como antes. |
| `POST /agenda` e `/agenda/events` | Cliente do compromisso e de cada parada no escopo (403), exceto o cliente da oportunidade do usuário; oportunidade fora: 404. Cliente fora é conferido antes da oportunidade. |
| `POST /agenda/events/:id/stops` | Cliente da parada no escopo (403). |
| `PATCH /agenda/:id` e `/agenda/events/:id` | `opportunityId` conferido só quando muda (404). |
| `GET/POST/PUT/DELETE /opportunities/:id/items*` | Oportunidade com `sellerWhere` + tenant (404). |
| `POST /events` | Oportunidade com `sellerWhere` + tenant (404). |
| `POST`/`PUT`/`DELETE /clients/:id/contacts*` | Somam o tenant à conferência existente (404). |
| `POST /opportunities` com `ownerSellerId` (gerente/diretor) | Responsável precisa ser vendedor ativo com vínculo ativo no tenant; senão 409 "O responsável deve ser um vendedor ativo.". Vendedor segue sempre como responsável. |

Por que a oportunidade libera o cliente: o planejamento sugere oportunidades e atividades pendentes do vendedor cujo
cliente pode ser de outra carteira (`planningIntelligenceService`, `relatedClientIds`); "Agendar" e "Registrar" dessas
sugestões continuam funcionando quando há oportunidade. Atividade pendente sem oportunidade em cliente de outra
carteira passa a receber 403 ao registrar. Cliente arquivado sem tenant (só arquivados restam sem tenant) fica fora do
escopo: 403 onde antes era aceito.

Efeito aceito (levantamento em produção de 28/10/2026): 36 oportunidades encerradas (14 ganho, 22 perdido) estão em
clientes arquivados sem tenant. Com a conferência do tenant, os itens (`/opportunities/:id/items*`) e o comentário
(`POST /events`) dessas oportunidades passam a responder 404. Decisão: aceitar, sem mudança de código. Resolve-se junto
com a decisão sobre os 1.902 clientes arquivados sem tenant (“TD-CLIENT-TENANT-BACKFILL”).

Sem efeito na fila offline da Rota (check-in, check-out e resultado da parada não mudaram). O rascunho de visita salva
pelo `POST /activities`: num 403 a tela mostra a mensagem e mantém o rascunho.

Pendente, não alterado:

- `AgendaEvent.tenantId` existe no schema, mas nenhuma rota o preenche na criação; por isso o tenant do compromisso
  vem do vínculo do vendedor.
- `GET /opportunities/seller-options` lista os vendedores ativos de todos os tenants para gerente e diretor.
- `GET /agenda` (e `/agenda/events`) e `PATCH /agenda/:id` de gerente e diretor não filtram tenant: buscam o
  compromisso só pelo id ou pelo período.
- `POST /assistant-whatsapp/contact` confere `sellerWhere` + `isArchived: false`, sem tenant.

### TD-SEED-GUARD — `prisma/seed.js` apaga dados e não tem trava própria

`apps/api/prisma/seed.js` começa com `deleteMany` em paradas, compromissos, metas, territórios, vendas, atividades,
oportunidades, contatos e clientes. O bootstrap só o chama com `DATABASE_SCHEMA_MODE=ephemeral-push` e
`SEED_ON_BOOTSTRAP=true` (só o compose do CI); em produção os dois são literais (`external` e `"false"`). Mas a
imagem de produção contém `prisma/` e o `tsx`, então dava para rodar o seed à mão dentro do container.

Resolvido no código em 28/10/2026, aguardando merge: o script `prisma:seed` do `apps/api/package.json` recusa com
erro antes de chamar o `seed.js` quando `DATABASE_SCHEMA_MODE` não é `ephemeral-push` (ausente também recusa). O
compose do CI ganhou um tenant fictício depois do seed (`apps/api/src/scripts/ensureSeedTenant.ts`, idempotente, só
em `ephemeral-push`): vincula os usuários do seed e preenche o tenant dos clientes sem tenant. O
`production-deploy-safety` confere as duas coisas lendo os arquivos.

Pendente:

- ~~(a) Trava dentro do próprio `seed.js`~~ **Resolvido no código em 03/11/2026, aguardando merge** (no PR da
  migration `20261103120000_opportunity_origin_agenda_stop_client_index`, que já exige evidência de schema nova): o
  `seed.js` começa recusando com erro quando `DATABASE_SCHEMA_MODE` não é `ephemeral-push`, antes de qualquer import,
  do `PrismaClient` e do primeiro `deleteMany`; os imports viraram `await import(...)` depois da trava (imports
  estáticos rodariam antes dela). A trava do `package.json` continua. O `production-deploy-safety` (CI) confere lendo o
  arquivo, sem executar o seed.
- ~~(b) `tsx prisma/seed.js` chamado direto continua sem trava~~ Resolvido junto com o (a).
- (c) `apps/api/prisma/seedTestFixture.ts` cria cliente sem tenant; rotas que exigem tenant recusam esses dados.

### TD-OPPORTUNITY-VOICE-DRAFT — oportunidade por voz no Assistente Comercial

Fase 1 (interpretação), mergeada no #1008 em 28/10/2026: `POST /ai/crm-assistant/opportunity-draft/parse` recebe
`{ text }` e devolve o rascunho sem gravar nada (`opportunityDraftService.ts`, leitura da frase em
`opportunityDraftParser.ts`). Regras decididas pela diretoria em 28/10/2026:

- Cliente: até 5 candidatos da carteira (`sellerWhere` + tenant, sem arquivados), por palavras do nome/fantasia e pela
  cidade; o vendedor sempre escolhe. Responsável: vendedor = ele mesmo; gerente/diretor = dono do cliente escolhido,
  devolvido em cada candidato; dono que não é vendedor ativo com vínculo no tenant deixa o responsável pendente.
- Produto: até 5 candidatos ativos, sincronizados e com preço válido na tabela escolhida (mesma regra de
  `/products/search`), pontuados por palavras em `name`, `className` e `brand` e por `PESO_PRODUTO` = kg falado.
- Preço: cadastrado = `calculateOpportunityPriceForTable`; informado = diferença em %, sem bloquear (não há regra de
  desconto, ver abaixo). Probabilidade: não existe padrão por etapa no sistema; usa 20/50/70 (prospecção, negociação,
  proposta). Etapa ganho/perdido é recusada com aviso.
- Datas: entrada hoje (Brasília), retorno hoje + 3 dias (fim de semana vai para a segunda) ou a data citada na
  observação ("sugerida pela IA"; dia da semana é sempre o próximo; data passada é ignorada com aviso), fechamento
  hoje + 30.
- IA (fluxo `opportunity-draft`, 12 s, cota diária de quem pediu, filtro de dados atual): só quando falta o cliente,
  quando a frase fala de sacas/quilos/dinheiro que as regras não leram, ou para uma data da observação que as regras
  não entendem. Recebe só a frase (até 300 caracteres) ou só a observação; resposta validada com Zod; preenche só o
  que as regras não acharam. Sem `isMalicious` nesta rota.
- `loadOpportunityPriceRules` e `isSynchronizedProduct` saíram do `crudRoutes.ts` sem mudança, para
  `services/opportunityPriceRules.ts`.
- Testes com dados fictícios: `opportunityDraftParser.test.ts` e `opportunityDraft.http.test.ts`, encadeados em
  `test:crm-assistant-today` (o CI já roda) e em `test:opportunity-draft`.

Fase 2 (rascunho e confirmação), mergeada no #1009 em 28/10/2026: bloco "Nova oportunidade por frase" no Assistente
Comercial (`OpportunityDraftSection.tsx`, `OpportunityDraftCard.tsx`; regras em `lib/opportunityDraft.ts`, guarda em
`lib/opportunityDraftStore.ts`). Decisões da diretoria em 28/10/2026:

- Cartão sem nada pré-escolhido: cliente entre os candidatos ou pela busca da carteira (`ClientSelect`); produto entre
  os candidatos ou pela busca manual (`/products/search` na tabela do rascunho, preço da própria busca). Tabela só
  leitura; "Interpretar de novo" reabre a frase e refaz as escolhas do cartão.
- Responsável: vendedor = ele mesmo (não manda `ownerSellerId`); gerente/diretor = dono do candidato, editável entre
  `/opportunities/seller-options`. Trocar a etapa volta a probabilidade para 20/50/70, salvo se já foi editada.
- Sem item, o valor é obrigatório. Retorno → `followUpDate`/`expectedReturnDate`; fechamento → `expectedCloseDate`.
  Item sem desconto e sempre no preço do ERP (o preço falado é ignorado com o aviso `price_ignored`; ver
  TD-COMMERCIAL-POLICY). Pendências recalculadas na
  tela; "Criar oportunidade" só habilita sem elas.
- Confirmação: `POST /opportunities` uma vez só (o id fica no rascunho) e `POST /opportunities/:id/items` por item; item
  que falha fica pendente, os gravados travam, e "Tentar de novo" só reenvia os pendentes. 403/409 mostram a mensagem
  da API e o rascunho continua.
- Rascunhos no aparelho por usuário (até 20), salvos ao interpretar e a cada edição, try/catch em tudo; validade de 7
  dias desde a interpretação; vencido fica na lista para descartar ou refazer; não são apagados no logout.
- Testes com dados fictícios em `apps/web/tests/opportunityDraft.test.ts`, encadeado em `test:crm-assistant-evidence`
  (o CI já roda) e em `test:opportunity-draft`.

Voz 2.1 (robustez do ditado; resolvido no código em 29/10/2026, aguardando merge), depois do teste real no celular com o
ditado do teclado. Decisões da diretoria em 29/10/2026:

- Números por extenso viram dígitos só junto de unidade (sacas, sacos, kg, quilo/quilos, reais) ou depois de
  "preço"/"valor": dez, vinte, cinquenta, cem/cento, duzentas…, mil, com "e" ("cento e vinte"). "sem"/"cem" logo antes de
  "sacas"/"sacos" = 100. Fora disso não converte, para não mexer em nomes ("Dois Irmãos"). Só o trecho antes da
  observação é convertido.
- Dentro do trecho do produto saem kg, "N sacas", preço e palavras de etapa; o resto é o nome falado.
- Etapa em qualquer posição, sem a palavra "etapa": prospecção (prospect…), negociação (negociando, em negociação),
  proposta (orçamento, cotação). Ganho/perdido só depois de "etapa" ("preço fechado" não é etapa).
- Cliente sem a palavra "cliente": o nome dito no começo, antes da primeira palavra-chave (se não falar de dinheiro).
  "Nome, Cidade" separa pela vírgula; sem vírgula, as últimas 1–3 palavras que forem um município do catálogo IBGE
  (`brazilMunicipalities.ts`, qualquer UF) viram a cidade, e essas palavras também contam como nome na busca ("Fazenda
  Santa Maria"). Só uma cidade: cliente pendente. O vendedor continua escolhendo sempre.
- Produto aproximado: busca pelas 3 primeiras letras de cada palavra dita, até 1000 produtos, só os válidos na tabela;
  palavras genéricas ("sem", "semente", "sementes", "de", "da", "do") ficam fora do filtro e da pontuação, dos dois
  lados (o catálogo começa os nomes com "SEM ");
  pontuação em memória em `name`, `className` e `brand` (igual 3; prefixo comum de 4+ letras ou uma palavra começando a
  outra 2; prefixo de 3 letras 1; "espinha" de consoantes, como "sides"/"seed", 1; 1–2 letras trocadas 1) e kg igual
  +4; até 5 candidatos. Nenhum: tenta só pelo kg dito (`className`/`name` com "NKG" ou `PESO_PRODUTO`), na mesma tabela.
- Título: a API manda "Nova oportunidade – <cliente falado>" (ou "Nova oportunidade"); a tela refaz com "<produto do 1º
  item escolhido> – <cliente escolhido>" a cada escolha, até o vendedor editar o título à mão.
- Cliente não encontrado: o aviso termina com "Comece com 'Cliente <nome>, <cidade>'.".
- Testes com a frase de teste (nome de cliente trocado por um fictício) e variações, sobre o banco simulado:
  `opportunityDraftParser.test.ts` e `opportunityDraft.http.test.ts`.

#### UX no celular (voz 2.1)

- Campo da frase com a frase-modelo "Cliente Agro Exemplo, Toledo. Etapa proposta. Tabela revenda. Produto Marandu Vital
  Seed 10 quilos, 100 sacas, preço cadastrado. Observação: retornar sexta." e a dica "Pode usar o microfone do teclado.".
- O bloco começa recolhido: o botão "Nova oportunidade por frase (N para confirmar)" abre; não empurra o chat.
- Cabeçalho do Assistente: ícone pequeno ao lado do título no celular, descrição com a largura toda.
- Menos cartões aninhados e menos padding no celular: itens separados por linha, não por cartão; "Remover" e "Buscar"
  não encolhem; a busca de produto usa grade com o botão sempre inteiro; quantidade e preço empilham; datas com a
  largura toda (`appearance-none` no iPhone). Conferido em 320 e 375 px sem rolagem lateral.
- Barra de pergunta do Assistente acima da barra de ações rápidas (antes ficava por baixo dela, coberta); o fim da página
  mantém o espaço das duas. Agenda: o botão "+ Nova agenda" também sobe acima da barra de ações rápidas. As outras telas
  usam o espaço que o `AppLayout` já reserva para a barra; não havia outro elemento fixo por cima dela.
- "Para confirmar": "Continuar" no lugar de "Abrir"; vencido mantém "Refazer" e "Descartar".
- Contrato pelo código-fonte em `apps/web/tests/assistantMobileLayout.test.ts`, encadeado em
  `test:crm-assistant-evidence`.
- Microfone adiado (29/10/2026): o Web Speech API (`SpeechRecognition`) é limitado no iPhone e ausente no Firefox, e o
  ditado do teclado funciona em todos os aparelhos. O campo de texto com o microfone do teclado fica como caminho
  único por enquanto.

Pendente:

- (a) Microfone próprio pelo Web Speech API: adiado (ver "Microfone adiado" acima).
- (b) Limite de desconto por perfil: resolvido em TD-COMMERCIAL-POLICY (preço sempre do ERP, desconto só em %
  limitado por perfil; o rascunho não usa mais preço falado). `Product.minPrice` continua sem uso como regra (a
  sincronização preenche com o próprio preço quando o ERP não manda `PRECO_MINIMO`).
- (c) Busca de produto sem tenant: `/products/search` e o rascunho não filtram `Product.tenantId` (nulo em parte do
  catálogo). Não alterado.
- (d) Número por extenso longe de unidade e de "preço"/"valor" não é lido (de propósito, por causa dos nomes). Cada
  produto precisa da palavra "produto"; "valor" depois de um produto é o valor da oportunidade (com produtos, é ignorado
  com aviso), não o preço.
- (e) Data com mês e sem ano fica no ano corrente: "dia 5 de janeiro" dito em dezembro volta como data passada.
- (f) Sem nenhuma palavra de etapa, fica prospecção. Tabela 2 usa o preço sem filial, como a busca de produtos.
- (g) Os testes novos rodam dentro do passo `test:crm-assistant-today` do CI; um passo próprio
  (`test:opportunity-draft`) exige mudar `.github/workflows`.
- (h) Busca aproximada de produto: o prefixo de 3 letras traz candidatos fracos ("maru" ~ "marca", no fim da lista).
  Prefixo comum no catálogo: medido em produção em 29/10/2026, 550 produtos ativos, 177 com nome começando por "SEM ".
  Tratado no #1010: "sem", "semente", "sementes", "de", "da" e "do" saem do filtro prévio e da pontuação (só com
  palavras genéricas, vai direto ao kg), e o limite do filtro subiu de 500 para 1000, acima do catálogo inteiro. Se o
  catálogo passar de 1000 produtos ativos, o filtro volta a cortar sem ordem definida: ordenar a busca ou subir o
  limite.
- (i) Cidade deduzida pelo nome do município não usa a UF (Toledo existe no PR e em MG); só o nome pesa na pontuação.
- (j) Resolvido no PR 2 da série de UX no celular: `--mobile-action-bar-height` passou de 6rem para 5.3125rem (85 px,
  a altura real da barra: 8 + 64 + 12 + 1 px; a área segura soma à parte). Vale para a barra de pergunta do Assistente,
  o botão da Agenda e o espaço no fim das páginas.

#### UX no celular: Oportunidades, Pedidos, Títulos, Integração ERP e Territórios (série de 3 PRs)

Mesmo padrão do Assistente (nada passa da borda, sem rolagem lateral, toque de 44 px). No celular, listas viram
cartões e os filtros ficam no botão "Filtros (N)"; o desktop continua como estava. Sem mudança de regra nem de API.

Causa das tabelas espremidas: `.crm-page-shell :where(p, h1, h2, h3, h4, dd, td, th) { overflow-wrap: anywhere }`
(`apps/web/src/index.css`) deixa as células encolherem até uma letra por linha (medido em 360 px: histórico da
Integração ERP com 2.413 px de altura para 8 linhas). A regra global não foi mexida (vale para todas as tabelas); cada
tela troca a tabela por cartões no celular.

- PR 1, Oportunidades (feito):
  - Lista: abaixo de 641 px (classes `opportunity-mobile-only`/`opportunity-desktop-only` já existentes), cartões com
    cliente, título, etapa, valor, retorno previsto, risco, status de retorno e "Cliente em cobrança"; o vendedor
    aparece só para diretor/gerente. Ação principal "Detalhes"; Editar, Transferir responsável, Gerar/Reenviar pedido
    ERP, Ganho, Perdido e Excluir no menu ⋯. Excluir só no menu e sempre pelo modal de confirmação. A tabela de 1500 px
    (antes com rolagem lateral no celular) fica só no desktop; o ⋯ de celular dentro da linha da tabela saiu.
  - Filtros (Lista e Pipeline): a busca fica visível; o resto vai para "Filtros (N)" (`MobileFiltersToggle`, abaixo de
    `sm`). N conta os filtros diferentes do padrão de "Limpar filtros" (`countActiveOpportunityFilters`); o responsável
    só conta para diretor/gerente. No desktop o invólucro é `sm:contents` e os campos ficam na mesma grade. No celular o
    bloco de filtros da Lista caiu de 718 px para 134 px de altura (360 px).
  - KPIs do topo (Pipeline total, Valor ponderado, Atrasadas, Taxa de conversão): no celular, 2 colunas compactas
    (padding, título e valor menores) em vez de um por linha ocupando a primeira tela. O valor em reais não quebra
    (o `Intl` usa espaço não separável entre "R$" e o número); em Atrasadas só pode quebrar no " • ". A partir de
    641 px a grade e o tamanho são os de antes.
  - Contrato em `apps/web/tests/opportunitiesMobileLayout.test.ts`, encadeado em `test:opportunity-quick-action` (passo
    que o CI já roda; um passo próprio exige mudar `.github/workflows`).
- Espaço dobrado entre blocos no celular: abaixo de 768 px o `.crm-page-shell > *` vira flex com `gap: 16px`, e as
  páginas com `space-y-5` somavam mais 20 px (36 px entre blocos). Em Oportunidades e Pedidos o `space-y` sai abaixo
  de 640 px (`max-sm:space-y-0`); a partir de 640 px fica como antes. Outras páginas com o mesmo padrão não foram
  mexidas.
- PR 2, Pedidos + Títulos em Aberto + Integração ERP (feito):
  - Pedidos (já eram cartões): sem o padding próprio da página no celular (o shell já dá 16 px), espaço entre blocos
    de 16 px, 8 KPIs compactos (sem ícone, valor de 15 px que não quebra: até "R$ 123.456.789,90" cabe em 360 px),
    status, datas e vendedor em "Filtros (N)" (a busca fica visível), datas do rodapé do cartão empilhadas e itens do
    detalhe em 2 colunas. Desktop igual.
  - Títulos em Aberto (`ClientDetailsPage.tsx`): cartões no celular (documento, parcela, forma, vencimento, saldo,
    valor e "vencido"/"em aberto"); a tabela fica a partir de 640 px. A regra de "vencido" (vencimento passado e saldo
    maior que zero) foi para `describeOpenTitle`, usada pela tabela e pelos cartões, sem mudança.
  - Integração ERP: "Resumo de clientes por vendedor" e "Histórico de execução" em cartões no celular (no histórico,
    Auth e correlationId ficam em "Detalhes"); as tabelas ficam a partir de 640 px. Com 8 execuções o histórico caiu de
    2413 px para 1165 px de altura em 360 px. O nome real e os códigos no bloco de diagnóstico não foram mexidos.
  - Automações Comerciais: o texto do interruptor acompanha o estado ("Ligada: cria as oportunidades de reativação no
    próximo ciclo. Confira a simulação abaixo." / "Desligada, nada é criado. ..."). Ele muda ao marcar, antes de salvar.
  - Item (j) acima.
  - Contrato em `apps/web/tests/ordersErpMobileLayout.test.ts`, encadeado em `test:orders` (passo que o CI já roda).
- PR 3, mapa de Territórios (feito):
  - O SVG próprio saiu. O mapa é `components/territories/TerritoryLeafletMap.tsx`, com Leaflet 1.9.4 puro (sem
    react-leaflet), tiles `tile.openstreetmap.org` e atribuição "© OpenStreetMap contributors" visível. Pinça, arrasto
    com um dedo, duplo toque e os botões Aproximar/Afastar/Recentralizar. Sem zoom pela roda do mouse (a página continua
    rolando por cima do mapa, como antes). As divisas e os nomes de estados e cidades agora vêm do fundo do OSM.
  - O Leaflet é carregado sob demanda (`lazy`): só quem abre Territórios baixa os cerca de 45 KB gzip de JS e 6 KB de
    CSS; o pacote principal ficou um pouco menor que antes.
  - Regra, cores, legenda, números do topo, seletor de vendedor e mês e detalhe da cidade iguais. As cores e a
    correspondência polígono → cidade da API foram para `lib/territoryMap.ts`; sobre o fundo, só a opacidade do
    preenchimento mudou (0,6 no território, 0,35 fora dele). Teclado: cada cidade continua focável, com Enter/Espaço.
  - Celular: ao tocar numa cidade, um resumo (cidade, status, pedidos, vendido e oportunidades) aparece sobre o mapa,
    acima da atribuição; o painel completo continua abaixo. Os 6 números do topo ficam em 2 colunas compactas (valor de
    15 px sem quebra, até "R$ 123.456.789,90" em 360 px) e o espaço dobrado entre blocos saiu, como em Pedidos.
  - Subtítulo: "Toque em uma cidade para ver pedidos, valor vendido e oportunidades."
  - Ajustes após a preview:
    - Computador: dica de uma linha que segue o mouse ("Cidade/UF · status"), só nas cidades do território; cinza sem
      dica; no toque, nenhuma dica. Ctrl/Cmd + roda aproxima e afasta (também a pinça do trackpad); a roda sozinha rola
      a página e mostra por 1,5 s "Use Ctrl + rolagem para aproximar o mapa" (Cmd no Mac). Sem o retângulo de foco no
      clique; no teclado (`:focus-visible`) a borda da cidade fica azul e grossa. A borda preta da selecionada continua.
    - Celular: lista de cidades compacta (uma linha por cidade, verde → amarelo → vermelho e nome; pedidos · vendido ·
      oportunidades só quando algum passa de zero) com filtros Todas/Verde/Amarelo/Vermelho e contagem, só na tela.
      Tocar na lista seleciona a cidade no mapa, abre o resumo e rola até o mapa. Sem o painel "Cidade selecionada" e
      sem o cartão vazio abaixo do mapa. Tablet (640–1023 px) e desktop como estavam.
    - Layout em `apps/web/tests/territoriesMobileLayout.test.ts`, também encadeado em `test:responsive`.
  - Contrato em `apps/web/tests/territoryMapRules.test.ts`, encadeado em `test:responsive` (passo que o CI já roda):
    hash do bloco de `GET /territories/coverage` (com quebras de linha normalizadas), a lista de etapas abertas, as
    cores por status e os textos/fontes de legenda, topo, seletor e detalhe. Se a rota mudar, o teste falha de propósito.
  - Pendências do mapa:
    - Política de tiles do OSM: uso leve e sem SLA. Se o uso crescer (muitos vendedores, muitas horas por dia), passar
      para um provedor de tiles contratado ou servidor próprio.
    - O GeoJSON dos municípios continua vindo do jsDelivr em tempo de execução, apontando para `@master` (3,1 MB por
      abertura, sem versão fixa). Fixar um commit ou servir o arquivo pelo próprio app.
    - Não há CSP no repositório; se o nginx de produção (fora do repo) tiver uma, ela precisa liberar imagens de
      `tile.openstreetmap.org`.

Pendente (fora da série):

- Resolvido: o bloco temporário "Diagnóstico ERP do vendedor" de `ErpIntegrationPanel.tsx`, que tinha fixos no código o
  nome real de um vendedor e códigos de vendedor/operador do ERP, foi removido junto com a rota
  `GET /erp/ultrafv3/seller-diagnostics` (que usava os mesmos valores como padrão e só era chamada por esse bloco). O
  diagnóstico por vendedor continua em Configurações → Usuários (`GET /users/:id/erp-diagnostics`), com o vendedor
  escolhido na lista. Testes: `apps/web/tests/erpIntegrationPanelSellerDiagnostics.test.ts` (em `test:orders`) e
  `apps/api/src/routes/sellerDiagnosticsRemoved.http.test.ts` (404, em `test:route-authorization`). Os valores
  continuam no histórico do git, que não foi reescrito.
- Próximo PR (dados reais fora do código da aplicação, encontrados na mesma busca): `docs/ultrafv3-production-validation.md`
  cita nome de vendedor e nomes/códigos ERP de clientes; os smokes `apps/api/src/scripts/ultraFv3OrderFlowMockSmoke.ts` e
  `ultraFv3OrderNumberParserSmoke.ts` usam como fixture números de vendedor/operador que coincidem com os do bloco removido
  (não dá para afirmar pelo código se são os reais); `apps/api/src/scripts/erpPartnerDedupRulesSmoke.ts` usa o primeiro
  nome de um vendedor como identificador. Trocar por dados fictícios.
- Oportunidades de reativação da automação (`origin = "automation:inactive_recent"`, valor 0, etapa inicial
  prospecção, `proposalDate` no dia da criação) contam como "oportunidade aberta" no mapa de Territórios: a cidade fica
  amarela e entra em "Oportunidade aberta". A rota não filtra por `origin` nem por valor. Não alterado; a decisão de
  excluir ou não fica para depois.
- Próxima série de UX: na Visão da Oportunidade (`OpportunityDetailsPage.tsx`), o botão "Gerar pedido ERP" aparece no
  topo grande e em destaque (`mobile-primary-button`, gradiente) mesmo desabilitado, quando a oportunidade ainda não está
  Ganha; o motivo já aparece logo abaixo no aviso "Gerar pedido ERP indisponível". Deveria ficar discreto ou só
  aparecer quando puder ser usado.

### TD-COMMERCIAL-AUTOMATIONS-SCHEDULER-BOOTSTRAP — automação de inativos recentes nunca rodou sozinha em produção

**Causa.** O agendador da automação de inativos recentes (`startCommercialAutomationsScheduler`, em
`apps/api/src/jobs/commercialAutomationsScheduler.ts`) foi ligado só em `apps/api/src/server.ts`, desde o commit
`0aa4a400` (03/07/2026). A imagem de produção não sobe pelo `server.ts`: o `apps/api/Dockerfile` roda
`npm run docker:start`, que é `node dist/scripts/bootstrap.js`, e o `docker-compose.production.yml` não troca o
comando. O `bootstrap.ts` iniciava só o agendador do ERP. Resultado: nenhuma linha
`[commercial automations scheduler]` nos logs e nenhuma oportunidade criada com a automação ligada (constatado em
03/11/2026, com a simulação mostrando 15). O `smoke:commercial-automations` conferia o `server.ts`, por isso não pegou.

**Correção (resolvido no código em 03/11/2026, aguardando merge).** O `bootstrap.ts` chama
`startCommercialAutomationsScheduler()` dentro do callback do `app.listen`, no padrão do ERP, com
`.catch` que registra `[commercial automations scheduler] initialization-failed` (`entrypoint:
"dist/scripts/bootstrap.js"`). O smoke passou a ler o `bootstrap.ts` e a exigir a chamada depois do `app.listen`.

**Como conferir depois do deploy.** No boot, `[commercial automations scheduler] initialized` (`intervalMs:
3600000`) e logo `tick`; depois um `tick` por hora, contado do boot. Com a automação ligada, cada tick que executa
registra `[commercial automations] run finished` com `createdOpportunities`, e `GET /commercial-automations/history`
mostra execuções com `trigger: "scheduler"`. O tick do boot executa na hora: com a automação ligada, o próprio
deploy cria as oportunidades do dia (até o teto por vendedor).

**Diferenças que continuam entre `server.ts` e `bootstrap.ts` (não alteradas).** Os middlewares e as rotas são os
mesmos (os dois importam `app` de `apps/api/src/app.ts`), e só existem dois agendadores no código (ERP e comercial).
O que o `server.ts` faz e o `bootstrap.ts` não:

- (a) `validateErpRuntimeConfigOnStartup()` (`apps/api/src/services/erpRuntimeConfig.ts`): só registra no log se
  `ULTRAFV3_BASE_URL` e `ERP_CREDENTIAL_ENCRYPTION_KEY` estão preenchidas (INFO "Configuração preventiva ERP
  validada" ou ERROR "Variáveis obrigatórias ausentes; envios ERP bloqueados"); não bloqueia nada. Em produção não
  acusaria falta: o `docker-compose.production.yml` exige as duas com `:?` e o compose nem sobe sem elas (só um valor
  feito só de espaços passaria pelo compose e seria acusado). O bloqueio real do envio de pedidos continua em
  `assertErpRuntimeConfigForOrderSubmission`, nos dois entrypoints.
- (b) `validateDatabaseHealth()` bloqueante: no `server.ts` uma falha impede o `listen`; no `bootstrap.ts` só registra
  "DATABASE HEALTH CHECK FAILED (non-blocking)" e sobe assim mesmo.
- (c) `ensureAdminBootstrap()` sempre; no `bootstrap.ts` só com `DATABASE_SCHEMA_MODE=ephemeral-push` (produção é
  `external`, de propósito).
- (d) Handlers de `unhandledRejection` e `uncaughtException` com `logApiEvent` e `sanitizePayload`; o `bootstrap.ts`
  usa `console.error` com o erro cru, sem a máscara do logger.
- (e) Log estruturado "API iniciada" (`port`, `nodeEnv`); o `bootstrap.ts` registra `SERVER RUNNING ON PORT` e o
  contexto de runtime com `console.log`.
- (f) Espera do banco: `prisma.$connect` 20 × 2 s no `server.ts`; `SELECT 1` 60 × 3 s no `bootstrap.ts` (os dois esperam).
- (g) Falha na subida: o `server.ts` só registra e não encerra o processo; o `bootstrap.ts` sai com código 1.

O `bootstrap.ts` faz a mais: exige `DATABASE_SCHEMA_MODE`, `db push`/sequência de pedidos/seeds só em
`ephemeral-push`, e `BOOTSTRAP_SMOKE_EXIT`.

Pendente:

- (a) Trava de execução em memória (`status.running` em `commercialAutomationsService.ts`): só evita execução dupla
  dentro do mesmo processo. Vale enquanto houver um único container de API; com réplicas, cada uma roda o tick e só o
  teto diário (que conta no banco) limita, com risco de corrida entre elas.
- (b) Os dois entrypoints ainda divergem nos itens acima; decidir se o `bootstrap.ts` deve fazer (a), (b) e (d) em PR
  próprio, ou se o `server.ts` deve sair do caminho de produção de vez.
- (c) Sem horário fixo: o tick é a cada 60 minutos contados do boot, e cada deploy ou reinício recomeça a contagem.

### TD-COMMERCIAL-AUTOMATIONS-RECENT-REACTIVATION — automação recriava reativação com notas apagadas ou oportunidade excluída

**Causa.** A automação de inativos recentes reconhecia a própria oportunidade só pela marca `workflow_cliente_sem_compra`
no texto das notas (`planInactiveClientWorkflow`, `apps/api/src/services/commercialAutomationsService.ts`). As notas
aparecem e são editáveis no formulário da oportunidade (`PUT /opportunities/:id` grava `notes` como vier), e
gerente/diretor pode excluir a oportunidade (`DELETE /opportunities/:id`). Nos dois casos a marca sumia e, encerrada a
oportunidade, o tick seguinte criava outra "Reativação" para o mesmo cliente antes de 90 dias.

**Correção (mergeada no #1012 em 03/11/2026), sem migration.** "Reativação recente" = oportunidade
com a marca nas notas OU `TimelineEvent` `status` da automação (descrição com `workflow_cliente_sem_compra`) do mesmo
`clientId`, nos dois casos criados nos últimos 90 dias. Pelo código, excluir a oportunidade não apaga o evento: a relação
`TimelineEvent.opportunity` é opcional e sem `onDelete` no `schema.prisma` (padrão do Prisma: `SET NULL`), a tabela vem
de antes das migrations (nenhuma migration cria a FK; o comportamento real do banco não foi conferido) e a rota de
exclusão só chama `opportunity.delete`. A simulação passou a dizer que os motivos são exclusivos (vendedor inativo,
oportunidade aberta, reativação recente, teto diário): as criadas hoje e abertas contam em "Já com oportunidade aberta
(inclui as criadas pela automação)". Testes com dados fictícios em `commercialAutomations.http.test.ts`.

Pendente:

- (a) Ainda dá para recriar antes de 90 dias quando não há evento de linha do tempo (`createTimelineEvent` desligado) e
  as notas foram apagadas, ou quando o evento é apagado: `DELETE /events/:id` apaga `TimelineEvent` pelo id quando não é
  compromisso, e o vendedor pode apagar os eventos em que é o `ownerSellerId` (o da automação é o vendedor do cliente).
  A tela não chama a rota para eventos da linha do tempo, só a API aceita.
- (b) O teto diário por vendedor ainda conta só as oportunidades com a marca nas notas: nota apagada no mesmo dia libera
  uma vaga.
- ~~(c) Coluna de origem na `Opportunity`~~ **Resolvido no código em 03/11/2026, aguardando merge e apply**
  (migration `20261103120000_opportunity_origin_agenda_stop_client_index`, junto com o índice de
  "TD-PLANNING-VISIT-SUGGESTIONS" e a trava de "TD-SEED-GUARD"):
  - A automação grava `Opportunity.origin = "automation:inactive_recent"` e notas só com o texto legível ("Inativo
    recente pela regra oficial da carteira. Última compra: ..."). O compromisso de Ligação novo traz "Contato
    automático: reativação de inativo recente." (nenhum código lia a marca nas notas do compromisso).
  - Reativação recente (90 dias) e teto diário leem `origin` OU a marca nas notas (reserva das antigas); o evento de
    linha do tempo continua como reserva da reativação recente e mantém a marca na descrição.
  - `origin` não é editável: o `opportunitySchema` não tem o campo e o Zod descarta chaves desconhecidas, então
    `POST`/`PUT /opportunities` ignoram `origin`; a tela não mostra o campo.
  - Prioridades do dia, Central do Dia e score ("Oportunidade criada automaticamente") reconhecem a oportunidade por
    `origin` ou pela marca nas notas (`isInactiveRecentAutomationOpportunity`); os selects das prioridades e do
    planejamento leem `origin`. Sem isso, as novas, sem a marca, perderiam esse motivo.
  - (a) resolvido em parte: `DELETE /events/:id` recusa com 409 ("Evento registrado pela automação comercial não pode
    ser excluído.") o `TimelineEvent` `status` com a marca, para todos os perfis. Continua: oportunidade antiga (sem
    `origin`), com as notas apagadas e sem evento, ainda pode ser recriada antes de 90 dias; não há como reconhecê-la.
  - (b) resolvido: o teto diário conta por `origin` (nota apagada no mesmo dia não libera vaga), com as notas como
    reserva das criadas antes do deploy.
  - Script `opportunities:backfill-origin` (`apps/api/src/scripts/backfillOpportunityOrigin.ts`): preenche `origin`
    das oportunidades com a marca nas notas e `origin` nula; não mexe nas notas. Simula por padrão (transação READ
    ONLY); grava só com `--apply --expect=N` (transação serializável). Saída só com contagens. **Não rodado.** Ordem
    depois do cutover: CSV de backup (`\copy` somente leitura dos IDs) → simulação → `--apply --expect=N` → simulação
    de novo (0). Procedimento em `DEPLOY_GUIDE.md`.
  - Testes com dados fictícios: `commercialAutomations.http.test.ts` e `backfillOpportunityOrigin.test.ts` (em
    `test:commercial-automations`, que o CI roda), `commercialPriorityService.test.ts` e
    `calculateTodayPriorities.test.ts`.

Pendente: a marca continua na descrição do evento de linha do tempo da automação (é o que o `DELETE /events/:id` e a
reserva das antigas reconhecem). Leitura das notas como reserva pode sair quando não houver oportunidade da automação
sem `origin` criada há menos de 90 dias (script rodado e 90 dias depois do deploy).

### TD-PDF-COMPANY-PHONE-FALLBACK — telefone fixo real no cabeçalho do PDF do pedido

**Aberto, baixo.** `toPdfCompany` (`apps/api/src/services/erpOrderPdfService.ts`, campo `phone`) usa um
telefone real escrito no código quando a filial do ERP (`erp.ultrafv3.branches`) vem sem telefone. É dado
real no repositório e pode sair desatualizado no PDF. Decidir em PR próprio: tirar o valor padrão (mostrar
"-") ou levá-lo para configuração. Não alterado no PR dos telefones do ERP no CRM.

### TD-CLIENT-ERP-PHONES-CACHE-READ — telefones do ERP lidos do cache inteiro do `/partners`

**Aberto, baixo.** `GET /clients/:id` devolve `erpPhones`/`erpEmails` lendo e interpretando o JSON inteiro de
`erp.ultrafv3.partners` (`AppConfig`) a cada abertura do detalhe do cliente, da oportunidade e da gaveta,
como já faz o PDF do pedido. Se o tempo de resposta crescer, guardar a lista já interpretada em memória
pela data de atualização do cache. O cache é cumulativo: um parceiro que sumiu do ERP continua com a última
linha recebida. Cards, lista de oportunidades, Central do Dia e planejamento ainda não mostram telefone.

### TD-USER-PHONE — celular / WhatsApp do usuário

**Aberto, médio.** `User.phone` (migration `20261105120000_user_phone`) é cadastrado em Configurações → Usuários por
diretor e gerente. Pendente:

- Apply em produção pelo **Production Schema PR827** (migration já registrada no ferramental, no mesmo PR); o cutover
  fica bloqueado até lá.
- `/salesmen` do ERP: não se sabe pelo código se traz telefone do vendedor (schema não comprovado); o cadastro é manual.
- Vendedor editar o próprio celular: decidido não fazer agora (exigiria rota própria).
- `GET /users` continua devolvendo `erpRawPayload` (usado pela tela de vínculo ERP) a diretor e gerente.
- O envio do resumo diário por WhatsApp é tarefa futura; só o cadastro existe.

### TD-WHATSAPP-EVOLUTION — WhatsApp Fase A (conexão por QR via Evolution API)

**Aberto, médio.** Código da Fase A pronto e desligado por padrão
([communications/whatsapp-evolution.md](communications/whatsapp-evolution.md)). Pendente antes de ligar:

- Apply da migration `20261106120000_whatsapp_connection` pelo **Production Schema PR827**; o cutover fica
  bloqueado até a evidência de schema.
- ~~Workflow aprovado para subir e consultar `docker-compose.whatsapp.yml` na VPS e checagem opcional no Drift
  Detection.~~ Pronto: workflow **WhatsApp Evolution** (`status`/`up`/`stop`) e checagem no VPS Drift Detection.
  Falta rodar, na ordem de [communications/whatsapp-evolution.md](communications/whatsapp-evolution.md#ordem-de-ativação).
- Env protegidos: `WHATSAPP_EVOLUTION_API_KEY` e `WHATSAPP_EVOLUTION_WEBHOOK_SECRET` no env da API e o
  `/root/demetra-env/whatsapp.env` (`EVOLUTION_DB_PASSWORD` só letras e números). Ainda não criados.
- Confirmar em execução: header do webhook chegando, healthcheck em `GET /` e caminho do volume de instâncias
  (plano na seção "Confirmar depois da subida" do doc).
- O Evolution compartilha a rede `gest-o_default` com o PostgreSQL do CRM. Não tem as credenciais do banco do
  CRM, mas alcança a porta dele pela rede. Hoje é necessário: é a saída do Evolution para a internet e o
  caminho até `crm-api-internal`. Alternativa futura: rede dedicada API ↔ Evolution com saída própria.
- Risco aceito: API não oficial, o número pode ser banido. Sessão fora do backup: perdida, reconectar por QR.
- Fases B (receber e vincular à linha do tempo), C (responder pelo CRM) e D (resumo diário) não começaram.

### TD-CLIENT-DELETE-MERGE — exclusão de cliente com histórico e duplicados do ERP

**Aberto, médio.** A exclusão passou a bloquear com 409 e há "Mesclar duplicado" na tela do cliente. Pendente:

- ~~Rotas async da API sem repasse de erro (Express 4 sem wrapper): qualquer erro não tratado vira 408 depois de
  15 s em vez de 500.~~ Resolvido: `createAsyncRouter` + mapeamento no handler final (ver STATUS_ATUAL).
  Restante: `router.route(path)` não é embrulhado (nenhuma rota usa hoje); o ramo de pedido ERP do handler final
  ainda devolve `err.message` no payload controlado.
- ~~"Arquivar" manual de cliente não existe; o 409 da exclusão cita só "Mesclar duplicado".~~ Resolvido: "Arquivar"
  e "Desarquivar" na lista e na ficha (motivo `MANUAL:<data ISO>`), 409 indica "Arquivar" (ver STATUS_ATUAL).
  Restante: cadastro com auditoria sem código (backfill de tenant) não pode ser excluído, só arquivado (a
  auditoria não se apaga); a sincronização financeira não reativa arquivado manual que voltou a comprar (só o
  `/partners`).
- A sincronização não arquiva parceiro que saiu do ERP: um duplicado que ficou com o documento bloqueia o código
  antigo (ambíguo) até alguém mesclar.
- `GET /clients/diagnostics/duplicate-documents` agrupa por `cnpjNormalized`, que tem índice único: não acha o caso
  em que um cadastro tem o documento só em `cnpj` (o que a sugestão do "Mesclar duplicado" já cobre).
- Contatos trazidos na mesclagem podem repetir os do cadastro que fica (não há deduplicação de contato).
- Mesclagens manuais antigas usavam o prefixo `[ARQUIVADO]` e motivo livre; continuam como estão.

### TD-WHATSAPP-MESSAGES — WhatsApp Fase B (gravação das conversas)

**Aberto, médio.** Backend do B1 pronto e desligado por padrão
([communications/whatsapp-evolution.md](communications/whatsapp-evolution.md#fase-b--gravação-das-conversas-backend-b1)).
Pendente:

- Apply da migration `20261107120000_whatsapp_messages` pelo **Production Schema PR827**; o cutover fica bloqueado
  até a evidência de schema.
- B2 (telas e rotas) pronto, sem migration
  ([Fase B2](communications/whatsapp-evolution.md#fase-b2--telas-e-rotas-das-conversas)). Seguimentos:
  - **Assinatura dos eventos pode atrasar 1 h:** na subida, o agendador roda a limpeza antes da parte diária,
    que ajusta os eventos das instâncias. Se a limpeza falhar na subida, a assinatura fica para a rodada
    seguinte, uma hora depois. A consulta `GET /whatsapp/connection` do próprio usuário também ajusta a
    instância dele.
  - O link "Ver histórico completo no cliente" só aparece quando a oportunidade tem algum cartão; um cliente com
    conversas só anteriores à criação da oportunidade não mostra o link.
  - Vincular uma conversa não revincula na hora as conversas do mesmo contato com outros números: elas casam
    na próxima mensagem (o índice é atualizado em segundo plano).
  - Dia com mais de 3.000 mensagens de um cliente: o cartão mostra só a contagem lida.
  - "Desde dd/mm" começa a contar no primeiro deploy do B2 (estado em `AppConfig`); não há a data real de
    ligações anteriores.
- **Edição cifrada: confirmada, tratada com marca.** Em produção a edição chega em `MESSAGES_UPSERT` como
  `secretEncryptedMessage` (`secretEncType` 2, `MESSAGE_EDIT`). Decisão: não decifrar (não guardar o
  `messageSecret`). A original recebe `metadata.editedInWhatsAppAt` e o cartão mostra "(editada no WhatsApp –
  texto novo não disponível)"; o texto exibido continua o original. Limites conhecidos:
  - o texto novo nunca aparece no CRM; ver o conteúdo exige o celular;
  - uma edição legível (`protocolMessage`) que chegue depois mantém a marca, e o cartão mostra "editada" e a
    marca juntos;
  - original anterior à ligação da Fase B (não gravada): a edição é ignorada.
- **Transcrição dos áudios** (pronta, desligada;
  [detalhes](communications/whatsapp-evolution.md#transcrição-dos-áudios)). Limites conhecidos:
  - API reiniciada com áudios na fila: viram `failed/interrupted` e não há "tentar de novo" (a referência do
    arquivo não é guardada, por decisão);
  - a validade do link de mídia do WhatsApp não é documentada; uma espera longa por 429 pode fazer o download
    falhar (`failed/download_failed`);
  - o contador diário é lido e somado sem trava (um job por vez numa API só; com mais de uma réplica da API o
    teto poderia passar um pouco);
  - os limites do plano gratuito da Groq valem para a conta inteira; a Groq não informa a política de treino com
    os dados;
  - áudio sem duração no WhatsApp é pulado (`no_duration`).
- Sem importação de histórico: mensagens anteriores à ligação da Fase B não entram (`MESSAGES_SET` não assinado).
- Pedido de exclusão de um titular (LGPD): não há rota para apagar as conversas de um contato; a exclusão de
  cliente segue bloqueada com 409 quando há conversas.
- **Enum com caixa mista:** `CommunicationProviderType` tem `META_WHATSAPP_CLOUD` e `evolution_whatsapp`, porque o
  gate de preview do schema (`scripts/production-schema-preview.sh`) só aceita valor novo de enum em minúsculas.
  Padronizar exige mudar o gate em PR próprio.

### TD-WHATSAPP-DAILY-SUMMARY — WhatsApp Fase D (resumo diário aos vendedores)

**Aberto, baixo.** Pronto e desligado por padrão
([communications/whatsapp-evolution.md](communications/whatsapp-evolution.md#fase-d--resumo-diário-aos-vendedores)).
Pendente:

- **Consolidado para gerente/diretor:** uma mensagem só com contagens por vendedor, sem nomes de clientes, e quem
  não recebeu. Fica para depois.
- **Feriados:** só sábado e domingo ficam de fora; não há lista de feriados.
- **A confirmar no "Enviar teste para mim" em produção:** a resposta do Evolution v2.3.7 para envio com a instância
  desconectada (hoje vira "incerto" com o código) e o evento gerado no webhook pelo envio via API (a regra de
  número interno já ignora).
- Destino recusado (sem celular, celular de cliente) não é reavaliado no mesmo dia: corrigido o cadastro, o
  vendedor recebe no dia útil seguinte.
- A checagem "celular de cliente" usa o `ClientPhoneIndex`, reconstruído pela Fase B; com a gravação desligada o
  índice pode estar desatualizado.
- O agendador sobe só no `bootstrap.ts` (produção), como os outros jobs do WhatsApp; `server.ts` (desenvolvimento)
  não o inicia.
- **Dicas do gerente comercial (IA)**
  ([detalhes](communications/whatsapp-evolution.md#dicas-do-gerente-comercial-ia)), desligadas por padrão:
  - Com a chave da Groq as dicas vão à Groq (11/11/2026). Limites do plano gratuito da Groq **não confirmados** pela
    página oficial (a tabela publicada para gpt-oss: 30 por minuto, 1.000 por dia, 8 mil tokens por minuto, 200 mil
    por dia): conferir em Settings → Limits da conta Groq. Sem a chave, valem os do modelo gratuito do OpenRouter,
    também não confirmados. O uso esperado é 1 chamada por vendedor por dia, com disjuntor por rodada.
  - Zero Data Retention da Groq: a ativar em Data Controls, se o plano gratuito permitir (a página diz "all
    customers", sem citar o plano).
  - O teto de saída das dicas (600) inclui o raciocínio do gpt-oss se a Groq o contar (a documentação não diz); com
    `reasoning_effort: "low"` o risco de corte (`ai_truncated`) é menor, mas só o log `[AI] chat-success`
    (`finishReason`, `reasoningUsage`) confirma.
  - Nome comercial de produto inventado pela IA **não é detectado**: a conferência só pega culturas de uma lista fixa
    fora dos dados, preço/desconto/prazo e código inexistente.
  - "Dias na etapa" é **aproximado**: não há coluna com a data da troca de etapa; usa a última troca registrada no
    `OpportunityChangeLog` (a tela de rascunho e a automação não gravam) ou, sem ela, a criação.
  - O produto da última compra não existe no CRM (`Sale` não tem cliente nem produto); a reativação vai só com a
    data.
  - Os testes do resumo diário da API (`test:whatsapp-daily-summary:unit`) rodam no CI dentro de
    `test:route-authorization`; o teste da tela roda em `test:whatsapp-link`.

### TD-WHATSAPP-CRM-SEND — WhatsApp Fase C (conversa pelo CRM)

**Aberto, médio.** API (C1) e telas (C2) em produção; envio pelo CRM validado em produção em 14/11/2026 e ligado
para todos os usuários com número conectado desde 14/11/2026
([communications/whatsapp-evolution.md](communications/whatsapp-evolution.md#fase-c--conversa-pelo-crm-api-c1)).
Pendente:

- **Telas (C2), limites conhecidos:** aba "Equipe" sem filtro por vendedor; o botão "WhatsApp" do cliente só abre a
  conversa no CRM para telefone que já está no `ClientPhoneIndex` (índice desatualizado → wa.me até a reconstrução);
  sem "marcar como não lida" na tela (a rota existe).
- **Conversa do dia e `lastContactAt`:** resolvido no código em 14/11/2026, aguardando merge
  ([communications/whatsapp-evolution.md](communications/whatsapp-evolution.md#whatsapp-como-contato-com-o-cliente)):
  mensagem enviada (CRM ou app) avança o `lastContactAt` das oportunidades abertas do cliente e entra no "Último
  contato" e nos resumos; a mensagem continua sem criar `Activity`. Limites conhecidos:
  - A oportunidade é atualizada **uma vez por conversa por dia de Brasília** (fica a hora da primeira mensagem enviada
    do dia). Oportunidade aberta depois dessa mensagem, no mesmo dia, só recebe a data na próxima mensagem enviada de
    outro dia (ou pelo script de histórico).
  - Se a gravação falhar na primeira mensagem do dia (`WARN [whatsapp] last contact not advanced`), só tenta de novo
    na primeira mensagem do dia seguinte.
  - `Opportunity` não tem índice em `clientId` (criar exige migration); a regra de uma vez por dia limita as
    atualizações.
  - Envio pelo CRM "incerto" não é gravado, então não conta como contato.
  - Script de histórico `backfillOpportunityWhatsAppLastContact` **não rodado** (simulação, depois
    `--apply --expect=N`, depois do deploy).
- **`@lid` a observar:** na validação de 14/11/2026 a mensagem caiu na conversa do cliente certo, sem problema
  observado, mas o formato do contato (se o eco ou as respostas chegam como `@lid`) não foi verificado diretamente.
  Confirmados na mesma validação: o eco não duplica (a mensagem enviada pelo CRM aparece uma vez só, como "via CRM")
  e o envio com o nono dígito chegou ao número certo do cliente.
- **Limites em memória:** os contadores por minuto e "um envio de cada vez" valem para uma instância da API (é o
  caso de produção). Depois de reiniciar, o dia é retomado do banco, mas os envios **incertos** de antes não
  contam (não foram gravados).
- **Mídia e anexos:** fora desta fase (só texto).
- **Log de acesso:** grava a URL das rotas com ids internos do CRM (opacos), como no resto do sistema; texto,
  telefone, nome, JID, id da mensagem do WhatsApp, instância e segredos nunca vão para log (teste garante).

### TD-TIMELINE-EVENTS-OWNER-FILTER — histórico some quando o cliente muda de vendedor

**Aberto, médio.** `GET /events` filtra por `TimelineEvent.ownerSellerId` (`sellerWhere`): para o vendedor, eventos
gravados pelo dono anterior do cliente somem da linha do tempo do cliente e da oportunidade quando a carteira muda.
Contraria a regra de que o histórico pertence ao cliente. Correção em PR próprio (filtrar pelo dono atual do
cliente ou da oportunidade). A Fase B do WhatsApp não grava `TimelineEvent` por isso: os cartões de conversa (B2)
virão das próprias mensagens, com escopo pela carteira do cliente.

### TD-COMMUNICATIONS-PHONE-HASH — regra antiga de telefone das comunicações sem uso real

**Aberto, baixo.** `apps/api/src/services/communications/phoneNormalization.ts` (`+55…`, celular de 8 dígitos
marcado como ambíguo) diverge da regra compartilhada `normalizeBrazilPhone` (`55…`, põe o nono dígito), e
`Contact.phoneHash`/`Contact.phoneNormalized` nunca são gravados por nenhum código: o `findSafeClientLink` do
fluxo da Meta (desligado) sempre devolve `no_match`. A Fase B usa a regra compartilhada e o `ClientPhoneIndex`.
Remover ou alinhar quando a integração da Meta for retomada.


### TD-COMMERCIAL-POLICY — preço travado do ERP e desconto máximo por perfil

**Aberto, médio.** Regra em vigor: o preço do item de oportunidade é sempre o do ERP para a tabela da oportunidade,
recalculado na API (`opportunityItemErpPrice.ts`) para todos os perfis; item sem produto do ERP é recusado (400); o
desconto é só em % por item, limitado pelo perfil de quem lança (padrão 3% para vendedor, gerente e diretor, igual ao
ERP), e acima do limite o item não é salvo (tela e API). A regra fica em `packages/shared/src/commercialPolicy.ts`; a
configuração (liga/desliga, limite por perfil e texto do aviso) fica no AppConfig `commercial.policy`, em
Configurações → Política Comercial (só o diretor altera). Cada desconto dado ou alterado grava
`OpportunityChangeLog` com `field = item.<linha>.discountPercent` e o autor. O ditado por voz não usa mais preço
falado (aviso `price_ignored`). O pedido ERP é bloqueado quando a tabela do pedido difere da que precificou os itens,
quando algum item está fora do preço atual do ERP ("Preço diferente do ERP atual") e quando há item antigo com
desconto em R$. No payload, `PRECO` = `PRECO_LISTA` = preço do ERP e o desconto vai em valor por item
(`VALOR_DESCONTO` = `VALOR_BRUTO` × %, arredondado para baixo no centavo; `VALOR_LIQUIDO` = bruto − desconto); os
totais do pedido são a soma dos itens. O CRM grava a mesma conta no item. Sem migration.

Pendente e riscos:

- **Limite do ERP:** o UltraFV3 tem o parâmetro "Limitar % desconto a" (3,00 hoje) e "Liberar descontos e acréscimo
  no pedido (gestão)" desmarcado. O fornecedor confirmou que o limite vale também para os pedidos da integração. Se o
  limite do ERP for menor que o do CRM, o pedido será recusado pelo ERP; os dois precisam andar juntos. O contrato do
  `POST /orders` não tem campo de percentual de desconto, só o valor (`VALOR_DESCONTO`); a forma como o ERP calcula o %
  a partir do valor não foi confirmada (o arredondamento para baixo evita passar do limite por centavos).
- **Tabela do cliente no ERP:** o `/partners` tem o campo `TABELA_PRECO`, vazio em todos os parceiros da amostra
  conferida. Hoje o vendedor escolhe a Tabela 1 ou 2. Se um dia o ERP preencher `TABELA_PRECO`, o CRM passa a usá-la
  como tabela da oportunidade, travada (PR futuro).
- **Foto do preço de lista:** o item não guarda o preço do ERP no momento da gravação (exigiria migration, por exemplo
  `OpportunityItem.listUnitPrice`). Sem ela, "Preço diferente do ERP atual" não separa preço alterado pelo vendedor de
  preço que o ERP mudou depois; nos dois casos o pedido fica bloqueado até o item ser editado (o preço volta ao atual).
- **Troca de tabela com itens:** mudar a tabela de uma oportunidade que já tem itens não reprecifica os itens; eles
  ficam sinalizados e o pedido bloqueado até cada um ser editado.
- **Itens antigos:** ficam como estão e são sinalizados. Item sem produto (antigo "manual") não pode ser editado, só
  excluído. Item com desconto em R$ precisa receber o desconto em % ao ser editado.
- **Relatório de descontos por vendedor:** fica para outro PR; a base é o `OpportunityChangeLog`
  (`item.<linha>.discountPercent`, autor e data) e `discountTotal`/`grossTotal` dos itens.
- **Política desligada:** o CRM não limita o desconto (só confere 0 a 100%); o ERP continua validando o dele.

### TD-CLIENT-TIMELINE-OWNER-CHANGE — linha do tempo do cliente sumia na troca de vendedor

**Resolvido no código, aguardando deploy.** `GET /events` filtrava os eventos por `TimelineEvent.ownerSellerId`.
Quando o cliente mudava de carteira (UltraFV3/ERP), os eventos antigos ficavam com o vendedor anterior e sumiam para o
vendedor novo. Agora, com `clientId`, a rota confere o acesso pela regra da ficha do cliente
(`clientReadableForDetailsWhere`, a mesma do `GET /clients/:id`) e, com `opportunityId`, pela regra das rotas de
oportunidade (`sellerWhere`). Quem passa vê todos os eventos, com o autor de cada um (`ownerSeller`); quem não passa
recebe 404. Sem cliente nem oportunidade, o filtro continua sendo o vendedor do evento. Nenhum evento é regravado e
não há migration. Cliente arquivado segue a ficha: o vendedor com oportunidade desse cliente vê o histórico inteiro.

Limites conhecidos:

- **Oportunidades não são transferidas na troca de carteira.** O vendedor antigo continua dono das oportunidades
  antigas do cliente e vê os eventos delas pela oportunidade; o vendedor novo vê esses eventos na linha do tempo do
  cliente, mas recebe 404 ao abrir a oportunidade. A lista (`TimelineEventList`) não mostra título nem link de
  oportunidade, então não há atalho quebrado na tela.
- **Índices:** `TimelineEvent` não tem índice além da chave primária. A leitura por cliente e por oportunidade percorre
  a tabela (já era assim antes desta correção). Índices `(clientId, createdAt)` e `(opportunityId, createdAt)` exigem
  migration e aprovação.

### TD-ERP-PARTNER-OWNER-FLIP — dono do cliente alternava entre dois vendedores a cada sincronização

**Resolvido no código, aguardando deploy.** Sem credencial global, a sincronização de parceiros (agendador de hora
em hora das 07h às 19h, botão "todos vendedores" e Sincronização Completa) roda uma passada por vendedor com login
FV3, em ordem alfabética. Até esta correção, o dono do cliente era o vendedor do login que trouxe o parceiro; quando
dois logins viam o mesmo cliente, cada passada gravava o próprio vendedor e o dono alternava duas vezes por rodada.

Regra nova (`apps/api/src/services/partnerOwnerRule.ts`, usada pela sincronização e pela simulação):

- O campo Vendedor do cadastro do ERP (`VENDEDOR_DO_PARCEIRO` e chaves equivalentes) manda no dono. Usuário
  correspondente: um único vendedor ativo com aquele `erpCode`, com um vínculo de tenant ativo igual ao do cliente
  (mesma regra do caminho global), mesmo sem login FV3.
- Campo vazio, ou sem usuário correspondente: cliente existente mantém o dono; cliente novo fica com o vendedor do
  login.
- Rede de segurança: no máximo uma troca de dono por cliente por rodada (as passadas de uma execução compartilham o
  controle). O evento "Vendedor alterado" só é criado quando a troca é gravada.
- Contadores no Histórico: `sellerChangedCount`, `ownerKeptErpSellerMissing`, `ownerKeptErpSellerUnmatched`,
  `ownerChangeBlockedInRound`.

Simulação somente leitura antes do deploy (container da API, sem argumentos, sem modo de gravação):

```bash
node dist/scripts/simulatePartnerOwnerRule.js
```

Lê o cache do `/partners` (linhas vistas nas últimas 48 horas, `IDN_CLIENTE = S`) numa transação `READ ONLY`, acha o
cliente pelo código do parceiro e mostra quantos clientes mudariam de dono por (dono atual → novo dono), com ids
internos de usuário, e quantos ficam sem mudança, sem vendedor no cadastro ou com vendedor sem usuário ativo. Nunca
mostra nome, documento, código ou id de cliente.

Limites conhecidos:

- **Carteira trocada só no UltraFV3:** se a carteira/rota de um cliente for passada para outro vendedor sem trocar o
  campo Vendedor do cadastro, o CRM mantém o vendedor do cadastro. Para mudar o dono, trocar o campo Vendedor no ERP.
- **Vendedor do ERP sem usuário ativo no CRM** (inativo, sem `erpCode`, código repetido ou de outro tenant): o cliente
  mantém o dono atual, mesmo que seja um usuário desligado.
- **ERP inconsistente entre logins** (o mesmo parceiro com vendedores diferentes em cada login): a rede de segurança
  limita a uma troca por rodada, mas não impede uma troca por rodada; o contador `ownerChangeBlockedInRound` acusa.
- **Autor "Sistema (sincronização ERP)" pelo texto:** `TimelineEvent` não tem campo de origem; a tela reconhece os
  eventos pelo texto (`packages/shared/src/erpSyncTimeline.ts`). Um teste de contrato confere os textos contra o
  código que os grava.
- **Eventos repetidos antigos:** continuam no banco (desde 18/08/2026, com picos em 08/09 e diários de 13/10 a
  15/11/2026) e também ocupam a janela de eventos do resumo inteligente da linha do tempo. **Script pronto, não
  rodado:** `cleanupErpOwnerFlipEvents` (container da API). Por cliente, apaga só trocas de vendedor da
  sincronização desfeitas depois (o dono anterior volta a ser o dono) e mantém a primeira troca e a que leva ao dono
  atual. Sequência que não confere com os textos, dono atual diferente, horário empatado ou cliente ausente deixam o
  cliente inteiro de fora. Ordem de uso:

  ```bash
  node dist/scripts/cleanupErpOwnerFlipEvents.js                                   # simulação (READ ONLY)
  node dist/scripts/cleanupErpOwnerFlipEvents.js --apply --expect=N --backup-dir=<dir>
  node dist/scripts/cleanupErpOwnerFlipEvents.js                                   # conferência: eventosParaApagar = 0
  node dist/scripts/cleanupErpOwnerFlipEvents.js --restore=<arquivo> [--apply]     # só se precisar desfazer
  ```

  O backup (JSON, permissão 600) é gravado antes de apagar; se a gravação falhar, nada é apagado. Copiar o arquivo
  para fora do container logo depois do apply. O resumo inteligente fica em cache na memória da API por até 30
  minutos.

### TD-EVENTS-CLIENT-TENANT-FILTER — `GET /events` e `GET /clients/:id` sem filtro de tenant

**Prioridade alta.** Nenhuma das duas rotas filtra por tenant: o acesso é só por vendedor (`sellerWhere`) e, para
gerente e diretor, não há restrição. Hoje há uma única empresa em operação, mas um segundo tenant permitiria que a
gestão de um lesse cliente e linha do tempo do outro pelo ID. Corrigir junto com o isolamento de dados (TD-ER-004),
com testes negativos entre tenants nas duas rotas.

### TD-TECHNICAL-CALC-PMS — calculadora sem PMS padrão não calcula

**Prioridade média, próximo PR do Assistente Técnico.** O Catálogo Técnico preenchido com fonte
(`apps/api/src/scripts/data/technicalCatalog.json`) deixa o PMS vazio onde não há fonte, porque ele depende do lote e
da cultivar (soja, milho, feijão, sorgo, aveias, centeio, nabo, crotalárias e outras). Sem PMS, a Calculadora de
Semeadura não mostra kg/ha. Ajuste de tela: quando a cultura não tem PMS padrão, a calculadora pede "Informe o PMS do
lote (peso de 1.000 sementes, na etiqueta ou no laudo)" no campo PMS, em vez de não calcular, e calcula assim que o
valor é digitado. Com o arquivo atual, só trigo e triticale têm todos os padrões para a conta.

**Resolvido no código em 19/11/2026, aguardando merge.** Só web (`apps/web/src/lib/technicalAssistant.ts`,
`seedingFieldPrompts`). Cultura sem o padrão e campo vazio ou zerado: o campo fica destacado e pede o valor (PMS do
lote, população desejada, germinação e pureza do lote). Assim que um valor é digitado, a conta e o aviso de faixa
aparecem. O kg/ha não depende mais do espaçamento: sem ele, a conta sai e "sementes por metro" mostra "—" com a dica
para informar o espaçamento. Germinação e pureza continuam obrigatórias. Enquanto falta valor, o kg/ha mostra "—".
Restam:

- **Forrageiras** (categoria `Forrageiras`) continuam fora: a tela não pede nada para elas e não calcula, porque a
  fonte dá kg de SPV/ha. O modelo de conta por categoria fica para outro PR.
- O pedido aparece só quando a cultura não tem o padrão. Campo apagado de cultura com padrão continua sem calcular e
  sem pedido. Em 20/11/2026 a Calculadora de Semeadura saiu da página (com `seedingFieldPrompts` e "Restaurar
  padrões"); os pedidos de campo ficam na Recomendação de semeadura.

### TD-TECHNICAL-SEEDS-PER-METER-PURITY — sementes por metro divididas pela pureza

**Prioridade média.** A Calculadora de Semeadura dividia a população por germinação × pureza também nas sementes
por m² e por metro. A semeadora de disco distribui sementes, não peso, e a impureza não ocupa furo do disco: para a
regulagem, só a germinação corrige a população. As duas fontes da Embrapa usam só a germinação:

- Embrapa Arroz e Feijão, Comunicado Técnico 54, "Densidade de Semeadura de Trigo": sementes por metro
  L = 100 × S × E ÷ V (S = plantas/m², E = espaçamento em m, V = poder germinativo em %); exemplo
  100 × 350 × 0,17 ÷ 97 = 61 sementes/m.
  <https://www.infoteca.cnptia.embrapa.br/infoteca/bitstream/doc/211634/1/comt54.pdf>
- Embrapa Milho e Sorgo, Sistema de Produção 2, Cultivo do Sorgo, Plantio (semeadura): o estande é corrigido pelo
  poder germinativo e acrescido de 10% (150.000 ÷ 0,90 × 1,1 = 183.334 sementes/ha, 11 sementes/m a 0,60 m).
  <https://ainfo.cnptia.embrapa.br/digital/bitstream/item/27484/1/Plantio-semeadura.pdf>

**Resolvido no código em 19/11/2026, aguardando merge.** Só web (`calculateSeeding` em
`apps/web/src/lib/technicalAssistant.ts`). Sementes por m² e por metro = população ÷ germinação ÷ (1 − perda),
× espaçamento no caso do metro. O kg/ha continua com germinação × pureza e não muda. Sementes por m² e por metro
saem só com população e germinação; sem pureza ou PMS, o kg/ha mostra "—" e pede o campo que falta.

Impacto: sementes por m² e por metro caem em (1 − pureza). Com pureza 98%, −2% (lote fictício de sorgo,
155.000 plantas/ha, germinação 75%, 45 cm: 9,49 → 9,30 sementes/m). Com 95%, −5%; com 85%, −15%.

### TD-TECHNICAL-SEED-LOTS — dados do lote de semente na calculadora

**Prioridade média, não iniciado.** Depende da resposta do fornecedor do UltraFV3.

Fatos (19/11/2026):

- Peneira, germinação, pureza e PMS existem só no PDF do termo de conformidade ou do boletim de análise. Várias
  culturas não têm PMS nesse documento.
- O ERP tem do lote o número, o vencimento, a categoria, o fabricante e o Renasem. A integração atual não lê lotes:
  de `/products` só vem o saldo (`QTD_ESTOQUE`) por produto e classificação.
- O vendedor não sabe o lote na venda: o lote é definido no faturamento e sai na NF.
- Não há tabela pública de PMS ou sementes/kg por peneira (Embrapa, MAPA, ABRASEM). A Portaria MAPA 538/2022
  (art. 187) revogou a IN 9/2005, e o rótulo do art. 120 não tem peneira.

Hoje o modo "Resposta rápida" do Assistente Técnico calcula sementes por metro sem lote, com a germinação digitada
ou o mínimo legal do MAPA.

Plano:

- Cadastro de lote no CRM a partir do upload do PDF do termo ou boletim: germinação, pureza e validade do teste
  obrigatórias; PMS e peneira opcionais. Validade vencida tira o lote da calculadora.
- Dois usos:
  - (a) faixa de sementes por metro dos lotes em estoque, no modo rápido;
  - (b) regulagem pós-faturamento pelo lote da NF, enviada ao cliente.
- Decisões já tomadas:
  - conferência obrigatória por gerente ou diretor antes de o lote aparecer na calculadora;
  - PDF guardado no banco, com limite de 2 MB;
  - IA externa só para PDF com texto, enviando apenas o trecho de resultados (PDF escaneado: digitação manual com o
    PDF ao lado).
- Precisa de migration (modelo de lote), com evidência de schema.

Perguntas para o fornecedor do UltraFV3:

- Existe um endpoint de lotes? Caminho, método, autenticação (o mesmo token de `/auth/login`?), paginação, filtros
  (por produto, só com saldo, alterados desde uma data) e limites.
- Quais campos ele traz: número, vencimento, categoria, fabricante, Renasem, safra, saldo por lote e filial ou
  depósito? Como liga ao produto (`CODPRODUTO` + `CODPRODUTO_CLAS`)? O número do lote é único por produto ou no ERP?
- A NF ou o faturamento traz o lote de cada item, e isso aparece em alguma rota, como `/orders`, `/orderStatus` ou
  uma rota de notas?
- O ERP guarda resultados do boletim (germinação, pureza, PMS, peneira, data do teste) ou o PDF anexado?
- A classificação (`CODPRODUTO_CLAS` / `DSCPRODUTO_CLAS`) representa peneira em algum produto de semente?
- Um exemplo de resposta com dados fictícios.

### TD-VPS-TAILSCALE-DEPENDENCY — ERP e DNS dos containers dependem do Tailscale da VPS

**Prioridade média** (era alta antes do alerta). A integração com o ERP (`ULTRAFV3_BASE_URL`) passa pelo Tailscale
da VPS, e o DNS dos containers também depende dele. Em 15/11/2026 a VPS saiu da conta do Tailscale e os containers
ficaram sem DNS: IA, transcrição de áudio do WhatsApp, Evolution e ERP pararam juntos. A expiração de chave do
Tailscale está desativada. O DNS do host não depende do Tailscale (aponta para DNS públicos do Google); só os
containers herdam o resolvedor do Tailscale (MagicDNS).

~~Falta alerta.~~ Desde 22/11/2026 (#1056, rota corrigida no #1057) o job `check-network` do VPS Drift Detection
verifica de hora em hora o `GET /salesmen` do ERP sem credenciais (200 a 499 = rede ok; alerta com 5xx, sem
resposta ou timeout) e o DNS de dentro da API e, na falha, diz se o Tailscale da VPS está logado e se o peer do ERP
está online. A 1ª versão chamava `/health`, que não existe no ERP, e deu alarme falso (HTTP 404) no run manual de
22/11. Detalhes em `DEPLOY_GUIDE.md`, seção "Alerta de rede (ERP, DNS e
Tailscale)".

Pendências:

- Confirmar se o e-mail de falha do GitHub chega (o GitHub avisa quem criou ou alterou o cron por último). Se não
  chegar: alerta por ausência de sinal (Healthchecks.io ou similar) avisado pelo runner, em PR separado.
- Tirar a dependência: containers com DNS próprio que não passe pelo resolvedor do Tailscale (mudança de compose,
  com aprovação).
- Opcional: mostrar o DNS dos containers na Saúde da Plataforma, só como informação.
- `scripts/smoke/vps-drift-detection-safety.mjs` está desatualizado (espera textos e cron antigos) e não é chamado
  por nenhum script do `package.json`; quem cobre o workflow é `scripts/smoke/production-deploy-safety.mjs`.

Relacionado: incidente de 31/08/2026 (máquina do ERP fora do Tailscale) em `docs/DEPLOY_GUIDE.md`, seção "PR827
final — histórico legado e incidente UltraFV3/Tailscale".

### TD-TECHNICAL-CATALOG — Assistente Técnico e Catálogo Técnico

**Prioridade média.** As correções rápidas da tela (padrões ao trocar de cultura, aviso de faixa, perda a campo,
textos) já entraram. Desde 20/11/2026 (código pronto, aguardando merge) a página tem só o cartão "Recomendação de
semeadura" (`components/technical/SeedingRecommendation.tsx`); os cartões "Calculadora de Semeadura", "Indicação
rápida kg/ha" e "Valor Cultural (VC)" saíram, com a chave `technical_assistant_vc_last` do navegador. As contas
continuam em `apps/web/src/lib/technicalAssistant.ts`. Fica pendente:

- **`GET /technical-cultures` sem login** (`apps/api/src/app.ts`): fica antes do `authMiddleware` e devolve slug,
  nome e categoria das culturas ativas. Nenhuma tela usa. Quem chama: `scripts/smoke/api-endpoints-smoke.mjs`
  (CI, sem token, só aviso se falhar) e `apps/api/scripts/smoke.sh` (fora de scripts e workflows, falha se não vier
  200). Proteger com login exige ajustar os dois smokes antes.
- **Dados do catálogo:** padrões repetidos entre culturas, culturas sem faixa kg/ha e valores do seed e da lista
  usada sem conexão (`CULTURE_FALLBACKS`) que a própria calculadora contradiz (ex.: PMS do milho muito abaixo do
  usual). Preenchimento com fonte por número fica em PR próprio.
- **Modelo por categoria:** forrageiras já seguem pela dose de SPV (kg/ha) na Recomendação de semeadura; cobertura
  depende de solteira, mistura ou lanço e ainda usa a conta por plantas/ha. Categoria é texto livre e as faixas por
  objetivo (`goalsJson`) não têm edição na tela.
- **Sem registro de quem alterou** o catálogo nem de onde veio cada número, e a tabela não tem `tenantId`.
- **Desativar cultura pelo import** (código pronto, aguardando merge, 20/11/2026): o `importTechnicalCatalog` aceita a
  lista `"desativar": [{ "slug", "motivo" }]` no `technicalCatalog.json`. A simulação mostra
  `culturasParaDesativar`, `jaInativas` e `desativarAusentesNoBanco`; o `--expect` conta criar + atualizar +
  desativar; slug ausente do banco impede o `--apply`. Só grava `isActive=false` (nenhum outro campo, nunca apaga,
  nunca reativa); o backup guarda a lista e o `--restore` reativa.
- **Catálogo por espécie/grupo** (código pronto, aguardando merge, 20/11/2026): `technicalCatalog.json` com 47
  culturas (22 novas), rótulos por espécie ("Braquiária híbrida", "Panicum híbrido", "Panicum maximum"), cultivares
  só como exemplo nas observações e `sorgo-brs-661` na lista `desativar`. Fonte do tipo `"comercial"` (link null) só
  para recomendação do fornecedor sem documento publicado (amendoim forrageiro). O script ainda não rodou na VPS
  (simulação → apply com backup → conferência).
- **`apps/api/prisma/seed.js` com rótulos antigos:** os slugs foram mantidos e só o catálogo mudou; o seed (banco
  novo/preview) continua criando "Brachiaria Híbrida Mulato II", "Panicum Quênia", "Panicum Mombaça" e sem as
  culturas novas. Mexer nele exige evidência de schema; fica para quando houver mudança em `prisma/`.
- **`GET /technical-cultures` com `take: 50`:** com 47 culturas ativas o limite está perto; acima de 50 a rota corta
  a lista (a tela do Assistente usa `/technical/cultures` com `pageSize: 100`).
- **Ideia futura — mixes de sementes** (ex.: mixes de cobertura ou de trigos para silagem): hoje entram só como
  exemplo nas observações da cultura. Um mix teria composição por espécie e dose própria; não entra no catálogo
  atual.

### TD-ERP-ORDER-CURRENT-VALUES — aba Pedidos mostra os valores lançados no CRM, não os atuais do ERP

**Aguardando o fornecedor do UltraFV3.** Depois do envio, o financeiro altera no ERP o preço unitário e às vezes a
forma de pagamento, a condição e a data de entrega. A aba Pedidos continua mostrando os valores do envio
(`payloadSent.VALOR_LIQUIDO` e os itens da oportunidade) no card, no "Valor total" do topo e no detalhe; Faturado,
Expedido, Cancelado e A expedir aparecem "Não informado".

Motivo: o único endpoint de leitura de pedido que o Gest-o usa é o `GET /orderStatus`, e a resposta real traz só
`PEDIDO_ID_IMPORTACAO` e `SITUACAO_PEDIDO` (sem itens, preço, valor líquido, quantidades, forma, condição ou data
de entrega). Ele também ignora o filtro `?pedido=` e devolve todos os pedidos. Nenhum outro endpoint do repositório
(`/partnerTitles`, `/financialProfiles` e cadastros) liga valores a um pedido. Foi pedido ao fornecedor um endpoint
que, pelo `PEDIDO_ID_IMPORTACAO` ou pelo número, devolva o pedido atual com cabeçalho e itens, e o filtro funcionando.

Plano já mapeado (branch `fix/pedidos-valores-do-erp`, sem commits), para quando houver o endpoint:
- o pedido passa a mostrar os valores atuais do ERP (card, total do topo, detalhe e itens);
- o valor lançado continua em `payloadSent` (nunca alterado) e aparece como "Valor lançado no CRM", com o aviso
  "Ajustado no ERP" e a diferença quando forem diferentes;
- as quantidades por item (faturada, expedida, cancelada, a expedir) saem do ERP;
- valores atuais guardados sem migration (registro do pedido em JSON, mantido quando a consulta não acha o
  pedido) ou, se preferido, em colunas próprias para somar no banco (decidir com o formato real da resposta);
- script com simulação e `--apply` para preencher os pedidos antigos já ajustados.

Fora deste plano: o ganho efetivo (Dashboard, metas, relatórios, curva ABC, valor estimado do cliente) usa o
valor da oportunidade, e o PDF do pedido usa `payloadSent`. Levar o valor do ERP para essas métricas e para o
futuro módulo de bônus é uma decisão separada.

### TD-ERP-ORDER-STATUS-PAYLOAD-SIZE — `lastStatusPayload` guarda a resposta inteira do `/orderStatus`

Como o `/orderStatus` devolve todos os pedidos, cada consulta grava em `ErpOrderSync.lastStatusPayload` de **cada**
pedido a resposta inteira (cerca de 126 registros hoje, crescendo com o número de pedidos). Não há dado pessoal
(só identificador de importação e situação), mas o espaço cresce de forma quadrática. Avaliar guardar só o registro
do pedido (`findErpOrderRecord`) mais a auditoria da consulta (`outcome`, `matched`, `queryOrder`, `correlationId`).
A leitura da tela já usa só o registro do pedido.
