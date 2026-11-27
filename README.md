# API Rino ERP

API do Rino ERP, um SaaS multi-empresas. Node + TypeScript + Express 5, PostgreSQL 14+ com Kysely e migrações em SQL puro.

| Área | Prefixo | Quem usa |
|---|---|---|
| Plataforma | `/api/plataforma` | Equipe do SaaS (área `/adm` do front): tenants, produtos, planos, usuários do adm |
| ERP | `/api` | Usuários de cada empresa (tenant) |
| Fiscal (legado) | raiz (`/nfce`, `/nfe`…) | Emissão de NF-e/NFC-e com um emitente do `.env` e `x-api-key` |

## Regras fundamentais (multi-tenant)

1. **Todo registro do ERP pertence a um tenant** (coluna `tenant_id`). O isolamento é feito pelo **próprio Postgres** com Row Level Security: a API informa o tenant da requisição e o banco só deixa ver e gravar as linhas dele. Uma consulta sem filtro **não** vaza dados de outra empresa.
2. **Cada tabela tem a sua sequência por tenant** (coluna `codigo`: 1, 2, 3… em cada empresa), gerada por trigger. Não dá para esquecer nem alterar depois. Para numerações avulsas (ex.: NFC-e por série) use `proximoNumero(trx, 'nfce:65:1')`. As sequências não têm buracos: se a transação é desfeita, o número volta.
3. **Toda consulta passa por uma transação com contexto**: `noTenant(req, trx => …)` nas rotas do ERP e `naPlataforma(req, trx => …)` nas da plataforma. Nunca use o `db` direto numa rota. A abertura (BEGIN + contexto do tenant) vai numa única ida e volta ao banco; não chame `trx.transaction()` dentro dela.
4. Os tokens têm **escopo** (`plataforma` ou `tenant`) e um não serve nas rotas do outro.

`npm run db:testar` prova essas regras no banco configurado (roda numa transação desfeita, não grava nada).

## Estrutura

```
src/
  server.ts            sobe a API (confere o isolamento e carrega o módulo fiscal)
  app.ts               monta as rotas (/api/plataforma, /api, fiscal)
  config/env.ts        variáveis do .env validadas (zod)
  core/                erros padronizados, validação, CORS, auth (senha scrypt, JWT, middlewares)
  db/
    migracoes/*.sql    migrações (NNNN_nome.sql), aplicadas em ordem
    esquema.ts         tipos das tabelas para o Kysely (camelCase ↔ snake_case automático)
    contexto.ts        comTenant / comPlataforma / proximoNumero
    migrar.ts          npm run db:migrar / db:verificar
    testarIsolamento.ts
  modulos/
    plataforma/        auth, usuarios, catalogo (produtos e planos), tenants
    erp/               auth (login, esqueci minha senha), pessoas (MÓDULO DE REFERÊNCIA)
  fiscal/              emissão NF-e/NFC-e (legado, ainda de um emitente só)
  testes/api.ts        teste de ponta a ponta (só banco local)
pacotes/
  fiscal/              @rinocode/fiscal — núcleo fiscal (workspace do npm)
```

### NFC-e na API (`src/modulos/erp/nfce`, `/api/nfce`, migração 0100)

Documento próprio, como a NFS-e: nasce da venda do PDV (`POST /nfce/da-venda/:vendaId`, cópia dos itens e
pagamentos) ou avulsa; enquanto pendente, itens e pagamentos mudam **sem mexer no estoque nem no financeiro** (isso é
só da venda; a venda guarda a situação em `vendas_pdv.nfce`, por gatilho). Emissão em 3 passos (numera a série online
e assina → envia → grava); SEFAZ fora → contingência off-line com o mesmo número, transmitida em segundo plano a cada
minuto (`iniciarTransmissaoNfce`, `NFCE_SEGUNDO_PLANO=off` desliga). Duplicidade (204/539) é conferida pela consulta
e a autorização existente é adotada; UF que recusa o QR Code 3 (407) recebe o 2 com o CSC. `NFCE_URL_SIMULADA` aponta
para a SEFAZ simulada dos testes.

### Núcleo fiscal (`pacotes/fiscal`, `@rinocode/fiscal`)

Monta, assina e transmite os documentos fiscais **sem banco e sem servidor**, para rodar igual na API, no PDV
instalado (Electron) e, depois, no mobile. A API grava, numera e responde; o pacote só faz o documento.

- `src/plataforma.ts`: o que o núcleo pede do ambiente (HTTP com mTLS, SHA-1/RSA, GZip). Para Node:
  `plataformaNode()` de `@rinocode/fiscal/node`.
