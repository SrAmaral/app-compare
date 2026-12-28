# AEM Migrator

App desktop (Electron) que substitui os scripts de `../old/scripts` para subir,
copiar, comparar e excluir conteúdo nos ambientes AEM da Adobe, com progresso
visual, log legível e histórico de todas as execuções.

## Rodar

```bash
cd app
npm install
npm start          # abre o app
npm run dev        # abre com DevTools
npm test           # testes (tasks rodando contra um AEM falso)
npm run mock-aem   # AEM falsos em :4601 (DEV, 601 assets) e :4602 (PROD), token "good-token",
                   # e IMS falso em :4603 (grava uma credencial de serviço de teste no tmp)
```

Primeiro uso: **Ambientes → Importar .env dos scripts antigos** e escolha o
`.env` da raiz do projeto. `AEM_URL/AEM_TOKEN` vira "AEM (padrão)",
`AEM_DEV_*` vira "DEV" e `AEM_PROD_*` vira "PROD".

## Credencial de serviço (sem trocar token todo dia)

Em vez do token de desenvolvimento (24 h), cada ambiente pode usar a
**credencial de serviço** do AEM as a Cloud Service:

1. Developer Console do ambiente → aba **Integrations** → **Service Credentials**
   → gerar/baixar o JSON (`id`, `org`, `privateKey`, `publicKey`,
   `technicalAccount.clientId`, `technicalAccount.clientSecret`, `imsEndpoint`,
   `metascopes`).
2. No app: **Ambientes → Editar → Autenticação: Credencial de serviço** →
   **Carregar arquivo .json** (ou colar o conteúdo).

A credencial vale ~1 ano (validade do certificado em `publicKey`, mostrada na
lista de ambientes, com aviso 30 dias antes). O app assina um JWT (RS256) com a
`privateKey` e troca no IMS (`/ims/exchange/jwt`) por um access token de 24 h,
guardado só em memória. Se o AEM responder 401/403 no meio de uma execução, um
token novo é gerado sozinho e a execução segue sem pausar. **Gerar e copiar
token** coloca um access token na área de transferência para usar em outras
ferramentas (curl, Postman).

A conta técnica (`...@techacct.adobe.com`) precisa estar num grupo com
permissão no AEM, senão o token é aceito mas as operações voltam 403.

## Scripts antigos → tarefas

| Script antigo | Tarefa no app |
|---|---|
| `copy-dev-to-prod-assets.js` | Copiar assets entre ambientes |
| `list-dev-assets.js` | Inventariar assets |
| `script.js` | Enviar pasta local para o DAM |
| `download-and-upload-oldfunds.js`, `download-and-upload-newfund175.js`, `download-and-upload-oldfunds-errors.js` | Documentos de fundos (perfil *oldfunds* ou *newfund175*) |
| `compare-aem-assets.js`, `run-compare-assets.sh` | Comparar planilhas × AEM |
| `upload-missing-assets.js` | Enviar faltantes (CSV → AEM) |
| `upload-distribuidores-cf.js` | Distribuidores → Content Fragments |
| (novo) | Comparar produção original × nova (CSV do que falta no ambiente novo, com autor, data e publicação) |
| (novo) | Validar CFs × tabelas, Criar CFs faltantes e Despublicar e excluir CFs só no AEM (BEM DTVM, 9 entidades) |
| `delete-aem-folder-recursive.js` | Excluir pasta recursivamente (simulação ligada por padrão; exclusão real pede para digitar o caminho) |
| (novo) | Publicar assets não publicados (verificação por pasta, publicação em lotes) |
| (novo) | Auditar arquivos × planilhas (duplicados com/sem `_d=`, fora da planilha, em outra pasta, faltantes) |
| (novo) | Arquivos do AEM fora das planilhas (varre todas as pastas de fundos, não só as das planilhas) |
| (novo) | Despublicar e excluir arquivos fora das planilhas (a partir do CSV acima; simulação ligada por padrão) |
| (novo) | Arquivos duplicados na mesma pasta (mesmo conteúdo, nome ou `_d=` diferentes; só leitura) |
| (novo) | Despublicar e excluir duplicados que podem ser apagados (a partir do CSV acima; simulação ligada por padrão) |

