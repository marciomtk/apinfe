/*
 * Prova as regras fundamentais do multi-tenant direto no banco:
 *  - cada tenant só enxerga e grava os próprios registros (RLS);
 *  - o código é sequencial POR tenant e não pode ser alterado;
 *  - gravar sem contexto de tenant falha.
 * Tudo roda numa transação desfeita no final (ROLLBACK): seguro em qualquer banco.
 *   npm run db:testar
 */
import assert from 'node:assert/strict';
import { env } from '../config/env.js';
import { pool } from './conexao.js';

const cliente = await pool.connect();
// Erro assíncrono da conexão não pode derrubar o processo sem relatório
cliente.on('error', (e) => console.error(`! erro na conexão: ${e.message}`));
let falhas = 0;

// Mesma regra da API (db/contexto.ts): usa a role da aplicação se o usuário do banco for membro dela
const { rows } = await cliente.query(
  `select case when exists (select 1 from pg_roles where rolname = $1) then pg_has_role(current_user, $1, 'member') else false end as membro`,
  [env.DB_ROLE_APP],
);
const membro = rows[0].membro as boolean;
const trocarRole = async () => {
  if (membro) await q(`set local role ${env.DB_ROLE_APP}`);
};

// Sem parâmetros vai pelo protocolo simples (também roda certo no PGlite, usado em testes locais)
const q = async <T = Record<string, unknown>>(texto: string, valores?: unknown[]) => (await (valores ? cliente.query(texto, valores) : cliente.query(texto))).rows as T[];

/** Contexto igual ao que a API usa (db/contexto.ts) */
async function contexto(c: { tenant?: string; plataforma?: boolean }) {
  await q(`select set_config('app.tenant_id', $1, true), set_config('app.usuario_id', '', true), set_config('app.plataforma', $2, true)`, [c.tenant ?? '', c.plataforma ? 'on' : 'off']);
  await trocarRole();
}

async function caso(nome: string, fn: () => Promise<void>) {
  await q('savepoint caso');
  try {
    await fn();
    await q('release savepoint caso');
    console.log(`✓ ${nome}`);
  } catch (e) {
    await q('rollback to savepoint caso');
    falhas++;
    console.error(`✗ ${nome}\n    ${e instanceof Error ? e.message : e}`);
  }
}

async function deveFalhar(fn: () => Promise<unknown>, trecho: RegExp) {
  await q('savepoint espera_erro');
  try {
    await fn();
  } catch (e) {
    await q('rollback to savepoint espera_erro');
    assert.match(String(e instanceof Error ? e.message : e), trecho);
    return;
  }
  throw new Error(`Era para falhar (${trecho})`);
}

try {
  await q('begin');

  // Dois tenants criados pela plataforma
  await contexto({ plataforma: true });
  const [a] = await q<{ id: string }>(`insert into tenants (tipo_pessoa, documento, nome, email) values ('juridica', '11222333000181', 'Teste A', 'a@teste.com') returning id`);
  const [b] = await q<{ id: string }>(`insert into tenants (tipo_pessoa, documento, nome, email) values ('juridica', '44555666000181', 'Teste B', 'b@teste.com') returning id`);
  if (membro) await q('reset role');

  await caso('sequência própria por tenant (A: 1, 2, 3 · B: 1, 2)', async () => {
    await contexto({ tenant: a.id });
    for (const n of ['A1', 'A2', 'A3']) await q(`insert into pessoas (nome, cliente) values ($1, true)`, [n]);
    if (membro) await q('reset role');
    await contexto({ tenant: b.id });
    for (const n of ['B1', 'B2']) await q(`insert into pessoas (nome, cliente) values ($1, true)`, [n]);
    const codigosB = (await q<{ codigo: string }>(`select codigo from pessoas order by codigo`)).map((r) => Number(r.codigo));
    assert.deepEqual(codigosB, [1, 2]);
    if (membro) await q('reset role');
    await contexto({ tenant: a.id });
    const codigosA = (await q<{ codigo: string }>(`select codigo from pessoas order by codigo`)).map((r) => Number(r.codigo));
    assert.deepEqual(codigosA, [1, 2, 3]);
    if (membro) await q('reset role');
  });

  await caso('tenant não enxerga, não altera e não apaga registros de outro', async () => {
    await contexto({ tenant: b.id });
    const nomes = (await q<{ nome: string }>(`select nome from pessoas`)).map((r) => r.nome);
    assert.ok(nomes.every((n) => n.startsWith('B')), `B viu: ${nomes.join(', ')}`);
    const alterados = await cliente.query(`update pessoas set nome = 'invadido' where nome like 'A%'`);
    assert.equal(alterados.rowCount, 0);
    const apagados = await cliente.query(`delete from pessoas where nome like 'A%'`);
    assert.equal(apagados.rowCount, 0);
    if (membro) await q('reset role');
  });

  await caso('tenant não grava registro em nome de outro tenant', async () => {
    await contexto({ tenant: b.id });
    await deveFalhar(() => q(`insert into pessoas (tenant_id, nome, cliente) values ('${a.id}', 'intruso', true)`), /row-level security/);
    if (membro) await q('reset role');
  });

  await caso('gravar sem contexto de tenant falha', async () => {
    await contexto({});
    await deveFalhar(() => q(`insert into pessoas (nome, cliente) values ('sem tenant', true)`), /sem tenant|row-level security/i);
    if (membro) await q('reset role');
  });

  await caso('código e tenant não podem ser alterados', async () => {
    await contexto({ tenant: a.id });
    await deveFalhar(() => q(`update pessoas set codigo = 99 where codigo = 1`), /código de um registro não pode ser alterado/);
    if (membro) await q('reset role');
  });

  await caso('tenant vê só o próprio cadastro em tenants e não altera', async () => {
    await contexto({ tenant: a.id });
    const ids = (await q<{ id: string }>(`select id from tenants`)).map((r) => r.id);
    assert.deepEqual(ids, [a.id]);
    const r = await cliente.query(`update tenants set nome = 'x'`);
    assert.equal(r.rowCount, 0);
    if (membro) await q('reset role');
  });

  await caso('tenant não acessa usuários da plataforma', async () => {
    await contexto({ tenant: a.id });
    assert.equal((await q(`select 1 from usuarios_plataforma`)).length, 0);
    if (membro) await q('reset role');
  });

  await caso('plataforma enxerga todos os tenants', async () => {
    await contexto({ plataforma: true });
    assert.equal((await q(`select 1 from pessoas where tenant_id in ($1, $2)`, [a.id, b.id])).length, 5);
    if (membro) await q('reset role');
  });

  await caso('sequências avulsas por tenant (ex.: numeração de NFC-e por série)', async () => {
    await contexto({ tenant: a.id });
    const n1 = await q<{ n: string }>(`select proximo_numero(app_tenant_id(), 'nfce:65:1') as n`);
    const n2 = await q<{ n: string }>(`select proximo_numero(app_tenant_id(), 'nfce:65:1') as n`);
    assert.deepEqual([Number(n1[0].n), Number(n2[0].n)], [1, 2]);
    if (membro) await q('reset role');
  });
} finally {
  await q('rollback').catch(() => undefined);
  cliente.release();
  await pool.end();
}

if (falhas) {
  console.error(`\n${falhas} teste(s) falharam.`);
  process.exitCode = 1;
} else console.log('\nIsolamento por tenant OK (nada foi gravado: transação desfeita).');