- `src/erros.ts`: erros próprios (`FalhaComunicacao`, `CertificadoRecusado`, `CertificadoInvalido`); a API traduz
  para `ErroApi` (`src/core/certificado.ts`, `src/modulos/erp/nfse/sefin.ts`).
- Hoje: certificado A1, XMLDSig, NFS-e do padrão nacional (DPS, cancelamento, Sefin Nacional, DANFSe) e
  NFC-e (`src/nfe`): montagem e assinatura (leiaute 4.00), QR Code 3 (NT 2025.001, sem CSC; em contingência,
  assinado com o A1) e 2 (com CSC), contingência off-line (tpEmis 9), e o cliente SOAP dos web services 4.00
  por UF (status, autorização síncrona, consulta, cancelamento, inutilização). A seguir: NF-e.
- `src/nfe/uf.ts`: autorizador de cada UF, web services e URLs de QR Code/consulta (fontes no arquivo).
- `src/nfe/danfeNfce.ts`: DANFE NFC-e (cupom de 80 mm, PDF) a partir do XML.
- `src/node/icpBrasil.ts`: raízes da ICP-Brasil, que os servidores das SEFAZ usam e o Node não traz.
- O pacote não importa nada de `src/`. Checagem de tipos própria: `npx tsc --noEmit -p pacotes/fiscal`.
- Teste: `npm run teste:fiscal` (sem rede; SEFAZ simulada; valida os XML contra os esquemas oficiais em
  `pacotes/fiscal/esquemas/nfe` com Python + lxml).

Cada módulo tem `servico.ts` (esquemas zod + regras + banco) e `rotas.ts` (HTTP).

## Desempenho

Cada ida e volta ao banco custa a latência da rede (~50 ms do ambiente local até o servidor remoto; menos de 1 ms com API e banco no mesmo datacenter). Por isso:

- uma requisição faz o mínimo de consultas: prefira uma consulta com JOIN/LATERAL a várias em sequência (veja `listarTenants`);
- o pool mantém `DB_POOL_MIN` conexões abertas desde a subida (abrir uma custa ~300 ms);
- em produção, hospede a API na mesma rede do banco.

## Criando um módulo do ERP

1. **Migração** `src/db/migracoes/NNNN_modulo.sql` com as colunas padrão (copie de `0004_pessoas.sql`): `id`, `tenant_id`, `codigo`, `criado_em`, `atualizado_em`, `criado_por`, `atualizado_por`, `unique (tenant_id, codigo)`. Índices começam por `tenant_id`. Termine com `select registrar_tabela_tenant('tabela');` e `select conceder_app();`.
2. **Tipos** em `db/esquema.ts` (`interface XTabela extends ColunasTenant`) e registre em `Banco`.
3. **Módulo** `src/modulos/erp/<nome>/` copiando `pessoas/`: não grave nem filtre `tenant_id`/`codigo`, o banco faz isso.
4. Registre as rotas em `app.ts` no router `erp`.
5. `npm run db:migrar` (confere que a tabela ficou protegida e com log) e `npm run typecheck`.
6. **Log**: `registrar_tabela_tenant()` já liga o log de auditoria (quem, quando, antes × depois). Para a tela de logs mostrar nomes legíveis, inclua a tabela em `entidadesLog` (e rótulos de campos, se precisar) em `RinoErp/src/data/logs.ts`. Tabela fora de tenant: `select registrar_log_tabela('tabela');`.

Migração aplicada não se edita: crie outra.

## Configuração e comandos

1. `npm install` e copie `.env.example` para `.env` (`DATABASE_URL`, `JWT_SECRET`…).
2. `npm run db:migrar`: cria as tabelas e o 1º usuário master do `/adm` (a senha aparece no terminal, ou use `ADM_SENHA_INICIAL`).
3. `npm run dev`.

| Comando | O que faz |
|---|---|
| `npm run dev` | Sobe a API com nodemon: reinicia sozinha ao salvar arquivos de `src/` ou o `.env` |
| `npm start` | Sobe a API sem reinício automático (produção) |
| `npm run db:migrar` | Aplica as migrações pendentes, confere o RLS e cria o 1º master |
| `npm run db:verificar` | Só confere se todas as tabelas com `tenant_id` estão protegidas |
| `npm run db:testar` | Prova o isolamento e as sequências por tenant (não grava nada) |
| `npm run teste:api` | Teste de ponta a ponta via HTTP (grava dados: só banco local, com `EMAIL_MODO=console`) |
| `npm run typecheck` | Verificação de tipos |