Todo upload agora usa o mesmo fluxo Direct Binary Access
(`initiateUpload → PUT → completeUpload`); a dependência `@adobe/aem-upload`
saiu.

## Documentos de fundos: só o que falta

Aceita várias planilhas (CSV/XLSX) no mesmo run. Datas `AAAA-MM-DD` (exportação SQL), `DD/MM/AAAA` (exportação .xlsx) e serial do Excel; a data de referência vem de `FDO_D_DATEREFERENCE`, `DOC_DATA_REFERECIA` ou `DOC_DT_REFERENCIA`. Com o perfil **Automático**
(padrão), cada planilha usa o perfil pelo nome ou pelas colunas
(`NEWFUNDO175` / `FUNDO175_ID` = NewFund175; senão, fundos antigos). Documento
repetido entre planilhas (mesmo `doc_caminho`) é processado uma vez. Arquivo
vazio na origem (0 bytes) é ignorado e vai para o CSV "vazios na origem".

Nos modos *Download + upload* e *Apenas upload*, cada linha é procurada no AEM
**antes** do download (nome da tabela ou qualquer sufixo `_d=`). Se já existe,
pula sem baixar. Cada pasta é listada uma vez só.

Atalho: no campo **Planilha de documentos**, "Usar arquivo gerado por uma
execução…" oferece o CSV **Faltantes no AEM** de um *Comparar planilhas × AEM*
já feito. Com ele, a execução processa só os faltantes, usando `aem_path`
(destino, inclusive NewFund175) e `local_path` do CSV.

## Publicar depois de subir

As tarefas que sobem arquivos (Copiar entre ambientes, Documentos de fundos,
Enviar faltantes, Enviar pasta local) têm a opção **Publicar cada arquivo
depois de subir** (desligada por padrão). Cada arquivo enviado entra numa fila
que roda junto com os uploads: espera `jcr:content/dam:assetState` virar
`processed` (até 10 min, configurável), para não publicar o asset sem
renditions, e publica com a Replication API (`POST /bin/replicate.json`,
`cmd=Activate`).

- **Publicar também os que já existiam** (opções avançadas) publica os
  arquivos que a execução pulou por já estarem no AEM.
- 403 na publicação = conta sem permissão de replicar: vira falha do item, não
  pausa a execução.
- O que não foi publicado (falha, ou execução parada com a fila cheia) vai para
  o CSV "Não publicados". **Reexecutar falhas** tenta de novo sem reenviar o
  binário: o arquivo aparece como "já existe" e só é publicado.

### Publicar em massa: "Publicar assets não publicados"

Para volumes grandes, suba sem publicar e rode esta tarefa depois. Ela lê o
status de cada **pasta** com uma chamada (`pasta.2.json` traz o `jcr:content`
de todos os assets: `cq:lastReplicationAction`, `dam:assetState`) e publica
em **lotes** (vários `path` na mesma chamada da Replication API).

- Fonte: CSV com `aem_path` (faltantes enviados, "Não publicados" de outra
  execução) ou varredura de pastas.
- **Arquivos por lote** e **lotes em paralelo** configuráveis. Se um lote
  falha, os arquivos dele são publicados um a um para isolar o problema.
- Assets ainda em processamento ficam para a próxima rodada (opção avançada
  para publicar mesmo assim). Rodar de novo só publica o que falta.
- **Simulação** gera o CSV do que não está publicado sem publicar nada.

## Comparar produção original × nova

Varre a mesma pasta (padrão `/content/dam`) nos dois ambientes e casa os
arquivos e content fragments pelo caminho completo. Só leitura.