**Role `rinoerp_app`:** a API troca para ela em cada transação (`SET LOCAL ROLE`) quando existe, garantindo o RLS mesmo com um usuário de conexão superusuário. Se o usuário do banco não puder criá-la, a API usa o próprio usuário, desde que ele não seja superusuário nem `BYPASSRLS` (senão se recusa a subir). As tabelas usam `FORCE ROW LEVEL SECURITY`, então o dono das tabelas também é filtrado.

## Endpoints

Respostas de erro: `{ erro, codigo, campos? }` (`campos` = mensagem por campo nas validações). Autenticação: `Authorization: Bearer <token>`.

### Plataforma (`/api/plataforma`)

| Método | Rota | Quem | Descrição |
|---|---|---|---|
| POST | `/auth/login` | — | `{ usuario, senha }` → `{ token, usuario }` |
| POST | `/auth/esqueci-senha` | — | `{ email }`: envia o link de redefinição (válido por 1 h) ao e-mail do usuário do adm. E-mail sem conta: 404 |
| POST | `/auth/redefinir-senha` | — | `{ token, senha }`: nova senha (mín. 6) e já entra → `{ token, usuario }`. O link vale uma vez |
| GET | `/auth/eu` | todos | Usuário logado |
| GET/POST/PUT/DELETE | `/usuarios[/:id]` | master | Usuários do adm (`master` / `operador`). Ninguém se exclui/rebaixa; sempre fica um master ativo |
| GET | `/produtos` · `/planos` | todos | Catálogo com contagem de planos/clientes |
| POST/PUT/DELETE | `/produtos[/:id]` · `/planos[/:id]` | master | Exclusão bloqueada (409) se houver planos/clientes vinculados |
| GET | `/tenants[/:id]` | todos | Clientes do SaaS com contrato vigente e administrador |
| POST | `/tenants` | todos | Cria tenant + contrato + 1º usuário administrador com a **senha inicial** (`admin.senha`, mín. 8) e envia o e-mail de boas-vindas (endereço e login, sem a senha) → `{ cliente, emailBoasVindas: 'enviado' | 'falhou' }` |
| PUT | `/tenants/:id` | master | Altera dados, contrato e administrador (`admin.senha` preenchida = redefine a senha dele) |
| PATCH | `/tenants/:id/situacao` | todos | `{ situacao }`. Operador só suspende cliente ativo |
| DELETE | `/tenants/:id` | master | Exclui o tenant e **todos** os dados dele |

### ERP (`/api`)

| Método | Rota | Descrição |
|---|---|---|
| POST | `/auth/login` | `{ email, senha }` → `{ token, usuario, empresa }`. Empresa suspensa: 403 |
| POST | `/auth/esqueci-senha` | `{ email }`: envia o link de redefinição (válido por 1 h). E-mail sem conta: 404; empresa suspensa: 403 |
| POST | `/auth/redefinir-senha` | `{ token, senha }`: nova senha (mín. 8) e já entra. O link vale uma vez |
| GET | `/auth/eu` | Usuário e empresa da sessão |
| GET | `/pessoas?papel=&situacao=&busca=&pagina=&limite=` | Listagem paginada `{ itens, total, pagina, limite }` |
| GET/POST/PUT | `/pessoas[/:id]` | Clientes, fornecedores e transportadoras |
| DELETE | `/pessoas` | `{ ids: [...] }` → `{ excluidos }` |

## Módulo fiscal (legado)