- `faltantes-no-novo.csv`: **só** o que existe no original e falta no novo, com
  `adicionado_por`, `adicionado_em`, `publicado` (`sim`, `sim (alterado
  depois)`, `não`...), `publicado_em` e `publicado_por`. **Faltantes adicionados
  a partir de** restringe pela data de criação.
- `conteudo-diferente.csv`: existe nos dois com conteúdo diferente. Arquivos
  pelo `dam:sha1` (sem hash: tamanho e, se igual, download em memória); content
  fragments pelo título, model e campos de cada variação, com o nome dos campos.
- `nao-verificados.csv`: pasta que não pôde ser lida ou conteúdo que não deu
  para comparar. O que está numa pasta não lida do ambiente novo sai aqui, não
  como faltante, e a execução termina com aviso.

Datas no horário desta máquina. `adicionado_por` é o `jcr:createdBy`: em arquivo
subido por migração, é a conta que rodou a migração. `publicado` é o estado
atual no author: publicado e depois despublicado aparece como `não`. Arquivo
movido ou renomeado conta como faltante. Os que existem só no novo não são
listados.

## Arquivos do AEM fora das planilhas

O *Auditar* só lê as pastas `{fundo}/{categoria}` que aparecem nas planilhas.
Esta tarefa faz o caminho inverso: varre **todas** as pastas sob as raízes
informadas (padrão `funds`, que inclui `NewFund175` e `Fund175`) e lista cada arquivo que
não casa com uma linha da planilha (mesma pasta, nome sem `_d=`). Só leitura.

Motivos: `fundo_fora_da_planilha`, `categoria_fora_da_planilha`,
`arquivo_fora_da_planilha`, `em_outra_pasta` (o nome está na planilha, em outra
pasta) e `fora_da_estrutura` (fora de `{fundo}/{categoria}/arquivo`). Cada
linha traz publicação (`sim`, `sim (alterado depois)`, `não`...), última
publicação e quem publicou, estado no DAM, título, formato, tamanho, criação,
alteração e link para o asset no author. Gera também um resumo por pasta.

Aceita as três planilhas: SBFDO_FUNDDOCUMENT, TB_NEWFUNDO175_DOCUMENTO e
TB_FUNDO175_DOCUMENTO (`idFundo;idDocumentoCategoria;arquivo`). O mesmo
documento aparece no AEM em layouts diferentes, e a opção **Pasta esperada de
cada linha** (padrão: qualquer uma) aceita todos:

| Planilha | Pastas aceitas |
|---|---|
| SBFDO | `funds/{FDO_N_ID}/{cat}` (regra do upload do app) e `funds/{FDO_FUN_N_ID}/{cat}` (= `FDO_C_PATH`) |
| NEWFUNDO175 | `funds/NewFund175/{FUNDO175_ID}/{cat}` e `funds/Fund175/{id}/{cat}` do `DOC_CAMINHO` |
| TB_FUNDO175 | `funds/Fund175/{idFundo}/{cat}` (= `arquivo`) |

O nome casa ignorando o `_d=DD-MM-AAAA` e, com **Ignorar diferenças de
caracteres no nome** (padrão), também maiúsculas, acentos, pontuação e espaços:
`Regulamento (20.....PDF` na tabela casa com `Regulamento (20-_d=09-10-2015.pdf`
no AEM. A coluna `casou_por` mostra qual regra casou (com o inventário completo
ligado).

Cada pasta é lida com `.3.json` (asset + `jcr:content` + `metadata` numa
chamada). Pasta larga demais cai para `.1.json`, depois Assets API em páginas;
se a raiz nem assim lista, as subpastas vêm do QueryBuilder (`path.flat`). Se
o QueryBuilder também falhar, só as pastas de fundo da planilha são lidas e a
execução termina com aviso (fundos que existem só no AEM ficam de fora).

### Despublicar e excluir os de fora da planilha

A tarefa **Despublicar e excluir arquivos fora das planilhas** lê o CSV
`fora-da-planilha_*.csv` (escolha "Usar arquivo gerado por uma execução…") e,
para cada arquivo:

1. confere o estado atual no AEM (`_jcr_content.json`): o que já não existe é
   pulado;
2. despublica os publicados com a Replication API (`cmd=Deactivate`, em lotes;
   lote com erro cai para um a um);
3. exclui do author (`:operation=delete`). Arquivo que não despublicou **não é
   excluído**, para não ficar no publish sem dono no author.

**Sem fantasmas no publish** (vale também para a exclusão de duplicados):

- todo arquivo é despublicado antes de excluir, mesmo os que o author mostra
  como não publicados (o status de replicação do author pode estar errado);
- o `Deactivate` é aceito na hora mas chega ao publish depois: com **Conferir
  no publish** (padrão), a tarefa consulta o publish (HEAD sem login, com
  parâmetro para não pegar cache) até o arquivo responder 404, e só então
  exclui no author. O que continua no publish após a espera (padrão 120 s)
  fica no author como `ainda_no_publish`; **Reexecutar falhas** tenta de novo;
- a URL do publish é deduzida do author (`author-pX-eY` → `publish-pX-eY`) ou
  informada nas opções avançadas;
- arquivo que já não existe no author mas o publish ainda serve aparece como
  `fantasma_no_publish`;
- o resultado traz `no_publish_antes` e `no_publish_depois` por arquivo.

- Exige as colunas `motivo` e `aem_path`: um CSV de outro tipo é recusado.
  Linhas `na_planilha` (inventário completo) nunca são excluídas.
- `em_outra_pasta` fica fora por padrão (pode ser a única cópia do documento);
  ligue **Excluir também os "em outra pasta"** para incluir. Opções avançadas:
  motivos a excluir, pastas a preservar, despublicar mesmo os que não aparecem
  como publicados.
- **Simulação** (padrão) gera o CSV do que seria despublicado e excluído, que
  também pode ser usado como entrada. Exclusão real pede para digitar
  `EXCLUIR`. **Processar no máximo N** serve para o primeiro teste.
- Gera `exclusao-fora-da-planilha_*.csv` com o resultado por arquivo;
  **Reexecutar falhas** tenta de novo só os que falharam.

## Arquivos duplicados na mesma pasta

Acha, dentro de cada pasta (ex.: `{fundo}/{categoria}`), arquivos com o
**mesmo conteúdo** mesmo quando o nome muda (`_d=` ou timestamp diferentes,
`Ata (1).pdf`...). Compara pelo `dam:sha1` do AEM; só arquivos de mesmo tamanho
são candidatos, e o que não tem hash é baixado em memória para calcular. Só
gera relatório: não altera nada no AEM.

Com as **planilhas do banco** (SBFDO, NEWFUNDO175, TB_FUNDO175), cada linha da
tabela atende **uma** cópia (a que casa melhor: `_d=` igual à data de
referência, depois nome). Assim cada cópia ganha:

| Veredito | Origem | Significado |
|---|---|---|
| `FONTE_DE_VERDADE` | banco | A que fica. Com várias linhas para o mesmo PDF, a linha cadastrada primeiro (ou a última, configurável) |
| `NAO_APAGAR` | banco | Tem linha própria no banco: o PDF foi cadastrado de novo na origem. Apagar deixa a linha sem arquivo; corrigir antes a tabela |
| `PODE_APAGAR` | carga | Nenhuma linha depende dela: cópia criada na subida |
| `REVISAR` | | Sem planilhas, ou sem hash para confirmar |

Situação do grupo: `duplicado_na_carga` (uma linha, várias cópias),
`duplicado_no_banco` (uma linha por cópia), `banco_e_carga` (os dois) e
`fora_do_banco`. A coluna `explicacao` diz em texto o porquê, com a linha e o
ID do documento (`FDO_N_ID`, `DOC_ID`, `idFundoArquivo`).

Relatórios:

- `duplicados-mesmo-conteudo.csv`: uma linha por cópia, com veredito, origem,
  explicação, fonte de verdade, linha do banco, datas, publicação e hash (as
  colunas da versão anterior, como `acao`, `na_planilha` e
  `origem_duplicidade`, continuam).
- `duplicados-por-grupo.csv`: uma linha por grupo: situação, fonte de
  verdade, o que pode e o que não pode apagar, linhas do banco envolvidas e
  espaço liberado.
- `duplicados-pode-apagar.csv`: só as cópias `PODE_APAGAR`.
- `duplicados-no-banco.csv`: as linhas da tabela que repetem o mesmo PDF
  (fonte de verdade e duplicadas), para corrigir na origem.
- `duplicados-por-pasta.csv` e, se houver, `duplicados-erros.csv`.

Na tela, os itens aparecem como *Fonte de verdade*, *Pode apagar* e *Não
apagar* (filtráveis), e o log mostra o resumo e exemplos de cada situação.

### Despublicar e excluir os duplicados que podem ser apagados

A tarefa **Despublicar e excluir duplicados que podem ser apagados** lê
`duplicados-pode-apagar_*.csv` (ou `duplicados-mesmo-conteudo_*.csv`, usando só
as linhas `PODE_APAGAR`) e, para cada cópia, confere no AEM antes de mexer:

- a cópia ainda existe (se não, pula);
- a **fonte de verdade** existe, não está ela mesma na lista para apagar e tem
  o **mesmo `dam:sha1`** da cópia;
- a fonte de verdade está publicada (**Só excluir se a fonte de verdade estiver
  publicada**, ligado por padrão), para não tirar o documento do site.

O que não passa vira `bloqueado` e fica no AEM. O resto é despublicado
(`Deactivate`, em lotes), conferido no publish e excluído; o que não despublica
ou não sai do publish não é excluído.
Situações aceitas: `duplicado_na_carga` e `banco_e_carga` (padrão) e
`fora_do_banco` (opcional). `NAO_APAGAR` e `FONTE_DE_VERDADE` nunca são lidos.
Simulação ligada por padrão, **Processar no máximo N** para o primeiro teste e
exclusão real com confirmação digitada (`EXCLUIR`). Gera
`exclusao-duplicados_*.csv` com o resultado por arquivo e a fonte de verdade de
cada um; **Reexecutar falhas** tenta de novo só os que falharam.

A despublicação e a exclusão são as mesmas de *Despublicar e excluir arquivos
fora das planilhas* (`src/core/unpublish-delete.js`).

## Content Fragments BEM DTVM: validar e criar a partir das tabelas

Duas tarefas usam as exportações do "Consulta das Bases - BEMDTVM" (uma pasta
com os `.xlsx`, ex. `SBDIS_DISTRIBUTOR_20261013220228.xlsx`; vale o mais
recente de cada tabela):

- **Validar CFs × tabelas** (só leitura): casa cada linha com o CF de mesma
  chave e gera CSVs com *igual*, *divergente* (campo a campo), *novo* (só na
  tabela) e *só no AEM*.
- **Criar CFs faltantes**: cria, pela OpenAPI de Content Fragments
  (`POST /adobe/sites/cf/fragments`), as linhas que não têm CF. Simulação ligada
  por padrão; "Criar no máximo N por entidade" para o primeiro teste real; relê
  cada CF criado e confere; publicação opcional.

Uma definição por entidade em `src/cf-entities/` (pasta, model, tabelas, chave,
nome do node, coluna → campo), conferida contra os CFs existentes:

| Entidade | Tabela(s) | Pasta | Chave |
|---|---|---|---|
| distribuidores | SBDIS_DISTRIBUTOR | `distributors` | id |
| gestores | SBMNG_MANAGER | `gestores-de-fundos` | id |
| assessores | SBAAG_AUTONOMOUS_AGENT | `assessores` | CNPJ |
| categorias-documentos | SBDCA_DOCUMENTCATEGORY | `categorias-de-documentos` | id |
| categorias-fundos | TB_FUNDO175_CATEGORY | `categorias-de-fundos` | id |
| tipificacao | TB_FUNDO175_TYPIFICATION | `tipificacao-de-fundos` | id |
| tributacao | TB_FUNDO175_TRIBUTATION | `tributação-de-fundos` | id |
| classes-fundos | TB_NEW_FUNDO175 + TB_FUNDO175 | `classes-de-fundos` | CNPJ (id = sequência do AEM) |
| fundos | TB_NEW_FUNDO175 + TB_FUNDO175 + SBFUN_FUND | `fundos` | fundoId |

Os fundos referenciam categoria/tributação/tipificação (pelo id), classes (CNPJ)
e gestores (nome em `TB_FUNDO175.gestores`). Com "Todas", a criação segue essa
ordem e o fundo já referencia o que foi criado na mesma execução. Referência
que não resolve vira erro do item (o CF não é criado). SBFCL_FUNDCLASSIFICATION
não tem pasta de CF; `assessores-pf` não tem tabela de origem.

### CFs duplicados

**CFs duplicados (BEM DTVM)** (só leitura) agrupa, em cada entidade, os CFs com
a mesma chave, o mesmo nome (sem acento, caixa e espaços; nome HTML dos fundos
vira texto) ou o mesmo CNPJ válido. Por padrão procura em todo
`content-fragments`, pelo model, e marca o CF fora da pasta da entidade. Classes
não entram por nome ("CLASSE A" repete entre fundos); entram por CNPJ e `id`.

Mesma regra dos documentos: cada linha da tabela fica com um CF (o melhor entre
os de mesma chave); CF com linha própria veio da tabela, sem linha foi criado
no AEM.

| Situação do grupo | O que aconteceu |
|---|---|
| `duplicado_na_tabela` | cada CF tem a sua linha: a tabela já tem a repetição |
| `duplicado_na_criacao` | uma linha e CF(s) a mais sem linha, criados no AEM |
| `tabela_e_criacao` | as duas coisas |
| `fora_da_tabela` | nenhum CF do grupo tem linha |