API HTTP para emissão de NF-e (modelo 55) e NFC-e (modelo 65), usando [NFeWizard](https://github.com/nfewizard-org/nfewizard-io) (GPL-3.0). Roda direto no Windows, sem Docker, Java nem OpenSSL.

> ⚠️ Fixada em **homologação** (`AMBIENTE = 2` em `src/fiscal/nota.ts`). A tributação é simplificada (CSOSN 102 / ICMS00, PIS/COFINS CST 07). Revise com o contador antes de ir para produção.

### Configuração

1. `npm install`
2. Copie `.env.example` para `.env` e preencha (certificado A1, emitente, CSC, `API_KEY`).
3. Coloque o certificado em `certificado/certificado.pfx`.

### Comandos

| Comando | O que faz |
|---|---|
| `npm run dev` / `npm start` | Sobe a API (porta `PORT`, padrão 3333) |
| `npm run status` | Testa certificado + status da SEFAZ |
| `npm run teste -- nfce [--cancelar]` | Emite (e cancela) uma NFC-e de teste |
| `npm run teste -- nfe [--cancelar]` | Idem para NF-e |
| `npm run typecheck` | Verificação de tipos |

### Endpoints

Todos exigem o header `x-api-key: <API_KEY>`.

| Método | Rota | Descrição |
|---|---|---|
| GET | `/status` | Status do serviço da SEFAZ |
| POST | `/nfce` | Emite NFC-e |
| POST | `/nfe` | Emite NF-e (destinatário obrigatório) |
| GET | `/notas/:chave/xml` | XML autorizado (`nfeProc`) |
| GET | `/notas/:chave/danfe` | DANFE / DANFCe em PDF |
| POST | `/notas/:chave/cancelar` | Cancela. Corpo: `{ "justificativa": "mín. 15 caracteres" }` |
| POST | `/inutilizar` | Inutiliza faixa de números nunca usados. Corpo: `{ "modelo": 65, "serie": 55, "numeroInicial": 10, "numeroFinal": 12, "justificativa": "mín. 15 caracteres" }` (`numeroFinal` opcional = um número só) |
| POST | `/dfe/sincronizar` | Busca as NF-e emitidas contra o seu CNPJ desde o último NSU e manifesta ciência nos resumos novos. Corpo opcional: `{ "ciencia": false }` |
| POST | `/dfe/baixar` | Baixa uma NF-e recebida pela chave (consulta → ciência → consulta). Corpo: `{ "chave": "..." }`. `202` = SEFAZ ainda não liberou o XML completo; chame de novo em alguns minutos |
| GET | `/dfe/recebidas` | Lista as notas recebidas e o estado da sincronização |
| GET | `/dfe/recebidas/:chave/xml` | XML completo (`nfeProc`) de uma nota recebida |

Exemplo de emissão (`numero` é opcional: sem ele, usa o próximo da sequência em `data/numeracao.json`):

```json
POST /nfce
{
  "serie": 55,
  "itens": [
    { "codigo": "10", "descricao": "REFRIGERANTE LATA", "ncm": "22021000", "cfop": 5102,
      "unidade": "UN", "quantidade": 2, "valorUnitario": 4.5 }
  ],
  "pagamentos": [{ "tPag": "01", "valor": 20 }],
  "destinatario": { "cpfCnpj": "11144477735", "nome": "CONSUMIDOR" },
  "informacoesComplementares": "Pedido 123"
}
```

`tPag`: 01 dinheiro, 03 crédito, 04 débito, 17 PIX, 99 outros. Se o pago for maior que o total, a diferença vai como troco.

Respostas de erro: `400` validação, `401` sem chave, `422` rejeição da SEFAZ (com `cStat`), `429` sincronização antes da espera de 1 hora (com `proximaConsulta`), `502` falha na comunicação/lib.

Distribuição DF-e: **sempre em produção** (a emissão segue em homologação; a ciência da operação é um evento real registrado na nota). Só NF-e modelo 55 e só notas em que o seu CNPJ é destinatário, transportador ou autorizado no `autXML` (para as próprias notas o emitente recebe 641). Sem documentos novos (137), a SEFAZ exige 1 hora até a próxima sincronização; insistir gera 656 e bloqueio temporário.

### Armazenamento

- `data/notas/<chave>.xml`: XML autorizado. `<chave>-cancelamento.json`: retorno do cancelamento.
- `data/danfe/<chave>.pdf`: PDFs (gerados sob demanda).
- `data/numeracao.json`: último número usado por `modelo-serie`.
- `data/inutilizacoes/`: retorno de cada inutilização (`modelo-serie-inicio-fim.json`).
- `data/recebidas/`: notas de terceiros. `<chave>.xml` completo, `<chave>-resumo.xml` resumo, `eventos/`, `indice.json` (lista) e `estado.json` (último NSU e próxima consulta permitida).- `tmp/`: XMLs e logs gravados pela própria lib (`tmp/Logs/*.jsonl` ajudam a investigar rejeições).

### Correções sobre a lib (`src/patches.ts` e `src/fiscal/`)

- SOAPAction errado na consulta de protocolo (todas as UFs) e nos eventos enviados ao SVRS (cancelamento de NFC-e na BA).
- `cDV` precisa existir no objeto na posição do schema (a lib monta o XML na ordem das chaves).
- O DANFE é gravado depois que a Promise resolve; o emissor espera o arquivo terminar.
- BA exige o grupo `autXML` na NF-e (`CONTADOR_CNPJ` ou, sem ele, o CNPJ da SEFAZ-BA).