Fonte de verdade: tem linha (ativa primeiro), mais referenciada por outros CFs,
publicada, mais antiga. Vereditos: `FONTE_DE_VERDADE`, `NAO_APAGAR` (tem linha
própria: corrigir a tabela antes), `PODE_APAGAR` (sem linha e ninguém aponta
para ele), `REVISAR` (sem linha mas referenciado, ou grupo sem nenhum CF na
tabela). CSVs: um por CF, por grupo, "pode apagar" (aceito em "Restringir a um
relatório" da exclusão; cópia com a mesma chave da fonte fica de fora dela),
repetições nas próprias tabelas e resumo por entidade.

### Despublicar e excluir os CFs só no AEM

**Despublicar e excluir CFs só no AEM (BEM DTVM)** recalcula, na hora e com o
mesmo cálculo da validação (todas as linhas, inativas inclusive), os CFs sem
linha de mesma chave nas tabelas. Opcional: restringir a um `cf-validacao.csv`
(linhas `only-in-aem`) ou à simulação anterior; só sai o que está no relatório
E continua só no AEM.

Não exclui (fica *bloqueado*):

- CF referenciado por outro CF das entidades (fundo → gestor, classe, categoria...);
- CF cujo caminho aparece em `/content` (busca fulltext no author: páginas, outros CFs);
- CF de entidade com linha da tabela com erro na validação (a chave dele pode
  estar nessa linha);
- o que não é mais content fragment.

Mesmo motor dos arquivos: despublica todos (Deactivate em lotes), confere no
publish e só então exclui do author. O publish não serve CF pelo caminho do DAM
(HEAD = 404 sempre), então a conferência usa o GraphQL do publish, sem
autenticação: `POST /content/_cq_graphql/banco-bradesco/endpoint.json` com
`{model}ByPath(_path: ...)`; "no resource available" = saiu. O nome da consulta
vem do schema (o AEM gera do título do model: `bemDtvmTributa__oDeFundosByPath`).
CF que continua no publish após a espera não é excluído. Simulação ligada por
padrão; frase de confirmação `EXCLUIR`.

## Onde ficam os dados

Padrão: `~/Documents/AEM Migrator/` (troque com a variável `AEM_MIGRATOR_DATA`).

| Caminho | Conteúdo |
|---|---|
| `logs/AAAA-MM-DD/<data>_run-<id>_<tarefa>.log` | Log completo em texto, um arquivo por execução, com cabeçalho dos parâmetros |
| `relatorios/` | CSVs gerados (falhas, inventários, faltantes, relatório de distribuidores) |
| `downloads/oldfunds`, `downloads/newfund175` | Arquivos baixados pela tarefa de fundos (reaproveitados nas próximas execuções) |
| `historico.sqlite` | Histórico: execuções, itens processados, arquivos gerados, retomada, ambientes |

## Arquitetura

```
src/
  main/        processo principal: janela, IPC, SQLite (node:sqlite), ambientes, RunManager
  worker/      processo isolado (utilityProcess) que executa UMA tarefa
  tasks/       uma tarefa por arquivo: metadados do formulário + run(ctx, params)
  core/        cliente AEM (retry, timeout, pausa em 401/403, upload binário), CSV/XLSX, limiter
  preload/     ponte segura (contextIsolation) entre interface e processo principal
  renderer/    interface Preact + htm, sem etapa de build
```

- **Cada execução roda num processo separado.** A interface nunca trava, e
  "Forçar parada" encerra só aquele processo.
- **Logs em arquivo, histórico no SQLite.** O worker manda logs, progresso e
  itens em lotes a cada 250 ms; o processo principal grava o `.log`, insere os
  itens no SQLite numa transação e repassa para a tela.
- **Retomada genérica.** Tarefas com `resumeScope` (hoje, a cópia entre
  ambientes) registram cada item concluído na tabela `checkpoints`. Rodar de
  novo com os mesmos parâmetros pula o que já foi feito. O CSV
  `copy-progress_*.csv` dos scripts antigos pode ser importado nas opções
  avançadas da cópia.
- **Token expirado não derruba a execução.** Um 401/403 pausa as requisições
  daquele ambiente e a tela pede o novo token; ao salvar, a execução continua.
- **Reexecutar falhas.** Tarefas com `buildRetry` montam um CSV só com os itens
  que falharam e iniciam uma nova execução ligada à anterior.
- **Tokens criptografados** com `safeStorage` (Keychain do macOS). Nunca vão
  para a interface nem para o log.

### Criar uma tarefa nova

1. Crie `src/tasks/minha-tarefa.js` exportando `id`, `name`, `category`,
   `description`, `params` (schema do formulário) e `async run(ctx, params)`.
2. Registre em `src/tasks/index.js`.

Dentro de `run`, use `ctx.client('env')` (cliente AEM do parâmetro `env`),
`ctx.log.info/warn/error/debug/section/kv`, `ctx.plan([...])` e
`ctx.phase(key, { total })` para as etapas, `ctx.progress({ done, counters })`,
`ctx.item({ status, source, target, detail })`, `ctx.artifact({ label, path, kind })`
e `ctx.summary({ cards })`. Respeite `ctx.stopping` / `ctx.onStop()` para a
parada graciosa.

Tipos de parâmetro: `env`, `text`, `damPath`, `number`, `boolean`, `select`,
`file`, `files`, `folder`, `list`. `artifactKinds` num campo `file` oferece os
CSVs gerados por execuções anteriores daquele tipo.

### Observações

- O import map em `renderer/index.html` está liberado na CSP por hash. Se
  editar o import map, recalcule o `sha256-…` da meta tag.
- `npm start` remove `ELECTRON_RUN_AS_NODE` do ambiente: terminais abertos a
  partir de extensões do VS Code às vezes herdam essa variável, e com ela o
  Electron roda como Node puro.
